//! Least-cost path: the path between two points (local meters) on a grid of nodes, with the lowest cost of grade, mask layers,
//! water, and turns. A* search on 16 directions (the 8 neighbors and the 8 knight moves), so the path can go in 16 directions.
//! The state of the search is a node and the direction of the step to it, so a turn can have a cost.
use crate::height::Heights;
use crate::mask::Mask;
use crate::Progress;
use serde::{Deserialize, Serialize};
use std::cmp::Reverse;
use std::collections::BinaryHeap;

/// The 16 step directions (columns east, rows north), in the order of their angle.
const DIRS: [(i32, i32); 16] = [
	(1, 0),
	(2, 1),
	(1, 1),
	(1, 2),
	(0, 1),
	(-1, 2),
	(-1, 1),
	(-2, 1),
	(-1, 0),
	(-2, -1),
	(-1, -1),
	(-1, -2),
	(0, -1),
	(1, -2),
	(1, -1),
	(2, -1),
];
/// The direction of the start state (no step yet): a turn from it has no cost.
const NONE: usize = 16;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
	/// Distance between two nodes of the grid, in meters.
	pub step: f64,
	/// The largest grade of a step, in percent. A steeper step is blocked.
	pub max_grade: f64,
	/// The cost of grade: a step at the largest grade costs (1 + slope) times its length.
	pub slope: f64,
	/// The cost of a turn of 45 degrees, in meters of path. The cost goes up with the square of the turn.
	pub turn: f64,
	/// The largest turn from one step to the next, in degrees. A sharper turn is blocked.
	pub max_turn: f64,
	/// Nodes below `sea` (meters): 0 blocks them, else their cost is this many times their length (for example a bridge).
	pub water: f64,
	pub sea: f64,
	/// A cost factor for each mask palette color (the index of the color). 0 blocks the layer. A missing value is 1.
	pub layers: Vec<f64>,
	/// The search area: the box of the two points, larger by this distance (meters) or by half the distance of the points.
	/// When no path is in it, the search uses the whole map.
	pub margin: f64,
}

impl Default for Settings {
	fn default() -> Self {
		Settings {
			step: 10.0,
			max_grade: 12.0,
			slope: 4.0,
			turn: 20.0,
			max_turn: 90.0,
			water: 0.0,
			sea: 0.0,
			layers: Vec::new(),
			margin: 500.0,
		}
	}
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Path {
	/// The points of the path (local meters), from the start to the end. Steps in the same direction are one segment.
	pub points: Vec<[f64; 2]>,
	/// The length on the ground (with the height change), in meters.
	pub length: f64,
	/// The largest grade of a step, in percent.
	pub max_grade: f64,
	/// The total cost.
	pub cost: f64,
}

/// The grid in the search box: the node columns and rows, the heights, and the cost factor of each node (infinity: blocked).
struct Grid {
	c0: i32,
	r0: i32,
	w: i32,
	h: i32,
	step: f64,
	z: Vec<f32>,
	k: Vec<f32>,
}

impl Grid {
	fn new(t: &Heights, m: Option<&Mask>, s: &Settings, box_: [i32; 4]) -> Grid {
		let [c0, r0, c1, r1] = box_;
		let (w, h) = (c1 - c0 + 1, r1 - r0 + 1);
		let (sx, sy) = (t.ncols as f64 * t.cellsize, t.nrows as f64 * t.cellsize);
		let n = (w * h) as usize;
		let (mut z, mut k) = (Vec::with_capacity(n), Vec::with_capacity(n));
		for r in r0..=r1 {
			for c in c0..=c1 {
				let (x, y) = (c as f64 * s.step, r as f64 * s.step);
				let zz = t.at(x, y);
				let mut f = 1.0;
				if let Some(m) = m {
					// Mask row 0 is the north edge.
					let px = ((x / sx) * m.width as f64).floor().clamp(0.0, m.width as f64 - 1.0) as u32;
					let py = (((sy - y) / sy) * m.height as f64).floor().clamp(0.0, m.height as f64 - 1.0) as u32;
					f = s.layers.get(m.get(px, py) as usize).copied().unwrap_or(1.0);
				}
				// Water: the grade of a step uses the water surface (a bridge is flat).
				let zz = if zz < s.sea {
					f *= s.water;
					s.sea
				} else {
					zz
				};
				z.push(zz as f32);
				k.push(if f > 0.0 && f.is_finite() { f as f32 } else { f32::INFINITY });
			}
		}
		Grid { c0, r0, w, h, step: s.step, z, k }
	}
	fn index(&self, c: i32, r: i32) -> Option<usize> {
		let (c, r) = (c - self.c0, r - self.r0);
		(c >= 0 && r >= 0 && c < self.w && r < self.h).then(|| (r * self.w + c) as usize)
	}
}

/// The turn (degrees) from direction a to direction b.
fn turn_deg(a: usize, b: usize) -> f64 {
	let (u, v) = (DIRS[a], DIRS[b]);
	let d = (u.0 * v.0 + u.1 * v.1) as f64 / (((u.0 * u.0 + u.1 * u.1) * (v.0 * v.0 + v.1 * v.1)) as f64).sqrt();
	d.clamp(-1.0, 1.0).acos().to_degrees()
}

/// The least-cost path from a to b (local meters), or an error when no path is possible. `progress` gets a value from 0 to 1 (the part
/// of the straight distance done) and returns false to cancel.
pub fn path(t: &Heights, m: Option<&Mask>, s: &Settings, a: [f64; 2], b: [f64; 2], progress: Progress) -> Result<Path, String> {
	if s.step <= 0.0 || s.max_grade <= 0.0 {
		return Err("the grid step and the largest grade must be more than 0".into());
	}
	let (cols, rows) = (((t.ncols - 1) as f64 * t.cellsize / s.step).floor() as i32, ((t.nrows - 1) as f64 * t.cellsize / s.step).floor() as i32);
	let node = |p: [f64; 2]| ((p[0] / s.step).round().clamp(0.0, cols as f64) as i32, (p[1] / s.step).round().clamp(0.0, rows as f64) as i32);
	let (na, nb) = (node(a), node(b));
	let pad = ((s.margin.max(0.0)).max(0.5 * ((a[0] - b[0]).hypot(a[1] - b[1]))) / s.step).ceil() as i32;
	let near = [(na.0.min(nb.0) - pad).max(0), (na.1.min(nb.1) - pad).max(0), (na.0.max(nb.0) + pad).min(cols), (na.1.max(nb.1) + pad).min(rows)];
	let all = [0, 0, cols, rows];
	let mut tried = near;
	let mut cb = progress;
	loop {
		let g = Grid::new(t, m, s, tried);
		if let Some(p) = search(&g, s, na, nb, &mut cb)? {
			let mut p = p;
			// The path starts and ends at the exact points.
			if let Some(f) = p.points.first_mut() {
				*f = a;
			}
			if let Some(l) = p.points.last_mut() {
				*l = b;
			}
			return Ok(p);
		}
		if tried == all {
			return Err(format!(
				"no path is possible at a grade of {}% or less (try a larger grade, a smaller grid step, or fewer blocked layers)",
				s.max_grade
			));
		}
		tried = all;
	}
}

fn search(g: &Grid, s: &Settings, na: (i32, i32), nb: (i32, i32), progress: &mut Progress) -> Result<Option<Path>, String> {
	let (Some(ia), Some(ib)) = (g.index(na.0, na.1), g.index(nb.0, nb.1)) else { return Ok(None) };
	let n = g.z.len();
	let states = n * 17;
	if states > 400_000_000 {
		return Err(format!("the search area has {n} nodes, too many: use a larger grid step"));
	}
	let max_g = s.max_grade / 100.0;
	let min_k = g.k.iter().copied().fold(f32::INFINITY, f32::min).min(1.0) as f64;
	// The cost of a turn and the step lengths of each direction.
	let mut turns = [[f64::INFINITY; 16]; 17];
	for (a, row) in turns.iter_mut().enumerate() {
		for (b, v) in row.iter_mut().enumerate() {
			let d = if a == NONE { 0.0 } else { turn_deg(a, b) };
			if d <= s.max_turn + 1e-6 {
				*v = s.turn * (d / 45.0).powi(2);
			}
		}
	}
	let lens: Vec<f64> = DIRS.iter().map(|d| ((d.0 * d.0 + d.1 * d.1) as f64).sqrt() * g.step).collect();
	let goal = (nb.0 as f64 * g.step, nb.1 as f64 * g.step);
	let h = |i: usize| {
		let (c, r) = ((i as i32 % g.w + g.c0) as f64 * g.step, (i as i32 / g.w + g.r0) as f64 * g.step);
		(c - goal.0).hypot(r - goal.1) * min_k
	};
	let total = h(ia).max(1e-9);
	let mut cost = vec![f32::INFINITY; states];
	// The direction of the step to the state before (the node before is one step back).
	let mut from = vec![u8::MAX; states];
	let mut done = vec![false; states];
	let mut heap = BinaryHeap::new();
	let start = ia * 17 + NONE;
	cost[start] = 0.0;
	heap.push(Reverse(((h(ia) as f32).to_bits(), start as u32)));
	let mut pops = 0u64;
	let mut end = None;
	while let Some(Reverse((_, st))) = heap.pop() {
		let st = st as usize;
		if done[st] {
			continue;
		}
		done[st] = true;
		let (i, d) = (st / 17, st % 17);
		if i == ib {
			end = Some(st);
			break;
		}
		pops += 1;
		if pops % 200_000 == 0 && !progress((1.0 - h(i) / total).clamp(0.0, 1.0)) {
			return Err("cancelled".into());
		}
		let (c, r) = (i as i32 % g.w + g.c0, i as i32 / g.w + g.r0);
		for (nd, dir) in DIRS.iter().enumerate() {
			let tc = turns[d][nd];
			if !tc.is_finite() {
				continue;
			}
			let Some(j) = g.index(c + dir.0, r + dir.1) else { continue };
			let k = 0.5 * (g.k[i] + g.k[j]) as f64;
			if !k.is_finite() {
				continue;
			}
			let grade = (g.z[j] - g.z[i]).abs() as f64 / lens[nd];
			if grade > max_g {
				continue;
			}
			let nc = cost[st] as f64 + lens[nd] * (1.0 + s.slope * (grade / max_g).powi(2)) * k + tc;
			let ns = j * 17 + nd;
			if (nc as f32) < cost[ns] {
				cost[ns] = nc as f32;
				from[ns] = d as u8;
				heap.push(Reverse((((nc + h(j)) as f32).to_bits(), ns as u32)));
			}
		}
	}
	let Some(end) = end else { return Ok(None) };
	// Back from the end: the nodes and the directions.
	let mut chain = vec![end];
	let mut st = end;
	while from[st] != u8::MAX {
		let (i, d) = ((st / 17) as i32, DIRS[st % 17]);
		let p = g.index(i % g.w + g.c0 - d.0, i / g.w + g.r0 - d.1).expect("the node before is in the grid");
		st = p * 17 + from[st] as usize;
		chain.push(st);
	}
	chain.reverse();
	let pos = |st: usize| {
		let i = (st / 17) as i32;
		[(i % g.w + g.c0) as f64 * g.step, (i / g.w + g.r0) as f64 * g.step]
	};
	let mut points = vec![pos(chain[0])];
	let (mut length, mut grade) = (0.0, 0.0f64);
	for (k, &st) in chain.iter().enumerate().skip(1) {
		let (i, j) = (chain[k - 1] / 17, st / 17);
		let dz = (g.z[j] - g.z[i]) as f64;
		let l = lens[st % 17];
		length += l.hypot(dz);
		grade = grade.max(dz.abs() / l * 100.0);
		// A step in the same direction as the next step: the point is not a corner.
		if k + 1 < chain.len() && chain[k + 1] % 17 == st % 17 {
			continue;
		}
		points.push(pos(st));
	}
	if points.len() == 1 {
		points.push(points[0]);
	}
	Ok(Some(Path {
		points,
		length,
		max_grade: grade,
		cost: cost[end] as f64,
	}))
}

#[cfg(test)]
mod tests {
	use super::*;

	fn heights(n: usize, f: impl Fn(f64, f64) -> f32) -> Heights {
		// Row 0 is the north row.
		let mut text = format!("ncols {n}\nnrows {n}\nxllcorner 0\nyllcorner 0\ncellsize 10\nnodata_value -9999\n");
		for r in 0..n {
			let y = (n - 1 - r) as f64 * 10.0;
			let row: Vec<String> = (0..n).map(|c| format!("{}", f(c as f64 * 10.0, y))).collect();
			text.push_str(&row.join(" "));
			text.push('\n');
		}
		Heights::parse(text).unwrap()
	}

	#[test]
	fn flat_is_straight() {
		let t = heights(50, |_, _| 10.0);
		let p = path(&t, None, &Settings::default(), [20.0, 20.0], [420.0, 20.0], &mut |_| true).unwrap();
		assert_eq!(p.points, vec![[20.0, 20.0], [420.0, 20.0]]);
		assert!((p.length - 400.0).abs() < 1e-6);
	}

	#[test]
	fn goes_around_a_steep_hill_and_water() {
		// A steep hill in the middle of the straight line.
		let t = heights(60, |x, y| if (x - 300.0).hypot(y - 300.0) < 80.0 { 200.0 } else { 10.0 });
		let s = Settings::default();
		let p = path(&t, None, &s, [100.0, 300.0], [500.0, 300.0], &mut |_| true).unwrap();
		assert!(p.max_grade <= 12.0 + 1e-6);
		assert!(p.points.iter().all(|q| (q[0] - 300.0).hypot(q[1] - 300.0) >= 70.0));
		assert!(p.points.len() > 2);
		// Water below 0 blocks: a lake band with one dry crossing at y = 500.
		let t = heights(60, |x, y| if (250.0..350.0).contains(&x) && (y - 500.0).abs() > 15.0 { -5.0 } else { 0.5 });
		let p = path(&t, None, &s, [100.0, 300.0], [500.0, 300.0], &mut |_| true).unwrap();
		assert!(p.points.iter().any(|q| q[1] > 400.0));
		// A water cost lets it cross straight (a bridge).
		let p = path(&t, None, &Settings { water: 1.5, ..s }, [100.0, 300.0], [500.0, 300.0], &mut |_| true).unwrap();
		assert_eq!(p.points.len(), 2);
	}

	#[test]
	fn no_path_at_the_grade() {
		let t = heights(30, |x, _| if x > 150.0 { 100.0 } else { 0.0 });
		assert!(path(&t, None, &Settings { sea: -1.0, ..Settings::default() }, [20.0, 20.0], [250.0, 20.0], &mut |_| true).is_err());
	}
}
