//! Layer mask of the mask painter. Each pixel is an index in the palette (the colors of `class Legend` in layers.cfg).
//! The pixels are in a tile store with one byte for each pixel (see tilestore.rs). The tiles of the import stay available for erase.
use crate::layers_cfg::LayersCfg;
use crate::tiles::{self, Layout, Rows, TileLayers};
use crate::tilestore::{union, Builder, Store};
pub use crate::tilestore::{Rect, TILE};
use std::collections::HashMap;
use std::path::Path;

/// Value of `region` for pixels outside the image.
pub const OUTSIDE: u8 = 255;

/// What a brush, a fill, or a polygon writes.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Paint {
	/// Palette index.
	Color(u8),
	/// The pixel of the imported mask.
	Erase,
}

#[derive(Debug, Clone, Copy)]
pub struct Brush {
	/// Radius in pixels.
	pub radius: f64,
	/// 0 to 1. The part of the radius with full opacity.
	pub hardness: f64,
	/// 0 to 1.
	pub opacity: f64,
	pub paint: Paint,
}

/// The limits of a paint step: true for each pixel (x, y) that the step can change (see limits.rs).
pub type Allow<'a> = &'a (dyn Fn(u32, u32) -> bool + Sync);
/// No limits.
pub const ALL: Allow = &|_, _| true;

pub struct Mask {
	pub width: u32,
	pub height: u32,
	/// Palette colors. A pixel value is an index in this list.
	pub colors: Vec<[u8; 3]>,
	pub s: Store,
}

/// The pixel at the center of pixel `o`, when an image row with `from` pixels is scaled to `to` pixels (nearest neighbor).
pub fn nearest(o: u32, to: u32, from: u32) -> u32 {
	((2 * o as u64 + 1) * from as u64 / (2 * to as u64)) as u32
}

/// Random value from 0 to 1 for a pixel. The same pixel and seed give the same value, so the dabs of one stroke do not add up.
pub(crate) fn rnd(x: u32, y: u32, seed: u32) -> f64 {
	let mut h = ((x as u64) << 32 | y as u64) ^ (seed as u64).wrapping_mul(0x9E37_79B9_7F4A_7C15);
	h = (h ^ (h >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
	h = (h ^ (h >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
	h ^= h >> 31;
	(h >> 11) as f64 / (1u64 << 53) as f64
}

/// The pixels that a brush line can change: x0, y0, x1, y1.
pub fn line_box(a: [f64; 2], z: [f64; 2], b: &Brush) -> [i64; 4] {
	let r = b.radius.max(0.5);
	[(a[0].min(z[0]) - r).floor() as i64, (a[1].min(z[1]) - r).floor() as i64, (a[0].max(z[0]) + r).ceil() as i64 + 1, (a[1].max(z[1]) + r).ceil() as i64 + 1]
}

/// Brush strength from 0 to 1 at the distance d (0 to 1 of the radius): full in the hard part, then a linear fall to the edge.
pub(crate) fn falloff(d: f64, hardness: f64) -> f64 {
	if d > 1.0 {
		0.0
	} else if d <= hardness {
		1.0
	} else {
		(1.0 - d) / (1.0 - hardness)
	}
}

impl Mask {
	fn new(s: Store, colors: Vec<[u8; 3]>) -> Mask {
		Mask {
			width: s.width,
			height: s.height,
			colors,
			s,
		}
	}
	/// Make a mask from rows of palette indices. For tests and for new masks.
	pub fn from_fn(width: u32, height: u32, colors: Vec<[u8; 3]>, f: impl Fn(u32, u32) -> u8) -> Mask {
		let mut b = Builder::new(width, height, 1);
		let mut row = vec![0u8; width as usize];
		for y in 0..height {
			for (x, v) in row.iter_mut().enumerate() {
				*v = f(x as u32, y);
			}
			b.row(y, &row);
		}
		Mask::new(b.finish(), colors)
	}
	/// Read a source mask (PNG or 24-bit BMP) row by row. Each pixel gets the nearest palette color.
	/// Returns the mask and the number of pixels that are not an exact palette color.
	/// A PNG of the tool (a project file) is read on all cores.
	pub fn import(path: &Path, cfg: &LayersCfg) -> Result<(Mask, u64), String> {
		if cfg.palette.len() > OUTSIDE as usize {
			return Err(format!("layers.cfg has {} palette colors. The mask painter supports {} at most.", cfg.palette.len(), OUTSIDE));
		}
		let inexact = std::sync::atomic::AtomicU64::new(0);
		// Exact colors first. With two equal colors, the first entry wins.
		let exact: HashMap<[u8; 3], (u8, bool)> = cfg.palette.iter().enumerate().rev().map(|(i, p)| (p.0, (i as u8, true))).collect();
		let store = Store::load_png_bands(path, 1, || {
			let mut cache = exact.clone();
			let inexact = &inexact;
			move |rgb: &[u8], out: &mut [u8]| {
				// Masks have long runs of one color: look up each run one time.
				let mut last = ([0u8; 3], (0u8, true));
				let mut n = 0u64;
				for (i, (p, o)) in rgb.chunks_exact(3).zip(out.iter_mut()).enumerate() {
					let key = [p[0], p[1], p[2]];
					if i == 0 || key != last.0 {
						last = (key, *cache.entry(key).or_insert_with(|| (cfg.nearest_entry(key) as u8, false)));
					}
					*o = last.1 .0;
					n += !last.1 .1 as u64;
				}
				if n > 0 {
					inexact.fetch_add(n, std::sync::atomic::Ordering::Relaxed);
				}
			}
		})?;
		if let Some(s) = store {
			return Ok((Mask::new(s, cfg.palette.iter().map(|p| p.0).collect()), inexact.into_inner()));
		}
		let (mut m, inexact) = Mask::import_rows(Rows::open(path)?, cfg)?;
		m.s.plain_png = true;
		Ok((m, inexact))
	}
	/// As `import`, from rows (for example a source image in memory, see mask_src.rs).
	pub fn import_rows(mut rows: Rows, cfg: &LayersCfg) -> Result<(Mask, u64), String> {
		if cfg.palette.len() > OUTSIDE as usize {
			return Err(format!("layers.cfg has {} palette colors. The mask painter supports {} at most.", cfg.palette.len(), OUTSIDE));
		}
		let (w, h) = (rows.width, rows.height);
		// Exact colors first. With two equal colors, the first entry wins.
		let mut cache: HashMap<[u8; 3], (u8, bool)> = cfg.palette.iter().enumerate().rev().map(|(i, p)| (p.0, (i as u8, true))).collect();
		let mut b = Builder::new(w, h, 1);
		let mut ids = vec![0u8; w as usize];
		let mut inexact = 0u64;
		for y in 0..h {
			rows.fill_to(y)?;
			let mut last = ([0u8; 3], (0u8, false));
			let mut first = true;
			for (p, o) in rows.row(y).chunks_exact(3).zip(ids.iter_mut()) {
				let key = [p[0], p[1], p[2]];
				if first || key != last.0 {
					last = (key, *cache.entry(key).or_insert_with(|| (cfg.nearest_entry(key) as u8, false)));
					first = false;
				}
				*o = last.1 .0;
				inexact += !last.1 .1 as u64;
			}
			rows.drop_before(y + 1);
			b.row(y, &ids);
		}
		Ok((Mask::new(b.finish(), cfg.palette.iter().map(|p| p.0).collect()), inexact))
	}
	/// The mask scaled to another size: each pixel takes the pixel at its center (nearest neighbor), so the palette indices stay exact.
	/// The new mask has no undo steps. Erase gives back the imported mask, scaled the same way.
	pub fn resized(&self, w: u32, h: u32) -> Mask {
		// The tile column and the pixel in the tile row for each new column.
		let xs: Vec<(usize, usize)> = (0..w).map(|x| nearest(x, w, self.width)).map(|x| ((x / TILE) as usize, (x % TILE) as usize)).collect();
		let s = self.s.scaled(w, h, |tiles, y, out| {
			let y = nearest(y, h, self.height);
			let (first, r) = ((y / TILE * self.s.cols) as usize, ((y % TILE) * TILE) as usize);
			for (o, &(t, x)) in out.iter_mut().zip(&xs) {
				*o = tiles[first + t][r + x];
			}
		});
		Mask::new(s, self.colors.clone())
	}
	/// Give the mask the palette of a changed layers.cfg. `map`: the new index of each old index (None: the color is not in the new
	/// palette, and no pixel can have it). The undo steps stay when each index stays, else they go.
	/// shortcut: a pixel of the imported mask (for erase) with a color that is not in the new palette gets the first color.
	pub fn set_palette(&mut self, map: &[Option<u8>], colors: Vec<[u8; 3]>) -> Result<(), String> {
		if map.len() != self.colors.len() || colors.is_empty() || colors.len() > OUTSIDE as usize || map.iter().flatten().any(|&v| v as usize >= colors.len()) {
			return Err("the new palette does not agree with the palette of the mask".into());
		}
		if let Some(i) = self.counts().iter().zip(map).position(|(&n, m)| n > 0 && m.is_none()) {
			return Err(format!("the mask has pixels with the color {:?}, but the new layers.cfg does not have it", self.colors[i]));
		}
		if map.iter().enumerate().any(|(i, m)| *m != Some(i as u8)) {
			let cols = self.s.cols;
			self.s = self.s.scaled(self.width, self.height, |tiles, y, out| {
				for (x, o) in out.iter_mut().enumerate() {
					let t = &tiles[(y / TILE * cols) as usize + x / TILE as usize];
					*o = map[t[((y % TILE) * TILE) as usize + x % TILE as usize] as usize].unwrap_or(0);
				}
			});
		}
		self.colors = colors;
		Ok(())
	}
	pub fn get(&self, x: u32, y: u32) -> u8 {
		let (t, o) = self.s.index(x, y);
		self.s.tiles[t][o]
	}
	/// Call `f` with the palette index of each run of equal pixels in the rectangle, row by row in each store tile.
	pub(crate) fn each_run(&self, x0: u32, y0: u32, x1: u32, y1: u32, mut f: impl FnMut(u8)) {
		for y in y0..y1 {
			let mut x = x0;
			while x < x1 {
				let (t, o) = self.s.index(x, y);
				let n = (TILE - x % TILE).min(x1 - x);
				let row = &self.s.tiles[t][o..o + n as usize];
				let mut last = None;
				for &v in row {
					if last != Some(v) {
						f(v);
						last = Some(v);
					}
				}
				x += n;
			}
		}
	}
	/// Call `f(x, y, current, imported)` for each pixel in the rectangle. `Some(v)` sets the pixel.
	fn apply(&mut self, r: [i64; 4], mut f: impl FnMut(u32, u32, u8, u8) -> Option<u8>) -> Option<Rect> {
		self.s.apply(r, |x, y, cur, orig, out| match f(x, y, cur[0], orig[0]) {
			Some(v) => {
				out[0] = v;
				true
			}
			None => false,
		})
	}
	/// `apply` on all CPU cores for a large area (see Store::apply_par).
	fn apply_par(&mut self, r: [i64; 4], f: impl Fn(u32, u32, u8, u8) -> Option<u8> + Sync) -> Option<Rect> {
		self.s.apply_par(r, |x, y, cur, orig, out| match f(x, y, cur[0], orig[0]) {
			Some(v) => {
				out[0] = v;
				true
			}
			None => false,
		})
	}
	/// Paint one dab. In the hard part of the radius, opacity 1 sets each pixel. Elsewhere a pixel changes when its random value
	/// is less than the brush strength. So each pixel keeps an exact palette color (a dithered edge).
	pub fn dab(&mut self, cx: f64, cy: f64, b: &Brush, seed: u32) -> Option<Rect> {
		self.line([cx, cy], [cx, cy], b, seed, ALL)
	}
	/// Paint the brush along a line in one pass: the strength of a pixel comes from its distance to the line (the same as the dabs
	/// along it, without the gaps between them). A pixel changes when its random value is less than the strength, so all lines of a
	/// stroke (with the same seed) together never set a pixel two times. A large brush uses all CPU cores.
	pub fn line(&mut self, a: [f64; 2], z: [f64; 2], b: &Brush, seed: u32, allow: Allow) -> Option<Rect> {
		let r = b.radius.max(0.5);
		let rect = line_box(a, z, b);
		let (hard, opacity, paint) = (b.hardness.clamp(0.0, 1.0), b.opacity.clamp(0.0, 1.0), b.paint);
		self.apply_par(rect, |x, y, _, orig| {
			let d = seg_dist([x as f64 + 0.5, y as f64 + 0.5], a, z).0 / r;
			if d > 1.0 {
				return None;
			}
			let p = opacity * falloff(d, hard);
			if p < 1.0 && rnd(x, y, seed) >= p || !allow(x, y) {
				return None;
			}
			Some(match paint {
				Paint::Color(c) => c,
				Paint::Erase => orig,
			})
		})
	}
	/// Close the open step (one brush stroke) and put it in the undo list.
	pub fn end_step(&mut self) {
		self.s.end_step();
	}
	/// Flood fill (4 neighbours) from one pixel: all connected pixels with the same value. This is one undo step.
	pub fn fill(&mut self, x: u32, y: u32, paint: Paint, allow: Allow) -> Option<Rect> {
		self.end_step();
		if x >= self.width || y >= self.height {
			return None;
		}
		let target = self.get(x, y);
		let (tt, to) = self.s.index(x, y);
		let value = |m: &Mask, t: usize, o: usize| match paint {
			Paint::Color(c) => c,
			Paint::Erase => m.s.orig[t][o],
		};
		if value(self, tt, to) == target && paint != Paint::Erase {
			return None;
		}
		// Done pixels: one bit for each pixel. Erase can write the target value again, so the pixel value does not show what is done.
		let mut done = vec![0u64; (self.width as usize * self.height as usize).div_ceil(64)];
		let w = self.width as usize;
		let mut stack = vec![(x, y)];
		let mut rect = [x, y, x + 1, y + 1];
		while let Some((sx, sy)) = stack.pop() {
			let bit = |x: u32| sy as usize * w + x as usize;
			let open = |m: &Mask, done: &[u64], x: u32| done[bit(x) / 64] & (1 << (bit(x) % 64)) == 0 && m.get(x, sy) == target;
			if !open(self, &done, sx) {
				continue;
			}
			let (mut l, mut r) = (sx, sx);
			while l > 0 && open(self, &done, l - 1) {
				l -= 1;
			}
			while r + 1 < self.width && open(self, &done, r + 1) {
				r += 1;
			}
			for x in l..=r {
				done[bit(x) / 64] |= 1 << (bit(x) % 64);
				let (t, o) = self.s.index(x, sy);
				let v = value(self, t, o);
				if v != self.s.tiles[t][o] && allow(x, sy) {
					self.s.tile_mut(t)[o] = v;
				}
			}
			rect = union(Some(rect), [l, sy, r + 1, sy + 1]);
			for ny in [sy.wrapping_sub(1), sy + 1] {
				if ny >= self.height {
					continue;
				}
				let mut x = l;
				while x <= r {
					if self.get(x, ny) == target {
						stack.push((x, ny));
						while x <= r && self.get(x, ny) == target {
							x += 1;
						}
					}
					x += 1;
				}
			}
		}
		self.s.mark(rect);
		let changed = self.s.has_changes();
		self.end_step();
		changed.then_some(rect)
	}
	/// The outer outline of the region of one color at (x, y): the pixels of the same color that touch it at a side (4 neighbours).
	/// The points are pixel corners (x right, y down), clockwise on the image, without the holes of the region. Empty outside the image.
	/// The Shapes tab makes a line from it (for example a fence around a field).
	pub fn outline(&self, x: u32, y: u32) -> Vec<[f64; 2]> {
		if x >= self.width || y >= self.height {
			return Vec::new();
		}
		let target = self.get(x, y);
		let (w, h) = (self.width as usize, self.height as usize);
		let mut inside = vec![0u64; (w * h).div_ceil(64)];
		let bit = |x: usize, y: usize| y * w + x;
		let is = |b: &[u64], x: i64, y: i64| x >= 0 && y >= 0 && (x as usize) < w && (y as usize) < h && b[bit(x as usize, y as usize) / 64] & (1 << (bit(x as usize, y as usize) % 64)) != 0;
		// Scanline flood fill, as `fill`. `top` is the first pixel of the highest row (its top side is on the outline).
		let mut top = (x, y);
		let mut stack = vec![(x, y)];
		while let Some((sx, sy)) = stack.pop() {
			if is(&inside, sx as i64, sy as i64) || self.get(sx, sy) != target {
				continue;
			}
			let (mut l, mut r) = (sx, sx);
			while l > 0 && !is(&inside, l as i64 - 1, sy as i64) && self.get(l - 1, sy) == target {
				l -= 1;
			}
			while r + 1 < self.width && !is(&inside, r as i64 + 1, sy as i64) && self.get(r + 1, sy) == target {
				r += 1;
			}
			for px in l..=r {
				let b = bit(px as usize, sy as usize);
				inside[b / 64] |= 1 << (b % 64);
			}
			if (sy, l) < (top.1, top.0) {
				top = (l, sy);
			}
			for ny in [sy.wrapping_sub(1), sy + 1] {
				if ny >= self.height {
					continue;
				}
				for px in l..=r {
					if !is(&inside, px as i64, ny as i64) && self.get(px, ny) == target {
						stack.push((px, ny));
					}
				}
			}
		}
		// Walk along the pixel sides with the region on the right. Directions: right, down, left, up (clockwise on the image).
		// For each direction: the step, and the pixels at the right and at the left of the next side.
		const STEP: [[i64; 2]; 4] = [[1, 0], [0, 1], [-1, 0], [0, -1]];
		const RIGHT: [[i64; 2]; 4] = [[0, 0], [-1, 0], [-1, -1], [0, -1]];
		const LEFT: [[i64; 2]; 4] = [[0, -1], [0, 0], [-1, 0], [-1, -1]];
		let start = [top.0 as i64, top.1 as i64];
		let (mut v, mut d) = (start, 0usize);
		let mut out = vec![[v[0] as f64, v[1] as f64]];
		// Each side is used at most once, so 4 x the pixel count is a safe limit.
		for _ in 0..(4 * w * h + 8) {
			let r = is(&inside, v[0] + RIGHT[d][0], v[1] + RIGHT[d][1]);
			let l = is(&inside, v[0] + LEFT[d][0], v[1] + LEFT[d][1]);
			if r && !l {
				v = [v[0] + STEP[d][0], v[1] + STEP[d][1]];
				// The start corner touches only one pixel of the region, so the walk comes to it one time: at the end.
				if v == start {
					break;
				}
				out.push([v[0] as f64, v[1] as f64]);
			} else if r {
				d = (d + 3) % 4;
			} else {
				d = (d + 1) % 4;
			}
		}
		// Keep only the corners.
		let n = out.len();
		let corners: Vec<[f64; 2]> = (0..n)
			.filter(|&i| {
				let (a, b, c) = (out[(i + n - 1) % n], out[i], out[(i + 1) % n]);
				(b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]) != 0.0
			})
			.map(|i| out[i])
			.collect();
		if corners.is_empty() {
			out
		} else {
			corners
		}
	}
	/// Fill a polygon (even-odd rule). A pixel is in the polygon when its centre is. Polygon and lasso use this. This is one undo step.
	pub fn polygon(&mut self, pts: &[[f64; 2]], paint: Paint, allow: Allow) -> Option<Rect> {
		self.rings(std::slice::from_ref(&pts.to_vec()), paint, allow)
	}
	/// Call `f(x, y, new, imported)` for each pixel that the last undo step changed (the new and the imported palette index).
	pub fn last_changes(&self, mut f: impl FnMut(u32, u32, u8, u8)) {
		self.s.last_changes(|x, y, now, _, orig| f(x, y, now[0], orig[0]));
	}
	/// Paint each pixel where `inside(x, y)` is true (for example a height rule), as one undo step. On all CPU cores.
	pub fn paint_where(&mut self, paint: Paint, inside: impl Fn(u32, u32) -> bool + Sync) -> Option<Rect> {
		self.end_step();
		let r = self.apply_par([0, 0, self.width as i64, self.height as i64], |x, y, _, orig| {
			inside(x, y).then_some(if let Paint::Color(c) = paint { c } else { orig })
		});
		self.end_step();
		r
	}
	/// The layers of each game tile (see tiles::tile_layers). The layout can be for an image of another size (the satellite image). `layer`: the layer number of each palette index.
	pub fn tile_layers(&self, l: &Layout, layer: &[u8]) -> Vec<TileLayers> {
		tiles::tile_layers(l, self.width, |x, y| layer[self.get(x, y) as usize])
	}
	/// Give each pixel in the rectangle with a dropped palette index (`drop`) the value of the nearest pixel in the rectangle that is not
	/// dropped (4 neighbours, so the edges of the other layers grow into the area). The open undo step stays open.
	fn replace_nearest(&mut self, r: Rect, drop: &[bool; 256]) -> Option<Rect> {
		let (w, h) = ((r[2] - r[0]) as usize, (r[3] - r[1]) as usize);
		let mut val = vec![0u8; w * h];
		let mut done = vec![false; w * h];
		let mut queue = std::collections::VecDeque::new();
		for y in 0..h {
			for x in 0..w {
				let i = y * w + x;
				val[i] = self.get(r[0] + x as u32, r[1] + y as u32);
				if !drop[val[i] as usize] {
					done[i] = true;
					queue.push_back(i);
				}
			}
		}
		if queue.len() == w * h || queue.is_empty() {
			return None;
		}
		while let Some(i) = queue.pop_front() {
			let (x, y) = (i % w, i / w);
			for (ok, j) in [(x > 0, i.wrapping_sub(1)), (x + 1 < w, i + 1), (y > 0, i.wrapping_sub(w)), (y + 1 < h, i + w)] {
				if ok && !done[j] {
					done[j] = true;
					val[j] = val[i];
					queue.push_back(j);
				}
			}
		}
		let rect = [r[0] as i64, r[1] as i64, r[2] as i64, r[3] as i64];
		self.apply(rect, |x, y, cur, _| drop[cur as usize].then(|| val[(y - r[1]) as usize * w + (x - r[0]) as usize]))
	}
	/// Fix the tiles with more than `max` layers, as one undo step. `layer`: the layer number of each palette index.
	/// `only`: one tile (tx, ty) and the layers to replace in it. None: in each tile with too many layers, replace the layers with the
	/// fewest pixels. Each replaced pixel gets the layer of the nearest pixel that is not replaced. A change in the overlap of two tiles
	/// can add a layer to the next tile, so the automatic fix checks again, at most 8 rounds.
	/// Returns the changed area and the tiles that still have too many layers.
	pub fn fix_tiles(&mut self, l: &Layout, layer: &[u8], max: usize, only: Option<(u32, u32, &[u8])>) -> (Option<Rect>, Vec<TileLayers>) {
		self.end_step();
		let mut changed: Option<Rect> = None;
		let drop_of = |layers: &[u8]| {
			let mut d = [false; 256];
			for (i, &v) in layer.iter().enumerate() {
				d[i] = layers.contains(&v);
			}
			d
		};
		if let Some((tx, ty, layers)) = only {
			if let Some(t) = self.tile_layers(l, layer).into_iter().find(|t| (t.tx, t.ty) == (tx, ty)) {
				if let Some(r) = self.replace_nearest(t.rect, &drop_of(layers)) {
					changed = Some(union(changed, r));
				}
			}
		} else {
			for _ in 0..8 {
				let bad: Vec<TileLayers> = self.tile_layers(l, layer).into_iter().filter(|t| t.layers.len() > max).collect();
				let mut any = false;
				for t in &bad {
					let rare: Vec<u8> = t.layers[max..].iter().map(|v| v.0).collect();
					if let Some(r) = self.replace_nearest(t.rect, &drop_of(&rare)) {
						changed = Some(union(changed, r));
						any = true;
					}
				}
				if !any {
					break;
				}
			}
		}
		self.end_step();
		let left = self.tile_layers(l, layer).into_iter().filter(|t| t.layers.len() > max).collect();
		(changed, left)
	}
	/// Paint the inside of each polygon (pixel coordinates), as one undo step.
	pub fn polygons(&mut self, rings: &[Vec<[f64; 2]>], paint: Paint) -> Option<Rect> {
		self.rings(rings, paint, ALL)
	}
	fn rings(&mut self, rings: &[Vec<[f64; 2]>], paint: Paint, allow: Allow) -> Option<Rect> {
		self.end_step();
		let r = rings.iter().filter_map(|pts| self.polygon_step(pts, paint, allow)).fold(None, |a, b| Some(union(a, b)));
		self.end_step();
		r
	}
	fn polygon_step(&mut self, pts: &[[f64; 2]], paint: Paint, allow: Allow) -> Option<Rect> {
		if pts.len() < 3 {
			return None;
		}
		let (lo, hi) = pts.iter().fold((f64::MAX, f64::MIN), |(lo, hi), p| (lo.min(p[1]), hi.max(p[1])));
		let mut dirty = None;
		let mut xs = Vec::new();
		for y in (lo.floor().max(0.0) as u32)..(hi.ceil().min(self.height as f64) as u32) {
			let c = y as f64 + 0.5;
			xs.clear();
			for (i, a) in pts.iter().enumerate() {
				let b = pts[(i + 1) % pts.len()];
				if (a[1] <= c) != (b[1] <= c) {
					xs.push(a[0] + (c - a[1]) / (b[1] - a[1]) * (b[0] - a[0]));
				}
			}
			xs.sort_by(f64::total_cmp);
			for s in xs.chunks_exact(2) {
				let span = [(s[0] - 0.5).ceil() as i64, y as i64, (s[1] - 0.5).ceil() as i64, y as i64 + 1];
				if let Some(d) = self.apply(span, |x, y, _, orig| allow(x, y).then_some(if let Paint::Color(c) = paint { c } else { orig })) {
					dirty = Some(union(dirty, d));
				}
			}
		}
		dirty
	}
	/// Paint a band along a line (pixel coordinates): full inside `half` pixels of the line, dithered across `feather` pixels after it.
	/// This is one undo step.
	/// The tiles go to all CPU cores; each tile uses the segments near it, and a pixel uses its distance to the nearest segment.
	pub fn band(&mut self, pts: &[[f64; 2]], half: f64, feather: f64, paint: Paint, seed: u32) -> Option<Rect> {
		self.end_step();
		let reach = half + feather.max(0.0);
		let one = [pts.first().copied().unwrap_or([0.0, 0.0]); 2];
		let segs: Vec<[[f64; 2]; 2]> = if pts.len() == 1 { vec![one] } else { pts.windows(2).map(|w| [w[0], w[1]]).collect() };
		let boxes: Vec<[i64; 4]> = segs
			.iter()
			.map(|[a, z]| [(a[0].min(z[0]) - reach).floor() as i64, (a[1].min(z[1]) - reach).floor() as i64, (a[0].max(z[0]) + reach).ceil() as i64 + 1, (a[1].max(z[1]) + reach).ceil() as i64 + 1])
			.collect();
		// The segments of each tile.
		let (cols, w, h) = (self.s.cols, self.width as i64, self.height as i64);
		let mut near: std::collections::BTreeMap<usize, Vec<usize>> = std::collections::BTreeMap::new();
		for (i, b) in boxes.iter().enumerate() {
			let b = [b[0].max(0), b[1].max(0), b[2].min(w), b[3].min(h)];
			if b[0] >= b[2] || b[1] >= b[3] {
				continue;
			}
			for ty in b[1] as u32 / TILE..=(b[3] - 1) as u32 / TILE {
				for tx in b[0] as u32 / TILE..=(b[2] - 1) as u32 / TILE {
					near.entry((ty * cols + tx) as usize).or_default().push(i);
				}
			}
		}
		let tiles: Vec<usize> = near.keys().copied().collect();
		let clip = boxes.iter().fold(None, |d: Option<[i64; 4]>, b| Some(d.map_or(*b, |d| [d[0].min(b[0]), d[1].min(b[1]), d[2].max(b[2]), d[3].max(b[3])])));
		let Some(clip) = clip.and_then(|c| self.s.clip(c)) else {
			self.end_step();
			return None;
		};
		let r = self.s.par_tiles(&tiles, clip, |t, orig, out| {
			let (tx, ty) = ((t as u32 % cols) * TILE, (t as u32 / cols) * TILE);
			let list = &near[&t];
			// Only the part of the tile in the boxes of its segments.
			let b = list.iter().fold([i64::MAX, i64::MAX, i64::MIN, i64::MIN], |d, &i| [d[0].min(boxes[i][0]), d[1].min(boxes[i][1]), d[2].max(boxes[i][2]), d[3].max(boxes[i][3])]);
			let (x0, y0) = ((b[0].max(tx as i64)) as u32, (b[1].max(ty as i64)) as u32);
			let (x1, y1) = ((b[2].min((tx + TILE).min(self.width) as i64)) as u32, (b[3].min((ty + TILE).min(self.height) as i64)) as u32);
			let mut changed = false;
			for y in y0..y1 {
				for x in x0..x1 {
					let p = [x as f64 + 0.5, y as f64 + 0.5];
					let d = list.iter().filter(|&&i| (x as i64) >= boxes[i][0] && (x as i64) < boxes[i][2] && (y as i64) >= boxes[i][1] && (y as i64) < boxes[i][3]).map(|&i| seg_dist(p, segs[i][0], segs[i][1]).0).fold(f64::MAX, f64::min);
					if d > reach || (d > half && rnd(x, y, seed) >= 1.0 - (d - half) / feather) {
						continue;
					}
					let o = ((y - ty) * TILE + x - tx) as usize;
					let v = match paint {
						Paint::Color(c) => c,
						Paint::Erase => orig[o],
					};
					if out[o] != v {
						out[o] = v;
						changed = true;
					}
				}
			}
			changed
		}, &mut |_| true);
		self.end_step();
		r.ok().flatten()
	}
	/// A mask with value 1 inside the polygons (pixel coordinates, even-odd rule, pixel centres) and 0 outside.
	/// The fill uses it for a polygon area. Tiles outside the polygons share memory, so a large map costs little.
	pub fn polygon_mask(width: u32, height: u32, rings: &[Vec<[f64; 2]>]) -> Mask {
		let mut b = Builder::new(width, height, 1);
		let mut row = vec![0u8; width as usize];
		let mut xs = Vec::new();
		for y in 0..height {
			row.fill(0);
			let c = y as f64 + 0.5;
			xs.clear();
			for r in rings {
				for (i, a) in r.iter().enumerate() {
					let z = r[(i + 1) % r.len()];
					if (a[1] <= c) != (z[1] <= c) {
						xs.push(a[0] + (c - a[1]) / (z[1] - a[1]) * (z[0] - a[0]));
					}
				}
			}
			xs.sort_by(f64::total_cmp);
			for s in xs.chunks_exact(2) {
				let (x0, x1) = (((s[0] - 0.5).ceil().max(0.0) as usize).min(width as usize), ((s[1] - 0.5).ceil().max(0.0) as usize).min(width as usize));
				row[x0..x1.max(x0)].fill(1);
			}
			b.row(y, &row);
		}
		Mask::new(b.finish(), vec![[0, 0, 0], [255, 255, 255]])
	}
	/// Undo the last step. Returns the changed area.
	pub fn undo(&mut self) -> Option<Rect> {
		self.s.undo()
	}
	pub fn redo(&mut self) -> Option<Rect> {
		self.s.redo()
	}
	pub fn can_undo(&self) -> bool {
		self.s.can_undo()
	}
	pub fn can_redo(&self) -> bool {
		self.s.can_redo()
	}
	/// Palette indices for the view. Level 0 is full size. Level n uses every 2^n-th pixel.
	/// (x, y) is the first pixel in level pixels. Pixels outside the image are `OUTSIDE`.
	pub fn region(&self, level: u32, x: u32, y: u32, w: u32, h: u32) -> Vec<u8> {
		let mut out = vec![OUTSIDE; w as usize * h as usize];
		for j in 0..h {
			let sy = (y + j) << level;
			if sy >= self.height {
				break;
			}
			for i in 0..w {
				let sx = (x + i) << level;
				if sx >= self.width {
					break;
				}
				out[(j * w + i) as usize] = self.get(sx, sy);
			}
		}
		out
	}
	/// Change each palette index to `map[index]` (a layer remap), as one undo step. The paint changes stay. The imported mask (for
	/// erase) stays the same.
	pub fn remap(&mut self, map: &[u8]) -> Result<Option<Rect>, String> {
		if map.len() != self.colors.len() || map.iter().any(|&v| v as usize >= self.colors.len()) {
			return Err("the layer remap does not agree with the palette of the mask".into());
		}
		self.end_step();
		let r = self.apply_par([0, 0, self.width as i64, self.height as i64], |_, _, cur, _| map.get(cur as usize).copied().filter(|&v| v != cur));
		self.end_step();
		Ok(r)
	}
	/// The number of pixels of each palette index.
	pub fn counts(&self) -> Vec<u64> {
		let mut n = vec![0u64; 256];
		for (t, tile) in self.s.tiles.iter().enumerate() {
			let (tx, ty) = ((t as u32 % self.s.cols) * TILE, (t as u32 / self.s.cols) * TILE);
			let w = (self.width - tx).min(TILE) as usize;
			for row in tile.chunks(TILE as usize).take((self.height - ty).min(TILE) as usize) {
				for &v in &row[..w] {
					n[v as usize] += 1;
				}
			}
		}
		n.truncate(self.colors.len());
		n
	}
	/// The imported mask (without the paint changes) as a source mask image, for the color check and a new build of the mask.
	/// A project keeps only the mask, so its source image is made from the mask when a tool needs it.
	pub fn source(&self) -> crate::mask_src::Source {
		let (w, h) = (self.width as usize, self.height);
		let mut rgb = Vec::with_capacity(w * h as usize * 3);
		for y in 0..h {
			let r = ((y % TILE) * TILE) as usize;
			for tx in 0..self.s.cols as usize {
				let t = &self.s.orig[(y / TILE * self.s.cols) as usize + tx];
				let n = (w - tx * TILE as usize).min(TILE as usize);
				rgb.extend(t[r..r + n].iter().flat_map(|&i| self.colors[i as usize]));
			}
		}
		crate::mask_src::Source::from_rgb(self.width, self.height, rgb)
	}
	/// Write the mask as one RGB PNG with the palette colors.
	pub fn export_png(&self, path: &Path) -> Result<(), String> {
		self.s.export_png(path, |p| self.colors[p[0] as usize])
	}
}

/// Distance from a point to a segment, and the part (0 to 1) of the segment at the nearest point.
pub(crate) fn seg_dist(p: [f64; 2], a: [f64; 2], z: [f64; 2]) -> (f64, f64) {
	let (dx, dy) = (z[0] - a[0], z[1] - a[1]);
	let len2 = dx * dx + dy * dy;
	let t = if len2 > 0.0 { (((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2).clamp(0.0, 1.0) } else { 0.0 };
	(((p[0] - a[0] - t * dx).powi(2) + (p[1] - a[1] - t * dy).powi(2)).sqrt(), t)
}

/// Call `dab` along a line, a quarter of the radius apart. Returns the union of the changed areas.
pub(crate) fn line(a: [f64; 2], z: [f64; 2], radius: f64, mut dab: impl FnMut(f64, f64) -> Option<Rect>) -> Option<Rect> {
	let len = ((z[0] - a[0]).powi(2) + (z[1] - a[1]).powi(2)).sqrt();
	let n = (len / (radius * 0.25).max(0.5)).ceil().max(1.0) as u32;
	let mut dirty = None;
	for i in 0..=n {
		let t = i as f64 / n as f64;
		if let Some(d) = dab(a[0] + (z[0] - a[0]) * t, a[1] + (z[1] - a[1]) * t) {
			dirty = Some(union(dirty, d));
		}
	}
	dirty
}

#[cfg(test)]
mod tests {
	use super::*;
	use std::sync::Arc;
	const COLORS: [[u8; 3]; 3] = [[0, 255, 0], [0, 0, 255], [255, 0, 0]];
	#[test]
	fn fix_tiles_replaces_the_rarest_layers_with_the_nearest_layer() {
		// 8 x 8 px, one tile. Layer of palette index i is i. Left half 0, right half 1, one pixel of 2 at (1, 1): 3 layers.
		let colors = vec![[0, 0, 0], [1, 1, 1], [2, 2, 2]];
		let mut m = Mask::from_fn(8, 8, colors, |x, y| if (x, y) == (1, 1) { 2 } else { (x >= 4) as u8 });
		let l = Layout::new(8, 8, 0, 1.0).unwrap();
		let layer = [0u8, 1, 2];
		assert_eq!(m.tile_layers(&l, &layer)[0].layers, vec![(1, 32), (0, 31), (2, 1)]);
		let (r, left) = m.fix_tiles(&l, &layer, 2, None);
		assert!(left.is_empty() && r.is_some());
		assert_eq!(m.get(1, 1), 0);
		assert_eq!(m.tile_layers(&l, &layer)[0].layers, vec![(0, 32), (1, 32)]);
		// One undo step gives the pixel back.
		m.undo();
		assert_eq!(m.get(1, 1), 2);
		// One tile and chosen layers: replace layer 1 (the right half) with the nearest other layer.
		let (_, left) = m.fix_tiles(&l, &layer, 6, Some((0, 0, &[1])));
		assert!(left.is_empty());
		assert_eq!(m.get(7, 7), 0);
		assert_eq!(m.get(1, 1), 2);
	}
	#[test]
	fn project_png_loads_in_bands() {
		use crate::layers_cfg::Layer;
		let cfg = LayersCfg {
			layers: (0..3).map(|i| Layer { name: format!("l{i}"), material: String::new() }).collect(),
			palette: COLORS.iter().enumerate().map(|(i, c)| (*c, i as u8)).collect(),
			warnings: Vec::new(),
		};
		let f = |x: u32, y: u32| if y < 512 { 1 } else { ((x / 37 + y / 11) % 3) as u8 };
		let m = Mask::from_fn(1100, 1300, COLORS.to_vec(), f);
		let path = std::env::temp_dir().join(format!("tt_mask_bands_{}.png", std::process::id()));
		m.export_png(&path).unwrap();
		let (r, inexact) = Mask::import(&path, &cfg).unwrap();
		assert_eq!((inexact, r.width, r.height, r.s.plain_png), (0, 1100, 1300, false));
		assert!((0..1300).all(|y| (0..1100).all(|x| r.get(x, y) == f(x, y))));
		// The source image of a mask is the imported mask, without the paint changes.
		let mut r = Mask::import(&path, &cfg).unwrap().0;
		r.fill(0, 600, Paint::Color(2), ALL);
		let src = r.source();
		assert_eq!((src.width, src.height), (1100, 1300));
		let (back, inexact) = Mask::import_rows(src.rows(), &cfg).unwrap();
		assert!(inexact == 0 && (0..1300).all(|y| (0..1100).all(|x| back.get(x, y) == f(x, y))));
		// A color that is not in the palette gets the nearest color and is counted.
		Mask::from_fn(600, 10, vec![[0, 250, 0], [0, 0, 255]], |x, _| (x % 2) as u8).export_png(&path).unwrap();
		let (r, inexact) = Mask::import(&path, &cfg).unwrap();
		assert_eq!((inexact, r.get(0, 0), r.get(1, 0)), (3000, 0, 1));
		std::fs::remove_file(&path).unwrap();
	}
	#[test]
	fn outline_of_a_field() {
		// A 3 x 2 field of color 1 in color 0, with one more pixel at its lower left (an L shape).
		let m = Mask::from_fn(8, 6, COLORS.to_vec(), |x, y| ((2..5).contains(&x) && (1..3).contains(&y) || (x, y) == (2, 3)) as u8);
		assert_eq!(m.outline(3, 2), vec![[2.0, 1.0], [5.0, 1.0], [5.0, 3.0], [3.0, 3.0], [3.0, 4.0], [2.0, 4.0]]);
		// The region of color 0 around it: its outline is the image border.
		assert_eq!(m.outline(0, 0), vec![[0.0, 0.0], [8.0, 0.0], [8.0, 6.0], [0.0, 6.0]]);
		assert!(m.outline(9, 0).is_empty());
	}
	#[test]
	fn resized_keeps_exact_palette_indices() {
		let m = Mask::from_fn(3, 2, COLORS.to_vec(), |x, y| ((x + y) % 3) as u8);
		let big = m.resized(6, 4);
		assert_eq!((big.width, big.height), (6, 4));
		for y in 0..4 {
			for x in 0..6 {
				assert_eq!(big.get(x, y), m.get(x / 2, y / 2));
			}
		}
		let small = big.resized(3, 2);
		assert_eq!(small.region(0, 0, 0, 3, 2), m.region(0, 0, 0, 3, 2));
	}
	#[test]
	fn resized_keeps_the_paint_and_the_imported_mask() {
		let mut m = mask(1100, 600);
		m.polygons(&[vec![[0.0, 0.0], [100.0, 0.0], [100.0, 100.0], [0.0, 100.0]]], Paint::Color(2));
		let mut big = m.resized(2200, 2200);
		assert_eq!((big.get(0, 0), big.get(199, 300), big.get(200, 300), big.get(2199, 2199)), (2, 2, 0, 1));
		assert!(!big.can_undo());
		big.polygons(&[vec![[0.0, 0.0], [10.0, 0.0], [10.0, 10.0], [0.0, 10.0]]], Paint::Erase);
		assert_eq!((big.get(5, 5), big.get(15, 15)), (0, 2));
	}
	#[test]
	fn a_new_palette_keeps_the_layer_of_each_pixel() {
		let mut m = mask(700, 600);
		m.polygons(&[vec![[0.0, 0.0], [10.0, 0.0], [10.0, 10.0], [0.0, 10.0]]], Paint::Color(1));
		// Only the colors change: the undo step stays.
		m.set_palette(&[Some(0), Some(1), Some(2)], vec![[9, 9, 9], [8, 8, 8], [7, 7, 7], [6, 6, 6]]).unwrap();
		assert!(m.can_undo() && m.colors.len() == 4);
		// Color 2 has no pixels, so it can go. Color 1 has pixels.
		assert!(m.set_palette(&[Some(0), None, Some(1), Some(2)], vec![[1, 1, 1]; 3]).is_err());
		m.set_palette(&[Some(2), Some(0), None, Some(1)], vec![[1, 1, 1], [2, 2, 2], [3, 3, 3]]).unwrap();
		assert_eq!((m.get(0, 0), m.get(20, 0), m.get(699, 599), m.can_undo()), (0, 2, 0, false));
		m.polygons(&[vec![[0.0, 0.0], [10.0, 0.0], [10.0, 10.0], [0.0, 10.0]]], Paint::Erase);
		assert_eq!(m.get(5, 5), 2);
	}
	#[test]
	fn tile_layers_and_fix_of_a_mask_with_another_size_than_the_tiles() {
		// The tiles are for an image of 1024 px, the mask has 512 px: the same layers as the scaled mask.
		let colors = vec![[0, 0, 0], [1, 1, 1], [2, 2, 2]];
		let mut m = Mask::from_fn(512, 512, colors, |x, y| if (x, y) == (3, 3) { 2 } else { (x >= 256) as u8 });
		let l = Layout::new(1024, 256, 16, 1.0).unwrap();
		let layer = [0u8, 1, 2];
		let ids = |t: Vec<TileLayers>| t.into_iter().map(|t| t.layers.iter().map(|v| v.0).collect::<Vec<_>>()).collect::<Vec<_>>();
		assert_eq!(ids(m.tile_layers(&l, &layer)), ids(m.resized(1024, 1024).tile_layers(&l, &layer)));
		assert_eq!(m.tile_layers(&l, &layer)[0].rect, [0, 0, 124, 124]);
		let (r, left) = m.fix_tiles(&l, &layer, 1, Some((0, 0, &[2])));
		assert!(r.is_some() && m.get(3, 3) == 0 && left.iter().all(|t| t.tx > 0));
	}
	fn mask(w: u32, h: u32) -> Mask {
		Mask::from_fn(w, h, COLORS.to_vec(), |x, _| (x >= w / 2) as u8)
	}
	fn count(m: &Mask, v: u8) -> usize {
		m.region(0, 0, 0, m.width, m.height).iter().filter(|&&p| p == v).count()
	}
	#[test]
	fn tiles_share_memory_and_copy_on_change() {
		// 1100 x 600 px: 3 x 2 tiles, the edge tiles are partly outside.
		let mut m = mask(1100, 600);
		assert_eq!((m.s.cols, m.s.tiles.len()), (3, 6));
		// Tile 0 is all 0, tile 2 is all 1. Tiles 0 and 3 share one buffer.
		assert!(Arc::ptr_eq(&m.s.tiles[0], &m.s.tiles[3]));
		assert_eq!((m.get(549, 10), m.get(550, 10), m.get(1099, 599)), (0, 1, 1));
		let hard = Brush {
			radius: 3.0,
			hardness: 1.0,
			opacity: 1.0,
			paint: Paint::Color(2),
		};
		let r = m.dab(10.0, 10.0, &hard, 1).unwrap();
		assert_eq!(r, [7, 7, 14, 14]);
		assert!(!Arc::ptr_eq(&m.s.tiles[0], &m.s.tiles[3]));
		assert_eq!((m.get(10, 10), m.get(12, 10), m.get(13, 10), m.get(10, 7)), (2, 2, 0, 2));
		// 3 px radius: 32 pixel centres are in the circle.
		assert_eq!(count(&m, 2), 32);
		// The same dab again changes nothing.
		assert_eq!(m.dab(10.0, 10.0, &hard, 1), None);
		m.end_step();
		assert_eq!(m.undo(), Some([7, 7, 14, 14]));
		assert_eq!(count(&m, 2), 0);
		assert!(Arc::ptr_eq(&m.s.tiles[0], &m.s.tiles[3]));
		m.redo();
		assert_eq!(count(&m, 2), 32);
	}
	#[test]
	fn soft_brush_dithers_with_exact_colors_and_erase_restores_the_import() {
		let mut m = mask(512, 512);
		let soft = Brush {
			radius: 40.0,
			hardness: 0.0,
			opacity: 1.0,
			paint: Paint::Color(2),
		};
		m.line([100.0, 100.0], [140.0, 100.0], &soft, 7, ALL);
		m.end_step();
		let n = count(&m, 2);
		let px = m.region(0, 0, 0, 512, 512);
		assert!(px.iter().all(|&p| p < 3));
		// A full circle has about 5000 pixels. The soft edge paints about a third of the area of one dab, the line adds more.
		assert!(n > 2000 && n < 6000, "{n} pixels");
		// The centre is painted, the edge is partly painted.
		assert_eq!(m.get(120, 100), 2);
		let edge = (0..40).filter(|&i| m.get(100 + i, 132) == 2).count();
		assert!(edge > 0 && edge < 40, "{edge}");
		let erase = Brush {
			radius: 100.0,
			hardness: 1.0,
			opacity: 1.0,
			paint: Paint::Erase,
		};
		m.dab(120.0, 100.0, &erase, 1);
		m.end_step();
		assert_eq!(count(&m, 2), 0);
		assert_eq!(m.region(0, 0, 0, 512, 512), mask(512, 512).region(0, 0, 0, 512, 512));
	}
	#[test]
	fn flood_fill_and_polygon() {
		let mut m = mask(1100, 600);
		// A wall of value 2 at x = 100 splits the left area.
		m.line(
			[100.5, 0.0],
			[100.5, 600.0],
			&Brush {
				radius: 0.5,
				hardness: 1.0,
				opacity: 1.0,
				paint: Paint::Color(2),
			},
			0,
			ALL,
		);
		m.end_step();
		assert_eq!(count(&m, 2), 600);
		assert_eq!(m.fill(10, 10, Paint::Color(1), ALL), Some([0, 0, 100, 600]));
		assert_eq!(m.get(99, 599), 1);
		assert_eq!(m.get(101, 0), 0);
		assert_eq!(count(&m, 1), 100 * 600 + 550 * 600);
		// Fill with the same color does nothing. Erase fills back to the import.
		assert_eq!(m.fill(10, 10, Paint::Color(1), ALL), None);
		assert!(m.fill(10, 10, Paint::Erase, ALL).is_some());
		assert_eq!(m.get(10, 10), 0);
		m.undo();
		assert_eq!(m.get(10, 10), 1);
		// Triangle (0,0), (10,0), (0,10): pixel centres with x + y + 1 < 10.
		let r = m.polygon(&[[0.0, 0.0], [10.0, 0.0], [0.0, 10.0]], Paint::Color(2), ALL).unwrap();
		assert_eq!(r, [0, 0, 9, 9]);
		assert_eq!((m.get(0, 8), m.get(1, 8), m.get(4, 4), m.get(5, 4)), (2, 1, 2, 1));
		assert_eq!(count(&m, 2), 600 + 45);
	}
	#[test]
	fn paint_where_is_one_undo_step() {
		let mut m = mask(200, 100);
		assert!(m.paint_where(Paint::Color(3), |x, _| x < 20).is_some());
		assert_eq!((m.get(19, 50), m.get(20, 50), m.get(150, 50)), (3, 0, 1));
		m.undo();
		assert_eq!(m.get(19, 50), 0);
	}
	#[test]
	fn layer_remap_is_one_undo_step() {
		// More than one tile, with part tiles at the edges. Only the tiles of the left half change.
		let mut m = mask(1100, 600);
		assert_eq!(m.counts(), vec![330_000, 330_000, 0]);
		assert!(m.remap(&[2, 1]).is_err() && m.remap(&[2, 1, 3]).is_err());
		assert_eq!(m.remap(&[2, 1, 2]).unwrap(), Some([0, 0, 1024, 600]));
		assert_eq!(m.counts(), vec![0, 330_000, 330_000]);
		m.undo();
		assert_eq!(m.counts(), vec![330_000, 330_000, 0]);
		assert_eq!(m.remap(&[0, 1, 2]).unwrap(), None);
	}
	#[test]
	fn polygons_are_one_undo_step() {
		let mut m = mask(200, 100);
		let sq = |x: f64| vec![[x, 10.0], [x + 10.0, 10.0], [x + 10.0, 20.0], [x, 20.0]];
		assert_eq!(m.polygons(&[sq(10.0), sq(150.0)], Paint::Color(3)), Some([10, 10, 160, 20]));
		assert_eq!((m.get(15, 15), m.get(155, 15), m.get(80, 15)), (3, 3, 0));
		m.undo();
		// The right half of the test mask is color 1.
		assert_eq!((m.get(15, 15), m.get(155, 15)), (0, 1));
	}
	#[test]
	fn band_and_polygon_mask() {
		let mut m = mask(200, 100);
		// A horizontal band at y = 50, 10 px wide (half 5), no feather.
		let r = m.band(&[[20.0, 50.0], [80.0, 50.0]], 5.0, 0.0, Paint::Color(2), 1).unwrap();
		assert_eq!(r, [15, 45, 86, 56]);
		assert_eq!((m.get(50, 45), m.get(50, 54), m.get(50, 44), m.get(50, 55), m.get(84, 50), m.get(86, 50)), (2, 2, 0, 0, 2, 0));
		m.undo();
		assert_eq!(m.get(50, 50), 0);
		// With a feather, some pixels after the band change and some do not. Each pixel keeps a palette color.
		m.band(&[[20.0, 50.0], [80.0, 50.0]], 5.0, 10.0, Paint::Color(2), 1);
		let edge = (20..80).filter(|&x| m.get(x, 60) == 2).count();
		assert!(edge > 5 && edge < 55, "{edge}");
		assert_eq!(m.get(50, 66), 0);
		let p = Mask::polygon_mask(1100, 600, &[vec![[0.0, 0.0], [10.0, 0.0], [0.0, 10.0]]]);
		assert_eq!((p.get(0, 8), p.get(1, 8), p.get(4, 4), p.get(5, 4), p.get(500, 300)), (1, 0, 1, 0, 0));
		// The tiles outside the polygon share memory.
		assert!(Arc::ptr_eq(&p.s.tiles[1], &p.s.tiles[4]));
	}
	#[test]
	fn undo_list_keeps_the_memory_limit() {
		let mut m = mask(1024, 512);
		m.s.undo_limit = 2 * crate::tilestore::TILE_PX;
		for i in 0..5 {
			m.dab(
				10.0 + i as f64,
				10.0,
				&Brush {
					radius: 2.0,
					hardness: 1.0,
					opacity: 1.0,
					paint: Paint::Color(2),
				},
				0,
			);
			m.end_step();
		}
		assert_eq!(m.s.undo_len(), 2);
	}
	#[test]
	fn region_uses_levels() {
		let m = mask(1100, 600);
		assert_eq!(m.region(1, 274, 0, 3, 1), vec![0, 1, 1]);
		assert_eq!(m.region(2, 274, 0, 2, 1), vec![1, OUTSIDE]);
	}
}
#[cfg(test)]
mod bench {
	use super::*;
	#[test]
	#[ignore]
	fn stroke_speed() {
		let mut m = Mask::from_fn(16384, 16384, vec![[0; 3], [255; 3]], |x, _| (x % 7 == 0) as u8);
		for (radius, hardness) in [(30.0, 1.0), (30.0, 0.5), (400.0, 1.0), (400.0, 0.5)] {
			let b = Brush { radius, hardness, opacity: 1.0, paint: Paint::Color(1) };
			let t = std::time::Instant::now();
			for i in 0..50 {
				let x = 5000.0 + i as f64 * 20.0;
				m.line([x, 5000.0], [x + 20.0, 5000.0], &b, 7, ALL);
			}
			m.end_step();
			eprintln!("radius {radius} hardness {hardness}: {:.2} ms for each 20 px segment", t.elapsed().as_secs_f64() * 1000.0 / 50.0);
		}
		let t = std::time::Instant::now();
		m.paint_where(Paint::Color(1), |x, y| (x ^ y) % 5 == 0);
		eprintln!("paint where (whole map): {:.2} s", t.elapsed().as_secs_f64());
		let pts: Vec<[f64; 2]> = (0..200).map(|i| [1000.0 + i as f64 * 70.0, 8000.0 + ((i as f64) * 0.3).sin() * 500.0]).collect();
		let t = std::time::Instant::now();
		m.band(&pts, 12.0, 6.0, Paint::Color(1), 3);
		eprintln!("band of 14 km, 24 px: {:.2} ms", t.elapsed().as_secs_f64() * 1000.0);
	}
}
