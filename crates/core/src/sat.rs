//! Satellite image of the satellite painter: RGB pixels in a tile store (see tilestore.rs).
//! Brushes: color, clone, smooth, and texture. A soft brush blends the colors. For color, clone, and texture, the strength of a pixel in
//! one stroke is the largest strength of the dabs on it (not the sum), so a stroke never goes above its opacity.
//! The view uses a mip pyramid: level n is the mean of 2^n x 2^n pixels. The tool calculates a level tile only when the view needs it,
//! and again only after a change in its area.
use crate::mask::{falloff, line, seg_dist};
use crate::paa;
use crate::tiles::Rows;
use crate::tilestore::{union, Builder, Store, Tile, TILE_PX};
pub use crate::tilestore::{Rect, TILE};
use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Tool {
	Color([u8; 3]),
	/// Copy from the pixel at this offset (source minus destination, in pixels).
	Clone([f64; 2]),
	/// Blend to the mean of the 5 x 5 pixels around each pixel. This adds up with each dab.
	Smooth,
	/// Paint the loaded texture (see `set_texture`).
	Texture,
}

#[derive(Debug, Clone, Copy)]
pub struct Brush {
	/// Radius in pixels.
	pub radius: f64,
	/// 0 to 1. The part of the radius with full opacity.
	pub hardness: f64,
	/// 0 to 1.
	pub opacity: f64,
	pub tool: Tool,
}

/// RGB image of a texture brush, resized to the repeat size.
#[derive(Clone)]
pub struct Texture {
	pub width: usize,
	pub height: usize,
	pub rgb: Vec<u8>,
}

impl Texture {
	/// Read a PNG, a 24-bit BMP, or a PAA (DXT1 or DXT5, the largest mipmap).
	pub fn load(path: &Path) -> Result<Texture, String> {
		let err = |e: &dyn std::fmt::Display| format!("{}: {e}", path.display());
		if path.extension().is_some_and(|e| e.eq_ignore_ascii_case("paa")) {
			let p = paa::read(&std::fs::read(path).map_err(|e| err(&e))?).map_err(|e| err(&e))?;
			let m = p.mips.first().ok_or_else(|| err(&"the PAA has no mipmap"))?;
			let (w, h) = (m.width as usize, m.height as usize);
			return Ok(Texture {
				width: w,
				height: h,
				rgb: decode_dxt(p.format, w, h, &m.data).map_err(|e| err(&e))?,
			});
		}
		let mut rows = Rows::open(path)?;
		let (w, h) = (rows.width as usize, rows.height as usize);
		let mut rgb = Vec::with_capacity(w * h * 3);
		for y in 0..h as u32 {
			rows.fill_to(y)?;
			rgb.extend_from_slice(rows.row(y));
			rows.drop_before(y + 1);
		}
		Ok(Texture { width: w, height: h, rgb })
	}
	/// Resize to size x size pixels: the mean of the source pixels in each target pixel (the nearest pixel when the target is larger).
	pub fn resized(&self, size: usize) -> Texture {
		let size = size.max(1);
		let mut rgb = vec![0u8; size * size * 3];
		for j in 0..size {
			let (y0, y1) = (j * self.height / size, ((j + 1) * self.height / size).max(j * self.height / size + 1));
			for i in 0..size {
				let (x0, x1) = (i * self.width / size, ((i + 1) * self.width / size).max(i * self.width / size + 1));
				let mut sum = [0u64; 3];
				for y in y0..y1 {
					for x in x0..x1 {
						for c in 0..3 {
							sum[c] += self.rgb[(y * self.width + x) * 3 + c] as u64;
						}
					}
				}
				let n = ((y1 - y0) * (x1 - x0)) as u64;
				for c in 0..3 {
					rgb[(j * size + i) * 3 + c] = ((sum[c] + n / 2) / n) as u8;
				}
			}
		}
		Texture { width: size, height: size, rgb }
	}
}

/// A ground texture that covers a large area without a visible repeat. The area has a grid of triangles; each corner has the texture with
/// an offset of its own, and a pixel mixes the textures of its three corners (as in Heitz and Neyret, "High-Performance By-Example Noise
/// using a Histogram-Preserving Blending Operator", but only the variance stays the same here, not the histogram).
/// The color of a pixel comes only from its position, so parts that are painted at different times fit.
pub struct Ground<'a> {
	t: &'a Texture,
	mean: [f32; 3],
	/// Triangle sides for each pixel. One repeat of the texture has about 3.5.
	scale: f64,
	repeat: f64,
}

impl<'a> Ground<'a> {
	/// `repeat`: the size of the texture in image pixels.
	pub fn new(t: &'a Texture, repeat: f64) -> Ground<'a> {
		let sum = t.rgb.chunks_exact(3).fold([0u64; 3], |s, p| [0, 1, 2].map(|c| s[c] + p[c] as u64));
		Ground::with_mean(t, repeat, sum.map(|v| (v as f64 / (t.rgb.len() / 3).max(1) as f64) as f32))
	}
	/// The same with the mean color of the texture (0 to 255) that is known.
	pub fn with_mean(t: &'a Texture, repeat: f64, mean: [f32; 3]) -> Ground<'a> {
		let repeat = repeat.max(1.0);
		Ground { t, mean, scale: 3.464 / repeat, repeat }
	}
	pub fn mean(&self) -> [f32; 3] {
		self.mean
	}
	/// The color (0 to 255) at an image pixel.
	#[inline]
	pub fn at(&self, x: u32, y: u32) -> [f32; 3] {
		let t = self.t;
		let (px, py) = (x as f64, y as f64);
		// Skew the triangles to squares: the corner of the square, and the position in it.
		let (sx, sy) = (px * self.scale - py * self.scale * 0.577_350_27, py * self.scale * 1.154_700_54);
		let (cx, cy) = (sx.floor(), sy.floor());
		let (fx, fy) = ((sx - cx) as f32, (sy - cy) as f32);
		let (cx, cy) = (cx as i32, cy as i32);
		let corners = if fx + fy < 1.0 { [(cx, cy, 1.0 - fx - fy), (cx + 1, cy, fx), (cx, cy + 1, fy)] } else { [(cx + 1, cy + 1, fx + fy - 1.0), (cx, cy + 1, 1.0 - fx), (cx + 1, cy, 1.0 - fy)] };
		let (mut sum, mut square) = ([0f32; 3], 0f32);
		for (i, j, w) in corners {
			// A power of the weight: the mixed part is narrow, so that the texture stays sharp.
			let w = w * w * w;
			if w < 1e-3 {
				continue;
			}
			let (ox, oy) = (crate::mask::rnd(i as u32, j as u32, 71), crate::mask::rnd(i as u32, j as u32, 72));
			let u = ((px / self.repeat + ox).fract() * t.width as f64) as usize;
			let v = ((py / self.repeat + oy).fract() * t.height as f64) as usize;
			let k = (v.min(t.height - 1) * t.width + u.min(t.width - 1)) * 3;
			for c in 0..3 {
				sum[c] += w * (t.rgb[k + c] as f32 - self.mean[c]);
			}
			square += w * w;
		}
		// The mean of three textures has less contrast than one texture: this gives it back.
		let k = 1.0 / (square.sqrt().max(1e-6));
		[0, 1, 2].map(|c| (self.mean[c] + sum[c] * k).clamp(0.0, 255.0))
	}
	fn rgb(&self, x: u32, y: u32) -> [u8; 3] {
		self.at(x, y).map(|v| v.round() as u8)
	}
}

/// Decode DXT1 or DXT5 blocks to RGB. The alpha is not used.
pub fn decode_dxt(format: paa::Format, w: usize, h: usize, data: &[u8]) -> Result<Vec<u8>, String> {
	Ok(decode_dxt_rgba(format, w, h, data)?.chunks_exact(4).flat_map(|p| [p[0], p[1], p[2]]).collect())
}

/// Decode DXT1 or DXT5 blocks to RGBA. DXT5 has 8 bytes of alpha before each color block. DXT1 with 3 colors has a transparent black.
pub fn decode_dxt_rgba(format: paa::Format, w: usize, h: usize, data: &[u8]) -> Result<Vec<u8>, String> {
	let (bw, bh) = (w.div_ceil(4), h.div_ceil(4));
	let size = if format == paa::Format::Dxt1 { 8 } else { 16 };
	if data.len() < bw * bh * size {
		return Err(format!("{} bytes of DXT data, {} are necessary", data.len(), bw * bh * size));
	}
	let rgb565 = |v: u16| [((v >> 11) & 31) as u32 * 255 / 31, ((v >> 5) & 63) as u32 * 255 / 63, (v & 31) as u32 * 255 / 31];
	let mut out = vec![0u8; w * h * 4];
	for by in 0..bh {
		for bx in 0..bw {
			let block = &data[(by * bw + bx) * size..][..size];
			let b = &block[size - 8..];
			let (v0, v1) = (u16::from_le_bytes([b[0], b[1]]), u16::from_le_bytes([b[2], b[3]]));
			let (c0, c1) = (rgb565(v0), rgb565(v1));
			let mix = |a: u32, b: u32, n: u32, d: u32| ((a * (d - n) + b * n) / d) as u8;
			// DXT1 with c0 <= c1 has 3 colors and transparent black. DXT5 always uses 4 colors.
			let four = format == paa::Format::Dxt5 || v0 > v1;
			let pal: [[u8; 4]; 4] = [
				[c0[0] as u8, c0[1] as u8, c0[2] as u8, 255],
				[c1[0] as u8, c1[1] as u8, c1[2] as u8, 255],
				if four { [mix(c0[0], c1[0], 1, 3), mix(c0[1], c1[1], 1, 3), mix(c0[2], c1[2], 1, 3), 255] } else { [mix(c0[0], c1[0], 1, 2), mix(c0[1], c1[1], 1, 2), mix(c0[2], c1[2], 1, 2), 255] },
				if four { [mix(c0[0], c1[0], 2, 3), mix(c0[1], c1[1], 2, 3), mix(c0[2], c1[2], 2, 3), 255] } else { [0, 0, 0, 0] },
			];
			// DXT5 alpha: two end values and a 3-bit index for each pixel. a0 > a1: 8 values, else 6 values, 0, and 255.
			let alpha: Option<([u32; 8], u64)> = (format == paa::Format::Dxt5).then(|| {
				let (a0, a1) = (block[0] as u32, block[1] as u32);
				let mut a = [a0, a1, 0, 0, 0, 0, 0, 255];
				if a0 > a1 {
					for k in 1..7 {
						a[k + 1] = (a0 * (7 - k as u32) + a1 * k as u32) / 7;
					}
				} else {
					for k in 1..5 {
						a[k + 1] = (a0 * (5 - k as u32) + a1 * k as u32) / 5;
					}
				}
				let mut bits = [0u8; 8];
				bits[..6].copy_from_slice(&block[2..8]);
				(a, u64::from_le_bytes(bits))
			});
			let bits = u32::from_le_bytes([b[4], b[5], b[6], b[7]]);
			for k in 0..16 {
				let (x, y) = (bx * 4 + k % 4, by * 4 + k / 4);
				if x < w && y < h {
					let mut px = pal[(bits >> (2 * k) & 3) as usize];
					if let Some((a, abits)) = alpha {
						px[3] = a[(abits >> (3 * k) & 7) as usize] as u8;
					}
					out[(y * w + x) * 4..(y * w + x) * 4 + 4].copy_from_slice(&px);
				}
			}
		}
	}
	Ok(out)
}

/// Color change of the satellite image (see maskblend::LayerColors). Hue in degrees (-180 to 180); the other values -1 to 1 (0: no change).
/// Order: brightness and contrast on each channel, then hue, saturation, and lightness (HSL).
#[derive(Debug, Clone, Copy, Default, PartialEq, serde::Deserialize)]
pub struct Adjust {
	pub hue: f32,
	pub saturation: f32,
	pub lightness: f32,
	pub brightness: f32,
	pub contrast: f32,
}

pub fn adjust_rgb(c: [u8; 3], a: &Adjust) -> [u8; 3] {
	let f = |v: u8| (((v as f32 / 255.0) - 0.5) * (1.0 + a.contrast) + 0.5 + a.brightness).clamp(0.0, 1.0);
	let [r, g, b] = c.map(f);
	let (max, min) = (r.max(g).max(b), r.min(g).min(b));
	let mut l = (max + min) / 2.0;
	let d = max - min;
	let mut s = if d == 0.0 { 0.0 } else { d / (1.0 - (2.0 * l - 1.0).abs()) };
	let mut h = if d == 0.0 {
		0.0
	} else if max == r {
		60.0 * ((g - b) / d).rem_euclid(6.0)
	} else if max == g {
		60.0 * ((b - r) / d + 2.0)
	} else {
		60.0 * ((r - g) / d + 4.0)
	};
	h = (h + a.hue).rem_euclid(360.0);
	s = (s * (1.0 + a.saturation)).clamp(0.0, 1.0);
	l = if a.lightness > 0.0 { l + (1.0 - l) * a.lightness } else { l * (1.0 + a.lightness) }.clamp(0.0, 1.0);
	let ch = (1.0 - (2.0 * l - 1.0).abs()) * s;
	let x = ch * (1.0 - ((h / 60.0).rem_euclid(2.0) - 1.0).abs());
	let m = l - ch / 2.0;
	let (r, g, b) = match (h / 60.0) as u32 {
		0 => (ch, x, 0.0),
		1 => (x, ch, 0.0),
		2 => (0.0, ch, x),
		3 => (0.0, x, ch),
		4 => (x, 0.0, ch),
		_ => (ch, 0.0, x),
	};
	[r, g, b].map(|v| ((v + m) * 255.0).round().clamp(0.0, 255.0) as u8)
}

/// The source pixels of each new pixel, when an image row with `from` pixels is scaled to `to` pixels: the first source pixel and the
/// weights (their sum is 1). Larger: 2 pixels (bilinear). Smaller: all pixels that the new pixel covers.
fn scale_axis(to: u32, from: u32) -> Vec<(u32, Vec<f32>)> {
	let k = from as f64 / to as f64;
	(0..to)
		.map(|o| {
			if k <= 1.0 {
				let c = ((o as f64 + 0.5) * k - 0.5).clamp(0.0, (from - 1) as f64);
				let (i, f) = (c as u32, c.fract() as f32);
				return (i, if i + 1 < from { vec![1.0 - f, f] } else { vec![1.0] });
			}
			let (lo, hi) = (o as f64 * k, (o + 1) as f64 * k);
			let (a, b) = (lo as u32, (hi.ceil() as u32).min(from));
			(a, (a..b).map(|i| ((hi.min((i + 1) as f64) - lo.max(i as f64)).max(0.0) / k) as f32).collect())
		})
		.collect()
}

pub struct Sat {
	pub width: u32,
	pub height: u32,
	pub s: Store,
	/// Mip tiles for levels 1, 2, ...: None until the view needs the tile, or after a change in its area.
	mips: Vec<Vec<Option<Tile>>>,
	/// The tile before the stroke and the largest strength (0 to 255) of each pixel in the stroke.
	stroke: HashMap<usize, (Tile, Vec<u8>)>,
	texture: Option<Texture>,
}

impl Sat {
	fn new(s: Store) -> Sat {
		let mut mips = Vec::new();
		let mut l = 1;
		while s.width.max(s.height).div_ceil(TILE << (l - 1)) > 1 {
			mips.push(vec![None; (s.width.div_ceil(TILE << l) * s.height.div_ceil(TILE << l)) as usize]);
			l += 1;
		}
		// The undo memory limit comes from the kind of the image (3 bytes for each pixel, see tilestore::undo_limit).
		Sat {
			width: s.width,
			height: s.height,
			s,
			mips,
			stroke: HashMap::new(),
			texture: None,
		}
	}
	/// Make an image from a function of the pixel. For tests.
	pub fn from_fn(width: u32, height: u32, f: impl Fn(u32, u32) -> [u8; 3]) -> Sat {
		let mut b = Builder::new(width, height, 3);
		let mut row = vec![0u8; width as usize * 3];
		for y in 0..height {
			for x in 0..width {
				row[x as usize * 3..x as usize * 3 + 3].copy_from_slice(&f(x, y));
			}
			b.row(y, &row);
		}
		Sat::new(b.finish())
	}
	/// Read a satellite image (PNG or 24-bit BMP). A PNG of the tool (a project file) is read on all cores, other files row by row.
	pub fn import(path: &Path) -> Result<Sat, String> {
		if let Some(s) = Store::load_png_bands(path, 3, || |rgb: &[u8], out: &mut [u8]| out.copy_from_slice(rgb))? {
			return Ok(Sat::new(s));
		}
		let mut rows = Rows::open(path)?;
		let mut b = Builder::new(rows.width, rows.height, 3);
		for y in 0..rows.height {
			rows.fill_to(y)?;
			b.row(y, rows.row(y));
			rows.drop_before(y + 1);
		}
		let mut s = b.finish();
		s.plain_png = true;
		Ok(Sat::new(s))
	}
	/// The image scaled to another size: bilinear when it gets larger, the mean of the covered pixels when it gets smaller (each axis on
	/// its own). The new image has no undo steps. The texture of the texture brush stays.
	pub fn resized(&self, w: u32, h: u32) -> Sat {
		let (xs, ys) = (scale_axis(w, self.width), scale_axis(h, self.height));
		let cols = self.s.cols;
		let sw = self.width as usize;
		let s = self.s.scaled(w, h, |tiles, y, out| {
			// The source rows to one row, then the source columns to the new columns.
			let (y0, wy) = &ys[y as usize];
			let mut line = vec![0f32; sw * 3];
			for (k, &f) in wy.iter().enumerate() {
				let sy = y0 + k as u32;
				let r = ((sy % TILE) * TILE) as usize * 3;
				for (tx, part) in line.chunks_mut(TILE as usize * 3).enumerate() {
					let t = &tiles[(sy / TILE * cols) as usize + tx];
					for (a, &b) in part.iter_mut().zip(&t[r..]) {
						*a += b as f32 * f;
					}
				}
			}
			for (o, (x0, wx)) in out.chunks_exact_mut(3).zip(&xs) {
				let mut c = [0f32; 3];
				for (p, &f) in line[*x0 as usize * 3..].chunks_exact(3).zip(wx) {
					for i in 0..3 {
						c[i] += p[i] * f;
					}
				}
				o.copy_from_slice(&c.map(|v| (v + 0.5) as u8));
			}
		});
		Sat { texture: self.texture.clone(), ..Sat::new(s) }
	}
	pub fn get(&self, x: u32, y: u32) -> [u8; 3] {
		let p = self.s.get(x, y);
		[p[0], p[1], p[2]]
	}
	/// Use a texture for the texture brush. One repeat of the texture covers `size` x `size` pixels of the satellite image.
	pub fn set_texture(&mut self, t: &Texture, size: usize) {
		self.texture = Some(t.resized(size));
	}
	/// Paint one dab. Returns the changed area.
	pub fn dab(&mut self, cx: f64, cy: f64, b: &Brush) -> Option<Rect> {
		let r = b.radius.max(0.5);
		let rect = self.s.clip([(cx - r).floor() as i64, (cy - r).floor() as i64, (cx + r).ceil() as i64 + 1, (cy + r).ceil() as i64 + 1])?;
		if b.tool == Tool::Texture && self.texture.is_none() {
			return None;
		}
		let (hard, opacity) = (b.hardness.clamp(0.0, 1.0), b.opacity.clamp(0.0, 1.0));
		let (w, h) = (self.width as i64, self.height as i64);
		// Read first, then write: smooth and clone read the pixels before this dab.
		let mut writes: Vec<(usize, usize, [u8; 3])> = Vec::new();
		for y in rect[1]..rect[3] {
			for x in rect[0]..rect[2] {
				let d = ((x as f64 + 0.5 - cx).powi(2) + (y as f64 + 0.5 - cy).powi(2)).sqrt() / r;
				let s = opacity * falloff(d, hard);
				if s <= 0.0 {
					continue;
				}
				let (t, o) = self.s.index(x, y);
				let cur = self.get(x, y);
				let lerp = |a: [u8; 3], b: [u8; 3], k: f64| [0, 1, 2].map(|i| (a[i] as f64 + (b[i] as f64 - a[i] as f64) * k).round() as u8);
				if b.tool == Tool::Smooth {
					let mut sum = [0u32; 3];
					for j in -2..=2i64 {
						for i in -2..=2i64 {
							let p = self.get((x as i64 + i).clamp(0, w - 1) as u32, (y as i64 + j).clamp(0, h - 1) as u32);
							for c in 0..3 {
								sum[c] += p[c] as u32;
							}
						}
					}
					writes.push((t, o, lerp(cur, sum.map(|v| ((v + 12) / 25) as u8), s)));
					continue;
				}
				let target = match b.tool {
					Tool::Color(c) => c,
					Tool::Clone(off) => {
						let (sx, sy) = ((x as f64 + off[0]).floor() as i64, (y as f64 + off[1]).floor() as i64);
						if sx < 0 || sy < 0 || sx >= w || sy >= h {
							continue;
						}
						self.get(sx as u32, sy as u32)
					}
					Tool::Texture => {
						let tex = self.texture.as_ref().unwrap();
						let k = ((y as usize % tex.height) * tex.width + x as usize % tex.width) * 3;
						[tex.rgb[k], tex.rgb[k + 1], tex.rgb[k + 2]]
					}
					Tool::Smooth => unreachable!(),
				};
				let q = (s * 255.0).round() as u8;
				let entry = self.stroke.entry(t).or_insert_with(|| (self.s.tiles[t].clone(), vec![0; TILE_PX]));
				if q <= entry.1[o] {
					continue;
				}
				entry.1[o] = q;
				let base = [entry.0[o * 3], entry.0[o * 3 + 1], entry.0[o * 3 + 2]];
				writes.push((t, o, lerp(base, target, q as f64 / 255.0)));
			}
		}
		let mut dirty = None;
		for (t, o, px) in writes {
			if self.s.tiles[t][o * 3..o * 3 + 3] != px {
				self.s.tile_mut(t)[o * 3..o * 3 + 3].copy_from_slice(&px);
				dirty = Some(rect);
			}
		}
		if let Some(d) = dirty {
			self.s.mark(d);
			self.changed(d);
		}
		dirty
	}
	/// Paint the brush along a line. Smooth: dabs a quarter of the radius apart (each dab smooths the result of the one before).
	/// The other tools: one pass, with the strength of each pixel from its distance to the line (the same as the dabs along it,
	/// without the gaps between them). A stroke keeps the largest strength of each pixel, so it never goes above its opacity. The
	/// tiles of a large brush go to all CPU cores.
	pub fn line(&mut self, a: [f64; 2], z: [f64; 2], b: &Brush) -> Option<Rect> {
		if b.tool == Tool::Smooth {
			return line(a, z, b.radius, |x, y| self.dab(x, y, b));
		}
		if b.tool == Tool::Texture && self.texture.is_none() {
			return None;
		}
		let r = b.radius.max(0.5);
		let rect = self.s.clip([(a[0].min(z[0]) - r).floor() as i64, (a[1].min(z[1]) - r).floor() as i64, (a[0].max(z[0]) + r).ceil() as i64 + 1, (a[1].max(z[1]) + r).ceil() as i64 + 1])?;
		let (hard, opacity) = (b.hardness.clamp(0.0, 1.0), b.opacity.clamp(0.0, 1.0));
		let cols = self.s.cols;
		let tiles: Vec<usize> = (rect[1] / TILE..=(rect[3] - 1) / TILE).flat_map(|ty| (rect[0] / TILE..=(rect[2] - 1) / TILE).map(move |tx| (ty * cols + tx) as usize)).collect();
		// The stroke state of each tile: the tile before the stroke and the largest strength of each pixel.
		let states: Vec<std::sync::Mutex<(Tile, Vec<u8>)>> = tiles.iter().map(|t| std::sync::Mutex::new(self.stroke.remove(t).unwrap_or_else(|| (self.s.tiles[*t].clone(), vec![0; TILE_PX])))).collect();
		let (w, h) = (self.width as i64, self.height as i64);
		let img = &*self;
		let done: Vec<Option<Vec<u8>>> = crate::par_map(tiles.len(), |k| {
			let t = tiles[k];
			let mut st = states[k].lock().unwrap();
			let (before, strength) = &mut *st;
			let cur = &img.s.tiles[t];
			let (tx, ty) = ((t as u32 % cols) * TILE, (t as u32 / cols) * TILE);
			let area = [rect[0].max(tx), rect[1].max(ty), rect[2].min(tx + TILE), rect[3].min(ty + TILE)];
			let mut out: Option<Vec<u8>> = None;
			for y in area[1]..area[3] {
				for x in area[0]..area[2] {
					let d = seg_dist([x as f64 + 0.5, y as f64 + 0.5], a, z).0 / r;
					let s = opacity * falloff(d, hard);
					if s <= 0.0 {
						continue;
					}
					let o = ((y - ty) * TILE + x - tx) as usize;
					let q = (s * 255.0).round() as u8;
					if q <= strength[o] {
						continue;
					}
					let target = match b.tool {
						Tool::Color(c) => c,
						Tool::Clone(off) => {
							let (sx, sy) = ((x as f64 + off[0]).floor() as i64, (y as f64 + off[1]).floor() as i64);
							if sx < 0 || sy < 0 || sx >= w || sy >= h {
								continue;
							}
							img.get(sx as u32, sy as u32)
						}
						Tool::Texture => {
							let tex = img.texture.as_ref().unwrap();
							let i = ((y as usize % tex.height) * tex.width + x as usize % tex.width) * 3;
							[tex.rgb[i], tex.rgb[i + 1], tex.rgb[i + 2]]
						}
						Tool::Smooth => unreachable!(),
					};
					strength[o] = q;
					let k = q as f64 / 255.0;
					let px = [0, 1, 2].map(|c| (before[o * 3 + c] as f64 + (target[c] as f64 - before[o * 3 + c] as f64) * k).round() as u8);
					if cur[o * 3..o * 3 + 3] != px {
						out.get_or_insert_with(|| cur.as_ref().clone())[o * 3..o * 3 + 3].copy_from_slice(&px);
					}
				}
			}
			out
		});
		let mut dirty = None;
		for ((t, st), out) in tiles.iter().zip(states).zip(done) {
			self.stroke.insert(*t, st.into_inner().unwrap());
			if let Some(v) = out {
				self.s.set_tile(*t, v);
				let (tx, ty) = ((*t as u32 % cols) * TILE, (*t as u32 / cols) * TILE);
				dirty = Some(union(dirty, [rect[0].max(tx), rect[1].max(ty), rect[2].min(tx + TILE), rect[3].min(ty + TILE)]));
			}
		}
		if let Some(d) = dirty {
			self.s.mark(d);
			self.changed(d);
		}
		dirty
	}
	/// Close the open step (one brush stroke) and put it in the undo list.
	pub fn end_step(&mut self) {
		self.stroke.clear();
		self.s.end_step();
	}
	pub fn undo(&mut self) -> Option<Rect> {
		self.stroke.clear();
		let r = self.s.undo();
		r.inspect(|&r| self.changed(r))
	}
	pub fn redo(&mut self) -> Option<Rect> {
		self.stroke.clear();
		let r = self.s.redo();
		r.inspect(|&r| self.changed(r))
	}
	/// Paint the pixels that the last mask step changed. With a mask of another size: the image pixels that have their center in a
	/// changed mask pixel (as `paint_from_mask` without a ragged border). A pixel that is the imported mask color again (erase) gets the
	/// imported image pixel; else the texture of its new palette index (none: no change) at the size of `repeat` pixels (see `Ground`). One
	/// undo step.
	pub fn from_mask(&mut self, mask: &crate::mask::Mask, textures: &[Option<Arc<Texture>>], repeat: f64) -> Option<Rect> {
		self.end_step();
		let ground: Vec<Option<Ground>> = textures.iter().map(|t| t.as_ref().map(|t| Ground::new(t, repeat))).collect();
		let mut dirty = None;
		let (w, h) = (self.width, self.height);
		// The image pixels from..to of a mask pixel on one axis: their centers are in it (the inverse of mask::nearest).
		let span = |m: u32, size: u32, msize: u32| {
			let first = |m: u32| (2 * m as u64 * size as u64).saturating_sub(msize as u64).div_ceil(2 * msize as u64) as u32;
			first(m)..first(m + 1).min(size)
		};
		mask.last_changes(|mx, my, new, imported| {
			let tex = ground.get(new as usize).and_then(Option::as_ref);
			if new != imported && tex.is_none() {
				return;
			}
			for y in span(my, h, mask.height) {
				for x in span(mx, w, mask.width) {
					let (t, o) = self.s.index(x, y);
					let rgb = match tex {
						Some(tex) if new != imported => tex.rgb(x, y),
						_ => {
							let p = &self.s.orig[t][o * 3..o * 3 + 3];
							[p[0], p[1], p[2]]
						}
					};
					self.s.tile_mut(t)[o * 3..o * 3 + 3].copy_from_slice(&rgb);
					dirty = Some(crate::tilestore::union(dirty, [x, y, x + 1, y + 1]));
				}
			}
		});
		if let Some(d) = dirty {
			self.s.mark(d);
			self.changed(d);
		}
		self.end_step();
		dirty
	}
	/// Paint each pixel with the texture of its mask layer (the palette index of the mask pixel) at the size of `repeat` pixels, the same as
	/// `from_mask` does for a mask change. `ragged`: the borders between the layers go in and out by this number of pixels. Pixels of a layer without a texture do not change. `rings`: only inside these polygons
	/// (pixel coordinates, even-odd rule, pixel centres); None: the whole image. A mask of an other size is scaled to the image. One undo
	/// step. The tiles are done on all CPU cores.
	pub fn paint_from_mask(&mut self, mask: &crate::mask::Mask, textures: &[Option<Arc<Texture>>], repeat: f64, ragged: f64, rings: Option<&[Vec<[f64; 2]>]>) -> Option<Rect> {
		let (w, h) = (self.width, self.height);
		// The pixel spans [x0, x1) of each row.
		let spans: Vec<Vec<(u32, u32)>> = (0..h)
			.map(|y| {
				let Some(rings) = rings else { return vec![(0, w)] };
				let c = y as f64 + 0.5;
				let mut xs: Vec<f64> = Vec::new();
				for r in rings {
					for (i, a) in r.iter().enumerate() {
						let z = r[(i + 1) % r.len()];
						if (a[1] <= c) != (z[1] <= c) {
							xs.push(a[0] + (c - a[1]) / (z[1] - a[1]) * (z[0] - a[0]));
						}
					}
				}
				xs.sort_by(f64::total_cmp);
				let px = |v: f64| ((v - 0.5).ceil().max(0.0) as u32).min(w);
				xs.chunks_exact(2).map(|s| (px(s[0]), px(s[1]))).filter(|s| s.1 > s.0).collect()
			})
			.collect();
		let rows: Vec<u32> = (0..h).filter(|&y| !spans[y as usize].is_empty()).collect();
		let (&y0, &y1) = (rows.first()?, rows.last()?);
		let x0 = spans.iter().flatten().map(|s| s.0).min()?;
		let x1 = spans.iter().flatten().map(|s| s.1).max()?;
		let dirty = [x0, y0, x1, y1 + 1];
		self.end_step();
		// The tiles in the area. tile_mut keeps the before-image for undo and makes each tile unique, so Arc::get_mut below works.
		let cols = self.s.cols;
		let touched: Vec<usize> = (y0 / TILE..=y1 / TILE).flat_map(|ty| ((x0 / TILE)..=((x1 - 1) / TILE)).map(move |tx| (ty * cols + tx) as usize)).collect();
		for &t in &touched {
			self.s.tile_mut(t);
		}
		let ground: Vec<Option<Ground>> = textures.iter().map(|t| t.as_ref().map(|t| Ground::new(t, repeat))).collect();
		let ground = &ground;
		// The mask position of a pixel moves by a noise with waves of three sizes.
		let wave = |seed: u32, x: f64, y: f64| {
			let n = |k: u32, size: f64| crate::height::noise(seed + k, x / size, y / size);
			(0.55 * n(0, ragged * 6.0) + 0.3 * n(1, ragged * 2.2) + 0.15 * n(2, ragged.max(1.0))) * ragged * 1.6
		};
		let place = move |x: u32, y: u32| {
			let (px, py) = (x as f64 + 0.5, y as f64 + 0.5);
			if ragged <= 0.0 {
				return (px, py);
			}
			((px + wave(31, px, py)).clamp(0.0, w as f64 - 0.5), (py + wave(41, px, py)).clamp(0.0, h as f64 - 0.5))
		};
		let (mw, mh) = (mask.width as f64 / w as f64, mask.height as f64 / h as f64);
		let mut parts: Vec<(usize, &mut Vec<u8>)> = self.s.tiles.iter_mut().enumerate().filter(|(t, _)| touched.binary_search(t).is_ok()).map(|(t, a)| (t, Arc::get_mut(a).expect("a unique tile"))).collect();
		let threads = std::thread::available_parallelism().map_or(4, |n| n.get());
		let chunk = parts.len().div_ceil(threads).max(1);
		let spans = &spans;
		std::thread::scope(|sc| {
			for part in parts.chunks_mut(chunk) {
				sc.spawn(move || {
					for (t, px) in part.iter_mut() {
						let (tx, ty) = (*t as u32 % cols * TILE, *t as u32 / cols * TILE);
						for y in ty..(ty + TILE).min(h) {
							for &(a, b) in &spans[y as usize] {
								for x in a.max(tx)..b.min(tx + TILE) {
									let (mx, my) = place(x, y);
									let layer = mask.get((mx * mw) as u32, (my * mh) as u32);
									let Some(Some(tex)) = ground.get(layer as usize) else { continue };
									let o = (((y - ty) * TILE + (x - tx)) * 3) as usize;
									px[o..o + 3].copy_from_slice(&tex.rgb(x, y));
								}
							}
						}
					}
				});
			}
		});
		self.s.mark(dirty);
		self.changed(dirty);
		self.end_step();
		Some(dirty)
	}
	/// Forget the mip tiles in a changed area.
	pub(crate) fn changed(&mut self, r: Rect) {
		for (i, level) in self.mips.iter_mut().enumerate() {
			let size = TILE << (i + 1);
			let cols = self.width.div_ceil(size);
			for ty in r[1] / size..=(r[3] - 1) / size {
				for tx in r[0] / size..=(r[2] - 1) / size {
					level[(ty * cols + tx) as usize] = None;
				}
			}
		}
	}
	/// Mip tile (RGB, 512 x 512) of a level. Level 0 is a tile of the store. None is outside the image.
	/// The tiles that the function makes (this tile and the tiles below it) go into `made` as (level, tile number, tile).
	fn mip(&self, level: u32, tx: u32, ty: u32, made: &mut Vec<(u32, usize, Tile)>) -> Option<Tile> {
		let size = TILE << level;
		let cols = self.width.div_ceil(size);
		if tx >= cols || ty >= self.height.div_ceil(size) {
			return None;
		}
		let n = (ty * cols + tx) as usize;
		if level == 0 {
			return Some(self.s.tiles[n].clone());
		}
		if let Some(t) = &self.mips[level as usize - 1][n] {
			return Some(t.clone());
		}
		let mut out = vec![0u8; TILE_PX * 3];
		let (half, row) = (TILE as usize / 2, TILE as usize * 3);
		for (q, (dx, dy)) in [(0, 0), (1, 0), (0, 1), (1, 1)].into_iter().enumerate() {
			let Some(c) = self.mip(level - 1, tx * 2 + dx, ty * 2 + dy, made) else { continue };
			let (ox, oy) = ((q % 2) * half, (q / 2) * half);
			for j in 0..half {
				// Two rows of the tile below give one row of this tile.
				let (a, b) = c[2 * j * row..(2 * j + 2) * row].split_at(row);
				let o = &mut out[((oy + j) * TILE as usize + ox) * 3..][..half * 3];
				for ((o, a), b) in o.chunks_exact_mut(3).zip(a.chunks_exact(6)).zip(b.chunks_exact(6)) {
					for k in 0..3 {
						o[k] = ((a[k] as u32 + a[k + 3] as u32 + b[k] as u32 + b[k + 3] as u32 + 2) / 4) as u8;
					}
				}
			}
		}
		let t = Arc::new(out);
		made.push((level, n, t.clone()));
		Some(t)
	}
	/// Make the mip tiles of a level that are not made yet, for the tiles (tx0..tx1, ty0..ty1). More than one tile: on all cores
	/// (the first view of a large image needs all tiles of the top levels).
	fn make_mips(&mut self, level: u32, [tx0, ty0, tx1, ty1]: [u32; 4]) {
		if level == 0 {
			return;
		}
		let cols = self.width.div_ceil(TILE << level);
		let rows = self.height.div_ceil(TILE << level);
		let todo: Vec<(u32, u32)> = (ty0..ty1.min(rows))
			.flat_map(|ty| (tx0..tx1.min(cols)).map(move |tx| (tx, ty)))
			.filter(|&(tx, ty)| self.mips[level as usize - 1][(ty * cols + tx) as usize].is_none())
			.collect();
		let mut made = Vec::new();
		if todo.len() < 2 {
			for &(tx, ty) in &todo {
				self.mip(level, tx, ty, &mut made);
			}
		} else {
			let next = std::sync::atomic::AtomicUsize::new(0);
			let threads = std::thread::available_parallelism().map_or(4, |n| n.get()).min(todo.len());
			let (this, todo, next) = (&*self, &todo, &next);
			made = std::thread::scope(|sc| {
				let jobs: Vec<_> = (0..threads)
					.map(|_| {
						sc.spawn(move || {
							let mut made = Vec::new();
							while let Some(&(tx, ty)) = todo.get(next.fetch_add(1, std::sync::atomic::Ordering::Relaxed)) {
								this.mip(level, tx, ty, &mut made);
							}
							made
						})
					})
					.collect();
				jobs.into_iter().flat_map(|j| j.join().unwrap()).collect()
			});
		}
		for (l, n, t) in made {
			self.mips[l as usize - 1][n] = Some(t);
		}
	}
	/// RGBA pixels for the view at a level (see the module comment). (x, y) is the first pixel in level pixels.
	/// Pixels outside the image have alpha 0.
	pub fn region(&mut self, level: u32, x: u32, y: u32, w: u32, h: u32) -> Vec<u8> {
		let level = level.min(self.mips.len() as u32);
		let mut out = vec![0u8; w as usize * h as usize * 4];
		let (lw, lh) = (self.width.div_ceil(1 << level), self.height.div_ceil(1 << level));
		if w > 0 && h > 0 {
			self.make_mips(level, [x / TILE, y / TILE, (x + w).div_ceil(TILE), (y + h).div_ceil(TILE)]);
		}
		let mut cache: Option<(u32, u32, Tile)> = None;
		for j in 0..h.min(lh.saturating_sub(y)) {
			let ly = y + j;
			for i in 0..w.min(lw.saturating_sub(x)) {
				let lx = x + i;
				let (tx, ty) = (lx / TILE, ly / TILE);
				if cache.as_ref().is_none_or(|c| c.0 != tx || c.1 != ty) {
					let Some(t) = self.mip(level, tx, ty, &mut Vec::new()) else { continue };
					cache = Some((tx, ty, t));
				}
				let t = &cache.as_ref().unwrap().2;
				let s = (((ly % TILE) * TILE + lx % TILE) * 3) as usize;
				let o = (j * w + i) as usize * 4;
				out[o..o + 3].copy_from_slice(&t[s..s + 3]);
				out[o + 3] = 255;
			}
		}
		out
	}
	/// Write the image as one 8-bit RGB PNG.
	pub fn export_png(&self, path: &Path) -> Result<(), String> {
		self.s.export_png(path, |p| [p[0], p[1], p[2]])
	}
}


#[cfg(test)]
mod tests {
	use super::*;
	#[test]
	fn adjust_colors_and_undo() {
		let none = Adjust::default();
		for c in [[0, 0, 0], [255, 255, 255], [200, 120, 40], [12, 200, 99]] {
			let o = adjust_rgb(c, &none);
			assert!(o.iter().zip(c).all(|(a, b)| (*a as i32 - b as i32).abs() <= 1), "{c:?} {o:?}");
		}
		// Hue +120: red becomes green. Saturation -1: grey. Brightness +1: white.
		assert_eq!(adjust_rgb([255, 0, 0], &Adjust { hue: 120.0, ..none }), [0, 255, 0]);
		let g = adjust_rgb([200, 120, 40], &Adjust { saturation: -1.0, ..none });
		assert!(g[0] == g[1] && g[1] == g[2]);
		assert_eq!(adjust_rgb([10, 20, 30], &Adjust { brightness: 1.0, ..none }), [255, 255, 255]);
	}
	#[test]
	fn png_export_reads_back() {
		// 700 x 300: more than one band, a short last band, and a width that is not a tile multiple.
		let f = |x: u32, y: u32| [(x * 7 + y) as u8, (x ^ y) as u8, (y * 3) as u8];
		let path = std::env::temp_dir().join(format!("tt_export_{}.png", std::process::id()));
		Sat::from_fn(700, 300, f).export_png(&path).unwrap();
		let mut r = png::Decoder::new(std::fs::File::open(&path).unwrap()).read_info().unwrap();
		let mut px = vec![0; r.output_buffer_size()];
		r.next_frame(&mut px).unwrap();
		std::fs::remove_file(&path).unwrap();
		assert!((0..300).all(|y| (0..700).all(|x| px[((y * 700 + x) * 3) as usize..][..3] == f(x, y))));
	}
	#[test]
	fn project_png_loads_in_bands() {
		// 1100 x 1300: 3 rows of tiles, a short last band, a width that is not a tile multiple, and uniform tiles (x < 512, y < 1024).
		let f = |x: u32, y: u32| if x < 512 && y < 1024 { [9, 8, 7] } else { [(x * 7 + y) as u8, (x ^ y) as u8, (y * 3) as u8] };
		let path = std::env::temp_dir().join(format!("tt_bands_{}.png", std::process::id()));
		for (w, h) in [(1100, 1300), (700, 300), (512, 512), (3, 1)] {
			Sat::from_fn(w, h, f).export_png(&path).unwrap();
			let s = Sat::import(&path).unwrap();
			assert!(!s.s.plain_png && (s.width, s.height) == (w, h));
			assert!((0..h).all(|y| (0..w).all(|x| s.get(x, y) == f(x, y))), "{w} x {h}");
			if h > 1024 {
				assert!(Arc::ptr_eq(&s.s.tiles[0], &s.s.tiles[3]));
			}
		}
		// A PNG of another program: read row by row, and the next project save writes it again.
		let (w, h) = (700u32, 300u32);
		let px: Vec<u8> = (0..h).flat_map(|y| (0..w).flat_map(move |x| f(x, y))).collect();
		{
			let mut e = png::Encoder::new(std::fs::File::create(&path).unwrap(), w, h);
			e.set_color(png::ColorType::Rgb);
			e.write_header().unwrap().write_image_data(&px).unwrap();
		}
		let s = Sat::import(&path).unwrap();
		assert!(s.s.plain_png && (0..h).all(|y| (0..w).all(|x| s.get(x, y) == f(x, y))));
		// A damaged file is an error, not a wrong image.
		Sat::from_fn(1100, 1300, f).export_png(&path).unwrap();
		let mut bad = std::fs::read(&path).unwrap();
		let at = bad.len() / 2;
		bad[at] ^= 0x55;
		bad[at + 1] ^= 0xAA;
		std::fs::write(&path, &bad).unwrap();
		assert!(Sat::import(&path).is_err_and(|e| e.contains("CRC")));
		std::fs::remove_file(&path).unwrap();
	}
	fn img() -> Sat {
		Sat::from_fn(1100, 600, |x, y| [(x % 256) as u8, (y % 256) as u8, 100])
	}
	fn brush(tool: Tool) -> Brush {
		Brush {
			radius: 10.0,
			hardness: 1.0,
			opacity: 1.0,
			tool,
		}
	}
	#[test]
	fn color_brush_blends_and_a_stroke_does_not_go_above_its_opacity() {
		let mut s = img();
		let before = s.get(50, 50);
		let b = Brush {
			opacity: 0.5,
			..brush(Tool::Color([255, 0, 0]))
		};
		s.line([40.0, 50.5], [60.0, 50.5], &b);
		let p = s.get(50, 50);
		// Half way from the old color to red, also with many dabs on the pixel.
		assert_eq!(p, [0, 1, 2].map(|i| (before[i] as f64 + ([255.0, 0.0, 0.0][i] - before[i] as f64) * 128.0 / 255.0).round() as u8));
		s.end_step();
		// A second stroke adds to the first.
		s.line([40.0, 50.5], [60.0, 50.5], &b);
		assert!(s.get(50, 50)[0] > p[0]);
		s.end_step();
		s.undo();
		assert_eq!(s.get(50, 50), p);
		s.undo();
		assert_eq!(s.get(50, 50), before);
		assert_eq!(s.region(0, 0, 0, 1100, 600), img().region(0, 0, 0, 1100, 600));
	}
	#[test]
	fn clone_copies_with_the_offset() {
		let mut s = img();
		s.dab(300.5, 300.5, &brush(Tool::Clone([-200.0, 50.0])));
		for (x, y) in [(300, 300), (295, 305), (309, 300)] {
			assert_eq!(s.get(x, y), [((x - 200) % 256) as u8, ((y + 50) % 256) as u8, 100]);
		}
		// Outside the brush, nothing changes.
		assert_eq!(s.get(311, 300), [(311 % 256) as u8, 44, 100]);
	}
	#[test]
	fn smooth_reduces_the_variance() {
		let mut s = Sat::from_fn(64, 64, |x, y| if (x + y) % 2 == 0 { [0, 0, 0] } else { [200, 200, 200] });
		let var = |s: &Sat| {
			let v: Vec<f64> = (20..44).flat_map(|y| (20..44).map(move |x| (x, y))).map(|(x, y)| s.get(x, y)[0] as f64).collect();
			let m = v.iter().sum::<f64>() / v.len() as f64;
			v.iter().map(|a| (a - m).powi(2)).sum::<f64>() / v.len() as f64
		};
		let v0 = var(&s);
		s.dab(32.0, 32.0, &Brush { radius: 20.0, ..brush(Tool::Smooth) });
		assert!(var(&s) < v0 * 0.05, "{} {}", var(&s), v0);
	}
	#[test]
	fn from_mask_paints_only_the_changed_pixels() {
		let mut s = img();
		let colors = vec![[0, 0, 0], [1, 1, 1], [2, 2, 2]];
		let mut m = crate::mask::Mask::from_fn(1100, 600, colors, |_, _| 0);
		// A red texture for palette index 2.
		let t = Arc::new(Texture { width: 1, height: 1, rgb: vec![255, 0, 0] });
		let tex = [None, None, Some(t)];
		m.polygons(&[vec![[10.0, 10.0], [14.0, 10.0], [14.0, 14.0], [10.0, 14.0]]], crate::mask::Paint::Color(2));
		assert!(s.from_mask(&m, &tex, 4.0).is_some());
		assert_eq!((s.get(10, 10), s.get(12, 12), s.get(9, 10)), ([255, 0, 0], [255, 0, 0], [9, 10, 100]));
		// Erase: the pixels are the imported mask color again, so they get the imported image pixels.
		m.polygons(&[vec![[10.0, 10.0], [12.0, 10.0], [12.0, 12.0], [10.0, 12.0]]], crate::mask::Paint::Erase);
		s.from_mask(&m, &tex, 4.0);
		assert_eq!((s.get(10, 10), s.get(12, 12)), ([10, 10, 100], [255, 0, 0]));
		// Each call is one undo step.
		s.undo();
		assert_eq!(s.get(10, 10), [255, 0, 0]);
		s.undo();
		assert_eq!(s.get(12, 12), [12, 12, 100]);
	}
	#[test]
	fn from_mask_with_another_size_paints_the_pixels_of_the_mask_pixel() {
		// The same result as paint_from_mask, for masks that are smaller, larger, and not a whole factor.
		for size in [(1100, 600), (550, 300), (2200, 1200), (367, 211), (1700, 900)] {
			let mut m = crate::mask::Mask::from_fn(size.0, size.1, vec![[0, 0, 0], [1, 1, 1]], |_, _| 0);
			let k = (size.0 as f64 / 1100.0, size.1 as f64 / 600.0);
			m.polygons(&[vec![[10.0 * k.0, 10.0 * k.1], [90.0 * k.0, 10.0 * k.1], [90.0 * k.0, 70.0 * k.1], [10.0 * k.0, 70.0 * k.1]]], crate::mask::Paint::Color(1));
			let tex = [None, Some(Arc::new(Texture { width: 1, height: 1, rgb: vec![7, 8, 9] }))];
			let (mut a, mut b) = (img(), img());
			a.from_mask(&m, &tex, 4.0);
			b.paint_from_mask(&m, &tex, 4.0, 0.0, None);
			assert_eq!(a.region(0, 0, 0, 1100, 600), b.region(0, 0, 0, 1100, 600), "{size:?}");
			assert_eq!(a.get(50, 40), [7, 8, 9]);
		}
	}
	#[test]
	fn ground_has_no_repeat_and_keeps_the_colors() {
		// A texture with one bright quarter: with a plain repeat, the pixel one repeat farther is always the same.
		let t = Texture { width: 64, height: 64, rgb: (0..64 * 64).flat_map(|i| if i % 64 < 32 && i / 64 < 32 { [200, 180, 160] } else { [60, 70, 80] }).collect() };
		let g = Ground::new(&t, 64.0);
		let px: Vec<[f32; 3]> = (0..512 * 512).map(|i| g.at(i % 512, i / 512)).collect();
		let same = (0..448 * 512).filter(|i| (px[i / 512 * 512 + i % 448][0] - px[i / 512 * 512 + i % 448 + 64][0]).abs() < 8.0).count();
		assert!(same < 448 * 512 * 8 / 10, "{same}");
		let stat = |v: &[f32]| {
			let m = v.iter().sum::<f32>() / v.len() as f32;
			(m, (v.iter().map(|a| (a - m).powi(2)).sum::<f32>() / v.len() as f32).sqrt())
		};
		let (a, b) = (stat(&t.rgb.chunks(3).map(|p| p[0] as f32).collect::<Vec<_>>()), stat(&px.iter().map(|p| p[0]).collect::<Vec<_>>()));
		assert!((a.0 - b.0).abs() < 5.0 && (a.1 - b.1).abs() < 9.0, "{a:?} {b:?}");
	}
	#[test]
	fn a_ragged_border_stays_near_the_border_of_the_mask() {
		let m = crate::mask::Mask::from_fn(1100, 600, vec![[0, 0, 0], [1, 1, 1]], |x, _| (x >= 500) as u8);
		let one = |c: u8| Some(Arc::new(Texture { width: 1, height: 1, rgb: vec![c, c, c] }));
		let mut s = img();
		s.paint_from_mask(&m, &[one(10), one(20)], 64.0, 6.0, None);
		let edge: Vec<u32> = (0..600).map(|y| (0..1100).filter(|&x| s.get(x, y) == [10, 10, 10]).count() as u32).collect();
		let (lo, hi) = (*edge.iter().min().unwrap(), *edge.iter().max().unwrap());
		assert!(lo >= 488 && hi <= 512 && hi - lo > 5, "{lo} {hi}");
		assert_eq!((s.get(480, 300), s.get(520, 300)), ([10, 10, 10], [20, 20, 20]));
	}
	#[test]
	fn resized_is_bilinear_up_and_the_mean_down() {
		let s = Sat::from_fn(4, 2, |x, _| [x as u8 * 40, 100, 0]);
		let r = |s: &Sat, y: u32| (0..s.width).map(|x| s.get(x, y)[0]).collect::<Vec<_>>();
		assert_eq!(r(&s.resized(8, 4), 1), [0, 10, 30, 50, 70, 90, 110, 120]);
		assert_eq!(r(&s.resized(2, 1), 0), [20, 100]);
		// 4 to 3 pixels: each new pixel covers 1.33 pixels.
		assert_eq!(r(&s.resized(3, 2), 0), [10, 60, 110]);
		assert_eq!(r(&s.resized(4, 2), 0), r(&s, 0));
		// Over the tile edges, a flat color stays the same.
		let mut flat = Sat::from_fn(1100, 700, |_, _| [201, 3, 77]);
		assert_eq!((flat.resized(1600, 1600).get(1599, 1024), flat.resized(333, 333).get(332, 170)), ([201, 3, 77], [201, 3, 77]));
		// The imported pixels scale too: erase of a mask change gives them back.
		flat.dab(5.0, 5.0, &brush(Tool::Color([0, 0, 0])));
		let big = flat.resized(2200, 1400);
		assert!(big.get(9, 9) == [0, 0, 0] && big.s.orig[0][..3] == [201, 3, 77] && !big.s.can_undo());
	}
	#[test]
	fn paint_from_mask_in_an_area_or_everywhere() {
		let mut s = img();
		// Half size mask: layer 1 in the west half, layer 2 in the east half. Layer 2 has no texture.
		let m = crate::mask::Mask::from_fn(550, 300, vec![[0, 0, 0], [1, 1, 1], [2, 2, 2]], |x, _| if x < 275 { 1 } else { 2 });
		let t = Arc::new(Texture { width: 1, height: 1, rgb: vec![7, 8, 9] });
		let tex = [None, Some(t), None];
		// A square from 600 to 620 (tile border at 512) only changes the pixels inside.
		let sq = vec![vec![[500.0, 500.0], [520.0, 500.0], [520.0, 520.0], [500.0, 520.0]]];
		assert_eq!(s.paint_from_mask(&m, &tex, 4.0, 0.0, Some(&sq)), Some([500, 500, 520, 520]));
		assert_eq!((s.get(500, 500), s.get(519, 519), s.get(520, 500), s.get(499, 510)), ([7, 8, 9], [7, 8, 9], [520 % 256, 500 % 256, 100].map(|v| v as u8), [499 % 256, 510 % 256, 100].map(|v| v as u8)));
		// The whole image: the east half (no texture) does not change.
		assert_eq!(s.paint_from_mask(&m, &tex, 4.0, 0.0, None), Some([0, 0, 1100, 600]));
		assert_eq!((s.get(0, 0), s.get(549, 599), s.get(550, 0)), ([7, 8, 9], [7, 8, 9], [550 % 256, 0, 100].map(|v| v as u8)));
		s.undo();
		assert_eq!(s.get(0, 0), [0, 0, 100]);
		assert_eq!(s.get(510, 510), [7, 8, 9]);
		assert!(s.paint_from_mask(&m, &tex, 4.0, 0.0, Some(&[])).is_none());
	}
	#[test]
	fn texture_brush_repeats_the_texture() {
		let mut s = img();
		let t = Texture {
			width: 2,
			height: 2,
			rgb: vec![10, 0, 0, 20, 0, 0, 30, 0, 0, 40, 0, 0],
		};
		assert_eq!(s.dab(5.0, 5.0, &brush(Tool::Texture)), None);
		// Resized to 4 x 4: each texture pixel covers 2 x 2 pixels.
		s.set_texture(&t, 4);
		s.dab(5.0, 5.0, &brush(Tool::Texture));
		assert_eq!([s.get(0, 0)[0], s.get(2, 0)[0], s.get(1, 3)[0], s.get(4, 4)[0], s.get(7, 2)[0]], [10, 20, 30, 10, 40]);
		assert_eq!(t.resized(1).rgb, vec![25, 0, 0]);
	}
	#[test]
	fn mip_levels_are_means_and_follow_changes() {
		let mut s = Sat::from_fn(2000, 1500, |x, _| if x % 2 == 0 { [0, 0, 0] } else { [100, 100, 100] });
		// 2000 px: levels 1 and 2 (2048 px for one tile).
		assert_eq!(s.mips.len(), 2);
		let r = s.region(1, 0, 0, 4, 1);
		assert_eq!(&r[..8], &[50, 50, 50, 255, 50, 50, 50, 255]);
		let top = s.region(2, 0, 0, 512, 512);
		// 1500 / 4 = 375 rows. Row 375 is outside.
		assert_eq!((top[(374 * 512) * 4 + 3], top[(375 * 512) * 4 + 3], top[500 * 4 + 3]), (255, 0, 0));
		assert_eq!(top[0], 50);
		s.dab(
			2.0,
			2.0,
			&Brush {
				radius: 2.0,
				..brush(Tool::Color([200, 200, 200]))
			},
		);
		assert!(s.region(2, 0, 0, 1, 1)[0] > 50);
		s.end_step();
		s.undo();
		assert_eq!(s.region(2, 0, 0, 1, 1)[0], 50);
	}
	#[test]
	fn dxt1_block_decodes() {
		// c0 = red (0xF800), c1 = blue (0x001F), c0 > c1: 4 colors. Indices: pixel 0 = c0, pixel 1 = c1, pixel 2 = 2/3 c0 + 1/3 c1.
		let block = [0x00, 0xF8, 0x1F, 0x00, 0b10_01_00, 0, 0, 0];
		let rgb = decode_dxt(paa::Format::Dxt1, 4, 4, &block).unwrap();
		assert_eq!(&rgb[..9], &[255, 0, 0, 0, 0, 255, 170, 0, 85]);
		assert_eq!(&rgb[9..12], &[255, 0, 0]);
	}
}
#[cfg(test)]
mod bench {
	use super::*;
	#[test]
	#[ignore]
	fn stroke_speed() {
		let mut s = Sat::from_fn(16384, 16384, |x, y| [(x % 256) as u8, (y % 256) as u8, 7]);
		s.region(5, 0, 0, 512, 512);
		for (tool, radius) in [(Tool::Color([200, 0, 0]), 30.0), (Tool::Clone([-300.0, 100.0]), 30.0), (Tool::Smooth, 30.0), (Tool::Color([0, 200, 0]), 400.0), (Tool::Clone([-900.0, 100.0]), 400.0)] {
			let b = Brush {
				radius,
				hardness: 0.5,
				opacity: 0.8,
				tool,
			};
			let t = std::time::Instant::now();
			for i in 0..50 {
				let x = 5000.0 + i as f64 * 20.0;
				s.line([x, 5000.0], [x + 20.0, 5000.0], &b);
			}
			let paint = t.elapsed().as_secs_f64() * 1000.0 / 50.0;
			s.end_step();
			let t = std::time::Instant::now();
			let _ = s.region(0, 9 * 512, 9 * 512, 512, 512);
			let l0 = t.elapsed().as_secs_f64() * 1000.0;
			let t = std::time::Instant::now();
			let _ = s.region(5, 0, 0, 512, 512);
			let top = t.elapsed().as_secs_f64() * 1000.0;
			eprintln!("{tool:?} radius {radius}: {paint:.2} ms for each 20 px segment, region level 0 {l0:.2} ms, top level after the change {top:.2} ms");
		}
	}
}
