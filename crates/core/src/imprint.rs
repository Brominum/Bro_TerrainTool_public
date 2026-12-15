//! Imprint: paint the top view of placed objects into the satellite image or the mask (Objects tab, Imprint).
//! Each model gets one sprite: a raster of its mesh as seen from above, in model space (x right, z forward), with the color of the
//! top face in each cell. Leaves with alpha below 50 % are holes (alpha test), so a tree crown keeps its real outline.
//! Then each object stamps the sprite of its model with its position, yaw, and scale (the horizontal part of the transform).
//! shortcut: pitch and roll only skew the sprite in the plane; the height of the model parts does not move them. Good for trees
//! and buildings that stand upright.
//! The shade goes into a staging layer (`Shade`): a darkness value for each satellite pixel, with a blur, an opacity, and mask
//! layers where it does not go. The 2D view and the 3D view show it over the satellite image (see `composite`). Apply paints it
//! into the satellite image as one undo step.
//! Speed: each object gets an affine map from the image pixels to its sprite cells. The work goes by image tile (512 px) on all CPU
//! cores; each tile stamps its objects in their order, so the result does not depend on the number of cores. Only the tiles with
//! shade use memory in the shade layer.
use crate::mask::{Mask, Paint};
use crate::p3d::Mesh;
use crate::paa;
use crate::rvmat::proc_color;
use crate::sat::{decode_dxt_rgba, Sat};
use crate::tilestore::{union, Rect, TILE, TILE_PX};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

/// The largest number of cells in a sprite. A larger model gets larger cells.
const MAX_CELLS: usize = 4 << 20;
/// The color of a face without a texture that loads.
const GRAY: [u8; 3] = [128, 128, 128];

/// RGBA pixels of a texture, for the color and the alpha test.
pub struct Rgba {
	pub width: usize,
	pub height: usize,
	pub px: Vec<u8>,
	/// True when the PAA flag tells that the texture has alpha. Without it, the alpha is not used.
	pub alpha: bool,
}

impl Rgba {
	/// Read a PAA: the largest mipmap of 256 px or less (the colors of the cells do not need more).
	pub fn from_paa(b: &[u8]) -> Result<Rgba, String> {
		let p = paa::read(b)?;
		let m = p.mips.iter().find(|m| m.width.max(m.height) <= 256).or(p.mips.last()).ok_or("the PAA has no mipmap")?;
		let (w, h) = (m.width as usize, m.height as usize);
		Ok(Rgba {
			width: w,
			height: h,
			px: decode_dxt_rgba(p.format, w, h, &m.data)?,
			alpha: p.alpha(),
		})
	}
	/// The pixel at a UV position (repeat, nearest pixel). UV (0, 0) is the first pixel of the first row.
	fn at(&self, uv: [f32; 2]) -> [u8; 4] {
		let wrap = |v: f32, n: usize| (((v.fract() + 1.0).fract() * n as f32) as usize).min(n - 1);
		let i = (wrap(uv[1], self.height) * self.width + wrap(uv[0], self.width)) * 4;
		[self.px[i], self.px[i + 1], self.px[i + 2], self.px[i + 3]]
	}
}

/// Settings of the imprint.
#[derive(Debug, Clone, Copy, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
	/// True: the texture colors of the top view. False: one color for each model (the mean color of its top view).
	pub textured: bool,
	/// 0 to 1. The opacity of the color.
	pub strength: f32,
	/// 0 to 1. Make the color darker (multiply by 1 - darken).
	pub darken: f32,
	/// Meters. Make the outline larger (a negative value makes it smaller).
	pub grow: f32,
	/// 0 to 1. The shade: the darkness under the object (0: the sprite gets no shade).
	pub contact: f32,
	/// Meters. The distance of the shade around the outline.
	pub reach: f32,
}

/// The top view of a model.
pub struct Sprite {
	/// Model space x and z of the corner of cell (0, 0) (the smallest x and z), and the cell size in meters.
	x0: f32,
	z0: f32,
	cell: f32,
	w: usize,
	h: usize,
	/// The color of each cell. 8 bits for each value, so that a large model uses little memory.
	rgb: Vec<[u8; 3]>,
	/// 0 to 255: the part of the cell that the model covers.
	cover: Vec<u8>,
	/// 0 to 255: the shade (empty when it is off).
	shade: Vec<u8>,
	/// The mean color of the covered cells.
	pub mean: [f32; 3],
}

/// One object to stamp: the index of its sprite and its WRP transform (see store.ts: aside, up, dir, position, each as x, z, y).
pub struct Item {
	pub sprite: usize,
	pub t: [f32; 12],
}

/// The edge function: positive when c is on the left of the line a to b.
fn edge(a: [f32; 2], b: [f32; 2], c: [f32; 2]) -> f32 {
	(b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])
}

/// Make the top view of a mesh with cells of `cell` meters. `tex` gives the texture of a game path (or None).
/// None: the mesh has no faces that show from above.
pub fn sprite(mesh: &Mesh, tex: &mut dyn FnMut(&str) -> Option<Arc<Rgba>>, cell: f32, s: &Settings) -> Option<Sprite> {
	let (mut lo, mut hi) = ([f32::MAX; 2], [f32::MIN; 2]);
	for p in &mesh.positions {
		lo = [lo[0].min(p[0]), lo[1].min(p[2])];
		hi = [hi[0].max(p[0]), hi[1].max(p[2])];
	}
	if lo[0] > hi[0] {
		return None;
	}
	let reach = if s.contact > 0.0 { s.reach.max(0.0) } else { 0.0 };
	let mut cell = cell.max(0.01);
	let (pad, w, h) = loop {
		let pad = ((s.grow.max(0.0) + reach) / cell).ceil() as usize + 1;
		let (w, h) = (((hi[0] - lo[0]) / cell).ceil() as usize + 2 * pad, ((hi[1] - lo[1]) / cell).ceil() as usize + 2 * pad);
		if w * h <= MAX_CELLS {
			break (pad, w, h);
		}
		cell *= ((w * h) as f32 / MAX_CELLS as f32).sqrt() * 1.01;
	};
	let (x0, z0) = (lo[0] - pad as f32 * cell, lo[1] - pad as f32 * cell);
	let mut depth = vec![f32::MIN; w * h];
	let mut rgb = vec![[0u8; 3]; w * h];
	let mut cover = vec![0u8; w * h];
	for g in &mesh.groups {
		let t = if g.texture.is_empty() || g.texture.starts_with('#') { None } else { tex(&g.texture) };
		let flat = proc_color(&g.texture).map_or(GRAY, |c| c.map(|v| (v as f32 * 255.0).round() as u8));
		for tri in g.indices.chunks_exact(3) {
			let Some(p) = tri.iter().map(|&i| mesh.positions.get(i as usize).copied()).collect::<Option<Vec<_>>>() else { continue };
			let uv: Vec<[f32; 2]> = tri.iter().map(|&i| mesh.uvs.get(i as usize).copied().unwrap_or_default()).collect();
			let q: Vec<[f32; 2]> = p.iter().map(|v| [(v[0] - x0) / cell, (v[2] - z0) / cell]).collect();
			let area = edge(q[0], q[1], q[2]);
			// A face on edge from above (a wall, a crossed tree plane seen side-on) covers nothing.
			if area.abs() < 1e-6 {
				continue;
			}
			let (i0, i1) = ((q.iter().map(|v| v[0]).fold(f32::MAX, f32::min) - 0.5).ceil().max(0.0) as usize, ((q.iter().map(|v| v[0]).fold(f32::MIN, f32::max) - 0.5).floor() + 1.0).clamp(0.0, w as f32) as usize);
			let (j0, j1) = ((q.iter().map(|v| v[1]).fold(f32::MAX, f32::min) - 0.5).ceil().max(0.0) as usize, ((q.iter().map(|v| v[1]).fold(f32::MIN, f32::max) - 0.5).floor() + 1.0).clamp(0.0, h as f32) as usize);
			for j in j0..j1 {
				for i in i0..i1 {
					let c = [i as f32 + 0.5, j as f32 + 0.5];
					let (b0, b1) = (edge(q[1], q[2], c) / area, edge(q[2], q[0], c) / area);
					let b2 = 1.0 - b0 - b1;
					if b0 < 0.0 || b1 < 0.0 || b2 < 0.0 {
						continue;
					}
					let k = j * w + i;
					let y = b0 * p[0][1] + b1 * p[1][1] + b2 * p[2][1];
					if y <= depth[k] {
						continue;
					}
					let color = match &t {
						Some(t) => {
							let px = t.at([0, 1].map(|n| b0 * uv[0][n] + b1 * uv[1][n] + b2 * uv[2][n]));
							if t.alpha && px[3] < 128 {
								continue;
							}
							[px[0], px[1], px[2]]
						}
						None => flat,
					};
					depth[k] = y;
					rgb[k] = color;
					cover[k] = 255;
				}
			}
		}
	}
	let n = cover.iter().filter(|&&c| c > 0).count();
	if n == 0 {
		return None;
	}
	let mean = [0, 1, 2].map(|c| rgb.iter().zip(&cover).filter(|(_, &v)| v > 0).map(|(p, _)| p[c] as f32).sum::<f32>() / n as f32);
	let mean8 = mean.map(|v| v.round() as u8);
	// Grow or shrink: one cell in each step, 8 neighbors and 4 neighbors in turn (an octagon). A new cell gets the mean color.
	let steps = (s.grow.abs() / cell).round() as usize;
	for step in 0..steps {
		let old = cover.clone();
		for j in 0..h {
			for i in 0..w {
				let k = j * w + i;
				let near = |di: i64, dj: i64| {
					let (x, y) = (i as i64 + di, j as i64 + dj);
					if x < 0 || y < 0 || x >= w as i64 || y >= h as i64 {
						0
					} else {
						old[y as usize * w + x as usize]
					}
				};
				let mut list = vec![(-1, 0), (1, 0), (0, -1), (0, 1)];
				if step % 2 == 0 {
					list.extend([(-1, -1), (1, -1), (-1, 1), (1, 1)]);
				}
				if s.grow > 0.0 && old[k] == 0 && list.iter().any(|&(a, b)| near(a, b) > 0) {
					cover[k] = 255;
					rgb[k] = mean8;
				} else if s.grow < 0.0 && old[k] > 0 && list.iter().any(|&(a, b)| near(a, b) == 0) {
					cover[k] = 0;
				}
			}
		}
	}
	// Contact darkening: the coverage blurred across the reach (two box blurs on each axis).
	let shade = if reach > 0.0 {
		let r = ((reach / cell / 2.0).round() as usize).max(1);
		let mut v: Vec<f32> = cover.iter().map(|&c| c as f32 / 255.0).collect();
		for _ in 0..2 {
			v = blur(&v, w, h, r, true);
			v = blur(&v, w, h, r, false);
		}
		v.iter().map(|&x| (x * 255.0).round().clamp(0.0, 255.0) as u8).collect()
	} else {
		Vec::new()
	};
	Some(Sprite { x0, z0, cell, w, h, rgb, cover, shade, mean })
}

/// Box blur of radius r along the rows (or the columns).
fn blur(v: &[f32], w: usize, h: usize, r: usize, rows: bool) -> Vec<f32> {
	let (n, lines) = if rows { (w, h) } else { (h, w) };
	let at = |line: usize, k: usize| if rows { line * w + k } else { k * w + line };
	let mut out = vec![0f32; v.len()];
	let d = (2 * r + 1) as f32;
	for line in 0..lines {
		let mut sum: f32 = (0..=r.min(n - 1)).map(|k| v[at(line, k)]).sum();
		for k in 0..n {
			out[at(line, k)] = sum / d;
			if k + r + 1 < n {
				sum += v[at(line, k + r + 1)];
			}
			if k >= r {
				sum -= v[at(line, k - r)];
			}
		}
	}
	out
}

impl Sprite {
	/// The 4 cells of a bilinear sample at a point in cells (cell index and weight; weight 0 for a cell outside the sprite).
	/// None: the point is outside the sprite.
	#[inline]
	fn taps(&self, u: f32, v: f32) -> Option<[(usize, f32); 4]> {
		let (u, v) = (u - 0.5, v - 0.5);
		let (i, j) = (u.floor(), v.floor());
		if i < -1.0 || j < -1.0 || i >= self.w as f32 || j >= self.h as f32 {
			return None;
		}
		let (fu, fv) = (u - i, v - j);
		let (i, j) = (i as i64, j as i64);
		let mut out = [(0, 0.0); 4];
		for (n, (di, dj, wt)) in [(0, 0, (1.0 - fu) * (1.0 - fv)), (1, 0, fu * (1.0 - fv)), (0, 1, (1.0 - fu) * fv), (1, 1, fu * fv)].into_iter().enumerate() {
			let (x, y) = (i + di, j + dj);
			if x >= 0 && y >= 0 && x < self.w as i64 && y < self.h as i64 {
				out[n] = (y as usize * self.w + x as usize, wt);
			}
		}
		Some(out)
	}
	/// The coverage (0 to 1) and the color (by coverage) at a point in cells (bilinear). None: outside the sprite.
	#[inline]
	fn color_at(&self, u: f32, v: f32) -> Option<(f32, [f32; 3])> {
		let (mut c, mut col) = (0f32, [0f32; 3]);
		for (k, wt) in self.taps(u, v)? {
			let cv = wt * self.cover[k] as f32;
			if cv > 0.0 {
				c += cv;
				for n in 0..3 {
					col[n] += cv * self.rgb[k][n] as f32;
				}
			}
		}
		if c > 0.0 {
			col = col.map(|x| x / c);
		}
		Some((c / 255.0, col))
	}
	/// The shade (0 to 1) at a point in cells (bilinear). 0 outside the sprite.
	#[inline]
	fn shade_at(&self, u: f32, v: f32) -> f32 {
		let Some(t) = self.taps(u, v) else { return 0.0 };
		t.iter().map(|&(k, wt)| wt * self.shade[k] as f32).sum::<f32>() / 255.0
	}
}

/// The pixels of an object in an image: the pixel area (in the image) and the map from a pixel to sprite cells. The map is affine
/// (u = u[0] + u[1] x + u[2] y, the same for v), so a row of pixels steps by u[1] and v[1].
#[derive(Clone, Copy)]
struct Place {
	r: Rect,
	u: [f64; 3],
	v: [f64; 3],
}

impl Place {
	/// Call `f(x, y, u, v)` for each pixel of the place in the area `a`.
	#[inline]
	fn each(&self, a: Rect, mut f: impl FnMut(u32, u32, f32, f32)) {
		let r = [self.r[0].max(a[0]), self.r[1].max(a[1]), self.r[2].min(a[2]), self.r[3].min(a[3])];
		for y in r[1]..r[3] {
			let (mut u, mut v) = (self.u[0] + self.u[1] * r[0] as f64 + self.u[2] * y as f64, self.v[0] + self.v[1] * r[0] as f64 + self.v[2] * y as f64);
			for x in r[0]..r[2] {
				f(x, y, u as f32, v as f32);
				u += self.u[1];
				v += self.v[1];
			}
		}
	}
}

/// The place of an object in an image of `px` (width, height) on a map of `size` meters. None: the object is outside the image or
/// its transform has no area.
fn place(sp: &Sprite, t: &[f32; 12], size: [f64; 2], px: [u32; 2]) -> Option<Place> {
	// Model (x, z) to world (east, north): aside and dir (horizontal parts), and the position.
	let (a, b, c, d, e0, n0) = (t[0] as f64, t[6] as f64, t[2] as f64, t[8] as f64, t[9] as f64, t[11] as f64);
	let det = a * d - b * c;
	if det.abs() < 1e-12 {
		return None;
	}
	let (kx, ky) = (px[0] as f64 / size[0], px[1] as f64 / size[1]);
	let (mut lo, mut hi) = ([f64::MAX; 2], [f64::MIN; 2]);
	for (cx, cz) in [(0.0, 0.0), (1.0, 0.0), (0.0, 1.0), (1.0, 1.0)] {
		let (mx, mz) = (sp.x0 as f64 + cx * sp.w as f64 * sp.cell as f64, sp.z0 as f64 + cz * sp.h as f64 * sp.cell as f64);
		let (e, n) = (a * mx + b * mz + e0, c * mx + d * mz + n0);
		let (x, y) = (e * kx, (size[1] - n) * ky);
		lo = [lo[0].min(x), lo[1].min(y)];
		hi = [hi[0].max(x), hi[1].max(y)];
	}
	let r = [lo[0].floor() as i64, lo[1].floor() as i64, hi[0].ceil() as i64 + 1, hi[1].ceil() as i64 + 1];
	let r = [r[0].max(0), r[1].max(0), r[2].min(px[0] as i64), r[3].min(px[1] as i64)];
	if r[0] >= r[2] || r[1] >= r[3] {
		return None;
	}
	// A pixel center (x + 0.5, y + 0.5) in world meters: e = x / kx + ec, n = -y / ky + nc. Then model x and z, then cells.
	let (ec, nc) = (0.5 / kx - e0, size[1] - 0.5 / ky - n0);
	let mx = [(d * ec - b * nc) / det, d / (det * kx), b / (det * ky)];
	let mz = [(a * nc - c * ec) / det, -c / (det * kx), -a / (det * ky)];
	let cell = sp.cell as f64;
	Some(Place {
		r: r.map(|v| v as u32),
		u: [(mx[0] - sp.x0 as f64) / cell, mx[1] / cell, mx[2] / cell],
		v: [(mz[0] - sp.z0 as f64) / cell, mz[1] / cell, mz[2] / cell],
	})
}

/// The places of the items (None for an item without a sprite, or outside the image), and for each tile of the image the numbers of
/// the items that touch it, in order.
fn plan(items: &[Item], sprites: &[Option<Sprite>], size: [f64; 2], px: [u32; 2], shade: bool) -> (Vec<Option<Place>>, Vec<Vec<u32>>) {
	let places: Vec<Option<Place>> = items
		.iter()
		.map(|it| {
			let sp = sprites.get(it.sprite)?.as_ref().filter(|sp| !shade || !sp.shade.is_empty())?;
			place(sp, &it.t, size, px)
		})
		.collect();
	let cols = px[0].div_ceil(TILE);
	let mut lists = vec![Vec::new(); (cols * px[1].div_ceil(TILE)) as usize];
	for (i, p) in places.iter().enumerate() {
		let Some(p) = p else { continue };
		for ty in p.r[1] / TILE..=(p.r[3] - 1) / TILE {
			for tx in p.r[0] / TILE..=(p.r[2] - 1) / TILE {
				lists[(ty * cols + tx) as usize].push(i as u32);
			}
		}
	}
	(places, lists)
}

/// The pixel area of tile t (in a grid of `cols` tiles) in an image of `px`.
fn tile_rect(t: usize, cols: u32, px: [u32; 2]) -> Rect {
	let (tx, ty) = ((t as u32 % cols) * TILE, (t as u32 / cols) * TILE);
	[tx, ty, (tx + TILE).min(px[0]), (ty + TILE).min(px[1])]
}

/// The tiles that have items, and the area of all places.
fn work(places: &[Option<Place>], lists: &[Vec<u32>]) -> (Vec<usize>, Option<Rect>) {
	let tiles = (0..lists.len()).filter(|&t| !lists[t].is_empty()).collect();
	(tiles, places.iter().flatten().fold(None, |d, p| Some(union(d, p.r))))
}

/// Stamp the colors of the objects into the satellite image (one undo step). The shade goes into `Shade`, not here. `size`: the map
/// size in meters (east, north). The tiles of the image change on all CPU cores. `progress` gets the part that is done; a cancel
/// puts the image back and gives the error `CANCELLED`.
pub fn to_sat(sat: &mut Sat, items: &[Item], sprites: &[Option<Sprite>], size: [f64; 2], s: &Settings, progress: crate::Progress) -> Result<Option<Rect>, String> {
	sat.end_step();
	let px = [sat.width, sat.height];
	let (places, lists) = plan(items, sprites, size, px, false);
	let (tiles, Some(clip)) = work(&places, &lists) else { return Ok(None) };
	let (strength, darken) = (s.strength.clamp(0.0, 1.0), 1.0 - s.darken.clamp(0.0, 1.0));
	let cols = px[0].div_ceil(TILE);
	let f = |t: usize, _: &[u8], out: &mut Vec<u8>| {
		let a = tile_rect(t, cols, px);
		let mut changed = false;
		for &i in &lists[t] {
			let (Some(p), Some(Some(sp))) = (places[i as usize], sprites.get(items[i as usize].sprite)) else { continue };
			p.each(a, |x, y, u, v| {
				let Some((c, rgb)) = sp.color_at(u, v) else { return };
				if c <= 0.0 {
					return;
				}
				let col = if s.textured { rgb } else { sp.mean };
				let k = strength * c;
				let o = ((y - a[1]) * TILE + x - a[0]) as usize * 3;
				for n in 0..3 {
					let base = out[o + n] as f32;
					let nv = (base + (col[n] * darken - base) * k).round().clamp(0.0, 255.0) as u8;
					if nv != out[o + n] {
						out[o + n] = nv;
						changed = true;
					}
				}
			});
		}
		changed
	};
	match sat.s.par_tiles(&tiles, clip, f, progress) {
		Ok(d) => {
			if let Some(d) = d {
				sat.changed(d);
			}
			sat.end_step();
			Ok(d)
		}
		Err(()) => {
			sat.s.abort_step();
			sat.end_step();
			Err(crate::CANCELLED.into())
		}
	}
}

/// Paint the outline of the objects into the mask (one undo step): each pixel with its center inside an outline. On all CPU cores;
/// a cancel puts the mask back and gives the error `CANCELLED`.
pub fn to_mask(mask: &mut Mask, items: &[Item], sprites: &[Option<Sprite>], size: [f64; 2], paint: Paint, progress: crate::Progress) -> Result<Option<Rect>, String> {
	mask.end_step();
	let px = [mask.width, mask.height];
	let (places, lists) = plan(items, sprites, size, px, false);
	let (tiles, Some(clip)) = work(&places, &lists) else { return Ok(None) };
	let cols = px[0].div_ceil(TILE);
	let f = |t: usize, orig: &[u8], out: &mut Vec<u8>| {
		let a = tile_rect(t, cols, px);
		let mut changed = false;
		for &i in &lists[t] {
			let (Some(p), Some(Some(sp))) = (places[i as usize], sprites.get(items[i as usize].sprite)) else { continue };
			p.each(a, |x, y, u, v| {
				if !sp.color_at(u, v).is_some_and(|(c, _)| c >= 0.5) {
					return;
				}
				let o = ((y - a[1]) * TILE + x - a[0]) as usize;
				let nv = if let Paint::Color(c) = paint { c } else { orig[o] };
				if nv != out[o] {
					out[o] = nv;
					changed = true;
				}
			});
		}
		changed
	};
	let r = mask.s.par_tiles(&tiles, clip, f, progress);
	if r.is_err() {
		mask.s.abort_step();
	}
	mask.end_step();
	r.map_err(|_| crate::CANCELLED.into())
}

/// The tiles of the shade layer (TILE x TILE values each, the same grid as the tiles of the satellite image). None: all 0.
type Tiles = Vec<Option<Box<[u8]>>>;

/// The staging layer of the shade (see the module text). The same size as the satellite image. Only the tiles with shade use memory.
pub struct Shade {
	pub width: u32,
	pub height: u32,
	cols: u32,
	/// Darkness of each pixel (0 to 255), from the stamps.
	raw: Tiles,
	/// `raw` after the blur. The preview and Apply use it.
	blurred: Tiles,
	/// The area of `raw` with darkness, and the area of `blurred` (the raw area and the blur around it). None: empty.
	area: Option<Rect>,
	shown: Option<Rect>,
	/// The blur radius in pixels (0: no blur).
	blur: u32,
	/// 0 to 1.
	pub opacity: f32,
	/// True for each mask palette index where the shade does not go.
	pub exclude: Vec<bool>,
	/// The number of objects with a shade in the layer.
	pub objects: usize,
}

/// The value at a pixel of a tiled layer.
#[inline]
fn tile_at(tiles: &Tiles, cols: u32, x: u32, y: u32) -> u8 {
	tiles[((y / TILE) * cols + x / TILE) as usize].as_ref().map_or(0, |t| t[((y % TILE) * TILE + x % TILE) as usize])
}

impl Shade {
	pub fn new(width: u32, height: u32) -> Shade {
		let cols = width.div_ceil(TILE);
		let n = (cols * height.div_ceil(TILE)) as usize;
		Shade { width, height, cols, raw: vec![None; n], blurred: vec![None; n], area: None, shown: None, blur: 0, opacity: 1.0, exclude: Vec::new(), objects: 0 }
	}
	/// The area that the preview shows (None: empty).
	pub fn shown(&self) -> Option<Rect> {
		self.shown
	}
	/// Add the shade of the objects: each object darkens with `darkness` (0 to 1) times the shade of its sprite. Two shades on one
	/// pixel add up as two layers of glass (1 - (1 - a)(1 - b)). The tiles change on all CPU cores. Returns the changed area of the
	/// preview. A cancel (from `progress`) keeps the layer as it was and gives the error `CANCELLED`.
	pub fn stamp(&mut self, items: &[Item], sprites: &[Option<Sprite>], size: [f64; 2], darkness: f32, progress: crate::Progress) -> Result<Option<Rect>, String> {
		let d = darkness.clamp(0.0, 1.0);
		let px = [self.width, self.height];
		let (places, lists) = plan(items, sprites, size, px, true);
		let (tiles, _) = work(&places, &lists);
		let hit: Vec<AtomicBool> = (0..items.len()).map(|_| AtomicBool::new(false)).collect();
		let group = std::thread::available_parallelism().map_or(4, |n| n.get()) * 4;
		// The tiles before the stamp, to put back after a cancel.
		let mut old = Vec::new();
		for (g, part) in tiles.chunks(group).enumerate() {
			let done = {
				let (raw, cols) = (&self.raw, self.cols);
				crate::par_map(part.len(), |k| {
					let t = part[k];
					let a = tile_rect(t, cols, px);
					let mut buf = raw[t].clone().unwrap_or_else(|| vec![0u8; TILE_PX].into_boxed_slice());
					let mut any = false;
					for &i in &lists[t] {
						let (Some(p), Some(Some(sp))) = (places[i as usize], sprites.get(items[i as usize].sprite)) else { continue };
						p.each(a, |x, y, u, v| {
							let k = d * sp.shade_at(u, v).min(1.0);
							if k <= 0.0 {
								return;
							}
							let px = &mut buf[((y - a[1]) * TILE + x - a[0]) as usize];
							*px = (255.0 - (255.0 - *px as f32) * (1.0 - k)).round() as u8;
							hit[i as usize].store(true, Ordering::Relaxed);
							any = true;
						});
					}
					any.then_some(buf)
				})
			};
			for (&t, b) in part.iter().zip(done) {
				if let Some(b) = b {
					old.push((t, std::mem::replace(&mut self.raw[t], Some(b))));
				}
			}
			if !progress(((g + 1) * group).min(tiles.len()) as f64 / tiles.len().max(1) as f64) {
				for (t, b) in old.into_iter().rev() {
					self.raw[t] = b;
				}
				return Err(crate::CANCELLED.into());
			}
		}
		drop(old);
		let mut dirty = None;
		for (h, p) in hit.iter().zip(&places) {
			if let (true, Some(p)) = (h.load(Ordering::Relaxed), p) {
				self.objects += 1;
				dirty = Some(union(dirty, p.r));
			}
		}
		let Some(d) = dirty else { return Ok(None) };
		self.area = Some(union(self.area, d));
		Ok(Some(self.reblur(Some(d))))
	}
	/// Set the blur (pixels), the opacity, and the excluded mask layers. Returns the area of the preview to show again.
	pub fn set(&mut self, blur: u32, opacity: f32, exclude: Vec<bool>) -> Option<Rect> {
		let old = self.shown;
		self.opacity = opacity.clamp(0.0, 1.0);
		self.exclude = exclude;
		if blur != self.blur {
			self.blur = blur;
			self.reblur(None);
		}
		match (old, self.shown) {
			(Some(a), b) => Some(union(b, a)),
			(None, b) => b,
		}
	}
	/// Blur `raw` again in a part of the area (None: all of it). The blur reaches 3 box radii (3 box blurs). Returns the changed area.
	/// The work goes in strips of rows. Each strip reads the margin of the blur around it, so its rows get the full blur, and the memory
	/// stays small.
	fn reblur(&mut self, part: Option<Rect>) -> Rect {
		let a = part.or(self.area).unwrap_or([0, 0, 0, 0]);
		// Three box blurs of radius r reach 3 r.
		let m = 3 * (self.blur / 3).max(if self.blur > 0 { 1 } else { 0 }) + 1;
		let (w, h) = (self.width, self.height);
		let r = [a[0].saturating_sub(m), a[1].saturating_sub(m), (a[2] + m).min(w), (a[3] + m).min(h)];
		// The area that the strips read: the margin around r.
		let (c0, c1) = (r[0].saturating_sub(m), (r[2] + m).min(w));
		let rw = (c1 - c0) as usize;
		let strip = (8 * m).max(1024);
		let br = (self.blur as usize / 3).max(1);
		let mut y = r[1];
		while y < r[3] {
			let y1 = (y + strip).min(r[3]);
			let (s0, s1) = (y.saturating_sub(m), (y1 + m).min(h));
			let rh = (s1 - s0) as usize;
			let mut v = vec![0u8; rw * rh];
			for (j, row) in v.chunks_mut(rw).enumerate() {
				let yy = s0 + j as u32;
				let mut x = c0;
				while x < c1 {
					let x1 = ((x / TILE + 1) * TILE).min(c1);
					if let Some(t) = &self.raw[((yy / TILE) * self.cols + x / TILE) as usize] {
						let o = ((yy % TILE) * TILE + x % TILE) as usize;
						row[(x - c0) as usize..(x1 - c0) as usize].copy_from_slice(&t[o..o + (x1 - x) as usize]);
					}
					x = x1;
				}
			}
			if self.blur > 0 {
				for _ in 0..3 {
					box_blur(&mut v, rw, rh, br);
				}
			}
			for yy in y..y1 {
				let row = &v[(yy - s0) as usize * rw..][..rw];
				let mut x = r[0];
				while x < r[2] {
					let x1 = ((x / TILE + 1) * TILE).min(r[2]);
					let src = &row[(x - c0) as usize..(x1 - c0) as usize];
					let slot = &mut self.blurred[((yy / TILE) * self.cols + x / TILE) as usize];
					if slot.is_some() || src.iter().any(|&p| p > 0) {
						let t = slot.get_or_insert_with(|| vec![0u8; TILE_PX].into_boxed_slice());
						let o = ((yy % TILE) * TILE + x % TILE) as usize;
						t[o..o + src.len()].copy_from_slice(src);
					}
					x = x1;
				}
			}
			y = y1;
		}
		// A tile that is all 0 after the blur uses no memory.
		for ty in r[1] / TILE..r[3].div_ceil(TILE) {
			for tx in r[0] / TILE..r[2].div_ceil(TILE) {
				let slot = &mut self.blurred[(ty * self.cols + tx) as usize];
				if slot.as_ref().is_some_and(|t| t.iter().all(|&p| p == 0)) {
					*slot = None;
				}
			}
		}
		self.shown = Some(union(self.shown, r));
		r
	}
	/// True when a pixel of the satellite image is on an excluded mask layer.
	#[inline]
	fn excluded(&self, x: u32, y: u32, mask: Option<&Mask>) -> bool {
		let Some(m) = mask else { return false };
		let (mx, my) = ((x as u64 * m.width as u64 / self.width as u64) as u32, (y as u64 * m.height as u64 / self.height as u64) as u32);
		self.exclude.get(m.get(mx, my) as usize).copied().unwrap_or(false)
	}
	/// The mask, when a layer is excluded (else no lookups are necessary).
	fn mask<'a>(&self, mask: Option<&'a Mask>) -> Option<&'a Mask> {
		mask.filter(|_| self.exclude.iter().any(|&e| e))
	}
	/// The darkness (0 to 1, with the opacity) at a pixel of the satellite image. 0 on an excluded mask layer.
	#[cfg(test)]
	fn dark(&self, x: u32, y: u32, mask: Option<&Mask>) -> f32 {
		let d = tile_at(&self.blurred, self.cols, x, y);
		if d == 0 || self.excluded(x, y, self.mask(mask)) {
			return 0.0;
		}
		self.opacity * d as f32 / 255.0
	}
	/// Darken RGBA pixels of `Sat::region` (level, x, y, w, h) for the preview. A level pixel uses the darkness at its center.
	pub fn composite(&self, rgba: &mut [u8], level: u32, x: u32, y: u32, w: u32, h: u32, mask: Option<&Mask>) {
		let Some(a) = self.shown else { return };
		let mask = self.mask(mask);
		let half = (1u32 << level) / 2;
		for j in 0..h {
			let fy = ((y + j) << level) + half;
			if fy < a[1] || fy >= a[3] {
				continue;
			}
			for i in 0..w {
				let fx = ((x + i) << level) + half;
				if fx < a[0] || fx >= a[2] {
					continue;
				}
				let d = tile_at(&self.blurred, self.cols, fx, fy);
				if d == 0 || self.excluded(fx, fy, mask) {
					continue;
				}
				let k = 1.0 - self.opacity * d as f32 / 255.0;
				if k < 1.0 {
					let o = (j * w + i) as usize * 4;
					for c in &mut rgba[o..o + 3] {
						*c = (*c as f32 * k).round() as u8;
					}
				}
			}
		}
	}
	/// Paint the shade into the satellite image (one undo step), on all CPU cores. The layer stays: the caller clears it.
	pub fn apply(&self, sat: &mut Sat, mask: Option<&Mask>) -> Option<Rect> {
		let a = self.shown?;
		if sat.width != self.width || sat.height != self.height {
			return None;
		}
		let mask = self.mask(mask);
		sat.end_step();
		let px = [self.width, self.height];
		let tiles: Vec<usize> = (0..self.blurred.len()).filter(|&t| self.blurred[t].is_some()).collect();
		let f = |t: usize, _: &[u8], out: &mut Vec<u8>| {
			let Some(b) = &self.blurred[t] else { return false };
			let r = tile_rect(t, self.cols, px);
			let mut changed = false;
			for y in r[1]..r[3] {
				for x in r[0]..r[2] {
					let o = ((y - r[1]) * TILE + x - r[0]) as usize;
					let d = b[o];
					if d == 0 || self.excluded(x, y, mask) {
						continue;
					}
					let k = 1.0 - self.opacity * d as f32 / 255.0;
					if k >= 1.0 {
						continue;
					}
					for c in &mut out[o * 3..o * 3 + 3] {
						let nv = (*c as f32 * k).round() as u8;
						changed |= nv != *c;
						*c = nv;
					}
				}
			}
			changed
		};
		let r = sat.s.par_tiles(&tiles, a, f, &mut |_| true).ok().flatten();
		if let Some(d) = r {
			sat.changed(d);
		}
		sat.end_step();
		r
	}
}

/// One box blur of radius r (zero outside the image): the rows, then the columns. Bands of rows on all CPU cores.
fn box_blur(v: &mut [u8], w: usize, h: usize, r: usize) {
	if w == 0 || h == 0 {
		return;
	}
	let threads = std::thread::available_parallelism().map_or(4, |n| n.get());
	let band = h.div_ceil(threads).max(1);
	let d = (2 * r + 1) as u32;
	let mut tmp = vec![0u8; w * h];
	std::thread::scope(|s| {
		for (out, inp) in tmp.chunks_mut(band * w).zip(v.chunks(band * w)) {
			s.spawn(move || {
				for (o, row) in out.chunks_mut(w).zip(inp.chunks(w)) {
					let mut sum: u32 = row[..=r.min(w - 1)].iter().map(|&x| x as u32).sum();
					for x in 0..w {
						o[x] = ((sum + d / 2) / d) as u8;
						if x + r + 1 < w {
							sum += row[x + r + 1] as u32;
						}
						if x >= r {
							sum -= row[x - r] as u32;
						}
					}
				}
			});
		}
	});
	let src = &tmp;
	std::thread::scope(|s| {
		for (k, out) in v.chunks_mut(band * w).enumerate() {
			s.spawn(move || {
				let y0 = k * band;
				let mut sum = vec![0u32; w];
				for y in y0.saturating_sub(r)..(y0 + r + 1).min(h) {
					for (c, &p) in sum.iter_mut().zip(&src[y * w..(y + 1) * w]) {
						*c += p as u32;
					}
				}
				for (j, o) in out.chunks_mut(w).enumerate() {
					let y = y0 + j;
					for (p, &c) in o.iter_mut().zip(&sum) {
						*p = ((c + d / 2) / d) as u8;
					}
					if y + r + 1 < h {
						for (c, &p) in sum.iter_mut().zip(&src[(y + r + 1) * w..(y + r + 2) * w]) {
							*c += p as u32;
						}
					}
					if y >= r {
						for (c, &p) in sum.iter_mut().zip(&src[(y - r) * w..(y - r + 1) * w]) {
							*c -= p as u32;
						}
					}
				}
			});
		}
	});
}

#[cfg(test)]
mod tests {
	use super::*;
	use crate::p3d::Group;

	// A flat square of 4 x 4 m at height 1, with a procedural color.
	fn square() -> Mesh {
		let mut m = Mesh::default();
		m.positions = vec![[-2.0, 1.0, -2.0], [2.0, 1.0, -2.0], [2.0, 1.0, 2.0], [-2.0, 1.0, 2.0]];
		m.uvs = vec![[0.0; 2]; 4];
		m.groups = vec![Group {
			texture: "#(argb,8,8,3)color(1,0,0,1)".into(),
			material: String::new(),
			indices: vec![0, 1, 2, 0, 2, 3],
		}];
		m
	}

	const PLAIN: Settings = Settings { textured: true, strength: 1.0, darken: 0.0, grow: 0.0, contact: 0.0, reach: 0.0 };

	// The transform of an upright object at (east, north) with a yaw of 0 and a scale of 1.
	fn at(e: f32, n: f32) -> [f32; 12] {
		[1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0, e, 0.0, n]
	}

	#[test]
	fn sprite_covers_the_square() {
		let sp = sprite(&square(), &mut |_| None, 0.5, &PLAIN).unwrap();
		let n = sp.cover.iter().filter(|&&c| c > 0).count();
		assert_eq!(n, 64);
		assert_eq!(sp.mean, [255.0, 0.0, 0.0]);
	}

	#[test]
	fn grow_adds_a_ring() {
		let sp = sprite(&square(), &mut |_| None, 0.5, &Settings { grow: 1.0, ..PLAIN }).unwrap();
		// 8 x 8 cells grow by 2 cells: 12 x 12 without the corners of the octagon.
		let n = sp.cover.iter().filter(|&&c| c > 0).count();
		assert!(n > 120 && n < 144, "{n}");
	}

	#[test]
	fn stamp_on_sat() {
		let mut sat = Sat::from_fn(20, 20, |_, _| [0, 0, 255]);
		let sp = sprite(&square(), &mut |_| None, 0.5, &PLAIN);
		let items = [Item { sprite: 0, t: at(10.0, 10.0) }];
		let r = to_sat(&mut sat, &items, &[sp], [20.0, 20.0], &PLAIN, &mut |_| true).unwrap().unwrap();
		assert!(r[0] >= 7 && r[2] <= 14, "{r:?}");
		assert_eq!(sat.get(10, 10), [255, 0, 0]);
		assert_eq!(sat.get(2, 2), [0, 0, 255]);
		// One undo step.
		sat.undo();
		assert_eq!(sat.get(10, 10), [0, 0, 255]);
	}

	#[test]
	fn north_is_up_and_scale_counts() {
		let mut mask = Mask::from_fn(40, 40, vec![[0; 3], [255; 3]], |_, _| 0);
		let sp = sprite(&square(), &mut |_| None, 0.5, &PLAIN);
		// Scale 2: 8 x 8 m at (10, 30) is pixels 6 to 14 east, 6 to 14 down from the top.
		let mut t = at(10.0, 30.0);
		for k in [0, 4, 8] {
			t[k] = 2.0;
		}
		to_mask(&mut mask, &[Item { sprite: 0, t }], &[sp], [40.0, 40.0], Paint::Color(1), &mut |_| true).unwrap().unwrap();
		assert_eq!(mask.get(10, 10), 1);
		assert_eq!(mask.get(7, 7), 1);
		assert_eq!(mask.get(4, 10), 0);
		assert_eq!(mask.get(10, 30), 0);
	}

	#[test]
	fn shade_layer() {
		let s = Settings { contact: 1.0, reach: 2.0, ..PLAIN };
		let sp = sprite(&square(), &mut |_| None, 0.5, &s);
		let mut shade = Shade::new(20, 20);
		shade.stamp(&[Item { sprite: 0, t: at(10.0, 10.0) }], &[sp], [20.0, 20.0], 1.0, &mut |_| true).unwrap().unwrap();
		assert_eq!(shade.objects, 1);
		// Darker at the center than near the edge of the reach. Nothing far away.
		let (mid, edge) = (shade.dark(10, 10, None), shade.dark(10, 13, None));
		assert!(mid > edge && edge > 0.0, "{mid} {edge}");
		assert_eq!(shade.dark(0, 0, None), 0.0);
		// The blur spreads the shade.
		shade.set(6, 1.0, Vec::new());
		assert!(shade.dark(10, 17, None) > 0.0);
		// An excluded mask layer gets no shade.
		let mask = Mask::from_fn(20, 20, vec![[0; 3], [255; 3]], |x, _| (x >= 10) as u8);
		shade.set(6, 1.0, vec![false, true]);
		assert!(shade.dark(9, 10, Some(&mask)) > 0.0);
		assert_eq!(shade.dark(10, 10, Some(&mask)), 0.0);
		// Apply: one undo step on the satellite image, and only where the mask is not excluded.
		let mut sat = Sat::from_fn(20, 20, |_, _| [200, 200, 200]);
		shade.apply(&mut sat, Some(&mask)).unwrap();
		assert!(sat.get(9, 10)[0] < 200);
		assert_eq!(sat.get(10, 10), [200, 200, 200]);
		sat.undo();
		assert_eq!(sat.get(9, 10), [200, 200, 200]);
		// The preview darkens the region pixels the same way.
		let mut px = vec![200u8; 20 * 20 * 4];
		shade.composite(&mut px, 0, 0, 0, 20, 20, Some(&mask));
		assert!(px[(10 * 20 + 9) * 4] < 200);
		assert_eq!(px[(10 * 20 + 10) * 4], 200);
	}

	#[test]
	fn cancel_changes_nothing() {
		let s = Settings { contact: 1.0, reach: 2.0, ..PLAIN };
		let sp = [sprite(&square(), &mut |_| None, 0.5, &s)];
		let items = [Item { sprite: 0, t: at(10.0, 10.0) }];
		let mut shade = Shade::new(20, 20);
		assert_eq!(shade.stamp(&items, &sp, [20.0, 20.0], 1.0, &mut |_| false), Err(crate::CANCELLED.to_string()));
		assert_eq!((shade.objects, shade.shown(), shade.dark(10, 10, None)), (0, None, 0.0));
		let mut sat = Sat::from_fn(20, 20, |_, _| [0, 0, 255]);
		assert!(to_sat(&mut sat, &items, &sp, [20.0, 20.0], &PLAIN, &mut |_| false).is_err());
		assert_eq!(sat.get(10, 10), [0, 0, 255]);
		assert!(sat.undo().is_none());
		let mut mask = Mask::from_fn(20, 20, vec![[0; 3], [255; 3]], |_, _| 0);
		assert!(to_mask(&mut mask, &items, &sp, [20.0, 20.0], Paint::Color(1), &mut |_| false).is_err());
		assert_eq!(mask.get(10, 10), 0);
	}

	#[test]
	fn objects_across_tiles() {
		// A 4 m square at the corner of 4 tiles (512 px) of a 1024 px image of 1024 m gives the same pixels in each tile.
		let mut sat = Sat::from_fn(1024, 1024, |_, _| [0, 0, 255]);
		let sp = [sprite(&square(), &mut |_| None, 0.5, &PLAIN)];
		to_sat(&mut sat, &[Item { sprite: 0, t: at(512.0, 512.0) }], &sp, [1024.0, 1024.0], &PLAIN, &mut |_| true).unwrap();
		for (x, y) in [(511, 511), (512, 511), (511, 512), (512, 512)] {
			assert_eq!(sat.get(x, y), [255, 0, 0]);
		}
		assert_eq!(sat.get(516, 512), [0, 0, 255]);
	}

	#[test]
	fn box_blur_keeps_the_sum() {
		let (w, h) = (9, 7);
		let mut v = vec![0u8; w * h];
		v[3 * w + 4] = 180;
		box_blur(&mut v, w, h, 1);
		assert_eq!(v.iter().map(|&x| x as u32).sum::<u32>(), 180);
		assert_eq!(v[3 * w + 4], 20);
	}

	#[test]
	fn dxt5_alpha_holes() {
		// One DXT5 block: alpha 255 and 0, pixel 0 index 0 (opaque), pixel 1 index 1 (transparent); white color.
		let mut b = vec![255u8, 0, 0b0000_1000, 0, 0, 0, 0, 0];
		b.extend([0xff, 0xff, 0xff, 0xff, 0, 0, 0, 0]);
		let px = decode_dxt_rgba(paa::Format::Dxt5, 4, 4, &b).unwrap();
		assert_eq!(&px[0..4], &[255, 255, 255, 255]);
		assert_eq!(px[7], 0);
		assert_eq!(px[11], 255);
	}
}
