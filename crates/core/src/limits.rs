//! Limits of the mask paint: the rules of the ground (height, slope, hollow or ridge, water, distance to the sea and to lines), and the
//! tiles that have 6 layers. A paint tool changes only the pixels that the limits allow (see mask.rs).
//! Pixels are mask pixels (row 0 is the north row), positions are local meters.
use crate::flow::{self, Field, Flow};
use crate::height::Heights;
use crate::mask::{seg_dist, Mask};
use crate::tiles::Layout;
use crate::tilestore::Rect;
use std::sync::atomic::{AtomicBool, Ordering};

/// The most nodes on each side for the hollows and the distance to the sea.
const FINE: usize = 4096;
/// The size of the squares that keep the lines near them, in meters.
const SQUARE: f64 = 32.0;

/// A range of values: from, to. None: no limit on that side.
pub type Range = [Option<f64>; 2];

fn active(r: &Range) -> bool {
	r[0].is_some() || r[1].is_some()
}
fn within(r: &Range, v: f64) -> bool {
	r[0].is_none_or(|a| v >= a) && r[1].is_none_or(|b| v <= b)
}

/// The rules. A pixel must agree with all of them.
#[derive(Debug, Clone, PartialEq, serde::Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Rules {
	/// Meters above sea level.
	pub height: Range,
	/// Degrees.
	pub slope: Range,
	/// Meters above the mean of the ground around it: below 0 is a hollow, above 0 is a ridge.
	pub relief: Range,
	/// The distance for that mean, in meters.
	pub relief_radius: f64,
	/// The ground that drains over the point, in hectares (see flow.rs).
	pub catchment: Range,
	/// The distance to the ground below sea level (0 m), in meters. The sea itself is 0.
	pub sea: Range,
	/// The distance to the lines, in meters (from the edge of a road).
	pub lines: Range,
	/// The edge of the area goes in and out by this distance, in meters.
	pub ragged: f64,
}

impl Default for Rules {
	fn default() -> Rules {
		Rules { height: [None; 2], slope: [None; 2], relief: [None; 2], relief_radius: 50.0, catchment: [None; 2], sea: [None; 2], lines: [None; 2], ragged: 0.0 }
	}
}

impl Rules {
	pub fn active(&self) -> bool {
		[&self.height, &self.slope, &self.relief, &self.catchment, &self.sea, &self.lines].into_iter().any(active)
	}
}

/// A line for the distance rule: its points and the half of its width.
#[derive(Debug, Clone, PartialEq, serde::Deserialize)]
pub struct Line {
	pub points: Vec<[f64; 2]>,
	pub half: f64,
}

/// The segments near each square of the map.
struct Lines {
	w: usize,
	h: usize,
	near: Vec<Vec<u32>>,
	segs: Vec<([f64; 2], [f64; 2], f64)>,
	/// Distances above this are not exact (they are infinity).
	reach: f64,
}

impl Lines {
	fn new(lines: &[Line], size: (f64, f64), reach: f64) -> Lines {
		let segs: Vec<_> = lines.iter().flat_map(|l| l.points.windows(2).map(|p| (p[0], p[1], l.half))).collect();
		let (w, h) = ((size.0 / SQUARE).ceil().max(1.0) as usize, (size.1 / SQUARE).ceil().max(1.0) as usize);
		let mut near = vec![Vec::new(); w * h];
		for (i, (a, b, half)) in segs.iter().enumerate() {
			let r = reach + half;
			let cut = |v: f64, n: usize| (v / SQUARE).floor().clamp(0.0, (n - 1) as f64) as usize;
			if a[0].max(b[0]) + r < 0.0 || a[1].max(b[1]) + r < 0.0 || a[0].min(b[0]) - r > size.0 || a[1].min(b[1]) - r > size.1 {
				continue;
			}
			for y in cut(a[1].min(b[1]) - r, h)..=cut(a[1].max(b[1]) + r, h) {
				for x in cut(a[0].min(b[0]) - r, w)..=cut(a[0].max(b[0]) + r, w) {
					// The square is out of reach when its center is farther than its half diagonal more.
					let c = [(x as f64 + 0.5) * SQUARE, (y as f64 + 0.5) * SQUARE];
					if seg_dist(c, *a, *b).0 <= r + SQUARE * std::f64::consts::FRAC_1_SQRT_2 {
						near[y * w + x].push(i as u32);
					}
				}
			}
		}
		Lines { w, h, near, segs, reach }
	}
	fn distance(&self, x: f64, y: f64) -> f64 {
		let cut = |v: f64, n: usize| (v / SQUARE).floor().clamp(0.0, (n - 1) as f64) as usize;
		let d = self.near[cut(y, self.h) * self.w + cut(x, self.w)]
			.iter()
			.map(|&i| {
				let (a, b, half) = self.segs[i as usize];
				(seg_dist([x, y], a, b).0 - half).max(0.0)
			})
			.fold(f64::INFINITY, f64::min);
		if d > self.reach { f64::INFINITY } else { d }
	}
}

/// The mean of the values in a square of 2 r + 1 nodes around each node (only the nodes on the map).
fn mean(f: &Field, r: usize) -> Vec<f32> {
	let rows = |v: &[f32], w: usize, h: usize| -> Vec<f32> {
		// The result has the rows as columns, so two calls give the first order back.
		let lines = crate::par_map(h, |y| {
			let row = &v[y * w..(y + 1) * w];
			let mut sum: f64 = row[..r.min(w)].iter().map(|&a| a as f64).sum();
			(0..w)
				.map(|x| {
					if x + r < w {
						sum += row[x + r] as f64;
					}
					if x > r {
						sum -= row[x - r - 1] as f64;
					}
					(sum / ((x + r).min(w - 1) - x.saturating_sub(r) + 1) as f64) as f32
				})
				.collect::<Vec<f32>>()
		});
		(0..w).flat_map(|x| lines.iter().map(move |l| l[x])).collect()
	};
	rows(&rows(&f.v, f.w, f.h), f.h, f.w)
}

/// The distance of each node to the nearest node with `is`, in meters (exact, by rows and then by columns).
fn distance(f: &Field, is: impl Fn(f32) -> bool) -> Vec<f32> {
	let far = (f.w + f.h) as f32;
	let (w, h) = (f.w, f.h);
	// Along each column: the distance in steps to the nearest node of the column.
	let mut col: Vec<f32> = f.v.iter().map(|&v| if is(v) { 0.0 } else { far }).collect();
	for i in w..w * h {
		col[i] = col[i].min(col[i - w] + 1.0);
	}
	for i in (0..w * (h - 1)).rev() {
		col[i] = col[i].min(col[i + w] + 1.0);
	}
	// Along each row: the lowest of the parabolas (x - q)^2 + col(q)^2 (Felzenszwalb and Huttenlocher).
	let rows = crate::par_map(h, |y| {
		let g: Vec<f32> = col[y * w..(y + 1) * w].iter().map(|v| v * v).collect();
		let (mut at, mut from) = (vec![0usize], vec![f32::NEG_INFINITY]);
		for q in 1..w {
			loop {
				let p = at[at.len() - 1];
				let s = ((g[q] + (q * q) as f32) - (g[p] + (p * p) as f32)) / (2.0 * (q - p) as f32);
				if s <= from[from.len() - 1] && at.len() > 1 {
					at.pop();
					from.pop();
				} else {
					at.push(q);
					from.push(s);
					break;
				}
			}
		}
		let mut k = 0;
		(0..w)
			.map(|x| {
				while k + 1 < at.len() && from[k + 1] <= x as f32 {
					k += 1;
				}
				let d = x as f32 - at[k] as f32;
				(d * d + g[at[k]]).sqrt() * f.step as f32
			})
			.collect::<Vec<f32>>()
	});
	rows.concat()
}

/// The maps that the rules use. They stay until the terrain changes.
#[derive(Default)]
struct Maps {
	/// `version` of the heights.
	version: u64,
	fine: Option<Field>,
	relief: Option<(f64, Field)>,
	/// The logarithm (base 2) of the hectares: the values between two nodes of a stream and its bank are then correct.
	catchment: Option<Field>,
	sea: Option<Field>,
}

/// The tiles of the game export, for the limit of 6 layers.
struct Tiles {
	layout: Layout,
	/// The layer number of each palette index.
	layer: Vec<u8>,
	/// The rectangle of each tile in mask pixels, and the first and the last tile of each pixel column (the same for rows).
	rects: Vec<Rect>,
	span: Vec<[u16; 2]>,
	/// For the color of the open step: the tile has 6 layers, and this layer is not one of them. None: not counted yet.
	full: Vec<Option<bool>>,
	/// The paint did not go into the tile.
	refused: Vec<AtomicBool>,
}

#[derive(Default)]
pub struct Limits {
	rules: Option<Rules>,
	/// The lines of the distance rule, and their squares (made again when the lines, the map size, or the largest distance change).
	all: Vec<Line>,
	lines: Option<((f64, f64), Lines)>,
	maps: Maps,
	tiles: Option<Tiles>,
}

/// The largest number of layers in a tile.
pub const MAX_LAYERS: usize = 6;

impl Limits {
	/// Set the limits for the next paint step. `lines`: the lines of the distance rule, None keeps the lines of the last call. `tiles`: the layout of the game tiles and the layer number of each palette index.
	pub fn set(&mut self, rules: Option<Rules>, lines: Option<Vec<Line>>, tiles: Option<(Layout, Vec<u8>)>, mask: &Mask, terrain: Option<&Heights>) -> Result<(), String> {
		self.rules = rules.filter(Rules::active);
		if let Some(l) = lines {
			self.all = l;
			self.lines = None;
		}
		self.tiles = tiles.map(|(layout, layer)| {
			let n = layout.n;
			let rects: Vec<Rect> = (0..n * n).map(|t| layout.rect_in(mask.width, t % n, t / n)).collect();
			let span = (0..mask.width)
				.map(|x| {
					let of = |t: &u32| (rects[*t as usize][0]..rects[*t as usize][2]).contains(&x);
					[(0..n).find(of).unwrap_or(0) as u16, (0..n).rev().find(of).unwrap_or(0) as u16]
				})
				.collect();
			Tiles { layout, layer, full: vec![None; rects.len()], refused: rects.iter().map(|_| AtomicBool::new(false)).collect(), rects, span }
		});
		let Some(r) = &self.rules else { return Ok(()) };
		let t = terrain.ok_or("open a heightmap first: the paint rules use it")?;
		let m = &mut self.maps;
		if m.version != t.s.version {
			*m = Maps { version: t.s.version, ..Default::default() };
		}
		if active(&r.relief) || active(&r.sea) {
			let f = m.fine.get_or_insert_with(|| Field::heights(t, FINE));
			if active(&r.relief) && m.relief.as_ref().is_none_or(|p| p.0 != r.relief_radius) {
				let mid = mean(f, (r.relief_radius / f.step).round().max(1.0) as usize);
				m.relief = Some((r.relief_radius, f.with(f.v.iter().zip(mid).map(|(z, a)| z - a).collect())));
			}
			if active(&r.sea) && m.sea.is_none() {
				m.sea = Some(f.with(distance(f, |z| z < 0.0)));
			}
		}
		if active(&r.catchment) && m.catchment.is_none() {
			let mut c = Flow::new(Field::heights(t, flow::MAX_NODES), 0.0).catchment();
			c.v.iter_mut().for_each(|v| *v = v.log2());
			m.catchment = Some(c);
		}
		if active(&r.lines) {
			// Only distances up to the largest limit are necessary.
			let reach = r.lines[1].or(r.lines[0]).unwrap_or(0.0).max(0.0);
			let size = (t.ncols as f64 * t.cellsize, t.nrows as f64 * t.cellsize);
			if self.lines.as_ref().is_none_or(|l| l.0 != size || l.1.reach != reach) {
				self.lines = Some((size, Lines::new(&self.all, size, reach)));
			}
		}
		Ok(())
	}
	/// Count the layers of the tiles in the rectangle, for a paint with the palette index `color`. Call it before `allows`.
	pub fn prepare(&mut self, mask: &Mask, r: [i64; 4], color: u8) {
		let Some(t) = &mut self.tiles else { return };
		let todo: Vec<usize> = (0..t.rects.len())
			.filter(|&i| {
				let q = t.rects[i].map(i64::from);
				t.full[i].is_none() && q[0] < r[2] && r[0] < q[2] && q[1] < r[3] && r[1] < q[3]
			})
			.collect();
		let layer = &t.layer;
		let done = crate::par_map(todo.len(), |k| {
			let mut has = [false; 256];
			let [x0, y0, x1, y1] = t.rects[todo[k]];
			mask.each_run(x0, y0, x1, y1, |v| has[layer[v as usize] as usize] = true);
			!has[layer[color as usize] as usize] && has.iter().filter(|&&h| h).count() >= MAX_LAYERS
		});
		for (i, f) in todo.into_iter().zip(done) {
			t.full[i] = Some(f);
		}
	}
	/// A paint step can change this pixel.
	pub fn allows(&self, terrain: Option<&Heights>, mask: (u32, u32), x: u32, y: u32) -> bool {
		if let (Some(r), Some(t)) = (&self.rules, terrain) {
			let (w, h) = (t.ncols as f64 * t.cellsize, t.nrows as f64 * t.cellsize);
			if !self.ground(r, t, (x as f64 + 0.5) / mask.0 as f64 * w, h - (y as f64 + 0.5) / mask.1 as f64 * h) {
				return false;
			}
		}
		let Some(t) = &self.tiles else { return true };
		let mut ok = true;
		for ty in t.span[y as usize][0]..=t.span[y as usize][1] {
			for tx in t.span[x as usize][0]..=t.span[x as usize][1] {
				let i = ty as usize * t.layout.n as usize + tx as usize;
				if t.full[i] == Some(true) {
					t.refused[i].store(true, Ordering::Relaxed);
					ok = false;
				}
			}
		}
		ok
	}
	/// The rules at a point.
	fn ground(&self, r: &Rules, t: &Heights, x: f64, y: f64) -> bool {
		let (mut x, mut y) = (x, y);
		if r.ragged > 0.0 {
			// The same noise for each stroke, so that the edge stays where it is.
			let s = (r.ragged * 2.0).max(1.0);
			let n = |seed: u32| (crate::height::noise(seed, x / s, y / s) + 0.5 * crate::height::noise(seed + 1, x / s * 2.7, y / s * 2.7)) * r.ragged;
			(x, y) = (x + n(11), y + n(23));
		}
		if active(&r.height) && !within(&r.height, t.at(x, y)) {
			return false;
		}
		if active(&r.slope) {
			let c = t.cellsize;
			let g = (t.at(x + c / 2.0, y) - t.at(x - c / 2.0, y)).hypot(t.at(x, y + c / 2.0) - t.at(x, y - c / 2.0)) / c;
			if !within(&r.slope, g.atan().to_degrees()) {
				return false;
			}
		}
		let m = &self.maps;
		// `set` made the map of each active rule.
		let map = |range: &Range, f: Option<&Field>, power: bool| !active(range) || f.is_some_and(|f| within(range, if power { f.at(x, y).exp2() } else { f.at(x, y) }));
		map(&r.relief, m.relief.as_ref().map(|f| &f.1), false)
			&& map(&r.sea, m.sea.as_ref(), false)
			&& map(&r.catchment, m.catchment.as_ref(), true)
			&& (!active(&r.lines) || self.lines.as_ref().is_some_and(|l| within(&r.lines, l.1.distance(x, y))))
	}
	/// The tiles (tx, ty) that the paint did not go into, since `set`.
	pub fn refused(&self) -> Vec<[u32; 2]> {
		let Some(t) = &self.tiles else { return Vec::new() };
		t.refused.iter().enumerate().filter(|(_, r)| r.load(Ordering::Relaxed)).map(|(i, _)| [i as u32 % t.layout.n, i as u32 / t.layout.n]).collect()
	}
}

#[cfg(test)]
mod tests {
	use super::*;
	use crate::asc::Asc;
	use crate::mask::Paint;
	fn heights(n: usize, cell: f64, f: impl Fn(f64, f64) -> f64) -> Heights {
		let data = (0..n).flat_map(|r| (0..n).map(move |c| (c, r))).map(|(c, r)| f(c as f64 * cell, (n - 1 - r) as f64 * cell) as f32).collect();
		Heights::from_asc(&Asc { ncols: n, nrows: n, xll: 0.0, yll: 0.0, cellsize: cell, nodata: -9999.0, header: Vec::new(), data })
	}
	fn mask(n: u32) -> Mask {
		Mask::from_fn(n, n, (0..8).map(|i| [i, 0, 0]).collect(), |_, _| 0)
	}
	/// The limits of a rule on a map of 640 m with a mask of 640 px (1 m for each pixel). `at(x, y)`: local meters.
	fn check(t: &Heights, r: Rules, lines: &[Line]) -> impl Fn(f64, f64) -> bool {
		let m = mask(640);
		let mut l = Limits::default();
		l.set(Some(r), Some(lines.to_vec()), None, &m, Some(t)).unwrap();
		let ok: Vec<bool> = (0..640 * 640u32).map(|i| l.allows(Some(t), (640, 640), i % 640, i / 640)).collect();
		move |x, y| ok[(639 - y as usize) * 640 + x as usize]
	}
	#[test]
	fn height_and_slope() {
		// Flat at -10 m west of x = 200, then a slope of 45 degrees up to x = 300, then flat.
		let t = heights(128, 5.0, |x, _| (x - 200.0).clamp(0.0, 100.0) - 10.0);
		let c = check(&t, Rules { height: [Some(0.0), Some(50.0)], ..Default::default() }, &[]);
		assert_eq!([100.0, 215.0, 255.0, 265.0, 400.0].map(|x| c(x, 300.0)), [false, true, true, false, false]);
		let c = check(&t, Rules { slope: [Some(40.0), None], ..Default::default() }, &[]);
		assert_eq!([100.0, 250.0, 400.0].map(|x| c(x, 300.0)), [false, true, false]);
		// The two rules together.
		let c = check(&t, Rules { slope: [Some(40.0), None], height: [None, Some(20.0)], ..Default::default() }, &[]);
		assert_eq!([210.0, 270.0].map(|x| c(x, 300.0)), [true, false]);
	}
	#[test]
	fn hollows_the_sea_and_lines() {
		// A ditch 10 m deep along x = 400, and the sea west of x = 100.
		let t = heights(128, 5.0, |x, _| if x < 100.0 { -5.0 } else { 20.0 - 10.0 * (-(x - 400.0).powi(2) / 400.0).exp() });
		let c = check(&t, Rules { relief: [None, Some(-2.0)], relief_radius: 60.0, ..Default::default() }, &[]);
		assert_eq!([250.0, 400.0, 500.0].map(|x| c(x, 300.0)), [false, true, false]);
		let c = check(&t, Rules { sea: [None, Some(50.0)], ..Default::default() }, &[]);
		assert_eq!([50.0, 140.0, 160.0].map(|x| c(x, 300.0)), [true, true, false]);
		// A road 8 m wide along y = 200, and a second line far away.
		let road = [Line { points: vec![[0.0, 200.0], [640.0, 200.0]], half: 4.0 }, Line { points: vec![[0.0, 600.0], [640.0, 600.0]], half: 0.0 }];
		let c = check(&t, Rules { lines: [None, Some(6.0)], ..Default::default() }, &road);
		assert_eq!([200.0, 209.0, 211.0, 300.0, 596.0].map(|y| c(300.0, y)), [true, true, false, false, true]);
		let c = check(&t, Rules { lines: [Some(20.0), None], ..Default::default() }, &road);
		assert_eq!([200.0, 223.0, 225.0, 300.0, 590.0].map(|y| c(300.0, y)), [false, false, true, true, false]);
	}
	#[test]
	fn water_gathers_in_a_valley() {
		let t = heights(128, 5.0, |x, y| y * 0.1 + (x - 300.0).abs() * 0.3 + 1.0);
		let c = check(&t, Rules { catchment: [Some(3.0), None], ..Default::default() }, &[]);
		assert!(c(300.0, 100.0) && !c(200.0, 100.0) && !c(300.0, 600.0));
	}
	#[test]
	fn no_rule_and_no_heightmap() {
		let mut l = Limits::default();
		assert!(l.set(Some(Rules::default()), None, None, &mask(64), None).is_ok());
		assert!(l.allows(None, (64, 64), 1, 1));
		assert!(l.set(Some(Rules { height: [Some(1.0), None], ..Default::default() }), None, None, &mask(64), None).is_err());
	}
	#[test]
	fn a_full_tile_takes_no_new_layer() {
		// 2 x 2 tiles of 64 px with 8 px overlap on a mask of 112 px. The west tiles have the layers 0 to 5.
		let mut m = Mask::from_fn(112, 112, (0..8).map(|i| [i, 0, 0]).collect(), |x, y| if x < 6 && y % 60 == 9 { x as u8 } else { 0 });
		let l = Layout::new(112, 64, 8, 1.0).unwrap();
		assert_eq!(l.n, 2);
		let mut lim = Limits::default();
		let layers: Vec<u8> = (0..8).collect();
		let mut paint = |m: &mut Mask, color: u8| {
			lim.set(None, None, Some((l, layers.clone())), m, None).unwrap();
			lim.prepare(m, [0, 0, 112, 112], color);
			m.polygon(&[[0.0, 30.0], [112.0, 30.0], [112.0, 40.0], [0.0, 40.0]], Paint::Color(color), &|x, y| lim.allows(None, (112, 112), x, y));
			lim.refused()
		};
		// Layer 3 is in the west tiles: the paint goes in all tiles.
		assert!(paint(&mut m, 3).is_empty());
		assert_eq!((m.get(10, 35), m.get(100, 35)), (3, 3));
		// Layer 6 is new: only the east tile takes it, also not in the part that the west tile shares.
		let [w, e] = [l.rect_in(112, 0, 0), l.rect_in(112, 1, 0)];
		assert!(w[2] > e[0]);
		assert_eq!(paint(&mut m, 6), vec![[0, 0]]);
		assert_eq!((m.get(10, 35), m.get(w[2] - 1, 35), m.get(w[2], 35)), (3, 3, 6));
	}
	#[test]
	#[ignore]
	fn rules_speed() {
		let t = heights(4096, 5.0, |x, y| 40.0 + 60.0 * (x / 900.0).sin() * (y / 700.0).cos() + 9.0 * (x / 90.0).sin() * (y / 110.0).sin());
		let mut m = mask(8192);
		let lines: Vec<Line> = (0..200).map(|i| Line { points: (0..100).map(|k| [k as f64 * 200.0, i as f64 * 100.0 + (k % 7) as f64 * 9.0]).collect(), half: 3.0 }).collect();
		let all = Rules { height: [Some(0.0), None], slope: [None, Some(30.0)], relief: [None, Some(5.0)], catchment: [None, Some(50.0)], sea: [Some(20.0), None], lines: [Some(4.0), None], ragged: 5.0, ..Default::default() };
		let mut l = Limits::default();
		for r in [all.clone(), all] {
			let s = std::time::Instant::now();
			l.set(Some(r), Some(lines.clone()), None, &m, Some(&t)).unwrap();
			eprintln!("set {:.2} s", s.elapsed().as_secs_f64());
			let s = std::time::Instant::now();
			m.paint_where(Paint::Color(1), |x, y| l.allows(Some(&t), (8192, 8192), x, y));
			eprintln!("whole map, 8192 px {:.2} s", s.elapsed().as_secs_f64());
		}
	}
}
