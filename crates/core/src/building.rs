//! Data of a building model for the building tool: the footprint of the geometry LOD, the doors, the front, and the roadway LOD.
//! The doors are the `door_N` selections of the geometry LOD (the center of the door box), or the `door_N_trigger` points of the
//! memory LOD. The front is the side of the footprint toward an outer door (door_1 first). Without a door, the front is the
//! default (negative z). Model space: centered, x right, y up, z forward. Front angles are degrees clockwise from +z.
use crate::p3d;

/// LOD resolutions of the special LODs.
const GEOMETRY: f32 = 1e13;
const MEMORY: f32 = 1e15;
const ROADWAY: f32 = 3e15;
const PATHS: f32 = 4e15;

#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelInfo {
	/// Footprint of the geometry LOD (or the visual LOD): min x, min z, max x, max z.
	pub footprint: [f32; 4],
	/// The convex hull (x, z) of the visual LOD, counterclockwise, for the overlap test of buildings. Empty when there is no visual LOD.
	pub outline: Vec<[f32; 2]>,
	/// The height (y) of the ground: the origin of the model.
	pub ground: f32,
	/// Door positions (x, z), in the order door_1, door_2, ...
	pub doors: Vec<[f32; 2]>,
	/// Front angle in degrees (0, 90, 180, or 270).
	pub front: f32,
	/// "door_N" (the door that gave the front), or "default".
	pub front_from: String,
	/// Triangles of the roadway LOD (x, z of each corner). Empty when the model has no roadway LOD (or it is an MLOD).
	pub roadway: Vec<[[f32; 2]; 3]>,
	/// The height (y) of each corner of `roadway`, for the surface snap of the editor.
	pub roadway_h: Vec<[f32; 3]>,
	/// Snap points (x, y, z) for modular pieces: the `snap_N` selections of the memory LOD and the geometry LOD (the center of each),
	/// in the order of N. A name in both LODs counts once (the memory LOD wins).
	pub snaps: Vec<[f32; 3]>,
	/// The AI positions (x, y, z): the points of the `posN` selections of the Paths LOD. Only a building that the AI can go into has them.
	pub pos: Vec<[f32; 3]>,
	/// The solid parts of the geometry LOD (the convex `ComponentN` selections). Each part is a list of planes (nx, ny, nz, d): a point p is
	/// in the part when n * p <= d for each plane. The first 6 planes are the box of the part, so that most points fail early. Empty
	/// without these selections.
	pub solids: Vec<Vec<[f32; 4]>>,
	/// The named property `map` of the geometry LOD in lower case (rock, wall, fence, house, ...). Empty without it.
	pub map: String,
}

/// The vertices of each convex part of a geometry LOD: the `ComponentN` selections.
fn components(m: &p3d::Mesh) -> Vec<Vec<u32>> {
	m.selections.iter().filter(|(n, _)| n.to_ascii_lowercase().starts_with("component")).map(|(_, idx)| idx.clone()).collect()
}

/// The planes of the convex parts of a geometry LOD (see `ModelInfo::solids`).
fn solids(m: &p3d::Mesh, parts: &[Vec<u32>]) -> Vec<Vec<[f32; 4]>> {
	// The parts of each vertex.
	let mut of: Vec<Vec<usize>> = vec![Vec::new(); m.positions.len()];
	for (k, idx) in parts.iter().enumerate() {
		for &i in idx.iter() {
			if let Some(o) = of.get_mut(i as usize) {
				o.push(k);
			}
		}
	}
	let bounds = |idx: &Vec<u32>| {
		let p = || idx.iter().filter_map(|&i| m.positions.get(i as usize));
		let mut b = Vec::new();
		for k in 0..3 {
			let axis = |s: f32| [0, 1, 2].map(|j| if j == k { s } else { 0.0 });
			let ([x, y, z], [u, v, w]) = (axis(1.0), axis(-1.0));
			b.push([x, y, z, p().fold(f32::MIN, |a, q| a.max(q[k]))]);
			b.push([u, v, w, -p().fold(f32::MAX, |a, q| a.min(q[k]))]);
		}
		b
	};
	let mut out: Vec<Vec<[f32; 4]>> = parts.iter().map(bounds).collect();
	let mut faces = vec![0; parts.len()];
	let dot = |a: [f32; 3], b: [f32; 3]| a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
	for t in m.groups.iter().flat_map(|g| g.indices.chunks_exact(3)) {
		let [i, j, k] = [t[0] as usize, t[1] as usize, t[2] as usize];
		let (Some(&a), Some(&b), Some(&c)) = (m.positions.get(i), m.positions.get(j), m.positions.get(k)) else {
			continue;
		};
		let (u, v) = ([b[0] - a[0], b[1] - a[1], b[2] - a[2]], [c[0] - a[0], c[1] - a[1], c[2] - a[2]]);
		let n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
		let len = dot(n, n).sqrt();
		if len < 1e-6 {
			continue;
		}
		let n = n.map(|x| x / len);
		for &p in of[i].iter().filter(|p| of[j].contains(p) && of[k].contains(p)) {
			faces[p] += 1;
			// The range of the part along the normal. The other points are on one side of the face: the normal points away from them.
			let (lo, hi) = parts[p]
				.iter()
				.filter_map(|&i| m.positions.get(i as usize))
				.fold((f32::MAX, f32::MIN), |(lo, hi), &q| (lo.min(dot(n, q)), hi.max(dot(n, q))));
			let at = dot(n, a);
			let plane = if hi - at <= at - lo { [n[0], n[1], n[2], hi] } else { [-n[0], -n[1], -n[2], -lo] };
			if !out[p].iter().any(|q| plane.iter().zip(q).all(|(x, y)| (x - y).abs() < 1e-3)) {
				out[p].push(plane);
			}
		}
	}
	// Fewer than 4 faces do not close a volume.
	out.into_iter().zip(faces).filter(|(_, n)| *n >= 4).map(|(p, _)| p).collect()
}

/// The number N of a selection named `snap_N`, any case.
fn snap_number(name: &str) -> Option<u32> {
	name.to_ascii_lowercase().strip_prefix("snap_")?.parse().ok()
}

/// True for a selection named `pos` or `posN`, any case.
fn is_pos(name: &str) -> bool {
	name.to_ascii_lowercase().strip_prefix("pos").is_some_and(|n| n.bytes().all(|c| c.is_ascii_digit()))
}

/// The number N of a selection named `door_N` (or `door_N_trigger` with `trigger`), any case.
fn door_number(name: &str, trigger: bool) -> Option<u32> {
	let n = name.to_ascii_lowercase();
	let rest = n.strip_prefix("door_")?;
	let rest = if trigger { rest.strip_suffix("_trigger")? } else { rest };
	rest.parse().ok()
}

/// The convex hull (x, z) of the points, counterclockwise (monotone chain). Empty for fewer than 3 points not on one line.
fn hull(points: &[[f32; 3]]) -> Vec<[f32; 2]> {
	let mut p: Vec<[f32; 2]> = points.iter().map(|q| [q[0], q[2]]).collect();
	p.sort_by(|a, b| a[0].total_cmp(&b[0]).then(a[1].total_cmp(&b[1])));
	p.dedup();
	let cross = |o: [f32; 2], a: [f32; 2], b: [f32; 2]| (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
	let mut h: Vec<[f32; 2]> = Vec::new();
	for list in [p.clone(), p.into_iter().rev().collect()] {
		let start = h.len();
		for q in list {
			while h.len() >= start + 2 && cross(h[h.len() - 2], h[h.len() - 1], q) <= 0.0 {
				h.pop();
			}
			h.push(q);
		}
		h.pop();
	}
	if h.len() < 3 {
		h.clear();
	}
	h
}

/// The height of the center of a ground floor door above the origin of the model (z = 0 in TB), in meters.
const GROUND_DOOR: std::ops::Range<f32> = -1.0..3.2;

/// True when the line from `p` along the unit axis `dir` hits a face of the mesh within `reach` meters.
fn hits(m: &p3d::Mesh, p: [f32; 3], dir: [f32; 3], reach: f32) -> bool {
	let sub = |a: [f32; 3], b: [f32; 3]| [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
	let cross = |a: [f32; 3], b: [f32; 3]| [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
	let dot = |a: [f32; 3], b: [f32; 3]| a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
	m.groups.iter().flat_map(|g| g.indices.chunks_exact(3)).any(|t| {
		let [Some(&a), Some(&b), Some(&c)] = [t[0], t[1], t[2]].map(|i| m.positions.get(i as usize)) else {
			return false;
		};
		let (e, f, s) = (sub(b, a), sub(c, a), sub(p, a));
		let h = cross(dir, f);
		let d = dot(e, h);
		if d.abs() < 1e-9 {
			return false;
		}
		let (u, q) = (dot(s, h) / d, cross(s, e));
		let v = dot(dir, q) / d;
		u >= 0.0 && v >= 0.0 && u + v <= 1.0 && (0.0..reach).contains(&(dot(f, q) / d))
	})
}

/// The side (degrees, as `ModelInfo::front`) where a door goes out of the building: no wall is between the door and the outside, or
/// the way goes into a yard without a roof. More than one side (a door near a corner): the side with the shortest way. None: a door
/// between two rooms.
fn way_out(m: &p3d::Mesh, door: [f32; 3]) -> Option<f32> {
	// The way starts past the door leaf and the wall. A place this far from the door is not under a small porch.
	const START: f32 = 0.8;
	const YARD: f32 = 3.0;
	let sides = [(0.0, [0.0, 0.0, 1.0]), (90.0, [1.0, 0.0, 0.0]), (180.0, [0.0, 0.0, -1.0]), (270.0, [-1.0, 0.0, 0.0])];
	let to = |r: f32, d: [f32; 3]| [door[0] + d[0] * r, door[1], door[2] + d[2] * r];
	let edge = |d: [f32; 3]| {
		if d[0] + d[2] > 0.0 {
			d[0] * (m.max[0] - door[0]) + d[2] * (m.max[2] - door[2])
		} else {
			d[0] * (m.min[0] - door[0]) + d[2] * (m.min[2] - door[2])
		}
	};
	sides
		.into_iter()
		.filter(|&(_, d)| !hits(m, to(START, d), d, 1e4) || (edge(d) > YARD && !hits(m, to(START, d), d, YARD - START) && !hits(m, to(YARD, d), [0.0, 1.0, 0.0], 1e4)))
		.min_by(|a, b| edge(a.1).total_cmp(&edge(b.1)))
		.map(|(a, _)| a)
}

/// Read the footprint, the doors, and the roadway of a model, and find its front.
pub fn model_info(b: &[u8]) -> Result<ModelInfo, String> {
	let near = |a: f32, r: f32| (a - r).abs() <= r * 1e-3;
	let (geo, mem, road, paths, ground, solids, props) = match b.get(0..4) {
		Some(b"ODOL" | b"glTF") => {
			let o = p3d::read_odol(b)?;
			let lod = |r: f32| o.resolutions.iter().position(|&x| near(x, r)).map(|k| p3d::odol_lod(b, &o, k)).transpose();
			let road = lod(ROADWAY)?;
			// No geometry LOD: the visual LOD, else the roadway LOD (a clutter cutter has an empty visual LOD and only a roadway).
			let geo = match lod(GEOMETRY)? {
				Some(m) => m,
				None => match (p3d::mesh(b, false), &road) {
					(Ok(m), _) if !m.positions.is_empty() => m,
					(_, Some(r)) if !r.positions.is_empty() => r.clone(),
					(m, _) => m?,
				},
			};
			let (solids, props) = (solids(&geo, &components(&geo)), geo.properties.clone());
			(geo, lod(MEMORY)?, road, lod(PATHS)?, -o.bounding_center[1], solids, props)
		}
		// shortcut: an MLOD gives no doors, no roadway, and no AI positions (its LODs are not centered here). Read them if mod buildings come as MLOD.
		Some(b"MLOD") => {
			let geometry = p3d::read_mlod(b)?.into_iter().find(|l| near(l.resolution, GEOMETRY));
			let solids = if geometry.is_some() {
				let g = p3d::geometry_mesh(b)?;
				solids(&g, &components(&g))
			} else {
				Vec::new()
			};
			(p3d::mesh(b, false)?, None, None, None, 0.0, solids, geometry.map(|l| l.properties).unwrap_or_default())
		}
		_ => return Err("not a P3D file".into()),
	};
	let center = |m: &p3d::Mesh, idx: &[u32]| {
		let p: Vec<&[f32; 3]> = idx.iter().filter_map(|&i| m.positions.get(i as usize)).collect();
		(!p.is_empty()).then(|| [0, 1, 2].map(|k| p.iter().map(|q| q[k]).sum::<f32>() / p.len() as f32))
	};
	let mut doors: Vec<(u32, [f32; 3])> = geo.selections.iter().filter_map(|(n, idx)| Some((door_number(n, false)?, center(&geo, idx)?))).collect();
	if doors.is_empty() {
		if let Some(m) = &mem {
			doors = m.selections.iter().filter_map(|(n, idx)| Some((door_number(n, true)?, center(m, idx)?))).collect();
		}
	}
	doors.sort_by_key(|d| d.0);
	doors.dedup_by_key(|d| d.0);
	let f = [geo.min[0], geo.min[2], geo.max[0], geo.max[2]];
	let outline = p3d::mesh(b, false).map(|m| hull(&m.positions)).unwrap_or_default();
	// The entrance: the first door on the ground floor with a way out (see way_out), else on the other floors (outside stairs). Without
	// one: the side of a door.
	// The side of a door: compare its offset from the footprint center with the half size (a porch puts the door some meters inside).
	// `reach` 1 is on the footprint edge, 0 is the center. Use door_1 when its reach is 0.5 or more, else the door with the largest reach.
	let (cx, cz, hx, hz) = ((f[0] + f[2]) / 2.0, (f[1] + f[3]) / 2.0, ((f[2] - f[0]) / 2.0).max(1e-3), ((f[3] - f[1]) / 2.0).max(1e-3));
	let side = |d: [f32; 3]| {
		let (u, v) = ((d[0] - cx) / hx, (d[2] - cz) / hz);
		if u.abs() > v.abs() {
			(u.abs(), if u > 0.0 { 90.0 } else { 270.0 })
		} else {
			(v.abs(), if v > 0.0 { 0.0 } else { 180.0 })
		}
	};
	let pick = doors.first().filter(|d| side(d.1).0 >= 0.5).or_else(|| doors.iter().max_by(|a, b| side(a.1).0.total_cmp(&side(b.1).0)));
	let (low, high): (Vec<&(u32, [f32; 3])>, Vec<_>) = doors.iter().partition(|d| GROUND_DOOR.contains(&(d.1[1] - ground)));
	let entrance = low.into_iter().chain(high).find_map(|d| Some((way_out(&geo, d.1)?, d.0)));
	let (front, front_from) = match (entrance, pick) {
		(Some((a, n)), _) => (a, format!("door_{n}")),
		(None, Some(d)) => (side(d.1).1, format!("door_{}", d.0)),
		(None, None) => (180.0, "default".into()),
	};
	let tris: Vec<[[f32; 3]; 3]> = road
		.map(|m| {
			let p = |i: &u32| m.positions.get(*i as usize).copied();
			m.groups.iter().flat_map(|g| g.indices.chunks_exact(3)).filter_map(|t| Some([p(&t[0])?, p(&t[1])?, p(&t[2])?])).collect()
		})
		.unwrap_or_default();
	let roadway = tris.iter().map(|t| t.map(|p| [p[0], p[2]])).collect();
	let roadway_h = tris.iter().map(|t| t.map(|p| p[1])).collect();
	let mut snaps: Vec<(u32, [f32; 3])> = mem
		.iter()
		.chain(std::iter::once(&geo))
		.flat_map(|m| m.selections.iter().filter_map(|(n, idx)| Some((snap_number(n)?, center(m, idx)?))))
		.collect();
	// Stable sort: for the same N, the memory LOD (first) stays first, and dedup keeps it.
	snaps.sort_by_key(|s| s.0);
	snaps.dedup_by_key(|s| s.0);
	let pos = paths.map_or(Vec::new(), |m| {
		let mut idx: Vec<u32> = m.selections.iter().filter(|(n, _)| is_pos(n)).flat_map(|(_, idx)| idx.iter().copied()).collect();
		idx.sort_unstable();
		idx.dedup();
		idx.iter().filter_map(|&i| m.positions.get(i as usize).copied()).collect()
	});
	Ok(ModelInfo {
		solids,
		map: props.iter().find(|(k, _)| k.eq_ignore_ascii_case("map")).map(|(_, v)| v.trim().to_ascii_lowercase()).unwrap_or_default(),
		footprint: f,
		ground,
		outline,
		doors: doors.into_iter().map(|d| [d.1[0], d.1[2]]).collect(),
		front,
		front_from,
		roadway,
		roadway_h,
		snaps: snaps.into_iter().map(|s| s.1).collect(),
		pos,
	})
}

#[cfg(test)]
mod tests {
	#[test]
	fn solids_of_the_components() {
		// Component01: a wedge (a box of 2 x 2 x 2 m cut along its diagonal). Component02: one face, not a volume.
		let m = crate::p3d::Mesh {
			positions: vec![
				[0.0, 0.0, 0.0],
				[2.0, 0.0, 0.0],
				[0.0, 2.0, 0.0],
				[0.0, 0.0, 2.0],
				[2.0, 0.0, 2.0],
				[0.0, 2.0, 2.0],
				[9.0, 0.0, 0.0],
				[9.0, 1.0, 0.0],
				[9.0, 0.0, 1.0],
			],
			groups: vec![crate::p3d::Group {
				indices: vec![0, 1, 2, 3, 5, 4, 0, 3, 4, 0, 4, 1, 0, 2, 5, 0, 5, 3, 1, 4, 5, 1, 5, 2, 6, 7, 8],
				..Default::default()
			}],
			selections: vec![("Component01".into(), (0..6).collect()), ("component02".into(), vec![6, 7, 8]), ("door_1".into(), vec![0, 1, 2])],
			..Default::default()
		};
		let s = super::solids(&m, &super::components(&m));
		assert_eq!(s.len(), 1);
		// The box and the slope.
		assert_eq!(s[0].len(), 7);
		let inside = |p: [f32; 3]| s[0].iter().all(|q| q[0] * p[0] + q[1] * p[1] + q[2] * p[2] <= q[3]);
		assert!(inside([0.5, 0.5, 1.0]));
		assert!(!inside([1.5, 1.5, 1.0]) && !inside([0.5, 0.5, 2.1]) && !inside([-0.1, 0.5, 1.0]));
	}
	#[test]
	fn pos_selections() {
		assert!(["pos1", "Pos12", "pos"].iter().all(|n| super::is_pos(n)));
		assert!(["in1", "position", "pos_door"].iter().all(|n| !super::is_pos(n)));
	}
	#[test]
	fn a_door_goes_out_past_no_wall_or_into_a_yard() {
		// Walls 3 m high as vertical faces, and a roof over part of the building. x right, z forward.
		let mesh = |walls: &[[f32; 4]], roof: [f32; 4]| {
			let mut m = crate::p3d::Mesh {
				min: [-5.0, 0.0, -5.0],
				max: [5.0, 3.0, 5.0],
				..Default::default()
			};
			let mut quad = |q: [[f32; 3]; 4]| {
				let n = m.positions.len() as u32;
				m.positions.extend(q);
				m.groups.push(crate::p3d::Group {
					indices: [0, 1, 2, 0, 2, 3].map(|i| n + i).to_vec(),
					..Default::default()
				});
			};
			for w in walls {
				quad([[w[0], 0.0, w[1]], [w[2], 0.0, w[3]], [w[2], 3.0, w[3]], [w[0], 3.0, w[1]]]);
			}
			quad([[roof[0], 3.0, roof[1]], [roof[2], 3.0, roof[1]], [roof[2], 3.0, roof[3]], [roof[0], 3.0, roof[3]]]);
			m
		};
		// The outer walls, with a door in the south wall near the west corner, and a wall in the middle from west to east.
		let walls = [
			[-5.0, -5.0, -5.0, 5.0],
			[5.0, -5.0, 5.0, 5.0],
			[-5.0, 5.0, 5.0, 5.0],
			[-5.0, -5.0, -4.6, -5.0],
			[-3.4, -5.0, 5.0, -5.0],
			[-5.0, 0.0, 5.0, 0.0],
		];
		let all = [-5.0, -5.0, 5.0, 5.0];
		assert_eq!(super::way_out(&mesh(&walls, all), [-4.0, 1.0, -5.0]), Some(180.0));
		// A door between two rooms, then the same door with a yard without a roof in the south.
		assert_eq!(super::way_out(&mesh(&walls, all), [2.0, 1.0, 0.0]), None);
		assert_eq!(super::way_out(&mesh(&walls, [-5.0, 0.0, 5.0, 5.0]), [2.0, 1.0, 0.0]), Some(180.0));
	}
	#[test]
	fn hull_keeps_the_outer_points() {
		// A square with a point in it and a point on one side: only the 4 corners stay.
		let p = [[0.0, 5.0, 0.0], [4.0, 0.0, 0.0], [4.0, 0.0, 3.0], [0.0, 0.0, 3.0], [2.0, 1.0, 1.0], [2.0, 0.0, 0.0]];
		assert_eq!(super::hull(&p), vec![[0.0, 0.0], [4.0, 0.0], [4.0, 3.0], [0.0, 3.0]]);
		assert!(super::hull(&[[0.0, 0.0, 0.0], [1.0, 0.0, 1.0], [2.0, 0.0, 2.0]]).is_empty());
	}
}
