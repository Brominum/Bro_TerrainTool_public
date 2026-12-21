//! Data of a building model for the building tool: the footprint of the geometry LOD, the doors, the front, and the roadway LOD.
//! The doors are the `door_N` selections of the geometry LOD (the center of the door box), or the `door_N_trigger` points of the
//! memory LOD. The front is the side of the footprint toward an outer door (door_1 first). Without a door, the front is the
//! default (negative z). Model space: centered, x right, y up, z forward. Front angles are degrees clockwise from +z.
use crate::p3d;

/// LOD resolutions of the special LODs.
const GEOMETRY: f32 = 1e13;
const MEMORY: f32 = 1e15;
const ROADWAY: f32 = 3e15;

#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelInfo {
	/// Footprint of the geometry LOD (or the visual LOD): min x, min z, max x, max z.
	pub footprint: [f32; 4],
	/// The convex hull (x, z) of the visual LOD, counterclockwise, for the overlap test of buildings. Empty when there is no visual LOD.
	pub outline: Vec<[f32; 2]>,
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
}

/// The number N of a selection named `snap_N`, any case.
fn snap_number(name: &str) -> Option<u32> {
	name.to_ascii_lowercase().strip_prefix("snap_")?.parse().ok()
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

/// Read the footprint, the doors, and the roadway of a model, and find its front.
pub fn model_info(b: &[u8]) -> Result<ModelInfo, String> {
	let near = |a: f32, r: f32| (a - r).abs() <= r * 1e-3;
	let (geo, mem, road) = match b.get(0..4) {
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
			(geo, lod(MEMORY)?, road)
		}
		// shortcut: an MLOD gives no doors and no roadway (its LODs are not centered here). Read them if mod buildings come as MLOD.
		Some(b"MLOD") => (p3d::mesh(b, false)?, None, None),
		_ => return Err("not a P3D file".into()),
	};
	let center = |m: &p3d::Mesh, idx: &[u32]| {
		let p: Vec<&[f32; 3]> = idx.iter().filter_map(|&i| m.positions.get(i as usize)).collect();
		(!p.is_empty()).then(|| [p.iter().map(|q| q[0]).sum::<f32>() / p.len() as f32, p.iter().map(|q| q[2]).sum::<f32>() / p.len() as f32])
	};
	let mut doors: Vec<(u32, [f32; 2])> = geo.selections.iter().filter_map(|(n, idx)| Some((door_number(n, false)?, center(&geo, idx)?))).collect();
	if doors.is_empty() {
		if let Some(m) = &mem {
			doors = m.selections.iter().filter_map(|(n, idx)| Some((door_number(n, true)?, center(m, idx)?))).collect();
		}
	}
	doors.sort_by_key(|d| d.0);
	doors.dedup_by_key(|d| d.0);
	let f = [geo.min[0], geo.min[2], geo.max[0], geo.max[2]];
	let outline = p3d::mesh(b, false).map(|m| hull(&m.positions)).unwrap_or_default();
	// The side of a door: compare its offset from the footprint center with the half size (a porch puts the door some meters inside).
	// `reach` 1 is on the footprint edge, 0 is the center. Use door_1 when its reach is 0.5 or more, else the door with the largest reach.
	let (cx, cz, hx, hz) = ((f[0] + f[2]) / 2.0, (f[1] + f[3]) / 2.0, ((f[2] - f[0]) / 2.0).max(1e-3), ((f[3] - f[1]) / 2.0).max(1e-3));
	let side = |d: [f32; 2]| {
		let (u, v) = ((d[0] - cx) / hx, (d[1] - cz) / hz);
		if u.abs() > v.abs() {
			(u.abs(), if u > 0.0 { 90.0 } else { 270.0 })
		} else {
			(v.abs(), if v > 0.0 { 0.0 } else { 180.0 })
		}
	};
	let pick = doors.first().filter(|d| side(d.1).0 >= 0.5).or_else(|| doors.iter().max_by(|a, b| side(a.1).0.total_cmp(&side(b.1).0)));
	let (front, front_from) = match pick {
		Some(d) => (side(d.1).1, format!("door_{}", d.0)),
		None => (180.0, "default".into()),
	};
	let tris: Vec<[[f32; 3]; 3]> = road
		.map(|m| {
			let p = |i: &u32| m.positions.get(*i as usize).copied();
			m.groups.iter().flat_map(|g| g.indices.chunks_exact(3)).filter_map(|t| Some([p(&t[0])?, p(&t[1])?, p(&t[2])?])).collect()
		})
		.unwrap_or_default();
	let roadway = tris.iter().map(|t| t.map(|p| [p[0], p[2]])).collect();
	let roadway_h = tris.iter().map(|t| t.map(|p| p[1])).collect();
	let center3 = |m: &p3d::Mesh, idx: &[u32]| {
		let p: Vec<&[f32; 3]> = idx.iter().filter_map(|&i| m.positions.get(i as usize)).collect();
		(!p.is_empty()).then(|| [0, 1, 2].map(|k| p.iter().map(|q| q[k]).sum::<f32>() / p.len() as f32))
	};
	let mut snaps: Vec<(u32, [f32; 3])> = mem
		.iter()
		.chain(std::iter::once(&geo))
		.flat_map(|m| m.selections.iter().filter_map(|(n, idx)| Some((snap_number(n)?, center3(m, idx)?))))
		.collect();
	// Stable sort: for the same N, the memory LOD (first) stays first, and dedup keeps it.
	snaps.sort_by_key(|s| s.0);
	snaps.dedup_by_key(|s| s.0);
	Ok(ModelInfo {
		footprint: f,
		outline,
		doors: doors.into_iter().map(|d| d.1).collect(),
		front,
		front_from,
		roadway,
		roadway_h,
		snaps: snaps.into_iter().map(|s| s.1).collect(),
	})
}

#[cfg(test)]
mod tests {
	#[test]
	fn hull_keeps_the_outer_points() {
		// A square with a point in it and a point on one side: only the 4 corners stay.
		let p = [[0.0, 5.0, 0.0], [4.0, 0.0, 0.0], [4.0, 0.0, 3.0], [0.0, 0.0, 3.0], [2.0, 1.0, 1.0], [2.0, 0.0, 0.0]];
		assert_eq!(super::hull(&p), vec![[0.0, 0.0], [4.0, 0.0], [4.0, 3.0], [0.0, 3.0]]);
		assert!(super::hull(&[[0.0, 0.0, 0.0], [1.0, 0.0, 1.0], [2.0, 0.0, 2.0]]).is_empty());
	}
}
