//! Heightmap for editing: one f32 for each cell in a tile store (4 bytes for each pixel, see tilestore.rs). Row 0 is the north row (the ASC order).
//! Positions of the tools are local meters (x east, y north, from the south-west corner): cell (c, r) is at x = c * cellsize,
//! y = (nrows - 1 - r) * cellsize, as in the 3D view.
//! The ASC export writes each row that did not change with its original text, so a round trip without edits gives the same bytes.
use crate::asc::{self, Asc};
use crate::tiles::Rows;
pub use crate::tilestore::Rect;
use crate::tilestore::{write_atomic, Builder, Store, TILE};
use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// The text of the source ASC: the header, the byte range of each row (with its line end), and the text after the last row.
struct Source {
	text: String,
	header_end: usize,
	rows: Vec<(usize, usize)>,
	tail: usize,
	nl: &'static str,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Tool {
	/// Add `strength` meters at the brush centre for each dab.
	Raise,
	Lower,
	/// Blend to the mean of the 3 x 3 cells. Strength 0 to 1.
	Smooth,
	/// Blend to this height. Strength 0 to 1.
	Flatten(f32),
	/// Blend to the plane through two points (x, y, height in meters). The plane is level across the line from the first point to the second.
	Plane([f64; 3], [f64; 3]),
	/// Add value noise of this size in meters. Strength is the amplitude in meters for each dab.
	Noise(f64, u32),
}

#[derive(Debug, Clone, Copy)]
pub struct Brush {
	/// Radius in meters.
	pub radius: f64,
	/// 0 to 1. The part of the radius with full strength. The rest falls smoothly to 0.
	pub hardness: f64,
	pub strength: f64,
	pub tool: Tool,
}

/// Height image for the stamp tool: values from 0 to 1.
pub struct Stamp {
	pub width: usize,
	pub height: usize,
	pub v: Vec<f32>,
}

impl Stamp {
	/// Read a PNG or a 24-bit BMP. The value is the mean of red, green, and blue.
	pub fn load(path: &Path) -> Result<Stamp, String> {
		let mut rows = Rows::open(path)?;
		let (w, h) = (rows.width as usize, rows.height as usize);
		let mut v = Vec::with_capacity(w * h);
		for y in 0..h as u32 {
			rows.fill_to(y)?;
			v.extend(rows.row(y).chunks_exact(3).map(|p| (p[0] as f32 + p[1] as f32 + p[2] as f32) / 765.0));
			rows.drop_before(y + 1);
		}
		Ok(Stamp { width: w, height: h, v })
	}
	/// Bilinear value at (u, v) from 0 to 1. Outside is 0.
	fn at(&self, u: f64, v: f64) -> f64 {
		if !(0.0..=1.0).contains(&u) || !(0.0..=1.0).contains(&v) {
			return 0.0;
		}
		let (fx, fy) = (u * (self.width - 1) as f64, v * (self.height - 1) as f64);
		let (x0, y0) = ((fx as usize).min(self.width.saturating_sub(2)), (fy as usize).min(self.height.saturating_sub(2)));
		let (x1, y1) = ((x0 + 1).min(self.width - 1), (y0 + 1).min(self.height - 1));
		let (ax, ay) = (fx - x0 as f64, fy - y0 as f64);
		let p = |x: usize, y: usize| self.v[y * self.width + x] as f64;
		(p(x0, y0) * (1.0 - ax) + p(x1, y0) * ax) * (1.0 - ay) + (p(x0, y1) * (1.0 - ax) + p(x1, y1) * ax) * ay
	}
}

/// A second heightmap for the Blend brush. The user puts it on the map by hand (see `Place`). The brush blends the terrain to it.
pub struct Reference {
	pub ncols: usize,
	pub nrows: usize,
	pub cellsize: f64,
	/// The corner of its own file (map coordinates).
	pub xll: f64,
	pub yll: f64,
	nodata: f32,
	/// Heights, row by row. Row 0 is the north row.
	v: Vec<f32>,
}

/// The position of the reference on the map: its middle (local meters), the turn (degrees, counterclockwise), the scale
/// (horizontal only), and the height offset (meters added to the reference).
#[derive(Debug, Clone, Copy, serde::Deserialize, serde::Serialize)]
pub struct Place {
	pub x: f64,
	pub y: f64,
	pub turn: f64,
	pub scale: f64,
	pub offset: f64,
}

impl Reference {
	pub fn from_asc(a: &Asc) -> Result<Reference, String> {
		if a.ncols < 2 || a.nrows < 2 {
			return Err("the reference heightmap must have 2 x 2 cells or more".into());
		}
		Ok(Reference { ncols: a.ncols, nrows: a.nrows, cellsize: a.cellsize, xll: a.xll, yll: a.yll, nodata: a.nodata as f32, v: a.data.clone() })
	}
	/// Width and height in meters (scale 1).
	pub fn size(&self) -> (f64, f64) {
		((self.ncols - 1) as f64 * self.cellsize, (self.nrows - 1) as f64 * self.cellsize)
	}
	/// Meters from the southwest corner of the reference, for a point of the map (local meters).
	fn local(&self, p: &Place, x: f64, y: f64) -> (f64, f64) {
		let (s, c) = (-p.turn.to_radians()).sin_cos();
		let (dx, dy) = ((x - p.x) / p.scale, (y - p.y) / p.scale);
		let (w, h) = self.size();
		(dx * c - dy * s + w / 2.0, dx * s + dy * c + h / 2.0)
	}
	/// The point of the map (local meters) for meters from the southwest corner of the reference.
	fn map(&self, p: &Place, u: f64, v: f64) -> (f64, f64) {
		let (s, c) = p.turn.to_radians().sin_cos();
		let (w, h) = self.size();
		let (dx, dy) = ((u - w / 2.0) * p.scale, (v - h / 2.0) * p.scale);
		(p.x + dx * c - dy * s, p.y + dx * s + dy * c)
	}
	/// Height of the reference (bilinear, without the offset) at a point of the map. None outside or at a no-data cell.
	pub fn at(&self, p: &Place, x: f64, y: f64) -> Option<f64> {
		let (u, v) = self.local(p, x, y);
		let (fx, fy) = (u / self.cellsize, v / self.cellsize);
		if !(0.0..=(self.ncols - 1) as f64).contains(&fx) || !(0.0..=(self.nrows - 1) as f64).contains(&fy) {
			return None;
		}
		let (x0, y0) = ((fx as usize).min(self.ncols - 2), (fy as usize).min(self.nrows - 2));
		let (ax, ay) = (fx - x0 as f64, fy - y0 as f64);
		let g = |c: usize, r: usize| self.v[(self.nrows - 1 - r) * self.ncols + c];
		let q = [g(x0, y0), g(x0 + 1, y0), g(x0, y0 + 1), g(x0 + 1, y0 + 1)];
		if q.contains(&self.nodata) {
			return None;
		}
		let q = q.map(f64::from);
		Some((q[0] * (1.0 - ax) + q[1] * ax) * (1.0 - ay) + (q[2] * (1.0 - ax) + q[3] * ax) * ay)
	}
	/// A smaller copy for the preview in the 3D view: at most `max` values on each side, row 0 is the north row. A no-data cell gets
	/// the lowest height.
	pub fn preview(&self, max: usize) -> (usize, usize, Vec<f32>) {
		let step = self.ncols.max(self.nrows).div_ceil(max.max(2)).max(1);
		let (w, h) = ((self.ncols - 1) / step + 1, (self.nrows - 1) / step + 1);
		let low = self.v.iter().copied().filter(|&v| v != self.nodata).fold(f32::INFINITY, f32::min);
		let low = if low.is_finite() { low } else { 0.0 };
		let mut out = Vec::with_capacity(w * h);
		for r in 0..h {
			for c in 0..w {
				let v = self.v[(r * step).min(self.nrows - 1) * self.ncols + (c * step).min(self.ncols - 1)];
				out.push(if v == self.nodata { low } else { v });
			}
		}
		(w, h, out)
	}
}

/// Strength from 1 (centre and hard part) to 0 (edge) with a smooth curve. d is 0 to 1 of the radius.
fn falloff(d: f64, hard: f64) -> f64 {
	if d >= 1.0 {
		return 0.0;
	}
	if d <= hard {
		return 1.0;
	}
	let t = (d - hard) / (1.0 - hard);
	1.0 - t * t * (3.0 - 2.0 * t)
}

/// Value noise from -1 to 1 (lattice units).
fn noise(seed: u32, x: f64, y: f64) -> f64 {
	let v = |i: i64, j: i64| crate::mask::rnd(i as u32, j as u32, seed);
	let (i, j) = (x.floor(), y.floor());
	let s = |t: f64| t * t * (3.0 - 2.0 * t);
	let (u, w) = (s(x - i), s(y - j));
	let (i, j) = (i as i64, j as i64);
	((v(i, j) * (1.0 - u) + v(i + 1, j) * u) * (1.0 - w) + (v(i, j + 1) * (1.0 - u) + v(i + 1, j + 1) * u) * w) * 2.0 - 1.0
}

/// The outline of an object on the ground (local meters, convex), and the height of the ground under it. See `Heights::pads`.
#[derive(Debug, Clone, serde::Deserialize)]
pub struct Pad {
	pub ring: Vec<[f64; 2]>,
	pub level: f64,
}

/// The distance between two convex rings, 0 when they touch or overlap.
fn convex_dist(a: &[[f64; 2]], b: &[[f64; 2]]) -> f64 {
	let edges = |r: &[[f64; 2]]| -> Vec<[[f64; 2]; 2]> { (0..r.len()).map(|i| [r[i], r[(i + 1) % r.len()]]).collect() };
	let (ea, eb) = (edges(a), edges(b));
	// Separating axis test: no gap across an edge of a or b is an overlap.
	let gap = ea.iter().chain(&eb).any(|[p, q]| {
		let n = [q[1] - p[1], p[0] - q[0]];
		let span = |r: &[[f64; 2]]| r.iter().map(|v| v[0] * n[0] + v[1] * n[1]).fold((f64::MAX, f64::MIN), |(lo, hi), v| (lo.min(v), hi.max(v)));
		let ((a0, a1), (b0, b1)) = (span(a), span(b));
		a1 < b0 || b1 < a0
	});
	if !gap {
		return 0.0;
	}
	let near = |pts: &[[f64; 2]], edges: &[[[f64; 2]; 2]]| pts.iter().flat_map(|p| edges.iter().map(move |e| crate::mask::seg_dist(*p, e[0], e[1]).0)).fold(f64::MAX, f64::min);
	near(a, &eb).min(near(b, &ea))
}

pub struct Heights {
	pub ncols: usize,
	pub nrows: usize,
	pub xll: f64,
	pub yll: f64,
	pub cellsize: f64,
	pub nodata: f64,
	/// The header lines (for an export without a source text).
	pub header: Vec<String>,
	/// Decimal places of the values in the source, or 2.
	pub decimals: usize,
	pub s: Store,
	source: Option<Source>,
	/// The `source.asc` of the project folder that the heights came from (see `load`). The tool reads it only for the ASC export.
	lazy: Option<PathBuf>,
}

fn build(ncols: usize, nrows: usize, data: &[f32]) -> Store {
	let mut b = Builder::new(ncols as u32, nrows as u32, 4);
	let mut row = vec![0u8; ncols * 4];
	for (r, vals) in data.chunks(ncols).enumerate() {
		for (c, v) in vals.iter().enumerate() {
			row[c * 4..c * 4 + 4].copy_from_slice(&v.to_le_bytes());
		}
		b.row(r as u32, &row);
	}
	b.finish()
}

/// Fewest decimals of the rows that the ASC export formats.
const MIN_DECIMALS: usize = 2;

impl Heights {
	/// Heights without a source text (for example from a WRP). The export formats all rows.
	pub fn from_asc(a: &Asc) -> Heights {
		Heights {
			ncols: a.ncols,
			nrows: a.nrows,
			xll: a.xll,
			yll: a.yll,
			cellsize: a.cellsize,
			nodata: a.nodata,
			header: a.header.clone(),
			decimals: 2,
			s: build(a.ncols, a.nrows, &a.data),
			source: None,
			lazy: None,
		}
	}
	/// Read the text of an ASC file. The export keeps the rows that do not change.
	pub fn parse(text: String) -> Result<Heights, String> {
		let a = asc::parse(&text)?;
		let mut h = Heights::from_asc(&a);
		// Line starts. The ASC has the header lines, then one line for each row.
		let n = a.header.len();
		let mut starts = vec![0usize];
		starts.extend(text.match_indices('\n').map(|(i, _)| i + 1));
		if starts.len() < n + 1 + a.nrows {
			starts.push(text.len());
		}
		let rows: Vec<(usize, usize)> = (0..a.nrows).map(|r| (starts[n + r], starts[n + 1 + r].min(text.len()))).collect();
		let nl = if text[..starts[1]].ends_with("\r\n") { "\r\n" } else { "\n" };
		// The most decimals in the first rows (a value can have less, for example 3 for 3.00), at least 2: a brush changes a height by
		// less than 0.1 m.
		let places = |v: &str| v.split_once('.').map_or(0, |(_, d)| d.bytes().take_while(u8::is_ascii_digit).count());
		h.decimals = rows.iter().take(16).flat_map(|r| text[r.0..r.1].split_whitespace()).map(places).max().unwrap_or(0).clamp(MIN_DECIMALS, 9);
		h.source = Some(Source {
			header_end: starts[n],
			tail: rows[a.nrows - 1].1,
			rows,
			nl,
			text,
		});
		Ok(h)
	}
	/// Load heights that were saved (`save_bin`) on top of their source. The source stays the base for the export.
	pub fn with_values(mut self, data: &[f32]) -> Result<Heights, String> {
		if data.len() != self.ncols * self.nrows {
			return Err(format!("the heights have {} values, the ASC has {} x {}", data.len(), self.ncols, self.nrows));
		}
		let cur = build(self.ncols, self.nrows, data);
		// Tiles with the same values as the source keep sharing memory with it.
		let tiles = cur.tiles.iter().zip(&self.s.orig).map(|(c, o)| if c == o { o.clone() } else { c.clone() }).collect();
		self.s.tiles = tiles;
		Ok(self)
	}
	pub fn get(&self, c: usize, r: usize) -> f32 {
		let p = self.s.get(c as u32, r as u32);
		f32::from_le_bytes([p[0], p[1], p[2], p[3]])
	}
	/// All values, row by row (row 0 is the north row).
	pub fn values(&self) -> Vec<f32> {
		self.region(0, 0, self.ncols, self.nrows)
	}
	/// Values of a rectangle of cells, row by row.
	pub fn region(&self, c0: usize, r0: usize, w: usize, h: usize) -> Vec<f32> {
		let mut out = Vec::with_capacity(w * h);
		for r in r0..(r0 + h).min(self.nrows) {
			for c in c0..(c0 + w).min(self.ncols) {
				out.push(self.get(c, r));
			}
		}
		out
	}
	/// Values of a rectangle of cells before the last undo step.
	pub fn region_before(&self, c0: usize, r0: usize, w: usize, h: usize) -> Vec<f32> {
		let mut out = self.region(c0, r0, w, h);
		let (c1, r1) = ((c0 + w).min(self.ncols), (r0 + h).min(self.nrows));
		self.s.last_before([c0, r0, c1, r1].map(|v| v as u32), |x, y, b| out[(y as usize - r0) * (c1 - c0) + x as usize - c0] = f32::from_le_bytes([b[0], b[1], b[2], b[3]]));
		out
	}
	/// Height at local meters (bilinear), the same as the 3D view. Points outside use the nearest edge.
	pub fn at(&self, x: f64, y: f64) -> f64 {
		let fx = (x / self.cellsize).clamp(0.0, (self.ncols - 1) as f64);
		let fy = (y / self.cellsize).clamp(0.0, (self.nrows - 1) as f64);
		let x0 = (fx.floor() as usize).min(self.ncols - 2);
		let y0 = (fy.floor() as usize).min(self.nrows - 2);
		let (ax, ay) = (fx - x0 as f64, fy - y0 as f64);
		let h = |c: usize, r: usize| self.get(c, self.nrows - 1 - r) as f64;
		(h(x0, y0) * (1.0 - ax) + h(x0 + 1, y0) * ax) * (1.0 - ay) + (h(x0, y0 + 1) * (1.0 - ax) + h(x0 + 1, y0 + 1) * ax) * ay
	}
	/// Height at local meters on the triangles of the terrain (diagonal from (i + 1, j) to (i, j + 1), as in the game and the 3D view).
	/// `v`: see `values`. Next to a NODATA cell: the value of the nearest point.
	fn mesh_at(&self, v: &[f32], x: f64, y: f64) -> f32 {
		let fx = (x / self.cellsize).clamp(0.0, (self.ncols - 1) as f64);
		let fy = (y / self.cellsize).clamp(0.0, (self.nrows - 1) as f64);
		let x0 = (fx.floor() as usize).min(self.ncols - 2);
		let y0 = (fy.floor() as usize).min(self.nrows - 2);
		let (ax, ay) = (fx - x0 as f64, fy - y0 as f64);
		let h = |c: usize, r: usize| v[(self.nrows - 1 - r) * self.ncols + c];
		let (se, nw) = (h(x0 + 1, y0), h(x0, y0 + 1));
		// The third corner, and the weights of the corners at the south-east and the north-west.
		let (o, we, wn) = if ax + ay <= 1.0 { (h(x0, y0), ax, ay) } else { (h(x0 + 1, y0 + 1), 1.0 - ay, 1.0 - ax) };
		if [o, se, nw].contains(&(self.nodata as f32)) {
			return h(x0 + ax.round() as usize, y0 + ay.round() as usize);
		}
		let o = o as f64;
		(o + we * (se as f64 - o) + wn * (nw as f64 - o)) as f32
	}
	/// The heights of a square map on a grid of `n` x `n` points, with the same map size. The new points are on the triangles of the old
	/// terrain, so a grid with 2, 4, ... times the points has exactly the same shape. A smaller grid loses detail. The new heights have
	/// no undo steps and no source text.
	pub fn resized(&self, n: usize) -> Result<Heights, String> {
		if self.ncols != self.nrows {
			return Err(format!("the heightmap must be square. It is {} x {} points.", self.ncols, self.nrows));
		}
		if n < 2 || n * n > 1 << 28 {
			return Err(format!("a grid of {n} x {n} points is not possible"));
		}
		let cell = self.ncols as f64 * self.cellsize / n as f64;
		let v = self.values();
		let south: Vec<f32> = (0..n * n).map(|i| self.mesh_at(&v, (i % n) as f64 * cell, (i / n) as f64 * cell)).collect();
		let mut a = Asc::from_south_rows(n, n, &south, self.xll, self.yll, cell);
		a.nodata = self.nodata;
		if let Some(l) = a.header.last_mut() {
			*l = format!("NODATA_value {}", self.nodata);
		}
		let mut h = Heights::from_asc(&a);
		h.decimals = self.decimals;
		Ok(h)
	}
	/// Set the cells, then keep the changed area for undo. Returns the changed area in cells.
	fn write(&mut self, writes: Vec<(usize, usize, f32)>) -> Option<Rect> {
		let mut dirty: Option<Rect> = None;
		for (c, r, v) in writes {
			let (t, o) = self.s.index(c as u32, r as u32);
			let b = v.to_le_bytes();
			if self.s.tiles[t][o * 4..o * 4 + 4] != b {
				self.s.tile_mut(t)[o * 4..o * 4 + 4].copy_from_slice(&b);
				let (c, r) = (c as u32, r as u32);
				dirty = Some(dirty.map_or([c, r, c + 1, r + 1], |d| [d[0].min(c), d[1].min(r), d[2].max(c + 1), d[3].max(r + 1)]));
			}
		}
		if let Some(d) = dirty {
			self.s.mark(d);
		}
		dirty
	}
	/// Cells in a circle around local meters: column, row, position, and the strength of the falloff.
	fn cells(&self, cx: f64, cy: f64, radius: f64, hard: f64) -> Vec<(usize, usize, f64, f64, f64)> {
		let cs = self.cellsize;
		let top = (self.nrows - 1) as f64;
		let (c0, c1) = (((cx - radius) / cs).floor().max(0.0) as usize, (((cx + radius) / cs).ceil().max(0.0) as usize).min(self.ncols - 1));
		let (y0, y1) = (((cy - radius) / cs).floor().max(0.0), ((cy + radius) / cs).ceil().min(top));
		let mut out = Vec::new();
		if y0 > y1 || c0 > c1 {
			return out;
		}
		for ry in y0 as usize..=y1 as usize {
			let (y, r) = (ry as f64 * cs, (top as usize) - ry);
			for c in c0..=c1 {
				let x = c as f64 * cs;
				let w = falloff(((x - cx).powi(2) + (y - cy).powi(2)).sqrt() / radius.max(1e-9), hard);
				if w > 0.0 {
					out.push((c, r, x, y, w));
				}
			}
		}
		out
	}
	/// One dab of a brush at local meters. Returns the changed area in cells.
	pub fn dab(&mut self, cx: f64, cy: f64, b: &Brush) -> Option<Rect> {
		let hard = b.hardness.clamp(0.0, 1.0);
		let k = b.strength;
		let nodata = self.nodata as f32;
		// Read first, then write: smooth reads the cells before this dab.
		let writes = self
			.cells(cx, cy, b.radius, hard)
			.into_iter()
			.filter_map(|(c, r, x, y, w)| {
				let h = self.get(c, r);
				if h == nodata {
					return None;
				}
				let target = |t: f64| (h as f64 + (t - h as f64) * (w * k).clamp(0.0, 1.0)) as f32;
				let v = match b.tool {
					Tool::Raise => (h as f64 + k * w) as f32,
					Tool::Lower => (h as f64 - k * w) as f32,
					Tool::Flatten(t) => target(t as f64),
					Tool::Plane(a, z) => {
						let (dx, dy) = (z[0] - a[0], z[1] - a[1]);
						let len2 = (dx * dx + dy * dy).max(1e-9);
						let t = ((x - a[0]) * dx + (y - a[1]) * dy) / len2;
						target(a[2] + (z[2] - a[2]) * t)
					}
					Tool::Smooth => {
						let mut sum = 0.0;
						for j in -1..=1i64 {
							for i in -1..=1i64 {
								let cc = (c as i64 + i).clamp(0, self.ncols as i64 - 1) as usize;
								let rr = (r as i64 + j).clamp(0, self.nrows as i64 - 1) as usize;
								sum += self.get(cc, rr) as f64;
							}
						}
						target(sum / 9.0)
					}
					Tool::Noise(size, seed) => (h as f64 + k * w * noise(seed, x / size.max(1e-6), y / size.max(1e-6))) as f32,
				};
				Some((c, r, v))
			})
			.collect();
		self.write(writes)
	}
	/// Dabs along a line, a quarter of the radius apart.
	pub fn line(&mut self, a: [f64; 2], z: [f64; 2], b: &Brush) -> Option<Rect> {
		crate::mask::line(a, z, b.radius, |x, y| self.dab(x, y, b))
	}
	/// One dab of the Blend brush: the cells go to the height of the reference plus its offset. Strength 0 to 1. Cells outside the
	/// reference do not change.
	pub fn blend(&mut self, cx: f64, cy: f64, radius: f64, hardness: f64, strength: f64, rf: &Reference, p: &Place) -> Option<Rect> {
		let nodata = self.nodata as f32;
		let writes = self
			.cells(cx, cy, radius, hardness.clamp(0.0, 1.0))
			.into_iter()
			.filter_map(|(c, r, x, y, w)| {
				let h = self.get(c, r);
				let t = rf.at(p, x, y)? + p.offset;
				(h != nodata).then(|| (h as f64 + (t - h as f64) * (w * strength).clamp(0.0, 1.0)) as f32).map(|v| (c, r, v))
			})
			.collect();
		self.write(writes)
	}
	/// Blend dabs along a line, a quarter of the radius apart.
	#[allow(clippy::too_many_arguments)]
	pub fn blend_line(&mut self, a: [f64; 2], z: [f64; 2], radius: f64, hardness: f64, strength: f64, rf: &Reference, p: &Place) -> Option<Rect> {
		crate::mask::line(a, z, radius, |x, y| self.blend(x, y, radius, hardness, strength, rf, p))
	}
	/// The offset that puts the reference on the terrain: at a point (local meters), or else the median difference over the part of the
	/// reference that is on the map. None when the reference is not on the map there.
	pub fn reference_offset(&self, rf: &Reference, p: &Place, at: Option<[f64; 2]>) -> Option<f64> {
		let place = Place { offset: 0.0, ..*p };
		let (mw, mh) = ((self.ncols - 1) as f64 * self.cellsize, (self.nrows - 1) as f64 * self.cellsize);
		let diff = |x: f64, y: f64| ((0.0..=mw).contains(&x) && (0.0..=mh).contains(&y)).then(|| rf.at(&place, x, y).map(|r| self.at(x, y) - r)).flatten();
		if let Some([x, y]) = at {
			return diff(x, y);
		}
		let (w, h) = rf.size();
		const N: usize = 96;
		let mut d: Vec<f64> = (0..N * N)
			.filter_map(|i| {
				let (u, v) = (((i % N) as f64 + 0.5) / N as f64 * w, ((i / N) as f64 + 0.5) / N as f64 * h);
				let (x, y) = rf.map(&place, u, v);
				diff(x, y)
			})
			.collect();
		if d.is_empty() {
			return None;
		}
		let mid = d.len() / 2;
		Some(*d.select_nth_unstable_by(mid, f64::total_cmp).1)
	}
	/// Put a stamp at local meters. It covers `size` x `size` meters. Each cell gets `height` meters times the stamp value:
	/// added, or (`max`) the higher of the cell and the base height plus the stamp. This is one undo step.
	#[allow(clippy::too_many_arguments)]
	pub fn stamp(&mut self, cx: f64, cy: f64, st: &Stamp, size: f64, height: f64, max: bool, base: f64) -> Option<Rect> {
		self.end_step();
		let half = size / 2.0;
		let writes = self
			.cells(cx, cy, half * std::f64::consts::SQRT_2 + self.cellsize, 1.0)
			.into_iter()
			.filter_map(|(c, r, x, y, _)| {
				let s = st.at((x - cx + half) / size, (cy + half - y) / size);
				let h = self.get(c, r) as f64;
				if s <= 0.0 || h == self.nodata {
					return None;
				}
				Some((c, r, if max { h.max(base + s * height) } else { h + s * height } as f32))
			})
			.collect();
		let r = self.write(writes);
		self.end_step();
		r
	}
	/// Flatten the cells inside a polygon (local meters) to a height (None: the mean of the cells inside). Outside the polygon,
	/// the change falls smoothly to 0 across `feather` meters. This is one undo step.
	pub fn flatten_polygon(&mut self, ring: &[[f64; 2]], target: Option<f64>, feather: f64) -> Option<Rect> {
		self.end_step();
		let r = self.flatten_step(ring, target, feather);
		self.end_step();
		r
	}
	/// Flatten each polygon to the mean height inside it (building pads), as one undo step. See `flatten_polygon`.
	pub fn flatten_polygons(&mut self, rings: &[Vec<[f64; 2]>], feather: f64) -> Option<Rect> {
		self.end_step();
		let r = rings.iter().filter_map(|ring| self.flatten_step(ring, None, feather)).fold(None, |a, b| Some(crate::tilestore::union(a, b)));
		self.end_step();
		r
	}
	fn flatten_step(&mut self, ring: &[[f64; 2]], target: Option<f64>, feather: f64) -> Option<Rect> {
		if ring.len() < 3 {
			return None;
		}
		let inside = |p: [f64; 2]| {
			let mut c = false;
			for (i, a) in ring.iter().enumerate() {
				let z = ring[(i + 1) % ring.len()];
				if (a[1] > p[1]) != (z[1] > p[1]) && p[0] < a[0] + (p[1] - a[1]) / (z[1] - a[1]) * (z[0] - a[0]) {
					c = !c;
				}
			}
			c
		};
		let edge = |p: [f64; 2]| (0..ring.len()).map(|i| crate::mask::seg_dist(p, ring[i], ring[(i + 1) % ring.len()]).0).fold(f64::MAX, f64::min);
		let (lo, hi) = ring
			.iter()
			.fold(([f64::MAX; 2], [f64::MIN; 2]), |(lo, hi), p| ([lo[0].min(p[0]), lo[1].min(p[1])], [hi[0].max(p[0]), hi[1].max(p[1])]));
		let f = feather.max(0.0);
		let r = ((hi[0] - lo[0]).max(hi[1] - lo[1]) / 2.0 + f) * std::f64::consts::SQRT_2 + self.cellsize;
		let cells = self.cells((lo[0] + hi[0]) / 2.0, (lo[1] + hi[1]) / 2.0, r, 1.0);
		let mut weights = Vec::new();
		let (mut sum, mut n) = (0.0, 0usize);
		for (c, row, x, y, _) in cells {
			let h = self.get(c, row) as f64;
			if h == self.nodata {
				continue;
			}
			if inside([x, y]) {
				sum += h;
				n += 1;
				weights.push((c, row, h, 1.0));
			} else if f > 0.0 {
				let d = edge([x, y]);
				if d < f {
					let t = d / f;
					weights.push((c, row, h, 1.0 - t * t * (3.0 - 2.0 * t)));
				}
			}
		}
		let t = target.unwrap_or(if n > 0 { sum / n as f64 } else { return None });
		self.write(weights.into_iter().map(|(c, row, h, w)| (c, row, (h + (t - h) * w) as f32)).collect())
	}
	/// Put the ground at the level of each pad, as one undo step. All terrain triangles that touch the outline (or are not more than `grow`
	/// meters from it) become flat, also when the cells are larger than the pad. Then the change falls smoothly to 0 across `feather`
	/// meters. Where flat pads meet, the lowest level counts, so that no ground goes above the floor of an object.
	pub fn pads(&mut self, pads: &[Pad], grow: f64, feather: f64) -> Option<Rect> {
		self.end_step();
		let (cs, grow, f) = (self.cellsize, grow.max(0.0), feather.max(0.0));
		// For each point: the lowest flat level, the largest feather weight, the sum of the weights, and the sum of weight x level.
		let mut points: std::collections::HashMap<(usize, usize), (Option<f64>, f64, f64, f64)> = std::collections::HashMap::new();
		for p in pads.iter().filter(|p| p.ring.len() >= 3 && p.level.is_finite()) {
			let reach = grow + f + cs;
			let range = |k: usize, n: usize| {
				let (lo, hi) = p.ring.iter().fold((f64::MAX, f64::MIN), |(lo, hi), q| (lo.min(q[k]), hi.max(q[k])));
				(((lo - reach) / cs).ceil().max(0.0) as usize)..(((hi + reach) / cs).floor() + 1.0).clamp(0.0, n as f64) as usize
			};
			for j in range(1, self.nrows) {
				for c in range(0, self.ncols) {
					let (x, y) = (c as f64 * cs, j as f64 * cs);
					// The triangles at this point (see mesh_at for the diagonal).
					let around = [[1.0, 0.0], [0.0, 1.0], [-1.0, 1.0], [-1.0, 0.0], [0.0, -1.0], [1.0, -1.0]].map(|o| [x + o[0] * cs, y + o[1] * cs]);
					let far = convex_dist(&around, &p.ring) - grow;
					let e = (far <= 0.0 || far < f).then(|| points.entry((c, self.nrows - 1 - j)).or_default());
					match e {
						Some(e) if far <= 0.0 => e.0 = Some(e.0.map_or(p.level, |l| l.min(p.level))),
						Some(e) => {
							let t = far / f;
							let w = 1.0 - t * t * (3.0 - 2.0 * t);
							*e = (e.0, e.1.max(w), e.2 + w, e.3 + w * p.level);
						}
						None => {}
					}
				}
			}
		}
		let writes = points
			.into_iter()
			.filter_map(|((c, r), (flat, w, sum, levels))| {
				let h = self.get(c, r) as f64;
				(h != self.nodata).then(|| (c, r, flat.unwrap_or_else(|| h + (levels / sum - h) * w) as f32))
			})
			.collect();
		let r = self.write(writes);
		self.end_step();
		r
	}
	/// Cut or fill the terrain along a line (local meters), for a road or a runway. The target height is the terrain on the centre
	/// line, smoothed along the line with a mean over `smooth` meters. Full change inside `width` / 2, then a smooth fall across `feather`.
	/// This is one undo step.
	/// `max_slope` limits the grade along the line (0.12 is 12 %; 0 or less: no limit). `max_tilt` is the cross slope that stays
	/// (0: flat across the road; a cell keeps its height difference to the centre up to max_tilt x its distance from the centre).
	pub fn road(&mut self, line: &[[f64; 2]], width: f64, feather: f64, smooth: f64, max_slope: f64, max_tilt: f64) -> Option<Rect> {
		self.roads(&[line.to_vec()], width, feather, smooth, max_slope, max_tilt)
	}
	/// `road` for more lines, as one undo step. The lines are done in order (a later line changes the cells of an earlier one).
	pub fn roads(&mut self, lines: &[Vec<[f64; 2]>], width: f64, feather: f64, smooth: f64, max_slope: f64, max_tilt: f64) -> Option<Rect> {
		self.end_step();
		let mut dirty = None;
		for line in lines {
			if let Some(r) = self.road_step(line, width, feather, smooth, max_slope, max_tilt) {
				dirty = Some(crate::tilestore::union(dirty, r));
			}
		}
		self.end_step();
		dirty
	}
	fn road_step(&mut self, line: &[[f64; 2]], width: f64, feather: f64, smooth: f64, max_slope: f64, max_tilt: f64) -> Option<Rect> {
		if line.len() < 2 {
			return None;
		}
		// Centre profile: one sample each cell along the line (distance from the start, height).
		let mut prof: Vec<(f64, f64)> = Vec::new();
		let mut at = vec![0.0];
		for w in line.windows(2) {
			let len = ((w[1][0] - w[0][0]).powi(2) + (w[1][1] - w[0][1]).powi(2)).sqrt();
			let n = (len / self.cellsize).ceil().max(1.0) as usize;
			let s0 = *at.last().unwrap();
			for i in 0..n {
				let t = i as f64 / n as f64;
				prof.push((s0 + len * t, self.at(w[0][0] + (w[1][0] - w[0][0]) * t, w[0][1] + (w[1][1] - w[0][1]) * t)));
			}
			at.push(s0 + len);
		}
		let z = line[line.len() - 1];
		prof.push((*at.last().unwrap(), self.at(z[0], z[1])));
		let half = smooth.max(0.0) / 2.0;
		let (mut a, mut b, mut sum) = (0usize, 0usize, 0.0);
		let smoothed: Vec<f64> = (0..prof.len())
			.map(|i| {
				while b < prof.len() && prof[b].0 <= prof[i].0 + half {
					sum += prof[b].1;
					b += 1;
				}
				while prof[a].0 < prof[i].0 - half {
					sum -= prof[a].1;
					a += 1;
				}
				sum / (b - a) as f64
			})
			.collect();
		// Grade limit: forward, then backward. After the backward pass each pair of samples keeps the limit.
		let mut smoothed = smoothed;
		if max_slope > 0.0 {
			for i in 1..prof.len() {
				let g = max_slope * (prof[i].0 - prof[i - 1].0);
				smoothed[i] = smoothed[i].clamp(smoothed[i - 1] - g, smoothed[i - 1] + g);
			}
			for i in (0..prof.len() - 1).rev() {
				let g = max_slope * (prof[i + 1].0 - prof[i].0);
				smoothed[i] = smoothed[i].clamp(smoothed[i + 1] - g, smoothed[i + 1] + g);
			}
		}
		let target = |s: f64| {
			let k = prof.partition_point(|p| p.0 <= s).clamp(1, prof.len() - 1);
			let (p0, p1) = (prof[k - 1], prof[k]);
			let t = if p1.0 > p0.0 { ((s - p0.0) / (p1.0 - p0.0)).clamp(0.0, 1.0) } else { 0.0 };
			smoothed[k - 1] + (smoothed[k] - smoothed[k - 1]) * t
		};
		let (w2, f) = (width.max(0.0) / 2.0, feather.max(0.0));
		// The nearest segment for each cell: distance and distance along the line.
		let mut best: std::collections::HashMap<(usize, usize), (f64, f64)> = std::collections::HashMap::new();
		for (i, w) in line.windows(2).enumerate() {
			let len = at[i + 1] - at[i];
			let mid = [(w[0][0] + w[1][0]) / 2.0, (w[0][1] + w[1][1]) / 2.0];
			for (c, row, x, y, _) in self.cells(mid[0], mid[1], len / 2.0 + w2 + f + self.cellsize, 1.0) {
				let (d, t) = crate::mask::seg_dist([x, y], w[0], w[1]);
				if d < w2 + f || d <= w2 {
					let e = best.entry((c, row)).or_insert((f64::MAX, 0.0));
					if d < e.0 {
						*e = (d, at[i] + len * t);
					}
				}
			}
		}
		let writes = best
			.into_iter()
			.filter_map(|((c, row), (d, s))| {
				let h = self.get(c, row) as f64;
				if h == self.nodata {
					return None;
				}
				let k = if d <= w2 {
					1.0
				} else {
					let t = (d - w2) / f;
					1.0 - t * t * (3.0 - 2.0 * t)
				};
				let lim = max_tilt.max(0.0) * d;
				let goal = target(s) + (h - target(s)).clamp(-lim, lim);
				Some((c, row, (h + (goal - h) * k) as f32))
			})
			.collect();
		self.write(writes)
	}
	/// Add `dh` meters to all heights (not to NODATA cells), for example to move the sea level. This is one undo step.
	pub fn offset(&mut self, dh: f32) -> Option<Rect> {
		self.end_step();
		if dh == 0.0 || !dh.is_finite() {
			return None;
		}
		let nodata = self.nodata as f32;
		for t in 0..self.s.tiles.len() {
			for v in self.s.tile_mut(t).chunks_exact_mut(4) {
				let h = f32::from_le_bytes([v[0], v[1], v[2], v[3]]);
				if h != nodata {
					v.copy_from_slice(&(h + dh).to_le_bytes());
				}
			}
		}
		let r = [0, 0, self.ncols as u32, self.nrows as u32];
		self.s.mark(r);
		self.end_step();
		Some(r)
	}
	/// Set the heights of cells (column, row, height; row 0 is the north row), as one undo step.
	pub fn set_cells(&mut self, cells: Vec<(usize, usize, f32)>) -> Option<Rect> {
		self.end_step();
		let r = self.write(cells);
		self.end_step();
		r
	}
	pub fn end_step(&mut self) {
		self.s.end_step();
	}
	pub fn undo(&mut self) -> Option<Rect> {
		self.s.undo()
	}
	pub fn redo(&mut self) -> Option<Rect> {
		self.s.redo()
	}
	/// True when row r has the values of the source (the first tiles of `base`).
	fn row_unchanged(&self, r: usize, base: &Store) -> bool {
		let ty = r / TILE as usize;
		let o = (r % TILE as usize) * TILE as usize * 4;
		(0..self.s.cols as usize).all(|tx| {
			let t = ty * self.s.cols as usize + tx;
			let (cur, orig) = (&self.s.tiles[t], &base.orig[t]);
			Arc::ptr_eq(cur, orig) || cur[o..o + TILE as usize * 4] == orig[o..o + TILE as usize * 4]
		})
	}
	/// Write the ASC. Rows without a change keep the text of the source. Other rows have `decimals` decimal places (None: as in the source).
	/// The tool writes a temporary file first, then renames it.
	pub fn export_asc(&self, path: &Path, decimals: Option<usize>) -> Result<(), String> {
		let err = |e: &dyn std::fmt::Display| format!("{}: {e}", path.display());
		let dec = decimals.unwrap_or(self.decimals);
		// The source text of a project folder is read now (see `load`). Without the file, the export formats all rows.
		let read = match (&self.source, &self.lazy) {
			(None, Some(p)) if p.is_file() => {
				let h = Heights::parse(std::fs::read_to_string(p).map_err(|e| format!("{}: {e}", p.display()))?).map_err(|e| format!("{}: {e}", p.display()))?;
				if (h.ncols, h.nrows) != (self.ncols, self.nrows) {
					return Err(format!("{}: the ASC has {} x {} values, the heights have {} x {}", p.display(), h.ncols, h.nrows, self.ncols, self.nrows));
				}
				Some(h)
			}
			_ => None,
		};
		let (source, base) = match &read {
			Some(h) => (h.source.as_ref(), &h.s),
			None => (self.source.as_ref(), &self.s),
		};
		let tmp = path.with_extension("tmp.asc");
		{
			let mut w = BufWriter::with_capacity(1 << 20, std::fs::File::create(&tmp).map_err(|e| err(&e))?);
			let nl = source.map_or("\n", |s| s.nl);
			match source {
				Some(s) => w.write_all(&s.text.as_bytes()[..s.header_end]),
				None => w.write_all(self.header.iter().map(|h| format!("{h}{nl}")).collect::<String>().as_bytes()),
			}
			.map_err(|e| err(&e))?;
			let mut line = String::new();
			for r in 0..self.nrows {
				if let Some(s) = source.filter(|_| self.row_unchanged(r, base)) {
					w.write_all(&s.text.as_bytes()[s.rows[r].0..s.rows[r].1]).map_err(|e| err(&e))?;
					continue;
				}
				line.clear();
				for c in 0..self.ncols {
					if c > 0 {
						line.push(' ');
					}
					use std::fmt::Write as _;
					let _ = write!(line, "{:.dec$}", self.get(c, r));
				}
				line.push_str(nl);
				w.write_all(line.as_bytes()).map_err(|e| err(&e))?;
			}
			if let Some(s) = source {
				w.write_all(&s.text.as_bytes()[s.tail..]).map_err(|e| err(&e))?;
			}
			w.flush().map_err(|e| err(&e))?;
		}
		std::fs::rename(&tmp, path).map_err(|e| err(&e))
	}
	/// Write the heights as a Terragen file (see ter.rs). Gives the height step of the file in meters.
	pub fn export_ter(&self, path: &Path) -> Result<f64, String> {
		let (b, step) = crate::ter::write(self.ncols, self.nrows, self.cellsize, self.nodata, &self.values())?;
		write_atomic(path, &b)?;
		Ok(step)
	}
	/// Save for the project folder `dir` into the folder `to` (see saveset.rs): `source.asc` (the source text, written when `dir` does
	/// not have it, and empty when the heights have no source) and `heights.bin` (magic `TTH1`, ncols u32, nrows u32, xll, yll,
	/// cellsize, nodata f64, decimals u32, then the values as f32, row 0 north).
	pub fn save(&self, to: &Path, dir: &Path) -> Result<(), String> {
		let src = dir.join("source.asc");
		let new = to.join("source.asc");
		match (&self.source, &self.lazy) {
			(Some(s), _) if std::fs::metadata(&src).map_or(true, |m| m.len() != s.text.len() as u64) => write_atomic(&new, s.text.as_bytes())?,
			(Some(_), _) => {}
			// The source text is not in memory: copy the file of the folder that the heights came from (not onto itself).
			(None, Some(from)) if from.is_file() => {
				let len = |p: &Path| std::fs::metadata(p).map(|m| m.len()).ok();
				if from != &src && len(from) != len(&src) {
					std::fs::copy(from, &new).map_err(|e| format!("{}: {e}", new.display()))?;
				}
			}
			_ if src.is_file() => write_atomic(&new, b"")?,
			_ => {}
		}
		let mut b = Vec::with_capacity(48 + self.ncols * self.nrows * 4);
		b.extend(b"TTH1");
		b.extend((self.ncols as u32).to_le_bytes());
		b.extend((self.nrows as u32).to_le_bytes());
		for v in [self.xll, self.yll, self.cellsize, self.nodata] {
			b.extend(v.to_le_bytes());
		}
		b.extend((self.decimals as u32).to_le_bytes());
		for v in self.values() {
			b.extend(v.to_le_bytes());
		}
		write_atomic(&to.join("heights.bin"), &b)
	}
	/// Load from a project folder (see `save`). The values come from `heights.bin` only. `source.asc` is not read here: the ASC export
	/// reads it, to keep the text of the rows that did not change.
	pub fn load(dir: &Path) -> Result<Heights, String> {
		let p = dir.join("heights.bin");
		let b = std::fs::read(&p).map_err(|e| format!("{}: {e}", p.display()))?;
		if b.len() < 48 || &b[..4] != b"TTH1" {
			return Err(format!("{}: not a heights file", p.display()));
		}
		let u = |o: usize| u32::from_le_bytes(b[o..o + 4].try_into().unwrap()) as usize;
		let f = |o: usize| f64::from_le_bytes(b[o..o + 8].try_into().unwrap());
		let (ncols, nrows) = (u(4), u(8));
		if b.len() != 48 + ncols * nrows * 4 {
			return Err(format!("{}: the file size does not agree with {ncols} x {nrows} values", p.display()));
		}
		let values: Vec<f32> = b[48..].chunks_exact(4).map(|c| f32::from_le_bytes(c.try_into().unwrap())).collect();
		let mut a = Asc::from_south_rows(ncols, nrows, &values, f(12), f(20), f(28));
		a.data = values;
		a.nodata = f(36);
		let mut h = Heights::from_asc(&a);
		h.decimals = u(44).max(MIN_DECIMALS);
		// The source text (hundreds of MB for a large map) stays in its file until the ASC export needs it.
		let src = dir.join("source.asc");
		h.lazy = std::fs::metadata(&src).is_ok_and(|m| m.is_file() && m.len() > 0).then_some(src);
		Ok(h)
	}
}

#[cfg(test)]
mod tests {
	use super::*;
	const TEXT: &str = "ncols 4\r\nnrows 3\r\nxllcorner 200000.000000\r\nyllcorner 0.000000\r\ncellsize 2.000000\r\nNODATA_value -9999\r\n1.10 1.20  1.30 1.40\r\n2.00 2.00 2.00 2.00\r\n3.5 3.50 3.50 3.50\r\n";
	fn tmp(name: &str) -> std::path::PathBuf {
		std::env::temp_dir().join(format!("terrain_height_{name}_{}.asc", std::process::id()))
	}
	#[test]
	fn pads_are_flat_and_one_undo_step() {
		// 64 x 64 cells of 1 m on a slope of 30 % to the east, two pads.
		let n = 64;
		let data: Vec<f32> = (0..n * n).map(|i| (i % n) as f32 * 0.3).collect();
		let mut h = Heights::from_asc(&Asc::from_south_rows(n, n, &data, 0.0, 0.0, 1.0));
		let before = h.values();
		let pad = |x: f64| vec![[x, 20.0], [x + 10.0, 20.0], [x + 10.0, 30.0], [x, 30.0]];
		assert!(h.flatten_polygons(&[pad(10.0), pad(40.0)], 3.0).is_some());
		for x in [12.0, 42.0] {
			let (a, b) = (h.at(x, 22.0), h.at(x + 6.0, 28.0));
			assert!((a - b).abs() < 1e-3, "{a} {b}");
		}
		assert!(h.at(42.0, 22.0) > h.at(12.0, 22.0) + 5.0);
		assert_eq!(h.region_before(0, 0, n, n), before);
		assert_eq!(h.region_before(12, 30, 2, 1), before[30 * n + 12..30 * n + 14]);
		assert!(h.undo().is_some());
		assert_eq!(h.values(), before);
	}
	#[test]
	fn offset_moves_all_heights_and_undoes() {
		let mut h = Heights::parse(TEXT.replace("3.5 ", "-9999 ")).unwrap();
		assert_eq!(h.offset(-94.0), Some([0, 0, 4, 3]));
		assert_eq!((h.get(0, 0), h.get(3, 1), h.get(0, 2), h.get(1, 2)), (1.1 - 94.0, 2.0 - 94.0, -9999.0, 3.5 - 94.0));
		h.undo();
		assert_eq!((h.get(0, 0), h.get(0, 2)), (1.1, -9999.0));
	}
	#[test]
	fn export_keeps_rows_without_changes() {
		let mut h = Heights::parse(TEXT.to_string()).unwrap();
		assert_eq!((h.ncols, h.nrows, h.decimals), (4, 3, 2));
		let p = tmp("rows");
		h.export_asc(&p, None).unwrap();
		assert_eq!(std::fs::read_to_string(&p).unwrap(), TEXT);
		// The middle row is at y = 2 m. Raise one cell (x = 4 m) with a small brush.
		let r = h
			.dab(
				4.0,
				2.0,
				&Brush {
					radius: 1.0,
					hardness: 1.0,
					strength: 0.5,
					tool: Tool::Raise,
				},
			)
			.unwrap();
		assert_eq!(r, [2, 1, 3, 2]);
		h.end_step();
		h.export_asc(&p, None).unwrap();
		assert_eq!(std::fs::read_to_string(&p).unwrap(), TEXT.replace("2.00 2.00 2.00 2.00", "2.00 2.00 2.50 2.00"));
		// After undo, the row is the same as the source again.
		h.undo();
		h.export_asc(&p, None).unwrap();
		assert_eq!(std::fs::read_to_string(&p).unwrap(), TEXT);
		std::fs::remove_file(&p).unwrap();
	}
	#[test]
	fn a_changed_row_keeps_its_decimals() {
		let text = "ncols 3\nnrows 2\nxllcorner 0\nyllcorner 0\ncellsize 1\n3 4.125 5\n1 1 1\n";
		let mut h = Heights::parse(text.to_string()).unwrap();
		assert_eq!((h.decimals, h.get(1, 0)), (3, 4.125));
		assert!(h.set_cells(vec![(0, 0, 3.5)]).is_some());
		let p = tmp("decimals");
		h.export_asc(&p, None).unwrap();
		assert_eq!(std::fs::read_to_string(&p).unwrap(), text.replace("3 4.125 5", "3.500 4.125 5.000"));
		std::fs::remove_file(&p).unwrap();
		assert_eq!(Heights::parse("ncols 2\nnrows 2\nxllcorner 0\nyllcorner 0\ncellsize 1\n3 4\n1 1\n".into()).unwrap().decimals, 2);
	}
	#[test]
	fn project_save_and_load() {
		let dir = std::env::temp_dir().join(format!("terrain_hproj_{}", std::process::id()));
		std::fs::create_dir_all(&dir).unwrap();
		let mut h = Heights::parse(TEXT.to_string()).unwrap();
		h.dab(
			2.0,
			4.0,
			&Brush {
				radius: 1.0,
				hardness: 1.0,
				strength: 0.25,
				tool: Tool::Raise,
			},
		);
		h.save(&dir, &dir).unwrap();
		let l = Heights::load(&dir).unwrap();
		assert_eq!(l.values(), h.values());
		let (a, b) = (dir.join("a.asc"), dir.join("b.asc"));
		h.export_asc(&a, None).unwrap();
		l.export_asc(&b, None).unwrap();
		assert_eq!(std::fs::read(&a).unwrap(), std::fs::read(&b).unwrap());
		// The loaded heights do not have the source text in memory. A save into the same folder keeps source.asc, and a save into
		// another folder copies it.
		l.save(&dir, &dir).unwrap();
		assert_eq!(std::fs::read_to_string(dir.join("source.asc")).unwrap(), TEXT);
		let other = dir.join("other");
		std::fs::create_dir_all(&other).unwrap();
		l.save(&other, &other).unwrap();
		assert_eq!(std::fs::read_to_string(other.join("source.asc")).unwrap(), TEXT);
		Heights::load(&other).unwrap().export_asc(&b, None).unwrap();
		assert_eq!(std::fs::read(&a).unwrap(), std::fs::read(&b).unwrap());
		// Without a source text (for example from a WRP).
		let w = flat(8, 3.0);
		std::fs::remove_file(dir.join("source.asc")).unwrap();
		w.save(&dir, &dir).unwrap();
		let l = Heights::load(&dir).unwrap();
		assert_eq!((l.values(), l.cellsize, l.decimals), (w.values(), 1.0, 2));
		std::fs::remove_dir_all(&dir).unwrap();
	}
	#[test]
	fn saved_values_load_on_the_source() {
		let mut h = Heights::parse(TEXT.to_string()).unwrap();
		h.dab(
			0.0,
			0.0,
			&Brush {
				radius: 1.0,
				hardness: 1.0,
				strength: 1.0,
				tool: Tool::Lower,
			},
		);
		let v = h.values();
		assert_eq!(v[8], 2.5);
		let again = Heights::parse(TEXT.to_string()).unwrap().with_values(&v).unwrap();
		assert_eq!(again.values(), v);
		let p = tmp("saved");
		again.export_asc(&p, None).unwrap();
		assert_eq!(std::fs::read_to_string(&p).unwrap(), TEXT.replace("3.5 3.50", "2.50 3.50"));
		std::fs::remove_file(&p).unwrap();
	}
	fn flat(n: usize, v: f32) -> Heights {
		Heights::from_asc(&Asc::from_south_rows(n, n, &vec![v; n * n], 0.0, 0.0, 1.0))
	}
	#[test]
	fn tools_change_the_heights() {
		let b = |tool, strength| Brush {
			radius: 5.0,
			hardness: 0.5,
			strength,
			tool,
		};
		let mut h = flat(64, 10.0);
		h.dab(32.0, 32.0, &b(Tool::Raise, 2.0));
		// Cell (32, 32 m) is column 32, row 63 - 32 = 31. Full strength in the hard part, less outside, 0 at the edge.
		assert_eq!((h.get(32, 31), h.get(34, 31)), (12.0, 12.0));
		assert!(h.get(36, 31) > 10.0 && h.get(36, 31) < 12.0);
		assert_eq!(h.get(37, 31), 10.0);
		h.dab(32.0, 32.0, &b(Tool::Flatten(10.0), 1.0));
		assert_eq!(h.get(32, 31), 10.0);
		// Smooth: one high cell spreads to its neighbours.
		let mut s = flat(16, 0.0);
		s.write(vec![(8, 8, 9.0)]);
		s.dab(
			8.0,
			7.0,
			&Brush {
				radius: 2.0,
				hardness: 1.0,
				strength: 1.0,
				tool: Tool::Smooth,
			},
		);
		assert_eq!((s.get(8, 8), s.get(9, 8)), (1.0, 1.0));
		// Plane from (0, 0, 0 m) to (60, 0, 30 m): the height is half of x.
		let mut p = flat(64, 0.0);
		p.dab(
			30.0,
			30.0,
			&Brush {
				radius: 50.0,
				hardness: 1.0,
				strength: 1.0,
				tool: Tool::Plane([0.0, 0.0, 0.0], [60.0, 0.0, 30.0]),
			},
		);
		assert_eq!((p.get(10, 20), p.get(40, 5)), (5.0, 20.0));
		// Noise changes the heights up and down.
		let mut n = flat(64, 0.0);
		n.dab(
			32.0,
			32.0,
			&Brush {
				radius: 20.0,
				hardness: 1.0,
				strength: 1.0,
				tool: Tool::Noise(3.0, 7),
			},
		);
		let v = n.values();
		assert!(v.iter().any(|&x| x > 0.1) && v.iter().any(|&x| x < -0.1) && v.iter().all(|&x| x.abs() <= 1.0));
	}
	#[test]
	fn flatten_polygon_and_road() {
		// A slope: the height is x / 2 (meters), 1 m cells.
		let n = 100;
		let data: Vec<f32> = (0..n * n).map(|i| (i % n) as f32 / 2.0).collect();
		let mut h = Heights::from_asc(&Asc::from_south_rows(n, n, &data, 0.0, 0.0, 1.0));
		let at = |h: &Heights, x: usize, y: usize| h.get(x, n - 1 - y);
		let r = h.flatten_polygon(&[[20.0, 20.0], [40.0, 20.0], [40.0, 40.0], [20.0, 40.0]], None, 10.0).unwrap();
		// Inside (even-odd rule: the cells on the east and north edges are outside): the mean of x / 2 for x 20..39 is 14.75.
		assert_eq!((at(&h, 30, 30), at(&h, 21, 39)), (14.75, 14.75));
		assert!(at(&h, 45, 30) > 14.75 && at(&h, 45, 30) < 22.5);
		assert_eq!((at(&h, 51, 30), at(&h, 30, 55)), (25.5, 15.0));
		assert_eq!((r[0], r[2]), (11, 50));
		h.undo();
		assert_eq!(at(&h, 30, 30), 15.0);
		h.redo();
		let mut flat = Heights::from_asc(&Asc::from_south_rows(n, n, &data, 0.0, 0.0, 1.0));
		flat.flatten_polygon(&[[20.0, 20.0], [40.0, 20.0], [40.0, 40.0]], Some(3.0), 0.0);
		assert_eq!((flat.get(35, n - 1 - 25), flat.get(25, n - 1 - 35)), (3.0, 12.5));
		// A road across the slope (north to south at x = 50): the target is 25 m on the whole line. Width 6 m, feather 4 m.
		let mut bump = data.clone();
		bump[(n - 1 - 50) * n + 50] = 40.0;
		let mut road = Heights::from_asc(&Asc {
			data: bump,
			..Asc::from_south_rows(n, n, &data, 0.0, 0.0, 1.0)
		});
		road.road(&[[50.0, 10.0], [50.0, 90.0]], 6.0, 4.0, 10.0, 0.0, 0.0);
		// On the centre line the height is the smoothed centre: near 25 m, the bump of 40 m is mostly gone.
		let c = road.get(50, n - 1 - 50);
		assert!((25.0..27.5).contains(&c), "{c}");
		assert!((road.get(52, n - 1 - 30) - road.get(50, n - 1 - 30)).abs() < 1e-4);
		assert!((road.get(48, n - 1 - 30) - 25.0).abs() < 0.1);
		// After width / 2 + feather (7 m) there is no change.
		assert_eq!((road.get(58, n - 1 - 30), road.get(42, n - 1 - 30)), (29.0, 21.0));
		// Tilt 10 %: 2 m from the centre the height may differ by 0.2 m from the centre (the slope is 50 % across).
		let mut tilt = Heights::from_asc(&Asc::from_south_rows(n, n, &data, 0.0, 0.0, 1.0));
		tilt.road(&[[50.0, 10.0], [50.0, 90.0]], 6.0, 4.0, 1.0, 0.0, 0.1);
		assert!((tilt.get(48, n - 1 - 30) - 24.8).abs() < 0.05, "{}", tilt.get(48, n - 1 - 30));
		// Grade 10 % along a road that goes up the 50 % slope (west to east).
		let mut grade = Heights::from_asc(&Asc::from_south_rows(n, n, &data, 0.0, 0.0, 1.0));
		grade.road(&[[10.0, 50.0], [90.0, 50.0]], 6.0, 0.0, 1.0, 0.1, 0.0);
		for x in 11..90 {
			let (a, b) = (grade.get(x - 1, n - 1 - 50), grade.get(x, n - 1 - 50));
			assert!((b - a).abs() <= 0.1 + 1e-3, "x {x}: {a} {b}");
		}
	}
	#[test]
	fn blend_to_a_placed_reference() {
		// The reference: 11 x 11 cells of 1 m, the height is its own x (0 to 10 m).
		let data: Vec<f32> = (0..121).map(|i| (i % 11) as f32).collect();
		let rf = Reference::from_asc(&Asc::from_south_rows(11, 11, &data, 0.0, 0.0, 1.0)).unwrap();
		let mut h = flat(32, 20.0);
		// The middle at (16, 16): the reference covers 11 to 21 m. Turned 90 degrees, its x goes north.
		let p = Place { x: 16.0, y: 16.0, turn: 90.0, scale: 1.0, offset: 0.0 };
		assert!((rf.at(&p, 16.0, 13.0).unwrap() - 2.0).abs() < 1e-9);
		assert_eq!(rf.at(&p, 3.0, 3.0), None);
		// The median difference: the terrain is 20 m, the reference is 5 m in the middle.
		let off = h.reference_offset(&rf, &p, None).unwrap();
		assert!((off - 15.0).abs() < 0.2, "{off}");
		assert!((h.reference_offset(&rf, &p, Some([16.0, 13.0])).unwrap() - 18.0).abs() < 1e-9);
		// Strength 1 with a hard brush: the cells go to the reference plus the offset. Outside the reference, no change.
		h.blend(16.0, 16.0, 10.0, 1.0, 1.0, &rf, &Place { offset: 15.0, ..p });
		assert!((h.at(16.0, 13.0) - 17.0).abs() < 1e-4);
		assert_eq!(h.at(5.0, 16.0), 20.0);
		// Scale 2: the reference covers 6 to 26 m.
		let big = Place { scale: 2.0, ..p };
		assert!((rf.at(&big, 16.0, 6.0).unwrap()).abs() < 1e-9);
		let (w, hh, v) = rf.preview(4);
		assert_eq!((w, hh, v.len()), (4, 4, 16));
	}
	#[test]
	fn pads_are_flat_under_the_outline() {
		let pad = |x: f64, y: f64, r: f64, level: f64| super::Pad {
			ring: vec![[x - r, y - r], [x + r, y - r], [x + r, y + r], [x - r, y + r]],
			level,
		};
		// A slope of 1 m for each 10 m cell. The pad of 6 m is smaller than a cell and has no point in it.
		let slope: Vec<f32> = (0..32 * 32).map(|i| (i % 32) as f32).collect();
		let new = || Heights::from_asc(&Asc::from_south_rows(32, 32, &slope, 0.0, 0.0, 10.0));
		let mut h = new();
		h.pads(&[pad(155.0, 155.0, 3.0, 20.0)], 0.0, 0.0).unwrap();
		let v = h.values();
		for i in 0..=60 {
			for j in 0..=60 {
				assert_eq!(h.mesh_at(&v, 152.0 + i as f64 * 0.1, 152.0 + j as f64 * 0.1), 20.0);
			}
		}
		// Without a feather, the other points stay.
		assert_eq!(v.iter().zip(new().values()).filter(|(a, b)| **a != *b).count(), 4);
		h.undo();
		assert_eq!(h.values(), new().values());
		// Grow makes the flat area larger. The feather falls to 0: a point after its end stays.
		h.pads(&[pad(155.0, 155.0, 3.0, 20.0)], 10.0, 30.0).unwrap();
		let at = |h: &Heights, c: usize| h.get(c, 31 - 15);
		assert_eq!((at(&h, 14), at(&h, 17), at(&h, 24)), (20.0, 20.0, 24.0));
		assert!(at(&h, 19) < 20.0 && at(&h, 19) > 19.0 && at(&h, 13) > 19.0);
		// Two pads that meet: the lowest level counts, in both orders.
		for order in [[10.0, 12.0], [12.0, 10.0]] {
			let mut h = new();
			h.pads(&[pad(155.0, 155.0, 3.0, order[0]), pad(163.0, 155.0, 3.0, order[1])], 0.0, 0.0).unwrap();
			assert_eq!(at(&h, 16), 10.0);
		}
		assert!(new().pads(&[], 0.0, 5.0).is_none());
	}
	#[test]
	fn resized_keeps_the_shape() {
		// 16 x 16 points of 10 m with rough heights.
		let data: Vec<f32> = (0..256).map(|i| ((i * 7919) % 101) as f32 * 0.25).collect();
		let h = Heights::from_asc(&Asc::from_south_rows(16, 16, &data, 200000.0, 0.0, 10.0));
		let big = h.resized(32).unwrap();
		assert_eq!((big.ncols, big.cellsize, big.xll), (32, 5.0, 200000.0));
		let (v, w) = (h.values(), big.values());
		// The same surface at all points between the outer points.
		for i in 0..5000 {
			let (x, y) = ((i * 37 % 1499) as f64 / 10.0, (i * 91 % 1493) as f64 / 10.0);
			assert!((h.mesh_at(&v, x, y) - big.mesh_at(&w, x, y)).abs() < 1e-4, "{x} {y}");
		}
		// The old points are exact, so the old grid comes back.
		assert_eq!(big.resized(16).unwrap().values(), v);
		assert!(h.resized(1).is_err());
	}
	#[test]
	fn resized_does_not_mix_nodata() {
		let mut data = vec![5.0f32; 64];
		data[9] = -9999.0;
		let v = Heights::from_asc(&Asc::from_south_rows(8, 8, &data, 0.0, 0.0, 1.0)).resized(16).unwrap().values();
		assert!(v.iter().all(|h| *h == 5.0 || *h == -9999.0) && v.contains(&-9999.0));
	}
	#[test]
	fn stamp_adds_or_raises() {
		let st = Stamp {
			width: 2,
			height: 2,
			v: vec![1.0, 1.0, 1.0, 1.0],
		};
		let mut h = flat(32, 5.0);
		h.stamp(16.0, 16.0, &st, 4.0, 3.0, false, 0.0);
		assert_eq!((h.get(16, 15), h.get(14, 17), h.get(19, 15)), (8.0, 8.0, 5.0));
		h.stamp(16.0, 16.0, &st, 4.0, 1.0, true, 5.0);
		assert_eq!(h.get(16, 15), 8.0);
		h.undo();
		h.undo();
		assert_eq!(h.get(16, 15), 5.0);
		assert!((h.at(16.0, 16.0) - 5.0).abs() < 1e-9);
	}
}
