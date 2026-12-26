//! Mask-driven object fill. The tool places objects on the pixels of selected mask layers (palette indices).
//! Spacing: dart throwing with a seeded random generator and a grid of the placed objects. The tool works in mask tiles in a fixed order,
//! and each tile has its own random sequence. So the same settings and seed give the same result.
//! The mask covers the terrain like the satellite image: ncols x cellsize meters. Mask row 0 is the north row.
use crate::height::Heights;
use crate::mask::{Mask, TILE};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

/// Settings of one fill: the recipe, the mask layers, and the rules. The UI saves the recipe part as JSON.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
	/// Weight of each model of the recipe. The result gives the index in this list.
	pub weights: Vec<f64>,
	/// Objects per hectare.
	pub density: f64,
	/// Smallest distance between two objects of the fill, in meters. 0 is off.
	pub spacing: f64,
	/// Random yaw from 0 to 360. Off: yaw 0.
	pub random_yaw: bool,
	pub scale: [f64; 2],
	/// The scale of each model. It multiplies the random scale. An empty list: 1. `sizes` and `crowns` have it already.
	pub scales: Vec<f32>,
	/// Pitch and roll follow the terrain. Assumed rotation order, see transform.ts.
	pub tilt: bool,
	/// Largest random lean in degrees (pitch and roll in a random direction). 0 is off.
	pub lean: f64,
	pub seed: u64,
	/// Palette indices of the mask layers to fill.
	pub colors: Vec<u8>,
	/// No objects nearer than this to the edge of the selected layers, in meters.
	pub inset: f64,
	/// The density falls to 0 across this width inside the inset, in meters.
	pub feather: f64,
	/// Size of the clump noise in meters, and its strength from 0 (off) to 1.
	pub noise_scale: f64,
	pub noise: f64,
	/// Largest terrain slope in degrees.
	pub max_slope: f64,
	pub min_height: f64,
	pub max_height: f64,
	/// No objects below sea level (0 m).
	pub no_water: bool,
	/// Existing objects to keep away from: turned rectangles on the ground. Center x, y (local meters), unit vector of the first side,
	/// and the half sizes along the first side and across it.
	pub avoid: Vec<[f32; 6]>,
	/// Extra distance to the existing objects, in meters.
	pub gap: f64,
	/// Shape lines to keep away from: segment start x, y, end x, y (local meters), and an extra distance (half the road width).
	pub lines: Vec<[f32; 5]>,
	/// Polygons to keep out of (local meters). Put their edges into `lines` too.
	pub rings: Vec<Vec<[f32; 2]>>,
	/// Extra distance to the shape lines, in meters.
	pub shape_gap: f64,
	/// Add the size of the new object to the distances to the objects and the shapes: its crown radius, and the side movement of
	/// its top when it tilts (lean and terrain tilt).
	pub own_size: bool,
	/// Crown radius and height of each model of the recipe at scale 1, in meters. The same order as `weights`.
	pub sizes: Vec<[f32; 2]>,
	/// The distance between two objects of the fill comes from their crowns, and `spacing` is not used (see `crown_distance`). The tool
	/// places the large trees first, then the small trees, then the bushes (in each tier, the model with the largest crown first).
	pub crown_spacing: bool,
	/// How much the crowns of two objects of the same tier can overlap: 0 (they touch) to 1 (no distance).
	pub overlap: f64,
	/// Mean crown radius of each model at scale 1, in meters, and its tier: 0 large tree, 1 small tree, 2 bush. The same order as `weights`.
	pub crowns: Vec<f32>,
	pub tiers: Vec<u8>,
	/// The species of each model: the index of the first model of the same species. The models of a species share their patches. An empty
	/// list: each model is a species of its own.
	pub species: Vec<u32>,
	/// Patches (only with crown spacing): each model grows in areas of its own among the models of its tier. 0: the models mix at
	/// random, 1: only the patches. `patch_size` is the size of the patches in meters.
	pub patches: f64,
	pub patch_size: f64,
	/// More bushes at the edge of the area (only with crown spacing): 2 is three times the density at the edge, and it falls to the usual
	/// density across `edge_width` meters. The large trees are fewer there, down to half.
	pub edge_bushes: f64,
	pub edge_width: f64,
	/// Only the objects in this rectangle (local meters: west, south, east, north), for the live preview. The fill then works only on the
	/// mask tiles of the rectangle and their neighbours. With crown spacing, nearly all objects are the same as in the full fill.
	pub window: Option<[f64; 4]>,
}

impl Default for Settings {
	fn default() -> Settings {
		Settings {
			weights: vec![1.0],
			density: 100.0,
			spacing: 3.0,
			random_yaw: true,
			scale: [1.0, 1.0],
			scales: Vec::new(),
			tilt: false,
			lean: 0.0,
			seed: 1,
			colors: Vec::new(),
			inset: 0.0,
			feather: 0.0,
			noise_scale: 50.0,
			noise: 0.0,
			max_slope: 90.0,
			min_height: -1e9,
			max_height: 1e9,
			no_water: true,
			avoid: Vec::new(),
			gap: 0.0,
			lines: Vec::new(),
			rings: Vec::new(),
			shape_gap: 0.0,
			own_size: false,
			sizes: Vec::new(),
			crown_spacing: false,
			overlap: 0.35,
			crowns: Vec::new(),
			tiers: Vec::new(),
			species: Vec::new(),
			patches: 0.0,
			patch_size: 40.0,
			edge_bushes: 0.0,
			edge_width: 15.0,
			window: None,
		}
	}
}

/// One placed object. x and y are local meters (east, north). Angles in degrees.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Placed {
	pub x: f32,
	pub y: f32,
	pub yaw: f32,
	pub pitch: f32,
	pub roll: f32,
	pub scale: f32,
	/// Index in `Settings::weights`.
	pub entry: u32,
}

// Cell size of the obstacle grid, in meters.
const OBSTACLE_CELL: f64 = 16.0;

fn obstacle_cell(x: f64, y: f64) -> (i32, i32) {
	((x / OBSTACLE_CELL).floor() as i32, (y / OBSTACLE_CELL).floor() as i32)
}

/// True when the point is inside the ring (even-odd rule).
fn in_ring(r: &[[f32; 2]], x: f64, y: f64) -> bool {
	let mut c = false;
	let mut j = r.len().wrapping_sub(1);
	for i in 0..r.len() {
		let (a, b) = (r[i].map(|v| v as f64), r[j].map(|v| v as f64));
		if (a[1] > y) != (b[1] > y) && x < (b[0] - a[0]) * (y - a[1]) / (b[1] - a[1]) + a[0] {
			c = !c;
		}
		j = i;
	}
	c
}

/// The obstacles of a fill (existing objects and shapes) in a grid. Each obstacle is in all the cells within its reach, so a point
/// checks only its own cell.
struct Obstacles<'a> {
	s: &'a Settings,
	boxes: HashMap<(i32, i32), Vec<u32>>,
	lines: HashMap<(i32, i32), Vec<u32>>,
	rings: Vec<([f64; 4], &'a [[f32; 2]])>,
}

impl<'a> Obstacles<'a> {
	/// `reach`: the largest own distance of a new object (see `Settings::own_size`).
	fn new(s: &'a Settings, reach: f64) -> Obstacles<'a> {
		let add = |map: &mut HashMap<(i32, i32), Vec<u32>>, k: usize, b: [f64; 4]| {
			let (c0, c1) = (obstacle_cell(b[0], b[1]), obstacle_cell(b[2], b[3]));
			for cx in c0.0..=c1.0 {
				for cy in c0.1..=c1.1 {
					map.entry((cx, cy)).or_default().push(k as u32);
				}
			}
		};
		let (mut boxes, mut lines) = (HashMap::new(), HashMap::new());
		for (k, a) in s.avoid.iter().enumerate() {
			let [cx, cy, ux, uy, hx, hy] = a.map(|v| v as f64);
			let d = s.gap.max(0.0) + reach;
			let (ex, ey) = (ux.abs() * hx + uy.abs() * hy + d, uy.abs() * hx + ux.abs() * hy + d);
			add(&mut boxes, k, [cx - ex, cy - ey, cx + ex, cy + ey]);
		}
		for (k, l) in s.lines.iter().enumerate() {
			let d = l[4] as f64 + s.shape_gap.max(0.0) + reach;
			let [ax, ay, bx, by] = [l[0], l[1], l[2], l[3]].map(|v| v as f64);
			add(&mut lines, k, [ax.min(bx) - d, ay.min(by) - d, ax.max(bx) + d, ay.max(by) + d]);
		}
		let rings = s
			.rings
			.iter()
			.filter(|r| r.len() > 2)
			.map(|r| {
				(
					r.iter().fold([f64::MAX, f64::MAX, f64::MIN, f64::MIN], |b, p| {
						[b[0].min(p[0] as f64), b[1].min(p[1] as f64), b[2].max(p[0] as f64), b[3].max(p[1] as f64)]
					}),
					r.as_slice(),
				)
			})
			.collect();
		Obstacles { s, boxes, lines, rings }
	}
	fn is_empty(&self) -> bool {
		self.boxes.is_empty() && self.lines.is_empty() && self.rings.is_empty()
	}
	/// True when a new object at x, y with the own distance `own` is too near to an obstacle, or inside one.
	fn blocked(&self, x: f64, y: f64, own: f64) -> bool {
		let key = obstacle_cell(x, y);
		let near_box = |&k: &u32| {
			let [cx, cy, ux, uy, hx, hy] = self.s.avoid[k as usize].map(|v| v as f64);
			let (dx, dy) = (x - cx, y - cy);
			let (a, b) = ((dx * ux + dy * uy).abs() - hx, (dy * ux - dx * uy).abs() - hy);
			(a <= 0.0 && b <= 0.0) || a.max(0.0).hypot(b.max(0.0)) < self.s.gap.max(0.0) + own
		};
		let near_line = |&k: &u32| {
			let l = self.s.lines[k as usize].map(|v| v as f64);
			crate::mask::seg_dist([x, y], [l[0], l[1]], [l[2], l[3]]).0 < l[4] + self.s.shape_gap.max(0.0) + own
		};
		self.boxes.get(&key).is_some_and(|v| v.iter().any(near_box))
			|| self.lines.get(&key).is_some_and(|v| v.iter().any(near_line))
			|| self.rings.iter().any(|(b, r)| x >= b[0] && y >= b[1] && x <= b[2] && y <= b[3] && in_ring(r, x, y))
	}
}

/// Number of tiers (see `Settings::tiers`).
const TIERS: usize = 3;

/// The smallest distance between two objects with crown spacing. a, b: tier and crown radius. In the same tier, the crowns overlap by
/// `overlap` at most. A smaller plant can stand under the crown of a larger one: it keeps only half of its own crown and 0.5 m from
/// the trunk. The scatter brush has the same rule (fillrules.ts).
fn crown_distance(a: (usize, f64), b: (usize, f64), overlap: f64) -> f64 {
	if a.0 == b.0 {
		return (1.0 - overlap.clamp(0.0, 1.0)) * (a.1 + b.1);
	}
	0.5 + 0.5 * if a.0 > b.0 { a.1 } else { b.1 }
}

/// The placed objects of each tier in a grid, for crown spacing. `max`: the largest crown radius of each tier.
struct Crowns {
	overlap: f64,
	max: [f64; TIERS],
	cell: [f64; TIERS],
	grid: [HashMap<(i32, i32), Vec<[f32; 3]>>; TIERS],
}

impl Crowns {
	fn new(max: [f64; TIERS], overlap: f64) -> Crowns {
		let cell = std::array::from_fn(|t| (0..TIERS).map(|u| crown_distance((t, max[t]), (u, max[u]), overlap)).fold(1.0, f64::max));
		Crowns {
			overlap,
			max,
			cell,
			grid: Default::default(),
		}
	}
	/// True when a crown of the radius `r` is too near to a placed object.
	fn blocked(&self, x: f64, y: f64, tier: usize, r: f64) -> bool {
		(0..TIERS).any(|t| {
			if self.grid[t].is_empty() {
				return false;
			}
			let (d, c) = (crown_distance((tier, r), (t, self.max[t]), self.overlap), self.cell[t]);
			let k = |v: f64| (v / c).floor() as i32;
			(k(x - d)..=k(x + d)).any(|cx| {
				(k(y - d)..=k(y + d)).any(|cy| {
					self.grid[t].get(&(cx, cy)).is_some_and(|v| {
						v.iter().any(|p| {
							let d = crown_distance((tier, r), (t, p[2] as f64), self.overlap);
							(p[0] as f64 - x).powi(2) + (p[1] as f64 - y).powi(2) < d * d
						})
					})
				})
			})
		})
	}
	fn add(&mut self, x: f64, y: f64, tier: usize, r: f64) {
		let c = self.cell[tier];
		self.grid[tier].entry(((x / c).floor() as i32, (y / c).floor() as i32)).or_default().push([x as f32, y as f32, r as f32]);
	}
}

/// Small random generator (SplitMix64).
struct Rng(u64);

impl Rng {
	fn next(&mut self) -> u64 {
		self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
		let mut z = self.0;
		z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
		z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
		z ^ (z >> 31)
	}
	/// 0 to 1, 1 not included.
	fn f(&mut self) -> f64 {
		(self.next() >> 11) as f64 / (1u64 << 53) as f64
	}
}

/// Value noise from 0 to 1 at a point (lattice units).
fn noise(seed: u64, x: f64, y: f64) -> f64 {
	let v = |i: i64, j: i64| Rng(seed ^ (i as u64).wrapping_mul(0x8CB9_2BA7_2F3D_8DD7) ^ (j as u64).wrapping_mul(0xD6E8_FEB8_6659_FD93)).f();
	let (i, j) = (x.floor(), y.floor());
	let s = |t: f64| t * t * (3.0 - 2.0 * t);
	let (u, w) = (s(x - i), s(y - j));
	let (i, j) = (i as i64, j as i64);
	(v(i, j) * (1.0 - u) + v(i + 1, j) * u) * (1.0 - w) + (v(i, j + 1) * (1.0 - u) + v(i + 1, j + 1) * u) * w
}

impl Settings {
	fn tier(&self, e: usize) -> usize {
		(self.tiers.get(e).copied().unwrap_or(0) as usize).min(TIERS - 1)
	}
	fn species(&self, e: usize) -> usize {
		self.species.get(e).map_or(e, |&k| k as usize)
	}
	fn crown(&self, e: usize) -> f64 {
		self.crowns.get(e).copied().unwrap_or(1.0).max(0.0) as f64
	}
}

// How sharp the border between two patches is.
const PATCH_EDGE: f64 = 14.0;

/// The patches of the species (see `Settings::patches`). Each species has its own noise, and the species of a tier share each point: a
/// species with a high noise there gets the most of it. The tiers use the same noise, so small spruces grow near large spruces. The
/// scatter brush has the same rule (fillrules.ts).
#[derive(Debug, Clone, Serialize)]
pub struct Patches {
	/// For each model: the value that makes the mean part of its species equal to `parts`.
	pub offsets: Vec<f64>,
	/// The part of the area that the species of each model gets in its tier: weight x crown radius of its models. So the large crowns get
	/// more space.
	pub parts: Vec<f64>,
	#[serde(skip)]
	seeds: Vec<u64>,
	#[serde(skip)]
	tiers: Vec<usize>,
	// The species of each model, and for each tier one model of each species.
	#[serde(skip)]
	species: Vec<usize>,
	#[serde(skip)]
	groups: [Vec<usize>; TIERS],
	#[serde(skip)]
	on: bool,
	#[serde(skip)]
	strength: f64,
	#[serde(skip)]
	size: f64,
}

impl Patches {
	/// `points`: sample points of the area, to find the offsets. Without points: points of a very large area.
	pub fn new(s: &Settings, points: &[[f64; 2]]) -> Patches {
		let n = s.weights.len();
		let w: Vec<f64> = (0..n).map(|e| s.weights[e].max(0.0) * s.crown(e).max(0.1)).collect();
		let tiers: Vec<usize> = (0..n).map(|e| s.tier(e)).collect();
		let species: Vec<usize> = (0..n).map(|e| s.species(e)).collect();
		let sum = |e: usize, own: bool| (0..n).filter(|&k| tiers[k] == tiers[e] && (!own || species[k] == species[e])).map(|k| w[k]).sum::<f64>();
		let parts: Vec<f64> = (0..n).map(|e| if w[e] > 0.0 { sum(e, true) / sum(e, false) } else { 0.0 }).collect();
		// One model for each species of a tier.
		let groups = std::array::from_fn(|t| {
			(0..n)
				.filter(|&e| w[e] > 0.0 && tiers[e] == t && !(0..e).any(|k| w[k] > 0.0 && tiers[k] == t && species[k] == species[e]))
				.collect()
		});
		let mut p = Patches {
			offsets: parts.iter().map(|q| q.max(1e-9).ln()).collect(),
			// The species index can be larger than the number of models only with wrong settings.
			seeds: (0..=species.iter().copied().max().unwrap_or(0).max(n) as u64).map(|e| Rng(s.seed.wrapping_add(0x5EED_0000 + e)).next()).collect(),
			on: s.crown_spacing && s.patches > 0.0,
			strength: s.patches.clamp(0.0, 1.0),
			size: s.patch_size.max(1.0),
			parts,
			tiers,
			species,
			groups,
		};
		if !p.on {
			return p;
		}
		let mut rng = Rng(s.seed);
		let far: Vec<[f64; 2]> = if points.is_empty() {
			(0..4096).map(|_| [rng.f() * 1000.0 * p.size, rng.f() * 1000.0 * p.size]).collect()
		} else {
			Vec::new()
		};
		let points = if points.is_empty() { &far } else { points };
		let noises: Vec<Vec<f64>> = points.iter().map(|q| (0..n).map(|e| p.noise(e, q[0], q[1])).collect()).collect();
		for _ in 0..40 {
			let mut mean = vec![0.0; n];
			for z in &noises {
				for g in &p.groups {
					let v = |e: usize| (p.offsets[e] + PATCH_EDGE * z[e]).exp();
					let sum: f64 = g.iter().map(|&e| v(e)).sum();
					g.iter().for_each(|&e| mean[e] += v(e) / sum / noises.len() as f64);
				}
			}
			for g in &p.groups {
				for &e in g {
					p.offsets[e] += (p.parts[e] / mean[e].max(1e-6)).ln();
				}
			}
		}
		// The other models of a species get the value of its first model.
		for e in 0..n {
			if let Some(&k) = p.groups[p.tiers[e]].iter().find(|&&k| p.species[k] == p.species[e]) {
				p.offsets[e] = p.offsets[k];
			}
		}
		p
	}
	/// The noise of the species of a model at a point. Each species has its own direction, so the patches do not follow the axes of the map.
	fn noise(&self, e: usize, x: f64, y: f64) -> f64 {
		let e = self.species[e];
		let (sn, cs) = (e as f64 * 2.4 + 0.5).sin_cos();
		noise(self.seeds[e], (x * cs + y * sn) / self.size, (y * cs - x * sn) / self.size)
	}
	/// The part of a point that the species of the model gets in its tier. The mean of the area is `parts`.
	fn share(&self, e: usize, x: f64, y: f64) -> f64 {
		let g = &self.groups[self.tiers[e]];
		if !self.on || g.len() < 2 {
			return self.parts[e];
		}
		let v = |k: usize| (self.offsets[k] + PATCH_EDGE * self.noise(k, x, y)).exp();
		let sum: f64 = g.iter().map(|&k| v(k)).sum();
		(1.0 - self.strength) * self.parts[e] + self.strength * v(e) / sum
	}
}

/// Up to 4096 random points of the selected layers (local meters), for `Patches`.
fn sample_points(mask: &Mask, sel: &[bool; 256], mx: f64, my: f64, size_y: f64, seed: u64) -> Vec<[f64; 2]> {
	let mut out = Vec::new();
	let mut rng = Rng(seed ^ 0x9A7C_4E55);
	// The full map first: this is fast, and enough when the layers cover 1 % of the map or more.
	for _ in 0..400_000 {
		let (fx, fy) = (rng.f() * mask.width as f64, rng.f() * mask.height as f64);
		if sel[mask.get(fx as u32, fy as u32) as usize] {
			out.push([fx * mx, size_y - fy * my]);
			if out.len() == 4096 {
				return out;
			}
		}
	}
	out.clear();
	let (cols, rows) = (mask.width.div_ceil(TILE), mask.height.div_ceil(TILE));
	let rect = |i: u32| [(i % cols) * TILE, (i / cols) * TILE, ((i % cols + 1) * TILE).min(mask.width), ((i / cols + 1) * TILE).min(mask.height)];
	let tiles = crate::par_map((cols * rows) as usize, |i| {
		let r = rect(i as u32);
		(r[1]..r[3]).any(|y| (r[0]..r[2]).any(|x| sel[mask.get(x, y) as usize])).then_some(r)
	});
	let tiles: Vec<[u32; 4]> = tiles.into_iter().flatten().collect();
	for _ in 0..if tiles.is_empty() { 0 } else { 400_000 } {
		let r = tiles[rng.next() as usize % tiles.len()];
		// A full tile size also for the smaller tiles at the map edge, so that each pixel has the same chance.
		let (fx, fy) = (r[0] as f64 + rng.f() * TILE as f64, r[1] as f64 + rng.f() * TILE as f64);
		if fx < r[2] as f64 && fy < r[3] as f64 && sel[mask.get(fx as u32, fy as u32) as usize] {
			out.push([fx * mx, size_y - fy * my]);
			if out.len() == 4096 {
				break;
			}
		}
	}
	out
}

/// Height change for each meter to the east and to the north.
fn gradient(t: &Heights, x: f64, y: f64) -> (f64, f64) {
	// At the edge of the terrain, the step stays inside the terrain.
	let (c, mx, my) = (t.cellsize, (t.ncols - 1) as f64 * t.cellsize, (t.nrows - 1) as f64 * t.cellsize);
	let (x0, x1, y0, y1) = ((x - c).clamp(0.0, mx), (x + c).clamp(0.0, mx), (y - c).clamp(0.0, my), (y + c).clamp(0.0, my));
	((t.at(x1, y) - t.at(x0, y)) / (x1 - x0).max(1e-9), (t.at(x, y1) - t.at(x, y0)) / (y1 - y0).max(1e-9))
}

/// Squared distance transform in one line (Felzenszwalb and Huttenlocher). f is 0 or infinite (large).
fn edt_1d(f: &[f32], d: &mut [f32], v: &mut [usize], z: &mut [f32]) {
	let n = f.len();
	let mut k = 0;
	v[0] = 0;
	z[0] = f32::NEG_INFINITY;
	z[1] = f32::INFINITY;
	for q in 1..n {
		let mut s;
		// z[0] is minus infinity, so k does not go below 0.
		loop {
			let p = v[k];
			s = ((f[q] + (q * q) as f32) - (f[p] + (p * p) as f32)) / (2 * q - 2 * p) as f32;
			if s > z[k] {
				break;
			}
			k -= 1;
		}
		k += 1;
		v[k] = q;
		z[k] = s;
		z[k + 1] = f32::INFINITY;
	}
	k = 0;
	for (q, out) in d.iter_mut().enumerate().take(n) {
		while z[k + 1] < q as f32 {
			k += 1;
		}
		let p = v[k];
		*out = (q as f32 - p as f32).powi(2) + f[p];
	}
}

/// Distance in pixels from each pixel of the window to the nearest pixel that is not selected. Pixels outside the mask count as selected.
fn distance(mask: &Mask, sel: &[bool; 256], win: [i64; 4]) -> Vec<f32> {
	let (w, h) = ((win[2] - win[0]) as usize, (win[3] - win[1]) as usize);
	const BIG: f32 = 1e12;
	let mut g = vec![BIG; w * h];
	for y in 0..h {
		let my = win[1] + y as i64;
		if my < 0 || my >= mask.height as i64 {
			continue;
		}
		for x in 0..w {
			let mx = win[0] + x as i64;
			if mx >= 0 && mx < mask.width as i64 && !sel[mask.get(mx as u32, my as u32) as usize] {
				g[y * w + x] = 0.0;
			}
		}
	}
	let n = w.max(h);
	let (mut f, mut d, mut v, mut z) = (vec![0f32; n], vec![0f32; n], vec![0usize; n], vec![0f32; n + 1]);
	for x in 0..w {
		for y in 0..h {
			f[y] = g[y * w + x];
		}
		edt_1d(&f[..h], &mut d[..h], &mut v, &mut z);
		for y in 0..h {
			g[y * w + x] = d[y];
		}
	}
	for y in 0..h {
		f[..w].copy_from_slice(&g[y * w..(y + 1) * w]);
		edt_1d(&f[..w], &mut d[..w], &mut v, &mut z);
		for x in 0..w {
			g[y * w + x] = d[x].sqrt();
		}
	}
	g
}

/// Meters for each mask pixel (east, north), from the terrain size.
fn pixel_size(mask: &Mask, t: &Heights) -> (f64, f64) {
	(t.ncols as f64 * t.cellsize / mask.width as f64, t.nrows as f64 * t.cellsize / mask.height as f64)
}

fn selection(s: &Settings) -> [bool; 256] {
	let mut sel = [false; 256];
	for &c in &s.colors {
		sel[c as usize] = true;
	}
	sel
}

/// Expected object count before the rules: the area of the selected layers multiplied by the density.
pub fn estimate(mask: &Mask, t: &Heights, s: &Settings) -> f64 {
	let sel = selection(s);
	let (mx, my) = pixel_size(mask, t);
	let mut n = 0u64;
	for y in 0..mask.height {
		for x in 0..mask.width {
			n += sel[mask.get(x, y) as usize] as u64;
		}
	}
	n as f64 * mx * my / 10_000.0 * s.density
}

/// Result of a fill. `truncated` is true when the fill stopped at the object limit.
pub struct Report {
	pub objects: Vec<Placed>,
	pub truncated: bool,
	/// Objects of the density that found no free place (the spacing is too large for the density).
	pub missed: usize,
}

/// Place the objects. The fill stops at `limit` objects.
pub fn run(mask: &Mask, t: &Heights, s: &Settings, limit: usize) -> Result<Report, String> {
	run_with(mask, t, s, limit, &mut |_| true)
}

/// The same as `run`, with progress and cancel (see `Progress`).
pub fn run_with(mask: &Mask, t: &Heights, s: &Settings, limit: usize, progress: crate::Progress) -> Result<Report, String> {
	let total: f64 = s.weights.iter().filter(|w| **w > 0.0).sum();
	if total <= 0.0 {
		return Err("the recipe has no model with a weight above 0".into());
	}
	if s.colors.is_empty() {
		return Err("select one or more mask layers".into());
	}
	if t.ncols < 2 || t.nrows < 2 {
		return Err("the terrain is too small".into());
	}
	let sel = selection(s);
	let (mx, my) = pixel_size(mask, t);
	let size_y = t.nrows as f64 * t.cellsize;
	// The edge bushes need bushes in the recipe.
	let rim = if s.crown_spacing && s.edge_width > 0.0 && (0..s.weights.len()).any(|e| s.weights[e] > 0.0 && s.tier(e) == 2) {
		s.edge_bushes.max(0.0)
	} else {
		0.0
	};
	// shortcut: the edge distance uses the east pixel size. Use both sizes if a map has pixels that are not square.
	let edge = s.inset.max(0.0) + s.feather.max(0.0).max(if rim > 0.0 { s.edge_width } else { 0.0 });
	let margin = (edge / mx).ceil() as i64 + 1;
	let spacing = if s.crown_spacing { 0.0 } else { s.spacing.max(0.0) };
	// The weights of each pass. Crown spacing: one pass for each model, so that a large crown that needs more tries does not lose its place
	// to a small one, and the weights stay correct. Else: one pass for all models.
	let (tier, crown) = (|e: usize| s.tier(e), |e: usize| s.crown(e));
	let patched = s.crown_spacing && s.patches > 0.0;
	let patches = Patches::new(s, &if patched { sample_points(mask, &sel, mx, my, size_y, s.seed) } else { Vec::new() });
	let passes: Vec<(f64, Vec<f64>)> = if s.crown_spacing {
		let mut order: Vec<usize> = (0..s.weights.len()).filter(|&e| s.weights[e] > 0.0).collect();
		order.sort_by(|&a, &b| tier(a).cmp(&tier(b)).then(crown(b).total_cmp(&crown(a))));
		order.into_iter().map(|e| (s.weights[e], (0..s.weights.len()).map(|k| if k == e { s.weights[e] } else { 0.0 }).collect())).collect()
	} else {
		vec![(total, s.weights.clone())]
	};
	let large = s.scale[0].abs().max(s.scale[1].abs());
	let mut crowns = Crowns::new(std::array::from_fn(|t| (0..s.weights.len()).filter(|&e| tier(e) == t).map(|e| crown(e) * large).fold(0.0, f64::max)), s.overlap);
	let mut grid: HashMap<(i32, i32), Vec<[f32; 2]>> = HashMap::new();
	let cell = |x: f64, y: f64, size: f64| ((x / size).floor() as i32, (y / size).floor() as i32);
	// Own distance of a new object: its crown radius, and the side movement of its top for the tilt (pitch and roll together).
	let own = |entry: u32, scale: f64, pitch: f64, roll: f64| {
		if !s.own_size {
			return 0.0;
		}
		let z = s.sizes.get(entry as usize).copied().unwrap_or([0.0, 0.0]).map(|v| v.max(0.0) as f64);
		scale.abs() * (z[0] + z[1] * pitch.hypot(roll).min(90.0).to_radians().sin())
	};
	let tilts = s.tilt || s.lean > 0.0;
	let reach = if s.own_size {
		s.scale[0].abs().max(s.scale[1].abs()) * s.sizes.iter().map(|z| z[0].max(0.0) as f64 + if tilts { z[1].max(0.0) as f64 } else { 0.0 }).fold(0.0, f64::max)
	} else {
		0.0
	};
	let obstacles = Obstacles::new(s, reach);
	let near = |map: &HashMap<(i32, i32), Vec<[f32; 2]>>, x: f64, y: f64| {
		let (cx, cy) = cell(x, y, spacing);
		(-1..=1).any(|i| {
			(-1..=1).any(|j| {
				map.get(&(cx + i, cy + j))
					.is_some_and(|v| v.iter().any(|p| (p[0] as f64 - x).powi(2) + (p[1] as f64 - y).powi(2) < spacing * spacing))
			})
		})
	};
	let max_slope = s.max_slope.clamp(0.0, 90.0).to_radians().tan();
	let mut out = Vec::new();
	let mut missed = 0;
	let (cols, rows) = (mask.width.div_ceil(TILE), mask.height.div_ceil(TILE));
	// The tiles of the window, and the tiles before them (north and west) that have objects near their border.
	let inside = |x: f64, y: f64| s.window.is_none_or(|w| x >= w[0] && y >= w[1] && x <= w[2] && y <= w[3]);
	let tile_of = |v: f64, n: u32| ((v / TILE as f64).floor().max(0.0) as u32).min(n - 1);
	let (tx, ty) = s.window.map_or((0..cols, 0..rows), |w| {
		let (x0, x1) = (tile_of(w[0] / mx, cols), tile_of(w[2] / mx, cols));
		let (y0, y1) = (tile_of((size_y - w[3]) / my, rows), tile_of((size_y - w[1]) / my, rows));
		(x0.saturating_sub(1)..(x1 + 2).min(cols), y0.saturating_sub(1)..y1 + 1)
	});
	for ty in ty {
		if !progress(ty as f64 / rows as f64) {
			return Err(crate::CANCELLED.into());
		}
		for tx in tx.clone() {
			let r = [tx * TILE, ty * TILE, ((tx + 1) * TILE).min(mask.width), ((ty + 1) * TILE).min(mask.height)];
			let any = (r[1]..r[3]).any(|y| (r[0]..r[2]).any(|x| sel[mask.get(x, y) as usize]));
			if !any {
				continue;
			}
			// The part of the tile that is on the selected layers.
			let selected = if s.crown_spacing {
				(r[1]..r[3]).map(|y| (r[0]..r[2]).filter(|&x| sel[mask.get(x, y) as usize]).count()).sum::<usize>() as f64 / ((r[2] - r[0]) * (r[3] - r[1])) as f64
			} else {
				1.0
			};
			let win = [r[0] as i64 - margin, r[1] as i64 - margin, r[2] as i64 + margin, r[3] as i64 + margin];
			let dist = (edge > 0.0).then(|| distance(mask, &sel, win));
			let ww = (win[2] - win[0]) as usize;
			let tile_seed = s.seed ^ ((ty * cols + tx) as u64 + 1).wrapping_mul(0xA24B_AED4_963E_E407);
			let mut rng = Rng(tile_seed);
			let (tw, th) = ((r[2] - r[0]) as f64, (r[3] - r[1]) as f64);
			let area = tw * mx * th * my;
			// The passes are inside the tile, not around all tiles: the distance rule is the same in the two directions, so a bush of the
			// last tile stops a large tree of this tile only when it stands at the trunk.
			for (pass, weights) in &passes {
				// The model of the pass (crown spacing). The patches and the edge bushes make more candidates (`more` times), and the position
				// then decides which of them count (`p`). So the mean density stays, and only the places change.
				let e = weights.iter().position(|&w| w > 0.0).unwrap_or(0);
				let (extra, part) = (if tier(e) == 2 { rim } else { 0.0 }, if patched { patches.parts[e] } else { 1.0 });
				let more = (1.0 + extra) / part;
				// Tries that are not on the selected layers, or that the patches and the clumps reject, must not use up the 30 tries for a free place.
				// Without crown spacing the number stays 30, so that the old seeds give the same result.
				let tries = if s.crown_spacing {
					30 * (more / (selected * (1.0 - 0.5 * s.noise.clamp(0.0, 1.0)))).ceil().clamp(1.0, 60.0) as u32
				} else {
					30
				};
				let n = s.density.max(0.0) / 10_000.0 * area * (pass / total) * more;
				let pass_seed = Rng(tile_seed ^ (e as u64 + 1).wrapping_mul(0xC2B2_AE3D_27D4_EB4F)).next();
				if s.crown_spacing {
					rng = Rng(pass_seed);
				}
				let count = n.floor() as u64 + (rng.f() < n.fract()) as u64;
				'candidate: for i in 0..count {
					// Crown spacing: each candidate has its own random sequence. So a change near the tile border (or of one other object)
					// changes only the objects near it, and the live preview shows the objects of the full fill.
					if s.crown_spacing {
						rng = Rng(Rng(pass_seed ^ (i + 1).wrapping_mul(0x9FB2_1C65_1E98_DF25)).next());
					}
					let mut counts = true;
					// The first position decides if the candidate counts (area, rules, feather, noise). A candidate that is too near to another
					// object of the fill then looks for a free position that obeys the area and the rules. So the density does not fall in tiles
					// that are only partly selected.
					for attempt in 0..tries {
						let first = attempt == 0;
						let fx = r[0] as f64 + rng.f() * tw;
						let fy = r[1] as f64 + rng.f() * th;
						let (px, py) = (fx as u32, fy as u32);
						if !sel[mask.get(px, py) as usize] {
							if first {
								continue 'candidate;
							}
							continue;
						}
						let (x, y) = (fx * mx, size_y - fy * my);
						if first {
							counts = inside(x, y);
						}
						let mut p = 1.0;
						if let Some(d) = &dist {
							let d = d[(py as i64 - win[1]) as usize * ww + (px as i64 - win[0]) as usize] as f64 * mx;
							if d < s.inset {
								if first {
									continue 'candidate;
								}
								continue;
							}
							if s.feather > 0.0 && d < s.inset + s.feather {
								p *= (d - s.inset) / s.feather;
							}
							if rim > 0.0 {
								let k = (1.0 - (d - s.inset) / s.edge_width).clamp(0.0, 1.0);
								let k = k * k * (3.0 - 2.0 * k);
								p *= match tier(e) {
									2 => (1.0 + rim * k) / (1.0 + rim),
									0 => 1.0 - 0.5 * rim.min(1.0) * k,
									_ => 1.0,
								};
							}
						}
						if s.noise > 0.0 {
							p *= 1.0 - s.noise.min(1.0) * (1.0 - noise(s.seed, x / s.noise_scale.max(1.0), y / s.noise_scale.max(1.0)));
						}
						if patched {
							p *= patches.share(e, x, y);
						}
						if p < 1.0 && rng.f() >= p {
							if first {
								continue 'candidate;
							}
							continue;
						}
						let h = t.at(x, y);
						let (gx, gy) = gradient(t, x, y);
						if h < s.min_height || h > s.max_height || (s.no_water && h < 0.0) || gx.hypot(gy) > max_slope {
							if first {
								continue 'candidate;
							}
							continue;
						}
						if spacing > 0.0 && near(&grid, x, y) {
							continue;
						}
						let mut pick = rng.f() * pass;
						let entry = weights.iter().position(|&w| {
							let w = w.max(0.0);
							if pick < w {
								return true;
							}
							pick -= w;
							false
						});
						let entry = entry.unwrap_or_else(|| weights.iter().rposition(|&w| w > 0.0).unwrap()) as u32;
						let yaw = if s.random_yaw { rng.f() * 360.0 } else { 0.0 };
						let scale = s.scale[0] + rng.f() * (s.scale[1] - s.scale[0]);
						let size = (tier(entry as usize), crown(entry as usize) * scale.abs());
						if s.crown_spacing && crowns.blocked(x, y, size.0, size.1) {
							continue;
						}
						let (mut pitch, mut roll) = (0.0, 0.0);
						if s.tilt {
							// Positive pitch lifts the front (dir), positive roll lowers the right side (aside). See axes() in transform.ts.
							let a = yaw.to_radians();
							pitch = (gx * a.sin() + gy * a.cos()).atan().to_degrees();
							roll = -(gx * a.cos() - gy * a.sin()).atan().to_degrees();
						}
						// The random numbers of the lean come only when the lean is on. So the old seeds give the same result as before.
						if s.lean > 0.0 {
							let (k, d) = (rng.f() * s.lean, rng.f() * std::f64::consts::TAU);
							pitch += k * d.cos();
							roll += k * d.sin();
						}
						// The obstacles come last: the own distance needs the model, the scale, and the tilt. Without obstacles, the random
						// numbers are the same as before.
						if !obstacles.is_empty() && obstacles.blocked(x, y, own(entry, scale, pitch, roll)) {
							if first {
								continue 'candidate;
							}
							continue;
						}
						if spacing > 0.0 {
							grid.entry(cell(x, y, spacing)).or_default().push([x as f32, y as f32]);
						}
						if s.crown_spacing {
							crowns.add(x, y, size.0, size.1);
						}
						if !inside(x, y) {
							continue 'candidate;
						}
						out.push(Placed {
							x: x as f32,
							y: y as f32,
							yaw: yaw as f32,
							pitch: pitch as f32,
							roll: roll as f32,
							scale: scale as f32 * s.scales.get(entry as usize).copied().unwrap_or(1.0),
							entry,
						});
						if out.len() >= limit {
							return Ok(Report { objects: out, truncated: true, missed });
						}
						continue 'candidate;
					}
					missed += counts as usize;
				}
			}
		}
	}
	Ok(Report { objects: out, truncated: false, missed })
}

#[cfg(test)]
mod tests {
	use super::*;
	fn flat(n: usize, cell: f64, f: impl Fn(f64, f64) -> f32) -> Heights {
		let mut data = Vec::with_capacity(n * n);
		for r in 0..n {
			for c in 0..n {
				// Row 0 is the north row.
				data.push(f(c as f64 * cell, (n - 1 - r) as f64 * cell));
			}
		}
		Heights::from_asc(&crate::asc::Asc {
			header: Vec::new(),
			ncols: n,
			nrows: n,
			xll: 0.0,
			yll: 0.0,
			cellsize: cell,
			nodata: -9999.0,
			data,
		})
	}
	fn colors() -> Vec<[u8; 3]> {
		vec![[0, 0, 0], [0, 255, 0]]
	}
	fn settings() -> Settings {
		Settings {
			colors: vec![1],
			density: 400.0,
			spacing: 2.0,
			weights: vec![1.0, 3.0],
			..Default::default()
		}
	}
	#[test]
	fn same_seed_gives_the_same_result_and_spacing_holds() {
		// 1024 m map, 1 m pixels. The east half is layer 1.
		let m = Mask::from_fn(1024, 1024, colors(), |x, _| (x >= 512) as u8);
		let t = flat(256, 4.0, |_, _| 10.0);
		let a = run(&m, &t, &settings(), usize::MAX).unwrap().objects;
		let b = run(&m, &t, &settings(), usize::MAX).unwrap().objects;
		assert_eq!(a, b);
		let c = run(&m, &t, &Settings { seed: 2, ..settings() }, usize::MAX).unwrap().objects;
		assert_ne!(a, c);
		// 52.4 ha with 400 for each hectare.
		let target = 512.0 * 1024.0 / 10_000.0 * 400.0;
		assert!((a.len() as f64 - target).abs() / target < 0.05, "{} objects, target {target}", a.len());
		assert!(a.iter().all(|p| p.x >= 512.0 && p.x < 1024.0));
		// Spacing: check each pair in a grid of 2 m cells.
		let mut g: HashMap<(i32, i32), Vec<Placed>> = HashMap::new();
		for p in &a {
			g.entry(((p.x / 2.0).floor() as i32, (p.y / 2.0).floor() as i32)).or_default().push(*p);
		}
		for p in &a {
			let (cx, cy) = ((p.x / 2.0).floor() as i32, (p.y / 2.0).floor() as i32);
			for i in -1..=1 {
				for j in -1..=1 {
					for q in g.get(&(cx + i, cy + j)).into_iter().flatten() {
						assert!(q == p || (p.x - q.x).hypot(p.y - q.y) >= 2.0);
					}
				}
			}
		}
		// The weights 1 and 3 give about 25% of model 0.
		let share = a.iter().filter(|p| p.entry == 0).count() as f64 / a.len() as f64;
		assert!((share - 0.25).abs() < 0.02, "{share}");
		assert_eq!(estimate(&m, &t, &settings()), target);
		// With a large spacing, objects of the density find no place. The report counts them.
		assert_eq!(run(&m, &t, &settings(), usize::MAX).unwrap().missed, 0);
		let wide = run(&m, &t, &Settings { spacing: 6.0, ..settings() }, usize::MAX).unwrap();
		assert!(wide.missed > 0);
		assert!(((wide.objects.len() + wide.missed) as f64 - target).abs() / target < 0.05);
		let cut = run(&m, &t, &settings(), 100).unwrap();
		assert!(cut.truncated && cut.objects.len() == 100);
	}
	#[test]
	fn inset_feather_height_slope_water_and_avoid() {
		let m = Mask::from_fn(512, 512, colors(), |x, _| (x >= 100) as u8);
		let t = flat(128, 4.0, |_, _| 10.0);
		let s = Settings { inset: 20.0, feather: 30.0, ..settings() };
		let a = run(&m, &t, &s, usize::MAX).unwrap().objects;
		// The edge is at x = 100 m. Allow half a pixel for the pixel centre.
		assert!(a.iter().all(|p| p.x >= 119.5), "{:?}", a.iter().map(|p| p.x).fold(f32::MAX, f32::min));
		let band = |lo: f32, hi: f32| a.iter().filter(|p| p.x >= lo && p.x < hi).count() as f64;
		// Inside the feather the density is lower than after it.
		assert!(band(120.0, 135.0) < band(200.0, 215.0) * 0.5);
		// Height: the terrain goes from 0 m (west) to 51.1 m (east) on the 512 m map.
		let slope = flat(128, 4.0, |x, _| (x * 0.1) as f32);
		let h = run(
			&m,
			&slope,
			&Settings {
				min_height: 20.0,
				max_height: 30.0,
				..settings()
			},
			usize::MAX,
		)
		.unwrap()
		.objects;
		assert!(!h.is_empty() && h.iter().all(|p| p.x >= 199.0 && p.x <= 301.0));
		// Slope 0.1 is 5.7 degrees.
		assert!(run(&m, &slope, &Settings { max_slope: 5.0, ..settings() }, usize::MAX).unwrap().objects.is_empty());
		assert!(!run(&m, &slope, &Settings { max_slope: 6.0, ..settings() }, usize::MAX).unwrap().objects.is_empty());
		// Water: the terrain is below 0 m west of x = 300.
		let sea = flat(128, 4.0, |x, _| (x - 300.0) as f32);
		assert!(run(&m, &sea, &settings(), usize::MAX).unwrap().objects.iter().all(|p| p.x >= 299.0));
		// An existing object at (300, 300) with radius 10 and a gap of 5 m.
		let v = run(
			&m,
			&t,
			&Settings {
				avoid: vec![[300.0, 300.0, 1.0, 0.0, 10.0, 10.0]],
				gap: 5.0,
				..settings()
			},
			usize::MAX,
		)
		.unwrap()
		.objects;
		assert!(v.iter().all(|p| (p.x - 300.0).abs().max((p.y - 300.0).abs()) >= 15.0 - 1e-3));
	}
	// Distance from a point to a turned rectangle (0 inside).
	fn rect_dist(r: [f32; 6], x: f32, y: f32) -> f32 {
		let (dx, dy) = (x - r[0], y - r[1]);
		let (a, b) = ((dx * r[2] + dy * r[3]).abs() - r[4], (dy * r[2] - dx * r[3]).abs() - r[5]);
		a.max(0.0).hypot(b.max(0.0))
	}
	#[test]
	fn turned_boxes_own_size_and_shapes() {
		let m = Mask::from_fn(512, 512, colors(), |_, _| 1);
		let t = flat(128, 4.0, |_, _| 10.0);
		// A house of 20 x 10 m, turned 30 degrees. A circle of 10 m does not hold its corners (11.2 m).
		let (c, sn) = (30f32.to_radians().cos(), 30f32.to_radians().sin());
		let house = [300.0, 300.0, c, sn, 10.0, 5.0];
		let s = Settings {
			avoid: vec![house],
			gap: 0.5,
			..settings()
		};
		let a = run(&m, &t, &s, usize::MAX).unwrap().objects;
		assert!(a.iter().all(|p| rect_dist(house, p.x, p.y) >= 0.5 - 1e-3));
		// Points between the rectangle and its outer circle are free (the old circle test blocked them).
		assert!(a.iter().any(|p| (p.x - 300.0).hypot(p.y - 300.0) < 10.5));
		// Own size: crown radius 3 m and 4 m, scale up to 1.2.
		let s = Settings {
			own_size: true,
			sizes: vec![[3.0, 10.0], [4.0, 12.0]],
			scale: [1.0, 1.2],
			..s
		};
		let b = run(&m, &t, &s, usize::MAX).unwrap().objects;
		assert!(!b.is_empty());
		assert!(b.iter().all(|p| rect_dist(house, p.x, p.y) >= 0.5 + [3.0, 4.0][p.entry as usize] * p.scale - 1e-3));
		// With a lean, the top (height 10 or 12 m) moves to the side too.
		let s = Settings { lean: 5.0, ..s };
		let l = run(&m, &t, &s, usize::MAX).unwrap().objects;
		assert!(l.iter().all(|p| {
			let z = [[3.0f32, 10.0], [4.0, 12.0]][p.entry as usize];
			rect_dist(house, p.x, p.y) >= 0.5 + p.scale * (z[0] + z[1] * p.pitch.hypot(p.roll).to_radians().sin()) - 1e-3
		}));
		// A road along y = 250 (half width 4 m) and a gap of 2 m. A square polygon from 350 to 450.
		let ring = vec![[350.0, 350.0], [450.0, 350.0], [450.0, 450.0], [350.0, 450.0]];
		let s = Settings {
			lines: vec![[0.0, 250.0, 512.0, 250.0, 4.0]],
			rings: vec![ring],
			shape_gap: 2.0,
			..settings()
		};
		let r = run(&m, &t, &s, usize::MAX).unwrap().objects;
		assert!(r.iter().all(|p| (p.y - 250.0).abs() >= 6.0 - 1e-3));
		assert!(r.iter().all(|p| !(p.x > 350.0 && p.x < 450.0 && p.y > 350.0 && p.y < 450.0)));
		assert!(r.iter().any(|p| (p.y - 250.0).abs() < 8.0));
		// No obstacles: the same result as before (the obstacle check takes no random numbers).
		assert_eq!(
			run(&m, &t, &settings(), usize::MAX).unwrap().objects,
			run(
				&m,
				&t,
				&Settings {
					own_size: true,
					sizes: vec![[3.0, 10.0]],
					..settings()
				},
				usize::MAX
			)
			.unwrap()
			.objects
		);
	}
	// A recipe of a pine, an oak, a small tree, and two bushes, with crown spacing.
	fn forest() -> Settings {
		Settings {
			weights: vec![4.0, 2.0, 2.0, 3.0, 3.0],
			crowns: vec![3.0, 5.0, 2.0, 1.2, 0.8],
			tiers: vec![0, 0, 1, 2, 2],
			crown_spacing: true,
			scale: [0.9, 1.1],
			// The crown spacing does not use this value.
			spacing: 50.0,
			..settings()
		}
	}
	#[test]
	fn crown_spacing_uses_the_size_of_each_model() {
		let m = Mask::from_fn(1024, 1024, colors(), |x, _| (x >= 512) as u8);
		let t = flat(256, 4.0, |_, _| 10.0);
		let s = forest();
		let r = run(&m, &t, &s, usize::MAX).unwrap();
		assert_eq!(r.objects, run(&m, &t, &s, usize::MAX).unwrap().objects);
		let target = 512.0 * 1024.0 / 10_000.0 * 400.0;
		assert!((r.objects.len() as f64 - target).abs() / target < 0.05, "{} objects, target {target}", r.objects.len());
		// Each pair keeps its distance.
		let v: Vec<(f64, f64, usize, f64)> = r
			.objects
			.iter()
			.map(|p| (p.x as f64, p.y as f64, s.tiers[p.entry as usize] as usize, s.crowns[p.entry as usize] as f64 * p.scale as f64))
			.collect();
		let mut under = 0;
		for (i, a) in v.iter().enumerate() {
			for b in &v[..i] {
				let d = (a.0 - b.0).hypot(a.1 - b.1);
				assert!(d >= crown_distance((a.2, a.3), (b.2, b.3), 0.35) - 1e-3, "{a:?} {b:?}");
				under += (a.2.max(b.2) == 2 && a.2.min(b.2) == 0 && d < a.3.max(b.3)) as u32;
			}
		}
		// Bushes stand under the crowns of the large trees.
		assert!(under > 100, "{under}");
		// The weights give the number of each model.
		let share = |e: u32| r.objects.iter().filter(|p| p.entry == e).count() as f64 / r.objects.len() as f64;
		for (e, w) in s.weights.iter().enumerate() {
			assert!((share(e as u32) - w / 14.0).abs() < 0.03, "model {e}: {}", share(e as u32));
		}
		// Too many large trees: the report counts the trees without a place.
		let full = run(&m, &t, &Settings { density: 3000.0, ..s }, usize::MAX).unwrap();
		assert!(full.missed > full.objects.len() / 10);
	}
	#[test]
	fn patches_keep_the_weights_and_edge_bushes_stay_at_the_edge() {
		// A forest of 25 ha: small, so that it has only some patches of each model.
		let m = Mask::from_fn(1024, 1024, colors(), |x, y| (x >= 300 && x < 800 && y >= 200 && y < 700) as u8);
		let t = flat(256, 4.0, |_, _| 10.0);
		// Nearest large tree of each large tree: the part with the same model. Number of objects of each model.
		let stats = |v: &[Placed]| {
			let big: Vec<&Placed> = v.iter().filter(|p| p.entry < 2).collect();
			let same = big
				.iter()
				.filter(|p| big.iter().filter(|q| q != p).min_by(|a, b| (a.x - p.x).hypot(a.y - p.y).total_cmp(&(b.x - p.x).hypot(b.y - p.y))).unwrap().entry == p.entry)
				.count();
			(same as f64 / big.len() as f64, (0..5).map(|e| v.iter().filter(|p| p.entry == e).count() as f64).collect::<Vec<_>>())
		};
		let (mixed, count) = stats(&run(&m, &t, &forest(), usize::MAX).unwrap().objects);
		let s = Settings {
			patches: 1.0,
			patch_size: 60.0,
			..forest()
		};
		let r = run(&m, &t, &s, usize::MAX).unwrap();
		assert_eq!(r.objects, run(&m, &t, &s, usize::MAX).unwrap().objects);
		let (stands, n) = stats(&r.objects);
		assert!(mixed < 0.65 && stands > 0.72, "{mixed} {stands}");
		for e in 0..5 {
			assert!((n[e] / count[e] - 1.0).abs() < 0.12, "model {e}: {n:?} {count:?}");
		}
		assert!(r.missed < r.objects.len() / 50, "{}", r.missed);
		// Edge bushes: three times the density at the edge, the same density inside, and fewer large trees at the edge.
		let b = run(
			&m,
			&t,
			&Settings {
				edge_bushes: 2.0,
				edge_width: 20.0,
				..forest()
			},
			usize::MAX,
		)
		.unwrap()
		.objects;
		let ha = |v: &[Placed], lo: f32, hi: f32, tier: &dyn Fn(u32) -> bool| {
			let d = |p: &Placed| (p.x - 300.0).min(800.0 - p.x).min((1024.0 - p.y) - 200.0).min(700.0 - (1024.0 - p.y));
			let area = (500.0 - 2.0 * lo).powi(2) - (500.0 - 2.0 * hi).powi(2);
			v.iter().filter(|p| tier(p.entry) && d(p) >= lo && d(p) < hi).count() as f32 / area * 10_000.0
		};
		let bush = |e: u32| e > 2;
		let usual = 400.0 * 6.0 / 14.0;
		assert!(ha(&b, 0.0, 4.0, &bush) > usual * 2.5, "{}", ha(&b, 0.0, 4.0, &bush));
		assert!((ha(&b, 25.0, 250.0, &bush) / usual - 1.0).abs() < 0.08);
		let tree = |e: u32| e < 2;
		assert!(ha(&b, 0.0, 6.0, &tree) < ha(&b, 25.0, 250.0, &tree) * 0.9, "{} {}", ha(&b, 0.0, 6.0, &tree), ha(&b, 25.0, 250.0, &tree));
	}
	#[test]
	fn the_models_of_a_species_share_their_patches() {
		// Two spruces (models 0 and 1) and an oak. The spruces mix with each other, and the oak has patches of its own.
		let m = Mask::from_fn(1024, 1024, colors(), |_, _| 1);
		let t = flat(256, 4.0, |_, _| 10.0);
		let s = Settings {
			weights: vec![1.0, 1.0, 1.0],
			crowns: vec![3.0; 3],
			tiers: vec![0; 3],
			species: vec![0, 0, 2],
			patches: 1.0,
			patch_size: 60.0,
			density: 200.0,
			..forest()
		};
		let v = run(&m, &t, &s, usize::MAX).unwrap().objects;
		// For the objects of model a: the part of the neighbours in 15 m that are model b.
		let near = |a: u32, b: u32| {
			let (mut n, mut all) = (0, 0);
			for p in v.iter().filter(|p| p.entry == a) {
				for q in v.iter().filter(|q| *q != p && (q.x - p.x).hypot(q.y - p.y) < 15.0) {
					all += 1;
					n += (q.entry == b) as u32;
				}
			}
			n as f64 / all as f64
		};
		assert!((near(0, 1) - near(0, 0)).abs() < 0.05, "{} {}", near(0, 0), near(0, 1));
		assert!(near(0, 2) < 0.2 && near(2, 2) > 0.65, "{} {}", near(0, 2), near(2, 2));
		let count = |e: u32| v.iter().filter(|p| p.entry == e).count() as f64 / v.len() as f64;
		assert!((0..3).all(|e| (count(e) - 1.0 / 3.0).abs() < 0.03), "{} {} {}", count(0), count(1), count(2));
	}
	#[test]
	fn each_model_has_its_scale() {
		let m = Mask::from_fn(512, 512, colors(), |_, _| 1);
		let t = flat(128, 4.0, |_, _| 10.0);
		let s = Settings { scale: [0.9, 1.1], ..settings() };
		let a = run(&m, &t, &s, usize::MAX).unwrap().objects;
		let b = run(&m, &t, &Settings { scales: vec![1.0, 2.0], ..s }, usize::MAX).unwrap().objects;
		assert!(a.iter().zip(&b).all(|(a, b)| a.x == b.x && b.scale == a.scale * if a.entry == 1 { 2.0 } else { 1.0 }));
	}
	#[test]
	fn a_narrow_forest_gets_its_density() {
		// Strips of 20 m width: 10 % of the map.
		let m = Mask::from_fn(1024, 1024, colors(), |x, _| (x % 200 < 20) as u8);
		let t = flat(256, 4.0, |_, _| 10.0);
		let r = run(&m, &t, &Settings { noise: 0.6, patches: 0.8, ..forest() }, usize::MAX).unwrap();
		assert!(r.missed * 50 < r.objects.len(), "{} of {}", r.missed, r.objects.len());
	}
	#[test]
	fn a_window_gives_the_objects_of_the_full_fill() {
		let m = Mask::from_fn(3000, 3000, colors(), |x, y| ((x / 300 + y / 400) % 3 > 0) as u8);
		let t = flat(750, 4.0, |_, _| 10.0);
		let s = Settings {
			patches: 0.8,
			edge_bushes: 2.0,
			..forest()
		};
		let all = run(&m, &t, &s, usize::MAX).unwrap().objects;
		let w = [900.0, 1100.0, 1300.0, 1500.0];
		let part = run(&m, &t, &Settings { window: Some(w), ..s }, usize::MAX).unwrap().objects;
		let want: Vec<&Placed> = all.iter().filter(|p| p.x >= 900.0 && p.x <= 1300.0 && p.y >= 1100.0 && p.y <= 1500.0).collect();
		let same = part.iter().filter(|p| want.contains(p)).count();
		assert!(want.len() > 3000);
		assert!(same as f64 > want.len() as f64 * 0.99 && same as f64 > part.len() as f64 * 0.99, "{same} of {} and {}", want.len(), part.len());
	}
	#[test]
	fn the_patch_noise_is_the_same_as_in_the_scatter_brush() {
		// fillrules.test.ts has the same numbers.
		let p = Patches::new(
			&Settings {
				patches: 0.8,
				patch_size: 50.0,
				seed: 7,
				..forest()
			},
			&[],
		);
		let v = [p.noise(0, 1234.5, 678.9), p.noise(1, 10.0, 9000.0), p.noise(4, 5000.0, 20.0)];
		let c = [(1234.5, 678.9), (10.0, 9000.0)].map(|(x, y)| 1.0 - 0.8 * (1.0 - noise(7, x / 60.0, y / 60.0)));
		for (a, b) in c.iter().zip([0.4609457238601292, 0.4356877142014106]) {
			assert!((a - b).abs() < 1e-9, "{c:?}");
		}
		for (a, b) in v.iter().zip([0.3195953154580123, 0.824797886141903, 0.54284543012495]) {
			assert!((a - b).abs() < 1e-9, "{v:?}");
		}
	}
	#[test]
	fn polygon_area_fill() {
		// A triangle on a 512 m map with 1 m pixels. Pixel y is from the north: y = 512 - north meters.
		let ring = [[100.0, 100.0], [400.0, 100.0], [250.0, 400.0]];
		let m = Mask::polygon_mask(512, 512, &[ring.iter().map(|p| [p[0], 512.0 - p[1]]).collect()]);
		let t = flat(128, 4.0, |_, _| 10.0);
		let s = Settings { colors: vec![1], ..settings() };
		let a = run(&m, &t, &s, usize::MAX).unwrap().objects;
		assert_eq!(a, run(&m, &t, &s, usize::MAX).unwrap().objects);
		// Counter-clockwise triangle: inside when each edge has the point on its left. The tolerance is one pixel (times the edge length).
		let inside = |x: f64, y: f64| {
			let e = |a: [f64; 2], b: [f64; 2]| (b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0]) >= -340.0;
			e(ring[0], ring[1]) && e(ring[1], ring[2]) && e(ring[2], ring[0])
		};
		assert!(a.iter().all(|p| inside(p.x as f64, p.y as f64)));
		// Area 45000 m2 = 4.5 ha with 400 for each hectare.
		assert!(
			(a.len() as f64 - 1800.0).abs() < 1800.0 * 0.06,
			"{} objects, estimate {}, pixels {}",
			a.len(),
			estimate(&m, &t, &s),
			m.region(0, 0, 0, 512, 512).iter().filter(|&&v| v == 1).count()
		);
	}
	#[test]
	fn tilt_follows_the_slope() {
		let m = Mask::from_fn(512, 512, colors(), |_, _| 1);
		// The terrain goes up to the east.
		let t = flat(128, 4.0, |x, _| (x * 0.2) as f32);
		let a = run(&m, &t, &Settings { tilt: true, ..settings() }, usize::MAX).unwrap().objects;
		let slope = 0.2f32.atan().to_degrees();
		for p in a.iter().take(50) {
			// Front to the east (yaw 90): the front goes up. Front to the north (yaw 0): the right side (east) goes up, so the roll is negative.
			let y = p.yaw.to_radians();
			assert!((p.pitch - (0.2 * y.sin()).atan().to_degrees()).abs() < 0.01);
			assert!((p.roll + (0.2 * y.cos()).atan().to_degrees()).abs() < 0.01);
			assert!(p.pitch.abs() <= slope + 0.01);
		}
	}
	#[test]
	fn lean_stays_in_the_limit_and_off_keeps_the_seed() {
		let m = Mask::from_fn(512, 512, colors(), |_, _| 1);
		let t = flat(128, 4.0, |_, _| 10.0);
		let a = run(&m, &t, &Settings { lean: 5.0, ..settings() }, usize::MAX).unwrap().objects;
		assert!(a.iter().all(|p| p.pitch.hypot(p.roll) <= 5.0 + 1e-3));
		assert!(a.iter().any(|p| p.pitch.hypot(p.roll) > 1.0));
		// Lean 0 takes no random numbers: the result is the same as without the setting.
		let b = run(&m, &t, &Settings { lean: 0.0, ..settings() }, usize::MAX).unwrap().objects;
		let c = run(&m, &t, &settings(), usize::MAX).unwrap().objects;
		assert!(b.iter().zip(&c).all(|(x, y)| x.x == y.x && x.y == y.y && x.pitch == 0.0 && x.roll == 0.0));
	}
	#[test]
	fn distance_transform_is_exact() {
		let m = Mask::from_fn(64, 64, colors(), |x, y| !(x == 10 && y == 20) as u8);
		let d = distance(&m, &[false, true].iter().chain([false; 254].iter()).copied().collect::<Vec<_>>().try_into().unwrap(), [0, 0, 64, 64]);
		assert_eq!(d[20 * 64 + 10], 0.0);
		assert_eq!(d[24 * 64 + 13], 5.0);
		assert_eq!(d[20 * 64 + 40], 30.0);
	}
}
