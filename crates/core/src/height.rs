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
pub(crate) fn noise(seed: u32, x: f64, y: f64) -> f64 {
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

/// The ground of a settlement plot (local meters): its outline, and the outlines of its buildings. See `Heights::flatten_lots`.
#[derive(Debug, Clone, serde::Deserialize)]
pub struct Lot {
	pub ring: Vec<[f64; 2]>,
	pub buildings: Vec<Vec<[f64; 2]>>,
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

/// True when a point is in a ring.
fn in_ring(ring: &[[f64; 2]], p: [f64; 2]) -> bool {
	let mut c = false;
	for (i, a) in ring.iter().enumerate() {
		let z = ring[(i + 1) % ring.len()];
		if (a[1] > p[1]) != (z[1] > p[1]) && p[0] < a[0] + (p[1] - a[1]) / (z[1] - a[1]) * (z[0] - a[0]) {
			c = !c;
		}
	}
	c
}

/// The ground that a drive does not change because a road is between them: without this, a wide feather also changes the other side of the
/// road that the drive starts from.
struct Shade {
	/// The drive without the part on a road.
	line: Vec<[f64; 2]>,
	/// The segments of the roads near it.
	beds: Vec<[[f64; 2]; 2]>,
}

impl Shade {
	fn new(line: &[[f64; 2]], beds: &[Road], reach: f64) -> Shade {
		let near = |p: [f64; 2], w: &[[f64; 2]]| crate::mask::seg_dist(p, w[0], w[1]).0;
		let length: f64 = line.windows(2).map(|w| (w[1][0] - w[0][0]).hypot(w[1][1] - w[0][1])).sum();
		let mid = line[line.len() / 2];
		let beds: Vec<[[f64; 2]; 2]> = beds.iter().flat_map(|b| b.line.windows(2)).filter(|w| near(mid, w) <= length + reach).map(|w| [w[0], w[1]]).collect();
		let mut points: Vec<[f64; 2]> = Vec::new();
		for w in line.windows(2) {
			let n = (w[1][0] - w[0][0]).hypot(w[1][1] - w[0][1]).ceil().max(1.0) as usize;
			points.extend((0..=n).map(|i| [0, 1].map(|k| w[0][k] + (w[1][k] - w[0][k]) * i as f64 / n as f64)));
		}
		// 1 m from the center line of a road is enough: then the side of the road is clear.
		let first = points.iter().position(|p| beds.iter().all(|w| near(*p, w) >= 1.0)).unwrap_or(0);
		Shade { line: points.split_off(first), beds }
	}
	/// True when a road goes between a point and the nearest point of the drive.
	fn hides(&self, p: [f64; 2]) -> bool {
		let far = |q: &[f64; 2]| (q[0] - p[0]).powi(2) + (q[1] - p[1]).powi(2);
		let Some(q) = self.line.iter().copied().min_by(|a, b| far(a).total_cmp(&far(b))) else { return false };
		let side = |a: [f64; 2], b: [f64; 2], c: [f64; 2]| (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
		self.beds.iter().any(|&[a, b]| (side(a, b, p) > 0.0) != (side(a, b, q) > 0.0) && (side(p, q, a) > 0.0) != (side(p, q, b) > 0.0))
	}
}

/// The outlines and the roads whose ground stays. See `Heights::drives`.
type Hold<'a> = (&'a [Vec<[f64; 2]>], &'a [Road]);

/// Heights along a line: distance from the start, height.
struct Profile(Vec<(f64, f64)>);

impl Profile {
	fn at(&self, s: f64) -> f64 {
		let k = self.0.partition_point(|p| p.0 <= s).clamp(1, self.0.len() - 1);
		let (p0, p1) = (self.0[k - 1], self.0[k]);
		let t = if p1.0 > p0.0 { ((s - p0.0) / (p1.0 - p0.0)).clamp(0.0, 1.0) } else { 0.0 };
		p0.1 + (p1.1 - p0.1) * t
	}
}

/// A short part of a road line: its middle, its target height, and its length.
struct Sample {
	p: [f64; 2],
	goal: f64,
	len: f64,
}

/// The blend of roads that are near each other. A cell does not take the height of the nearest road point only: between two legs of
/// a hairpin, the nearest point jumps from one leg to the other, and the ground gets a cliff there. A cell takes the mean of all road
/// parts around it, and the weight falls with the distance from the edge of the roadbed (`flat`). So a roadbed keeps its own height,
/// and the ground between two roadbeds goes smoothly from one to the other.
struct Blend {
	/// Half of the width with the full change, and the feather after it.
	flat: f64,
	feather: f64,
	/// The length on the centre line across which the weight changes slowly. It must be longer than `step`.
	soft: f64,
	/// The longest road part.
	step: f64,
	/// Parts farther than this do not count.
	range: f64,
	/// The road parts, in squares with the size of the range.
	bins: std::collections::HashMap<(i64, i64), Vec<Sample>>,
}

impl Blend {
	fn new(flat: f64, feather: f64, cell: f64) -> Blend {
		let soft = flat.max(cell) / 3.0;
		Blend { flat, feather, soft, step: soft * 0.75, range: (flat + feather).max(cell) * 2.5, bins: Default::default() }
	}
	fn add(&mut self, samples: Vec<Sample>) {
		for s in samples {
			self.bins.entry(self.square(s.p)).or_default().push(s);
		}
	}
	fn square(&self, p: [f64; 2]) -> (i64, i64) {
		((p[0] / self.range).floor() as i64, (p[1] / self.range).floor() as i64)
	}
	/// The road parts that can count for the points of a square.
	fn around(&self, (i, j): (i64, i64)) -> Vec<&Sample> {
		(-1..=1).flat_map(|a| (-1..=1).map(move |b| (i + a, j + b))).filter_map(|q| self.bins.get(&q)).flatten().collect()
	}
	/// The largest distance from a line to a cell that can change. The middle of a round bend is the worst case: `at` sees it at 0.72
	/// of its distance.
	fn reach(&self) -> f64 {
		(self.flat + self.feather) * 1.4
	}
	/// The target height and the part of the change (0 to 1) for a point at the distance `d` from the nearest line. None: no change.
	fn at(&self, p: [f64; 2], d: f64, samples: &[&Sample]) -> Option<(f64, f64)> {
		let (mut sum, mut goals, mut all) = (0.0, 0.0, 0.0);
		for s in samples {
			let d2 = (s.p[0] - p[0]).powi(2) + (s.p[1] - p[1]).powi(2);
			let u = 1.0 - d2 / (self.range * self.range);
			if u <= 0.0 {
				continue;
			}
			// The weight goes to 0 at the range, so that no part starts to count suddenly.
			let len = s.len * u * u;
			let out = (d2.sqrt() - self.flat).max(0.0);
			let q = out * out + (d2 + self.soft * self.soft) / 16.0;
			let w = len / (q * q.sqrt());
			sum += w;
			goals += w * s.goal;
			all += len / d2.max(1e-6).powi(3);
		}
		if sum <= 0.0 {
			return None;
		}
		// For one straight line, this is the distance to the line (the integral of d^-6 along the line is 3 pi / 8 x d^-5). For more lines
		// it is a smooth minimum, so the feathers of two lines meet without a ridge.
		let near = (all / (3.0 * std::f64::consts::PI / 8.0)).powf(-0.2).min(d);
		let k = if d <= self.flat {
			1.0
		} else if self.feather > 0.0 {
			feather_weight((near - self.flat) / self.feather)
		} else {
			0.0
		};
		(k > 0.0).then_some((goals / sum, k))
	}
}

/// The part of the change in a feather: 1 at its start (t = 0), 0 at its end (t = 1), with a smooth curve.
fn feather_weight(t: f64) -> f64 {
	let t = t.clamp(0.0, 1.0);
	1.0 - t * t * (3.0 - 2.0 * t)
}

/// The cells in a flat area and around it (column, row, and the distance from the area, 0 or less inside), without the NODATA cells.
type Cells = Vec<(usize, usize, f64)>;

/// A flat area (the ground under a building, or a polygon): its cells, and its level.
struct Area {
	cells: Cells,
	level: f64,
	/// A plot: a road counts more than its floor, but not in its buildings (distance below 0).
	lot: bool,
}

/// One cell of the mask of all flat areas. See `Heights::flatten_areas`.
struct Spot {
	/// The area that the cell is in (its floor).
	floor: Option<usize>,
	/// The floor counts more than a road and than the open ground of a plot.
	firm: bool,
	/// An area that reaches this cell.
	area: usize,
	/// 1 - the mask: the product of 1 - weight of all areas (0: full change, 1: no change).
	stay: f64,
	/// The distance to the nearest area.
	near: f64,
	/// The cell is on a road: its height does not change.
	road: bool,
}

/// A road that is on the map: its centre line (local meters) and its width.
#[derive(Debug, Clone, serde::Deserialize)]
pub struct Road {
	pub line: Vec<[f64; 2]>,
	pub width: f64,
}

/// How much the ground in a feather holds to the terrain. A higher value keeps more of the terrain, and the slopes are steeper.
const HOLD: f64 = 10.0;
/// How much a floor holds to its level, when the floors can move. A higher value moves less ground.
const FLOOR_HOLD: f64 = 0.01;
/// How stiff the ground in a margin is. A higher value makes it more flat.
const MARGIN_STIFF: f64 = 10.0;

/// The ground of a group of areas that touch each other, as a net of nodes. The nodes are the floors (one node for each, so a floor is
/// always flat) and the cells around them. The solution has the smallest sum of (slope of a link) ^ 2 x its weight, plus (distance from
/// the wanted height) ^ 2 x the hold of a node: the ground with the smallest slopes that still meets the terrain.
#[derive(Default)]
struct Net {
	/// Start height, hold, and hold x wanted height of each node.
	h: Vec<f64>,
	hold: Vec<f64>,
	pull: Vec<f64>,
	/// Two nodes, and the weight of the link.
	links: Vec<(usize, usize, f64)>,
}

impl Net {
	/// Add a node with a start height `h` that holds to `want`.
	fn node(&mut self, h: f64, want: f64, hold: f64) -> usize {
		self.h.push(h);
		self.hold.push(hold);
		self.pull.push(hold * want);
		self.h.len() - 1
	}
	/// Hold a node to a fixed height next to it (a cell that does not change).
	fn fix(&mut self, node: usize, h: f64, weight: f64) {
		self.hold[node] += weight;
		self.pull[node] += weight * h;
	}
	/// Solve for the heights (conjugate gradient, to less than 1 mm for each step).
	fn solve(mut self) -> Vec<f64> {
		let mut diagonal = self.hold.clone();
		for &(a, b, w) in &self.links {
			diagonal[a] += w;
			diagonal[b] += w;
		}
		let times = |v: &[f64]| {
			let mut out: Vec<f64> = v.iter().zip(&diagonal).map(|(v, d)| v * d).collect();
			for &(a, b, w) in &self.links {
				out[a] -= w * v[b];
				out[b] -= w * v[a];
			}
			out
		};
		let mut rest: Vec<f64> = times(&self.h).iter().zip(&self.pull).map(|(t, p)| p - t).collect();
		let mut way: Vec<f64> = rest.iter().zip(&diagonal).map(|(r, d)| r / d).collect();
		let mut size: f64 = rest.iter().zip(&way).map(|(r, w)| r * w).sum();
		for _ in 0..2000 {
			let t = times(&way);
			let curve: f64 = way.iter().zip(&t).map(|(w, t)| w * t).sum();
			if curve <= 0.0 {
				break;
			}
			let step = size / curve;
			let mut most = 0f64;
			for i in 0..way.len() {
				self.h[i] += step * way[i];
				rest[i] -= step * t[i];
				most = most.max((step * way[i]).abs());
			}
			if most < 5e-4 {
				break;
			}
			let next: f64 = rest.iter().zip(&diagonal).map(|(r, d)| r * r / d).sum();
			for i in 0..way.len() {
				way[i] = rest[i] / diagonal[i] + next / size * way[i];
			}
			size = next;
		}
		self.h
	}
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
	/// Flatten the cells inside each polygon (local meters) to a height (None: the mean of the cells inside that polygon). Outside the
	/// polygons, the change falls smoothly to 0 across `feather` meters. This is one undo step.
	/// All polygons read the terrain from before the step, so their order does not count. See `flatten_areas`.
	pub fn flatten_polygons(&mut self, rings: &[Vec<[f64; 2]>], target: Option<f64>, feather: f64) -> Option<Rect> {
		let f = feather.max(0.0);
		let mut areas: Vec<Area> = rings.iter().filter_map(|ring| self.polygon_cells(ring, f)).collect();
		if let Some(t) = target {
			areas.iter_mut().for_each(|a| a.level = t);
		}
		self.flatten_areas(&areas, 0.0, f, false, &[]).0
	}
	/// Flatten the ground under new buildings (convex rings, local meters), as one undo step. A building that has no other building near
	/// it gets about the mean height under it. Near buildings on a hill find their levels together, so that the ground between them is not
	/// too steep. The ground on `roads` does not change. See `flatten_areas`.
	pub fn flatten_buildings(&mut self, rings: &[Vec<[f64; 2]>], margin: f64, feather: f64, roads: &[Road]) -> Option<Rect> {
		let (margin, f) = (margin.max(0.0), feather.max(0.0));
		let areas: Vec<Area> = rings.iter().filter_map(|ring| self.polygon_cells(ring, margin + f)).collect();
		self.flatten_areas(&areas, margin, f, true, roads).0
	}
	/// `flatten_buildings` for whole plots: the ground in the outline of each plot and under its buildings is one flat area. The ground
	/// on `roads` does not change, also in a plot, but a building on it counts more.
	pub fn flatten_lots(&mut self, lots: &[Lot], margin: f64, feather: f64, roads: &[Road]) -> Option<Rect> {
		let (margin, f) = (margin.max(0.0), feather.max(0.0));
		let areas: Vec<Area> = lots
			.iter()
			.filter_map(|l| {
				let area = self.polygon_cells(&l.ring, margin + f);
				let buildings: Vec<Area> = l.buildings.iter().filter_map(|b| self.polygon_cells(b, margin + f)).collect();
				let level = area.as_ref().or(buildings.first())?.level;
				let mut cells: std::collections::HashMap<(usize, usize), f64> = std::collections::HashMap::new();
				let all = area.iter().flat_map(|a| &a.cells).copied().chain(buildings.iter().flat_map(|b| &b.cells).map(|&(c, r, d)| (c, r, if d <= 0.0 { -1.0 } else { d })));
				for (c, r, d) in all {
					let e = cells.entry((c, r)).or_insert(d);
					*e = e.min(d);
				}
				let mut cells: Cells = cells.into_iter().map(|((c, r), d)| (c, r, d)).collect();
				cells.sort_unstable_by_key(|q| (q.1, q.0));
				Some(Area { cells, level, lot: true })
			})
			.collect();
		self.flatten_areas(&areas, margin, f, true, roads).0
	}
	/// Make flat areas in the ground, as one undo step. The floor of each area is flat. Where floors overlap, the lowest level counts.
	/// All areas together make a mask: 1 in the areas and up to `margin` meters from them, then it falls to 0 across `feather` meters.
	/// Where feathers overlap, the mask is higher than each of them. The mask tells how much the ground can change. The heights come
	/// from one solution for all areas that touch each other (`Net`), so the space between two floors gets an even slope.
	/// `free`: the levels of the floors can move too. The result also has the new level of each area. The ground on `roads` does not change (a floor on a road counts more, but not the open ground of a plot).
	fn flatten_areas(&mut self, areas: &[Area], margin: f64, feather: f64, free: bool, roads: &[Road]) -> (Option<Rect>, Vec<f64>) {
		self.end_step();
		let mut spots: std::collections::HashMap<(usize, usize), Spot> = std::collections::HashMap::new();
		// The groups of areas that touch each other: each area points to an area of its group, the first one to itself.
		let mut group: Vec<usize> = (0..areas.len()).collect();
		fn first(group: &mut [usize], mut a: usize) -> usize {
			while group[a] != a {
				group[a] = group[group[a]];
				a = group[a];
			}
			a
		}
		for (i, a) in areas.iter().enumerate() {
			for &(c, r, d) in a.cells.iter().filter(|q| q.2 <= 0.0 || q.2 < margin + feather) {
				let s = spots.entry((c, r)).or_insert(Spot { floor: None, firm: false, area: i, stay: 1.0, near: f64::MAX, road: false });
				let firm = d <= 0.0 && (!a.lot || d < 0.0);
				if d <= 0.0 && s.floor.is_none_or(|f| (firm && !s.firm) || (firm == s.firm && a.level < areas[f].level)) {
					s.floor = Some(i);
					s.firm = firm;
				}
				s.stay *= if d <= margin { 0.0 } else { 1.0 - feather_weight((d - margin) / feather) };
				s.near = s.near.min(d.max(0.0));
				let (x, y) = (first(&mut group, s.area), first(&mut group, i));
				group[x.max(y)] = x.min(y);
			}
		}
		// At the end of the feather, the mask is 0.
		spots.retain(|_, s| s.stay < 0.999);
		for road in roads {
			// One cell more, so that all triangles under the road stay as they are.
			let half = road.width.max(0.0) / 2.0 + self.cellsize;
			for w in road.line.windows(2) {
				let len = (w[1][0] - w[0][0]).hypot(w[1][1] - w[0][1]);
				// Short parts, so that the circle around each part has few cells that are far from the road.
				let n = (len / (4.0 * half)).ceil().max(1.0) as usize;
				let point = |i: usize| [0, 1].map(|k| w[0][k] + (w[1][k] - w[0][k]) * i as f64 / n as f64);
				for i in 0..n {
					let (a, z) = (point(i), point(i + 1));
					for (c, r, x, y, _) in self.cells((a[0] + z[0]) / 2.0, (a[1] + z[1]) / 2.0, len / n as f64 / 2.0 + half + self.cellsize, 1.0) {
						if crate::mask::seg_dist([x, y], a, z).0 <= half {
							if let Some(s) = spots.get_mut(&(c, r)) {
								s.road = !s.firm;
							}
						}
					}
				}
			}
		}
		for (&(c, r), s) in &spots {
			for q in [(c + 1, r), (c, r + 1)] {
				if let Some(t) = spots.get(&q) {
					let (x, y) = (first(&mut group, s.area), first(&mut group, t.area));
					group[x.max(y)] = x.min(y);
				}
			}
		}
		let mut jobs: std::collections::HashMap<usize, Vec<(usize, usize)>> = std::collections::HashMap::new();
		for (&q, s) in &spots {
			jobs.entry(first(&mut group, s.area)).or_default().push(q);
		}
		let mut jobs: Vec<_> = jobs.into_values().collect();
		// The large groups first, so that the cores finish at about the same time.
		jobs.sort_unstable_by_key(|j| std::cmp::Reverse(j.len()));
		let done = crate::par_map(jobs.len(), |k| self.level_group(&jobs[k], &spots, areas, margin, feather, free));
		let mut levels: Vec<f64> = areas.iter().map(|a| a.level).collect();
		let mut own = vec![false; areas.len()];
		let mut writes = Vec::new();
		for (cells, floors) in done {
			writes.extend(cells);
			for (i, h) in floors {
				levels[i] = h;
				own[i] = true;
			}
		}
		// An area that is fully in the floors of other areas (a chair in a house) moves with the floor that it is in.
		for (i, a) in areas.iter().enumerate().filter(|(i, _)| !own[*i]) {
			if let Some(f) = a.cells.iter().filter(|q| q.2 <= 0.0).find_map(|&(c, r, _)| spots.get(&(c, r))?.floor) {
				levels[i] += levels[f] - areas[f].level;
			}
		}
		let r = self.write(writes);
		self.end_step();
		(r, levels)
	}
	/// The new heights of the cells of one group, and the new levels of its floors. See `flatten_areas`.
	fn level_group(&self, cells: &[(usize, usize)], spots: &std::collections::HashMap<(usize, usize), Spot>, areas: &[Area], margin: f64, feather: f64, free: bool) -> (Vec<(usize, usize, f32)>, Vec<(usize, f64)>) {
		// A place in the net: a node, or a height that does not change.
		#[derive(Clone, Copy)]
		enum At {
			Node(usize),
			Fixed(f64),
		}
		let mut cells = cells.to_vec();
		cells.sort_unstable_by_key(|q| (q.1, q.0));
		let mut net = Net::default();
		let mut floors: std::collections::HashMap<usize, At> = std::collections::HashMap::new();
		let hold = HOLD / feather.max(self.cellsize).powi(2);
		let places: std::collections::HashMap<(usize, usize), At> = cells
			.iter()
			.map(|&q| {
				let s = &spots[&q];
				let at = match s.floor {
					_ if s.road => At::Fixed(self.get(q.0, q.1) as f64),
					Some(f) if free => *floors.entry(f).or_insert_with(|| At::Node(net.node(areas[f].level, areas[f].level, 0.0))),
					Some(f) => *floors.entry(f).or_insert(At::Fixed(areas[f].level)),
					None => {
						let h = self.get(q.0, q.1) as f64;
						// Never 0: a cell between NODATA cells can have no links.
						At::Node(net.node(h, h, (hold * s.stay / (1.0 - s.stay)).max(1e-9)))
					}
				};
				if let (Some(f), At::Node(n)) = (s.floor, at) {
					net.fix(n, areas[f].level, FLOOR_HOLD);
				}
				(q, at)
			})
			.collect();
		let place = |q: (usize, usize)| {
			places.get(&q).copied().or_else(|| {
				let h = self.get(q.0, q.1) as f64;
				(h != self.nodata).then_some(At::Fixed(h))
			})
		};
		let near = |q: (usize, usize)| spots.get(&q).map_or(f64::MAX, |s| s.near);
		for &(c, r) in &cells {
			let mut link = |q: (usize, usize)| {
				let (a, Some(b)) = (places[&(c, r)], place(q)) else { return };
				let stiff = if margin > 0.0 { MARGIN_STIFF * feather_weight((near((c, r)) + near(q)) / 2.0 / (margin * 1.5)) } else { 0.0 };
				let w = (1.0 + stiff) / self.cellsize.powi(2);
				match (a, b) {
					(At::Node(a), At::Node(b)) if a != b => net.links.push((a, b, w)),
					(At::Node(n), At::Fixed(h)) | (At::Fixed(h), At::Node(n)) => net.fix(n, h, w),
					_ => {}
				}
			};
			if c + 1 < self.ncols {
				link((c + 1, r));
			}
			if r + 1 < self.nrows {
				link((c, r + 1));
			}
			// The cells before this one that do not change (the others made their link).
			if c > 0 && !places.contains_key(&(c - 1, r)) {
				link((c - 1, r));
			}
			if r > 0 && !places.contains_key(&(c, r - 1)) {
				link((c, r - 1));
			}
		}
		let h = net.solve();
		let height = |at: &At| match *at {
			At::Node(n) => h[n],
			At::Fixed(h) => h,
		};
		(cells.iter().map(|q| (q.0, q.1, height(&places[q]) as f32)).collect(), floors.iter().map(|(&i, at)| (i, height(at))).collect())
	}
	/// The cells in a polygon and in the feather `f` around it, and the mean height of the cells inside. None: no cell is inside.
	fn polygon_cells(&self, ring: &[[f64; 2]], f: f64) -> Option<Area> {
		let mut out = Vec::new();
		if ring.len() < 3 {
			return None;
		}
		let edge = |p: [f64; 2]| (0..ring.len()).map(|i| crate::mask::seg_dist(p, ring[i], ring[(i + 1) % ring.len()]).0).fold(f64::MAX, f64::min);
		let (lo, hi) = ring
			.iter()
			.fold(([f64::MAX; 2], [f64::MIN; 2]), |(lo, hi), p| ([lo[0].min(p[0]), lo[1].min(p[1])], [hi[0].max(p[0]), hi[1].max(p[1])]));
		let r = ((hi[0] - lo[0]).max(hi[1] - lo[1]) / 2.0 + f) * std::f64::consts::SQRT_2 + self.cellsize;
		let cells = self.cells((lo[0] + hi[0]) / 2.0, (lo[1] + hi[1]) / 2.0, r, 1.0);
		let (mut sum, mut n) = (0.0, 0usize);
		for (c, row, x, y, _) in cells {
			let h = self.get(c, row) as f64;
			if h == self.nodata {
				continue;
			}
			if in_ring(ring, [x, y]) {
				sum += h;
				n += 1;
				out.push((c, row, 0.0));
			} else if f > 0.0 {
				let d = edge([x, y]);
				if d < f {
					out.push((c, row, d));
				}
			}
		}
		(n > 0).then(|| Area { cells: out, level: sum / n as f64, lot: false })
	}
	/// Put the ground at the level of each pad, as one undo step. All terrain triangles that touch the outline become flat, also when the
	/// cells are larger than the pad. The ground is nearly flat up to `grow` meters from the outline where no other pad is near. Then the change
	/// falls smoothly to 0 across `feather` meters. Where flat pads meet, the lowest level counts, so that no ground goes above the
	/// floor of an object. Between near pads, the ground goes smoothly from one level to the other (see `flatten_areas`).
	/// The ground on `roads` does not change.
	/// `free`: the levels can move too, so that the slopes between near pads are as small as possible. Then only the cells in the outline
	/// are flat (a pad without a cell in it uses the triangles). The result has the new level of each pad.
	pub fn pads(&mut self, pads: &[Pad], grow: f64, feather: f64, free: bool, roads: &[Road]) -> (Option<Rect>, Vec<f64>) {
		let (cs, grow, f) = (self.cellsize, grow.max(0.0), feather.max(0.0));
		let good: Vec<usize> = (0..pads.len()).filter(|&i| pads[i].ring.len() >= 3 && pads[i].level.is_finite()).collect();
		let reach = grow + f + cs;
		let area = |p: &Pad| {
			if let Some(a) = free.then(|| self.polygon_cells(&p.ring, grow + f)).flatten() {
				return Area { level: p.level, ..a };
			}
			let range = |k: usize, n: usize| {
				let (lo, hi) = p.ring.iter().fold((f64::MAX, f64::MIN), |(lo, hi), q| (lo.min(q[k]), hi.max(q[k])));
				(((lo - reach) / cs).ceil().max(0.0) as usize)..(((hi + reach) / cs).floor() + 1.0).clamp(0.0, n as f64) as usize
			};
			let mut cells = Cells::new();
			for j in range(1, self.nrows) {
				for c in range(0, self.ncols) {
					let (x, y) = (c as f64 * cs, j as f64 * cs);
					// The triangles at this point (see mesh_at for the diagonal).
					let around = [[1.0, 0.0], [0.0, 1.0], [-1.0, 1.0], [-1.0, 0.0], [0.0, -1.0], [1.0, -1.0]].map(|o| [x + o[0] * cs, y + o[1] * cs]);
					let d = convex_dist(&around, &p.ring);
					let r = self.nrows - 1 - j;
					if (d <= 0.0 || d < grow + f) && self.get(c, r) as f64 != self.nodata {
						cells.push((c, r, d));
					}
				}
			}
			Area { cells, level: p.level, lot: false }
		};
		let areas = crate::par_map(good.len(), |k| area(&pads[good[k]]));
		let (r, moved) = self.flatten_areas(&areas, grow, f, free, roads);
		let mut levels: Vec<f64> = pads.iter().map(|p| p.level).collect();
		for (i, l) in good.into_iter().zip(moved) {
			levels[i] = l;
		}
		(r, levels)
	}
	/// Cut or fill the terrain along a line (local meters), for a road or a runway. The target height is the terrain on the centre
	/// line, smoothed along the line with a mean over `smooth` meters. Full change inside `width` / 2, then a smooth fall across `feather`.
	/// This is one undo step.
	/// `max_slope` limits the grade along the line (0.12 is 12 %; 0 or less: no limit). `max_tilt` is the cross slope that stays
	/// (0: flat across the road; a cell keeps its height difference to the centre up to max_tilt x its distance from the centre).
	pub fn road(&mut self, line: &[[f64; 2]], width: f64, feather: f64, smooth: f64, max_slope: f64, max_tilt: f64) -> Option<Rect> {
		self.roads(&[line.to_vec()], width, feather, smooth, max_slope, max_tilt, &[])
	}
	/// `road` for more lines, as one undo step. The longest line comes first, and the others meet it at its height where they touch it
	/// (see `profile`). Between two near lines, or two legs of one line (a hairpin), the ground goes smoothly from one road to the
	/// other (see `Blend`).
	/// `keep`: the outlines of buildings (local meters). The ground in them does not change. Between a roadbed and a building, the
	/// change falls to 0 at the building.
	#[allow(clippy::too_many_arguments)]
	pub fn roads(&mut self, lines: &[Vec<[f64; 2]>], width: f64, feather: f64, smooth: f64, max_slope: f64, max_tilt: f64, keep: &[Vec<[f64; 2]>]) -> Option<Rect> {
		self.cut_lines(lines, width, feather, smooth, max_slope, max_tilt, keep, None)
	}
	/// `roads` for drives: each line goes from a road to a flat plot. The ground on the roads `beds` does not change, as the ground in the
	/// outlines `keep` (plots). A line has the height of the road and of the plot where it touches them, so there is no step.
	#[allow(clippy::too_many_arguments)]
	pub fn drives(&mut self, lines: &[Vec<[f64; 2]>], width: f64, feather: f64, smooth: f64, max_slope: f64, max_tilt: f64, keep: &[Vec<[f64; 2]>], beds: &[Road]) -> Option<Rect> {
		self.cut_lines(lines, width, feather, smooth, max_slope, max_tilt, keep, Some(beds))
	}
	#[allow(clippy::too_many_arguments)]
	fn cut_lines(&mut self, lines: &[Vec<[f64; 2]>], width: f64, feather: f64, smooth: f64, max_slope: f64, max_tilt: f64, keep: &[Vec<[f64; 2]>], beds: Option<&[Road]>) -> Option<Rect> {
		self.end_step();
		let mut blend = Blend::new(width.max(0.0) / 2.0, feather.max(0.0), self.cellsize);
		// The distance from each cell to the nearest line. In a bend and between two lines, the change can go a little farther than
		// the feather (`Blend::reach`).
		let reach = blend.reach();
		let mut near: std::collections::HashMap<(usize, usize), f64> = std::collections::HashMap::new();
		let length = |l: &[[f64; 2]]| l.windows(2).map(|w| (w[1][0] - w[0][0]).hypot(w[1][1] - w[0][1])).sum::<f64>();
		let mut lines: Vec<_> = lines.iter().filter(|l| l.len() > 1).collect();
		lines.sort_by(|a, b| length(b).total_cmp(&length(a)));
		for line in lines {
			let profile = self.profile(line, smooth, max_slope, &blend, beds.map(|b| (keep, b)));
			let mut at = 0.0;
			let mut samples: Vec<Sample> = Vec::new();
			let shade = beds.map(|b| Shade::new(line, b, reach));
			for w in line.windows(2) {
				let (dx, dy) = (w[1][0] - w[0][0], w[1][1] - w[0][1]);
				let len = dx.hypot(dy);
				let point = |t: f64| [w[0][0] + dx * t, w[0][1] + dy * t];
				let n = (len / blend.step).ceil() as usize;
				samples.extend((0..n).map(|i| {
					let t = (i as f64 + 0.5) / n as f64;
					Sample { p: point(t), goal: profile.at(at + len * t), len: len / n as f64 }
				}));
				at += len;
				// Short parts, so that the circle around each part has few cells that are far from the line.
				let n = (len / reach.max(self.cellsize)).ceil().max(1.0) as usize;
				for i in 0..n {
					let (a, z) = (point(i as f64 / n as f64), point((i + 1) as f64 / n as f64));
					for (c, r, x, y, _) in self.cells((a[0] + z[0]) / 2.0, (a[1] + z[1]) / 2.0, len / n as f64 / 2.0 + reach + self.cellsize, 1.0) {
						let d = crate::mask::seg_dist([x, y], a, z).0;
						if d <= reach && !shade.as_ref().is_some_and(|s| s.hides([x, y])) {
							let e = near.entry((c, r)).or_insert(f64::MAX);
							*e = e.min(d);
						}
					}
				}
			}
			blend.add(samples);
		}
		// The distance to the nearest building, for the cells near it.
		let mut walls: std::collections::HashMap<(usize, usize), f64> = std::collections::HashMap::new();
		for (c, r, d) in keep.iter().filter_map(|ring| self.polygon_cells(ring, reach)).flat_map(|a| a.cells) {
			if near.contains_key(&(c, r)) {
				let e = walls.entry((c, r)).or_insert(f64::MAX);
				*e = e.min(d);
			}
		}
		// The same for the roads that stay.
		for road in beds.unwrap_or_default() {
			let half = road.width.max(0.0) / 2.0 + self.cellsize;
			for w in road.line.windows(2) {
				let len = (w[1][0] - w[0][0]).hypot(w[1][1] - w[0][1]);
				let mid = [(w[0][0] + w[1][0]) / 2.0, (w[0][1] + w[1][1]) / 2.0];
				if len <= blend.range && blend.around(blend.square(mid)).is_empty() {
					continue;
				}
				for (c, r, x, y, _) in self.cells(mid[0], mid[1], len / 2.0 + half + reach, 1.0) {
					let d = crate::mask::seg_dist([x, y], w[0], w[1]).0 - half;
					if d <= reach && near.contains_key(&(c, r)) {
						let e = walls.entry((c, r)).or_insert(f64::MAX);
						*e = e.min(d.max(0.0));
					}
				}
			}
		}
		// The cells of each square of the blend.
		let mut jobs: std::collections::HashMap<(i64, i64), Vec<(usize, usize, f64)>> = std::collections::HashMap::new();
		let pos = |c: usize, r: usize| [c as f64 * self.cellsize, (self.nrows - 1 - r) as f64 * self.cellsize];
		for ((c, r), d) in near {
			jobs.entry(blend.square(pos(c, r))).or_default().push((c, r, d));
		}
		let jobs: Vec<_> = jobs.into_iter().collect();
		let writes = crate::par_map(jobs.len(), |k| {
			let (square, cells) = &jobs[k];
			let around = blend.around(*square);
			cells
				.iter()
				.filter_map(|&(c, r, d)| {
					let h = self.get(c, r) as f64;
					if h == self.nodata {
						return None;
					}
					let (goal, k) = blend.at(pos(c, r), d, &around)?;
					let lim = max_tilt.max(0.0) * d;
					let goal = goal + (h - goal).clamp(-lim, lim);
					// A cell that is nearer to a building than to the roadbed.
					let k = match walls.get(&(c, r)) {
						Some(&wall) if wall <= 0.0 => 0.0,
						Some(&wall) => k * (1.0 - feather_weight(wall / (d - blend.flat).max(1e-9))),
						None => k,
					};
					Some((c, r, (h + (goal - h) * k) as f32))
				})
				.collect::<Vec<_>>()
		});
		let dirty = self.write(writes.into_iter().flatten().collect());
		self.end_step();
		dirty
	}
	/// The target heights along a line. See `road`. `done` has the lines before this one: where the line is on their roadbed (a
	/// junction), it has exactly their height. `hold`: the outlines and the roads whose ground stays, the line has its height there.
	fn profile(&self, line: &[[f64; 2]], smooth: f64, max_slope: f64, done: &Blend, hold: Option<Hold>) -> Profile {
		let held = |p: [f64; 2]| {
			hold.is_some_and(|(keep, beds)| {
				beds.iter().any(|b| b.line.windows(2).any(|w| crate::mask::seg_dist(p, w[0], w[1]).0 <= b.width / 2.0 + self.cellsize)) || keep.iter().any(|r| in_ring(r, p))
			})
		};
		// One sample each cell along the line (distance from the start, height), and the height of the other road at a junction.
		let mut prof: Vec<(f64, f64)> = Vec::new();
		let mut fixed: Vec<Option<f64>> = Vec::new();
		let mut add = |s: f64, p: [f64; 2]| {
			prof.push((s, self.at(p[0], p[1])));
			let around = done.around(done.square(p));
			let d = around.iter().map(|q| (q.p[0] - p[0]).hypot(q.p[1] - p[1])).fold(f64::MAX, f64::min);
			fixed.push(if d <= done.flat { done.at(p, d, &around).map(|v| v.0) } else { held(p).then(|| self.at(p[0], p[1])) });
		};
		let mut s0 = 0.0;
		for w in line.windows(2) {
			let len = ((w[1][0] - w[0][0]).powi(2) + (w[1][1] - w[0][1]).powi(2)).sqrt();
			let n = (len / self.cellsize).ceil().max(1.0) as usize;
			for i in 0..n {
				let t = i as f64 / n as f64;
				add(s0 + len * t, [w[0][0] + (w[1][0] - w[0][0]) * t, w[0][1] + (w[1][1] - w[0][1]) * t]);
			}
			s0 += len;
		}
		add(s0, line[line.len() - 1]);
		let half = smooth.max(0.0) / 2.0;
		let (mut a, mut b, mut sum) = (0usize, 0usize, 0.0);
		let mut smoothed: Vec<f64> = (0..prof.len())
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
		// Junctions: move the line to the height of the other road. The move falls to 0 across a distance that adds a grade of 10 % or
		// less, but not farther than the next junction.
		let on: Vec<(usize, f64)> = fixed.iter().enumerate().filter_map(|(i, h)| h.map(|h| (i, h))).collect();
		for (k, &(i, h)) in on.iter().enumerate() {
			let by = h - smoothed[i];
			let fade = (by.abs() / 0.1).max(smooth);
			let mut spread = |range: &mut dyn Iterator<Item = usize>, end: f64| {
				let fade = fade.min((end - prof[i].0).abs());
				for j in range.take_while(|&j| (prof[j].0 - prof[i].0).abs() < fade) {
					smoothed[j] += by * feather_weight((prof[j].0 - prof[i].0).abs() / fade);
				}
			};
			spread(&mut (0..i).rev().take_while(|&j| fixed[j].is_none()), if k > 0 { prof[on[k - 1].0].0 } else { f64::MIN });
			spread(&mut (i + 1..prof.len()).take_while(|&j| fixed[j].is_none()), on.get(k + 1).map_or(f64::MAX, |n| prof[n.0].0));
			smoothed[i] = h;
		}
		// Grade limit: forward, then backward. After the backward pass each pair of samples keeps the limit. The junctions stay.
		if max_slope > 0.0 {
			// Between a road and a plot that stay, a line that is too short for the limit gets one even ramp and no step.
			let mut limit = vec![max_slope; prof.len()];
			if hold.is_some() {
				for w in on.windows(2) {
					let ((i, a), (j, b)) = (w[0], w[1]);
					let need = (b - a).abs() / (prof[j].0 - prof[i].0).max(1e-9) * 1.001;
					limit[i..=j].iter_mut().for_each(|l| *l = l.max(need));
				}
			}
			for i in (1..prof.len()).filter(|&i| fixed[i].is_none()) {
				let g = limit[i] * (prof[i].0 - prof[i - 1].0);
				smoothed[i] = smoothed[i].clamp(smoothed[i - 1] - g, smoothed[i - 1] + g);
			}
			for i in (0..prof.len() - 1).rev().filter(|&i| fixed[i].is_none()) {
				let g = limit[i] * (prof[i + 1].0 - prof[i].0);
				smoothed[i] = smoothed[i].clamp(smoothed[i + 1] - g, smoothed[i + 1] + g);
			}
		}
		Profile(prof.iter().zip(smoothed).map(|(p, h)| (p.0, h)).collect())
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
		assert!(h.flatten_polygons(&[pad(10.0), pad(40.0)], None, 3.0).is_some());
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
		let r = h.flatten_polygons(&[vec![[20.0, 20.0], [40.0, 20.0], [40.0, 40.0], [20.0, 40.0]]], None, 10.0).unwrap();
		// Inside (even-odd rule: the cells on the east and north edges are outside): the mean of x / 2 for x 20..39 is 14.75.
		assert_eq!((at(&h, 30, 30), at(&h, 21, 39)), (14.75, 14.75));
		assert!(at(&h, 45, 30) > 14.75 && at(&h, 45, 30) < 22.5);
		assert_eq!((at(&h, 51, 30), at(&h, 30, 55)), (25.5, 15.0));
		assert_eq!((r[0], r[2]), (11, 50));
		h.undo();
		assert_eq!(at(&h, 30, 30), 15.0);
		h.redo();
		let mut flat = Heights::from_asc(&Asc::from_south_rows(n, n, &data, 0.0, 0.0, 1.0));
		flat.flatten_polygons(&[vec![[20.0, 20.0], [40.0, 20.0], [40.0, 40.0]]], Some(3.0), 0.0);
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
	// The steepest grade between two neighbors.
	fn steepest(h: &Heights) -> f64 {
		let v = h.values();
		let n = h.ncols;
		let steps = (0..n * n).flat_map(|i| [(i % n + 1 < n).then_some(i + 1), (i + n < n * n).then_some(i + n)].into_iter().flatten().map(move |j| (i, j)));
		steps.map(|(i, j)| (v[i] - v[j]).abs() as f64 / h.cellsize).fold(0.0, f64::max)
	}
	// A slope of 40 % to the north, 256 x 256 cells of 2 m.
	fn hill() -> Heights {
		let data: Vec<f32> = (0..256 * 256).map(|i| (i / 256) as f32 * 0.8).collect();
		Heights::from_asc(&Asc::from_south_rows(256, 256, &data, 0.0, 0.0, 2.0))
	}
	#[test]
	fn a_hairpin_has_no_cliff_between_its_legs() {
		// Two legs along the slope, 40 m apart. The upper leg is 16 m higher at its start than the lower leg at its end.
		let line: Vec<[f64; 2]> = [[100.0, 200.0], [300.0, 200.0]].into_iter().chain((1..16).map(|i| (i as f64 * std::f64::consts::PI / 16.0).sin_cos()).map(|(s, c)| [300.0 + 20.0 * s, 220.0 - 20.0 * c])).chain([[300.0, 240.0], [100.0, 240.0]]).collect();
		let mut h = hill();
		h.road(&line, 10.0, 40.0, 15.0, 0.3, 0.0);
		// 16 m in the 30 m between the roadbeds is a mean grade of 53 %. The smooth curve has 2 x that in its middle.
		assert!(steepest(&h) < 1.2, "{}", steepest(&h));
		// The legs keep their own height, and they are flat across.
		for (y, goal) in [(200.0, 80.0), (240.0, 96.0)] {
			for d in [-4.0, 0.0, 4.0] {
				assert!((h.at(200.0, y + d) - goal).abs() < 0.15, "{y} {d}: {}", h.at(200.0, y + d));
			}
		}
		// Far from the road, no change.
		assert_eq!((h.at(200.0, 154.0), h.at(200.0, 286.0)), (hill().at(200.0, 154.0), hill().at(200.0, 286.0)));
		// The same for two lines, in both orders.
		let legs = [vec![[100.0, 200.0], [300.0, 200.0]], vec![[100.0, 240.0], [290.0, 240.0]]];
		let (mut a, mut b) = (hill(), hill());
		a.roads(&legs, 10.0, 40.0, 15.0, 0.3, 0.0, &[]);
		b.roads(&[legs[1].clone(), legs[0].clone()], 10.0, 40.0, 15.0, 0.3, 0.0, &[]);
		assert_eq!(a.values(), b.values());
		assert!(steepest(&a) < 1.2, "{}", steepest(&a));
		for d in [-4.0, 0.0, 4.0] {
			assert!((a.at(200.0, 200.0 + d) - 80.0).abs() < 0.15 && (a.at(200.0, 240.0 + d) - 96.0).abs() < 0.15);
		}
	}
	#[test]
	fn a_branch_meets_the_main_road() {
		// The grade limit (20 %) moves the main road (up the slope of 40 %) far from the terrain. The branch starts on it.
		let mut h = hill();
		h.roads(&[vec![[200.0, 150.0], [400.0, 150.0]], vec![[200.0, 100.0], [200.0, 400.0]]], 8.0, 20.0, 15.0, 0.2, 0.0, &[]);
		for i in 1..190 {
			let (a, b) = (h.at(199.0 + i as f64, 150.0), h.at(200.0 + i as f64, 150.0));
			assert!((a - b).abs() < 0.25, "{i}: {a} {b}");
		}
		// The end of the branch is on the terrain again.
		assert!((h.at(390.0, 150.0) - 60.0).abs() < 0.1, "{}", h.at(390.0, 150.0));
	}
	#[test]
	fn near_pads_and_polygons_have_no_step() {
		let ring = |x: f64, y: f64, r: f64| vec![[x - r, y - r], [x + r, y - r], [x + r, y + r], [x - r, y + r]];
		// Two pads on flat ground, 40 m apart (edge to edge), with 10 m between their levels. The feather of each pad goes over the other.
		let new = || Heights::from_asc(&Asc::from_south_rows(128, 128, &[0.0; 128 * 128], 0.0, 0.0, 2.0));
		let pad = |x: f64, level: f64| super::Pad { ring: ring(x, 128.0, 9.0), level };
		let mut p = new();
		p.pads(&[pad(100.0, 10.0), pad(158.0, 20.0)], 0.0, 60.0, false, &[]);
		assert_eq!((p.at(108.0, 128.0), p.at(150.0, 128.0)), (10.0, 20.0));
		// 10 m in 36 m, with a smooth curve: less than 2 x the mean grade.
		for x in 109..150 {
			let g = p.at(x as f64, 128.0) - p.at(x as f64 - 1.0, 128.0);
			assert!((-0.01..0.6).contains(&g), "{x}: {g}");
		}
		// Polygons: each one gets its mean, in all orders. The second one does not change the first one.
		let (mut a, mut b) = (hill(), hill());
		let rings = [ring(200.0, 200.0, 11.0), ring(200.0, 250.0, 11.0)];
		a.flatten_polygons(&rings, None, 40.0);
		b.flatten_polygons(&[rings[1].clone(), rings[0].clone()], None, 40.0);
		assert_eq!(a.values(), b.values());
		assert_eq!((a.at(192.0, 192.0), a.at(192.0, 242.0)), (a.at(208.0, 208.0), a.at(208.0, 258.0)));
		// 20 m in 28 m between the polygons.
		assert!(steepest(&a) < 1.7, "{}", steepest(&a));
	}
	#[test]
	fn a_village_on_a_hill_has_no_walls() {
		// 5 rows of 5 houses (12 x 10 m) on a slope of 40 %, with 4 m between them. The margin of each house (4 m) goes up to the walls of
		// the next house.
		let house = |i: usize| {
			let (x, y) = (200.0 + (i % 5) as f64 * 16.0, 200.0 + (i / 5) as f64 * 14.0);
			vec![[x, y], [x + 12.0, y], [x + 12.0, y + 10.0], [x, y + 10.0]]
		};
		let mut rings: Vec<_> = (0..25).map(house).collect();
		// A house with no other house near it.
		rings.push(vec![[401.0, 201.0], [411.0, 201.0], [411.0, 211.0], [401.0, 211.0]]);
		let mut h = hill();
		h.flatten_buildings(&rings, 4.0, 30.0, &[]);
		assert!(steepest(&h) < 1.3, "{}", steepest(&h));
		for r in &rings {
			let (a, b) = (h.at(r[0][0] + 2.0, r[0][1] + 2.0), h.at(r[2][0] - 2.0, r[2][1] - 2.0));
			assert!((a - b).abs() < 1e-3, "{r:?}: {a} {b}");
		}
		// It keeps the mean height under it, and its margin is nearly flat (1.2 m of slope in the terrain).
		assert!((h.at(406.0, 206.0) - 82.4).abs() < 0.01, "{}", h.at(406.0, 206.0));
		assert!((h.at(406.0, 206.0) - h.at(406.0, 214.0)).abs() < 0.5, "{}", h.at(406.0, 214.0));
	}
	#[test]
	fn lots_are_flat_with_their_buildings_and_do_not_change_roads() {
		// Two plots of 24 x 24 m on a slope of 40 %, with one line between them. A house of the first one goes 4 m over its back side. A road
		// goes along the front side of the plots, 1 m from it.
		let ring = |x: f64, y: f64, w: f64, d: f64| vec![[x, y], [x + w, y], [x + w, y + d], [x, y + d]];
		let house = ring(205.0, 218.0, 10.0, 10.0);
		let lots = [super::Lot { ring: ring(200.0, 200.0, 24.0, 24.0), buildings: vec![house.clone()] }, super::Lot { ring: ring(224.0, 200.0, 24.0, 24.0), buildings: vec![] }];
		let road = super::Road { line: vec![[150.0, 196.0], [300.0, 196.0]], width: 6.0 };
		let mut h = hill();
		assert!(h.flatten_lots(&lots, 2.0, 20.0, &[road]).is_some());
		let spread = |x: f64, y: f64, w: f64, d: f64| {
			let v: Vec<f64> = (0..=10).flat_map(|i| (0..=10).map(move |j| (i, j))).map(|(i, j)| h.at(x + w * i as f64 / 10.0, y + d * j as f64 / 10.0)).collect();
			v.iter().copied().fold(f64::MIN, f64::max) - v.iter().copied().fold(f64::MAX, f64::min)
		};
		// The yards, up to the cells next to the road, and the house.
		assert!(spread(202.0, 206.0, 20.0, 16.0) < 1e-3 && spread(226.0, 206.0, 20.0, 16.0) < 1e-3);
		assert!(spread(206.0, 208.0, 8.0, 18.0) < 1e-3);
		for x in 150..=300 {
			for y in [193.0, 196.0, 199.0] {
				assert_eq!(h.at(x as f64, y), hill().at(x as f64, y), "{x} {y}");
			}
		}
		assert!(steepest(&h) < 1.8, "{}", steepest(&h));
		// One undo step.
		h.undo();
		assert_eq!(h.values(), hill().values());
	}
	#[test]
	fn a_drive_joins_a_road_and_a_plot_and_changes_none_of_them() {
		// A road along y = 200 m, a plot 60 m from it, and a ditch 6 m deep between them.
		let start = || {
			let data: Vec<f32> = (0..256 * 256).map(|i| (i / 256) as f32 * 2.0).map(|y| 80.0 + y * 0.05 - (6.0 - (y - 232.0).abs() * 0.6).max(0.0)).collect();
			Heights::from_asc(&Asc::from_south_rows(256, 256, &data, 0.0, 0.0, 2.0))
		};
		let road = super::Road { line: vec![[100.0, 200.0], [300.0, 200.0]], width: 6.0 };
		let plot = vec![[190.0, 260.0], [214.0, 260.0], [214.0, 284.0], [190.0, 284.0]];
		let mut h = start();
		h.flatten_lots(&[super::Lot { ring: plot.clone(), buildings: vec![] }], 2.0, 20.0, &[]);
		let before = h.values();
		assert!(h.drives(&[vec![[200.0, 200.0], [200.0, 262.0]]], 5.0, 30.0, 30.0, 0.25, 0.05, &[plot], &[road]).is_some());
		let grade = |h: &Heights| (0..58).map(|i| (h.at(200.0, 201.0 + i as f64) - h.at(200.0, 200.0 + i as f64)).abs()).fold(0.0, f64::max);
		assert!(grade(&start()) > 0.55 && grade(&h) < 0.3, "{}", grade(&h));
		let after = h.values();
		for i in 0..256 * 256 {
			let (x, y) = ((i % 256) as f64 * 2.0, (255 - i / 256) as f64 * 2.0);
			// The road, the other side of it, and the plot.
			if y <= 203.0 || ((190.0..=214.0).contains(&x) && (260.0..=284.0).contains(&y)) {
				assert_eq!(before[i], after[i], "{x} {y}");
			}
		}
	}
	#[test]
	fn free_pads_find_their_levels_together() {
		// Two houses 4 m from each other with 8 m between their levels, a chair in the first house, a bad pad, and a house far away.
		let ring = |x: f64, y: f64, w: f64| vec![[x, y], [x + w, y], [x + w, y + w], [x, y + w]];
		let pad = |ring: Vec<[f64; 2]>, level: f64| super::Pad { ring, level };
		let pads = [pad(ring(200.0, 200.0, 12.0), 82.0), pad(ring(200.0, 216.0, 12.0), 90.0), pad(ring(204.0, 204.0, 1.0), 82.5), pad(vec![], 7.0), pad(ring(400.0, 200.0, 12.0), 82.4)];
		let mut fixed = hill();
		let (_, same) = fixed.pads(&pads, 0.0, 30.0, false, &[]);
		assert_eq!(same, [82.0, 90.0, 82.5, 7.0, 82.4]);
		let mut h = hill();
		let (r, l) = h.pads(&pads, 0.0, 30.0, true, &[]);
		assert!(r.is_some());
		// The houses move toward each other, the ground is at their new levels, and the slopes are smaller.
		assert!(l[1] - l[0] < 7.0 && l[1] > l[0], "{l:?}");
		assert!((h.at(206.0, 210.0) - l[0]).abs() < 1e-3 && (h.at(206.0, 222.0) - l[1]).abs() < 1e-3);
		assert!(steepest(&h) < steepest(&fixed) * 0.8, "{} {}", steepest(&h), steepest(&fixed));
		// The chair moves with its house, and the house with no other house near it stays.
		assert!((l[2] - l[0] - 0.5).abs() < 1e-6 && l[3] == 7.0 && (l[4] - 82.4).abs() < 0.1, "{l:?}");
		// One undo step.
		h.undo();
		assert_eq!(h.values(), hill().values());
	}
	#[test]
	fn roads_and_houses_do_not_change_each_other() {
		// A road along the hill, and houses at the two sides of it, 3 m from the road (6 m wide).
		let line = vec![[100.0, 200.0], [300.0, 200.0]];
		let rings: Vec<_> = (0..8).flat_map(|i| [[140.0 + i as f64 * 16.0, 206.0], [140.0 + i as f64 * 16.0, 182.0]]).map(|[x, y]| vec![[x, y], [x + 12.0, y], [x + 12.0, y + 12.0], [x, y + 12.0]]).collect();
		let road = super::Road { line: line.clone(), width: 6.0 };
		let floors = |h: &Heights| rings.iter().map(|r| [h.at(r[0][0] + 2.0, r[0][1] + 2.0), h.at(r[2][0] - 2.0, r[2][1] - 2.0)]).collect::<Vec<_>>();
		let bed = |h: &Heights| (100..=300).flat_map(|x| [-3.0, 0.0, 3.0].map(|d| h.at(x as f64, 200.0 + d))).collect::<Vec<_>>();
		// The road first: the houses do not change it.
		let mut h = hill();
		h.roads(&[line.clone()], 6.0, 10.0, 15.0, 0.3, 0.0, &[]);
		let before = bed(&h);
		h.flatten_buildings(&rings, 4.0, 30.0, &[road]);
		assert_eq!(bed(&h), before);
		assert!(floors(&h).iter().all(|f| (f[0] - f[1]).abs() < 1e-3));
		// Then the road again with a large feather: the houses stay, and the ground far from the houses changes.
		let old = floors(&h);
		h.roads(&[vec![[100.0, 203.0], [300.0, 203.0]]], 6.0, 30.0, 15.0, 0.3, 0.0, &rings);
		assert_eq!(floors(&h), old);
		assert!((h.at(110.0, 206.0) - h.at(110.0, 200.0)).abs() < 0.1);
	}
	#[test]
	fn near_houses_do_not_change_far_ground_or_nodata() {
		// NODATA cells around a house: they stay, and all other heights are finite.
		let mut h = hill();
		let holes: Vec<_> = (0..256 * 256).map(|i| (i % 256, i / 256)).filter(|(c, r)| (95..115).contains(c) && (140..160).contains(r) && (c + r) % 2 == 0).map(|(c, r)| (c, r, -9999.0)).collect();
		h.set_cells(holes.clone());
		h.flatten_buildings(&[vec![[200.0, 200.0], [212.0, 200.0], [212.0, 210.0], [200.0, 210.0]]], 4.0, 30.0, &[]);
		assert!(holes.iter().all(|&(c, r, v)| h.get(c, r) == v));
		let (v, old) = (h.values(), hill().values());
		assert!(v.iter().all(|v| *v == -9999.0 || (0.0..=204.0).contains(v)));
		// 34 m from the house, the change ends.
		assert!((0..256 * 256).filter(|i| i % 256 < 82 || i % 256 > 124).all(|i| v[i] == old[i]));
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
		h.pads(&[pad(155.0, 155.0, 3.0, 20.0)], 0.0, 0.0, false, &[]).0.unwrap();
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
		h.pads(&[pad(155.0, 155.0, 3.0, 20.0)], 10.0, 30.0, false, &[]).0.unwrap();
		let at = |h: &Heights, c: usize| h.get(c, 31 - 15);
		assert_eq!((at(&h, 15), at(&h, 16), at(&h, 24)), (20.0, 20.0, 24.0));
		assert!((at(&h, 14) - 20.0).abs() < 1.0 && (at(&h, 17) - 20.0).abs() < 1.0);
		// In the feather, the ground goes from the pad down to the terrain (7 m lower on the west side).
		for c in [13, 18, 19] {
			let up = at(&h, c) - c as f32;
			assert!(up > 0.0 && up < 7.0, "{c}: {up}");
		}
		// Two pads that meet: the lowest level counts, in both orders.
		for order in [[10.0, 12.0], [12.0, 10.0]] {
			let mut h = new();
			h.pads(&[pad(155.0, 155.0, 3.0, order[0]), pad(163.0, 155.0, 3.0, order[1])], 0.0, 0.0, false, &[]).0.unwrap();
			assert_eq!(at(&h, 16), 10.0);
		}
		assert!(new().pads(&[], 0.0, 5.0, false, &[]).0.is_none());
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
