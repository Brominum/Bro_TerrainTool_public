//! Water on the terrain: the ground that drains over each point (catchment), and the lines along which the water runs (water courses).
//! The flood goes from the sea and the map edge up the terrain, always from the lowest open node (a priority flood). In a hollow it goes
//! down to the lowest ground first, so its way is the way that a stream takes through the hollow and over its lowest rim. Each node on a
//! slope gives its water to its steepest lower neighbor; in a hollow the water goes back on the way of the flood.
//! Rows go from the south to the north here (as y in local meters).
use crate::height::Heights;
use std::cmp::Reverse;
use std::collections::BinaryHeap;

/// The largest number of nodes on each side for the water. More nodes find smaller ditches, but the time goes up with their number.
pub const MAX_NODES: usize = 2048;
/// No next node: the water leaves the map here (the sea or the map edge).
const OUT: u32 = u32::MAX;
const NEAR: [(i64, i64); 8] = [(1, 0), (-1, 0), (0, 1), (0, -1), (1, 1), (-1, 1), (1, -1), (-1, -1)];

/// Values on a grid of nodes over the map.
#[derive(Debug, Clone)]
pub struct Field {
	pub w: usize,
	pub h: usize,
	/// The distance between two nodes, and the position of the first node (x and y), in meters.
	pub step: f64,
	pub start: f64,
	pub v: Vec<f32>,
}

impl Field {
	/// The heights with at most `max` nodes on each side. A node is the mean of its cells.
	pub fn heights(t: &Heights, max: usize) -> Field {
		let k = t.ncols.max(t.nrows).div_ceil(max.max(2)).max(1);
		let (w, h) = (t.ncols.div_ceil(k), t.nrows.div_ceil(k));
		let rows = crate::par_map(h, |j| {
			let (r0, r1) = (j * k, ((j + 1) * k).min(t.nrows));
			(0..w)
				.map(|i| {
					let (c0, c1) = (i * k, ((i + 1) * k).min(t.ncols));
					let sum: f64 = (r0..r1).flat_map(|r| (c0..c1).map(move |c| (c, r))).map(|(c, r)| t.get(c, t.nrows - 1 - r) as f64).sum();
					(sum / ((r1 - r0) * (c1 - c0)) as f64) as f32
				})
				.collect::<Vec<f32>>()
		});
		Field { w, h, step: k as f64 * t.cellsize, start: (k - 1) as f64 / 2.0 * t.cellsize, v: rows.concat() }
	}
	/// The same grid with other values.
	pub fn with(&self, v: Vec<f32>) -> Field {
		Field { v, ..*self }
	}
	/// The value at a point in local meters (bilinear). Points outside use the nearest edge.
	pub fn at(&self, x: f64, y: f64) -> f64 {
		let g = |p: f64, n: usize| {
			let f = ((p - self.start) / self.step).clamp(0.0, (n - 1) as f64);
			let i = (f as usize).min(n.saturating_sub(2));
			(i, (i + 1).min(n - 1), f - i as f64)
		};
		let ((x0, x1, ax), (y0, y1, ay)) = (g(x, self.w), g(y, self.h));
		let p = |i: usize, j: usize| self.v[j * self.w + i] as f64;
		(p(x0, y0) * (1.0 - ax) + p(x1, y0) * ax) * (1.0 - ay) + (p(x0, y1) * (1.0 - ax) + p(x1, y1) * ax) * ay
	}
	/// The position of a node in local meters.
	fn pos(&self, i: usize) -> [f64; 2] {
		[self.start + (i % self.w) as f64 * self.step, self.start + (i / self.w) as f64 * self.step]
	}
	/// The neighbors of a node, with the distance in steps.
	fn near(&self, i: usize) -> impl Iterator<Item = (usize, f32)> + '_ {
		let (x, y) = ((i % self.w) as i64, (i / self.w) as i64);
		NEAR.iter().filter_map(move |&(dx, dy)| {
			let (u, v) = (x + dx, y + dy);
			(u >= 0 && v >= 0 && u < self.w as i64 && v < self.h as i64).then(|| ((v as usize) * self.w + u as usize, if dx != 0 && dy != 0 { std::f32::consts::SQRT_2 } else { 1.0 }))
		})
	}
}

pub struct Flow {
	/// The heights with the hollows filled.
	filled: Field,
	/// The next node of the water of each node, or OUT.
	to: Vec<u32>,
	/// All nodes from the lowest to the highest (of `filled`): the next node always comes before the node.
	order: Vec<u32>,
}

/// A water course, from its start to its end.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Course {
	/// Local meters.
	pub points: Vec<[f64; 2]>,
	/// The ground that drains to the end of the course, in hectares.
	pub hectares: f64,
	pub length: f64,
}

impl Flow {
	/// `sea`: the ground below this height is water.
	pub fn new(z: Field, sea: f32) -> Flow {
		let n = z.v.len();
		let mut f = z.clone();
		let mut to = vec![OUT; n];
		let mut seen = vec![false; n];
		let mut order = Vec::with_capacity(n);
		// The bits of a height in the order of the heights.
		let key = |v: f32| {
			let b = v.to_bits();
			if b >> 31 == 1 { !b } else { b | 1 << 31 }
		};
		// On level ground (a lake, or a smooth field) nothing tells the way: small waves in the ground make the lines join and bend.
		let wave = |i: usize| {
			let (x, y) = ((i % z.w) as f64, (i / z.w) as f64);
			z.v[i] + (crate::height::noise(5, x / 12.0, y / 12.0) * 0.06 + crate::height::noise(6, x / 4.0, y / 4.0) * 0.02) as f32
		};
		let mut heap = BinaryHeap::new();
		for (i, s) in seen.iter_mut().enumerate() {
			let (x, y) = (i % z.w, i / z.w);
			if z.v[i] < sea || x == 0 || y == 0 || x + 1 == z.w || y + 1 == z.h {
				*s = true;
				heap.push(Reverse((key(z.v[i]), i as u32)));
			}
		}
		while let Some(Reverse((_, i))) = heap.pop() {
			order.push(i);
			for (j, _) in z.near(i as usize) {
				if !seen[j] {
					seen[j] = true;
					to[j] = i;
					// The hollow fills up to its rim.
					f.v[j] = z.v[j].max(f.v[i as usize]);
					heap.push(Reverse((key(wave(j)), j as u32)));
				}
			}
		}
		// Nodes at the same level stay in the order of the flood (the sort is stable).
		order.sort_by(|a, b| f.v[*a as usize].total_cmp(&f.v[*b as usize]));
		// On a slope the water takes the steepest way, not the way of the flood.
		let steep: Vec<Vec<u32>> = crate::par_map(z.h, |y| {
			(y * z.w..(y + 1) * z.w)
				.map(|i| {
					if to[i] == OUT {
						return OUT;
					}
					let mut best = (0.0, to[i]);
					for (j, d) in f.near(i) {
						let fall = (f.v[i] - f.v[j]) / d;
						if fall > best.0 {
							best = (fall, j as u32);
						}
					}
					best.1
				})
				.collect()
		});
		Flow { filled: f, to: steep.concat(), order }
	}
	/// The ground (hectares) that drains over each node, when all water of a node goes to its next node.
	fn single(&self) -> Vec<f32> {
		let own = (self.filled.step * self.filled.step / 10_000.0) as f32;
		let mut a = vec![own; self.to.len()];
		for &i in self.order.iter().rev() {
			let t = self.to[i as usize];
			if t != OUT {
				a[t as usize] += a[i as usize];
			}
		}
		a
	}
	/// The ground (hectares) that drains over each node, when a node gives its water to all lower neighbors, more to the steeper ones.
	/// This gives no parallel lines on an even slope, so it is better for a rule (see limits.rs).
	pub fn catchment(&self) -> Field {
		let f = &self.filled;
		let own = (f.step * f.step / 10_000.0) as f32;
		let mut a = vec![own; self.to.len()];
		for &i in self.order.iter().rev() {
			let i = i as usize;
			if self.to[i] == OUT {
				continue;
			}
			let mut falls = [(0usize, 0f32); 8];
			let (mut n, mut sum) = (0, 0.0);
			for (j, d) in f.near(i) {
				let fall = (f.v[i] - f.v[j]) / d;
				if fall > 0.0 {
					falls[n] = (j, fall);
					sum += fall;
					n += 1;
				}
			}
			if n == 0 {
				a[self.to[i] as usize] += a[i];
			}
			for &(j, fall) in &falls[..n] {
				a[j] += a[i] * fall / sum;
			}
		}
		f.with(a)
	}
	/// The water courses: they start where `min_ha` hectares drain over a point, and end at the sea, at the map edge, or at a larger course.
	/// At a junction, the arm with more ground is the main course. A course shorter than `min_length` meters goes away, except when a
	/// course that stays ends at it. The longest courses come first.
	pub fn courses(&self, min_ha: f64, min_length: f64) -> Vec<Course> {
		let f = &self.filled;
		let area = self.single();
		let wet = |i: usize| area[i] as f64 >= min_ha;
		// Nodes and the course that each one ends at. `lines` grows: the arms of a course come after it.
		let mut lines: Vec<(Vec<usize>, Option<usize>)> = Vec::new();
		for i in 0..self.to.len() {
			if self.to[i] != OUT {
				continue;
			}
			// All courses that leave the map at this node.
			lines.extend(f.near(i).filter(|&(j, _)| self.to[j] == i as u32 && wet(j)).map(|(j, _)| (vec![i, j], None)));
		}
		let mut k = 0;
		while k < lines.len() {
			let mut at = *lines[k].0.last().unwrap();
			loop {
				let mut arms: Vec<usize> = f.near(at).filter(|&(j, _)| self.to[j] == at as u32 && wet(j)).map(|(j, _)| j).collect();
				arms.sort_by(|a, b| area[*b].total_cmp(&area[*a]));
				let Some((&main, rest)) = arms.split_first() else { break };
				lines.extend(rest.iter().map(|&j| (vec![at, j], Some(k))));
				lines[k].0.push(main);
				at = main;
			}
			k += 1;
		}
		let length = |p: &[[f64; 2]]| p.windows(2).map(|w| (w[1][0] - w[0][0]).hypot(w[1][1] - w[0][1])).sum::<f64>();
		let mut keep: Vec<bool> = lines.iter().map(|l| length(&l.0.iter().map(|&i| f.pos(i)).collect::<Vec<_>>()) >= min_length).collect();
		for i in (0..lines.len()).rev() {
			if let (true, Some(p)) = (keep[i], lines[i].1) {
				keep[p] = true;
			}
		}
		// The nodes where an arm that stays ends: they stay in the main course, so that the lines touch.
		let joints: std::collections::HashSet<usize> = lines.iter().zip(&keep).filter(|(l, &k)| k && l.1.is_some()).map(|(l, _)| l.0[0]).collect();
		let mut moved: std::collections::HashMap<usize, [f64; 2]> = std::collections::HashMap::new();
		let mut out = Vec::new();
		for ((nodes, main), _) in lines.iter().zip(&keep).filter(|(_, &k)| k) {
			let mut p: Vec<[f64; 2]> = nodes.iter().map(|&i| f.pos(i)).collect();
			if main.is_some() {
				p[0] = moved[&nodes[0]];
			}
			// The steps of the grid go away: two times the mean of each point and its neighbors.
			for _ in 0..2 {
				let q = p.clone();
				for i in 1..p.len() - 1 {
					p[i] = [0, 1].map(|a| (q[i - 1][a] + 2.0 * q[i][a] + q[i + 1][a]) / 4.0);
				}
			}
			moved.extend(nodes.iter().zip(&p).skip(main.is_some() as usize).map(|(&i, &q)| (i, q)));
			// Fewer points, each part between two joints alone.
			let mut points = vec![p[0]];
			let mut a = 0;
			for i in 1..p.len() {
				if i + 1 == p.len() || joints.contains(&nodes[i]) {
					thin(&p[a..=i], f.step * 0.4, &mut points);
					a = i;
				}
			}
			points.reverse();
			// The end node of an arm and of a course at the sea has the water of other nodes too: the node before it counts.
			out.push(Course { hectares: area[nodes[1]] as f64, length: length(&points), points });
		}
		out.sort_by(|a, b| b.length.total_cmp(&a.length));
		out
	}
}

/// Add the points of `p` that are necessary (Douglas-Peucker, `tolerance` in meters), without the first point.
fn thin(p: &[[f64; 2]], tolerance: f64, out: &mut Vec<[f64; 2]>) {
	let last = p.len() - 1;
	let far = (1..last).map(|i| (crate::mask::seg_dist(p[i], p[0], p[last]).0, i)).max_by(|a, b| a.0.total_cmp(&b.0));
	match far {
		Some((d, i)) if d > tolerance => {
			thin(&p[..=i], tolerance, out);
			thin(&p[i..], tolerance, out);
		}
		_ => out.push(p[last]),
	}
}

#[cfg(test)]
mod tests {
	use super::*;
	use crate::asc::Asc;
	pub(crate) fn heights(n: usize, cell: f64, f: impl Fn(f64, f64) -> f64) -> Heights {
		let data = (0..n).flat_map(|r| (0..n).map(move |c| (c, r))).map(|(c, r)| f(c as f64 * cell, (n - 1 - r) as f64 * cell) as f32).collect();
		Heights::from_asc(&Asc { ncols: n, nrows: n, xll: 0.0, yll: 0.0, cellsize: cell, nodata: -9999.0, header: Vec::new(), data })
	}
	#[test]
	fn a_grid_keeps_the_positions() {
		let t = heights(64, 5.0, |x, y| x + 2.0 * y);
		for max in [64, 16] {
			let f = Field::heights(&t, max);
			assert!((f.at(100.0, 150.0) - 400.0).abs() < 1e-3, "{}", f.at(100.0, 150.0));
		}
	}
	#[test]
	fn a_valley_gives_one_course_to_the_sea() {
		// A valley along x = 300 that falls to the south; the sea is south of y = 50.
		let t = heights(120, 5.0, |x, y| (y - 50.0) * 0.1 + (x - 300.0).abs() * 0.3);
		let c = Flow::new(Field::heights(&t, MAX_NODES), 0.0).courses(5.0, 100.0);
		assert_eq!(c.len(), 1, "{c:?}");
		let p = &c[0].points;
		assert!(p.iter().all(|q| (q[0] - 300.0).abs() < 10.0), "{p:?}");
		// It goes down, from the north to the sea.
		assert!(p[0][1] > 300.0 && p[p.len() - 1][1] < 55.0);
		assert!(c[0].hectares > 20.0 && c[0].hectares < 36.0, "{}", c[0].hectares);
	}
	#[test]
	fn an_arm_ends_on_the_main_course() {
		// Two valleys: the main one along x = 300, and an arm from the east at y = 300 (it comes in at an angle).
		let t = heights(161, 5.0, |x, y| {
			let main = (x - 300.0).abs() * 0.3 + y * 0.05;
			let arm = if x > 300.0 { (y - 300.0).abs() * 0.3 + (x - 300.0) * 0.06 + 15.0 } else { f64::MAX };
			main.min(arm)
		});
		let c = Flow::new(Field::heights(&t, MAX_NODES), 0.0).courses(4.0, 150.0);
		assert!(c.len() >= 2, "{c:?}");
		// The end of each arm is a point of another course.
		let ends: Vec<_> = c.iter().map(|c| c.points[c.points.len() - 1]).filter(|p| p[0] > 1.0 && p[0] < 799.0 && p[1] > 1.0).collect();
		assert!(!ends.is_empty());
		for e in ends {
			assert!(c.iter().any(|c| c.points[..c.points.len() - 1].contains(&e)), "{e:?}");
		}
	}
	#[test]
	fn the_water_of_a_hollow_finds_a_way_out() {
		// A slope with a pit. All water of the map leaves it: the water of the outlets is the area of the map.
		let t = heights(101, 10.0, |x, y| y * 0.2 + 5.0 - 30.0 * (-((x - 500.0).powi(2) + (y - 500.0).powi(2)) / 20_000.0).exp());
		let f = Flow::new(Field::heights(&t, MAX_NODES), -100.0);
		let (one, many) = (f.single(), f.catchment());
		for a in [&one, &many.v] {
			let sum: f64 = a.iter().zip(&f.to).filter(|(_, t)| **t == OUT).map(|(a, _)| *a as f64).sum();
			assert!((sum - 102.01).abs() < 0.05, "{sum}");
		}
	}
	#[test]
	#[ignore]
	fn flow_speed() {
		let t = heights(4096, 5.0, |x, y| 200.0 + 60.0 * (x / 900.0).sin() * (y / 700.0).cos() + 9.0 * (x / 90.0).sin() * (y / 110.0).sin());
		let s = std::time::Instant::now();
		let g = Field::heights(&t, MAX_NODES);
		eprintln!("grid {:.2} s", s.elapsed().as_secs_f64());
		let f = Flow::new(g, 0.0);
		eprintln!("flood {:.2} s", s.elapsed().as_secs_f64());
		f.catchment();
		eprintln!("catchment {:.2} s", s.elapsed().as_secs_f64());
		eprintln!("{} courses {:.2} s", f.courses(20.0, 200.0).len(), s.elapsed().as_secs_f64());
	}
}
