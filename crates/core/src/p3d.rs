//! Reader for P3D models. MLOD is verified with Bro_MSWR_Doorway.p3d (4 LODs).
//! ODOL (binarized) comes from the glTF export (see gltf.rs and binarized.rs).
//! The output stays in Arma model space: x right, y up, z forward.

/// One LOD of an MLOD file.
#[derive(Debug, Clone)]
pub struct MlodLod {
	pub resolution: f32,
	pub points: Vec<[f32; 3]>,
	/// Flags of each point. The low 4 bits: 1 is "On surface" (Object Builder vertex properties).
	pub point_flags: Vec<u32>,
	pub normals: Vec<[f32; 3]>,
	pub faces: Vec<MlodFace>,
	/// Names of the named selections (tags without `#`), in file order.
	pub selections: Vec<String>,
	/// The points of each `ComponentN` selection (the convex parts of the geometry LOD): name and point indices.
	pub components: Vec<(String, Vec<u32>)>,
	/// Second UV set (tag `#UVSet#` with index 1): one value for each face corner, in face order. Empty when the LOD has no second set.
	pub uv1: Vec<[f32; 2]>,
	/// Named properties (tag `#Property#`): name and value, for example `autocenter` and `0`.
	pub properties: Vec<(String, String)>,
	/// True for each face of a proxy selection (`proxy:...`). The game does not draw these faces.
	pub proxy: Vec<bool>,
}

#[derive(Debug, Clone)]
pub struct MlodFace {
	/// 3 or 4 vertices: point index, normal index, u, v.
	pub verts: Vec<(u32, u32, f32, f32)>,
	pub texture: String,
	pub material: String,
}

/// Mesh for the viewer: one vertex list, and one triangle list for each texture and material.
#[derive(Debug, Clone, Default)]
pub struct Mesh {
	pub positions: Vec<[f32; 3]>,
	pub normals: Vec<[f32; 3]>,
	pub uvs: Vec<[f32; 2]>,
	/// Second UV set (for example the mask of a multimaterial). Empty when the model has no second set.
	pub uv1: Vec<[f32; 2]>,
	pub groups: Vec<Group>,
	pub min: [f32; 3],
	pub max: [f32; 3],
	/// Shift of the binarizer: original model origin = centered position + offset. The positions above are centered.
	/// The WRP uses the centered origin. TB object text uses the centered origin for x and y, and the original origin for the height.
	pub offset: [f32; 3],
	/// Clip flags of each vertex. `CLIP_LAND_ON` (Object Builder "On surface"): the game puts the vertex on the terrain (decals).
	/// An MLOD point flag "On surface" becomes `CLIP_LAND_ON`.
	pub clip: Vec<u32>,
	/// Points of the LandContact LOD (centered model space) when the geometry LOD has a `placement` other than `slope`
	/// (mostly `slopelandcontact`). Without `placement`, the game does not use the points (billboards).
	/// The game skews the model with the terrain under these points (fences on slopes). The height above the terrain stays. Else empty.
	pub land_contact: Vec<[f32; 3]>,
	/// The geometry LOD has `placement = slope`: the game skews the model with the slope of the terrain at its original origin.
	pub slope: bool,
	/// Named properties of the LOD (ODOL only).
	pub properties: Vec<(String, String)>,
	/// Proxies: other models that the game draws at a place in this model (for example the wire of a fence).
	pub proxies: Vec<Proxy>,
	/// Named selections: name and vertex indices. An MLOD gives only the `ComponentN` selections.
	pub selections: Vec<(String, Vec<u32>)>,
}

#[derive(Debug, Clone, Default)]
pub struct Proxy {
	/// Model path as in the file.
	pub model: String,
	/// Orientation (3 rows: aside, up, direction) and position, in centered model space.
	pub matrix: [f32; 12],
}

#[derive(Debug, Clone, Default)]
pub struct Group {
	/// Texture path, lower case, as in the model. Faces of a multimaterial have no texture.
	pub texture: String,
	/// RVMAT path, lower case, as in the model.
	pub material: String,
	pub indices: Vec<u32>,
}

struct Cur<'a> {
	b: &'a [u8],
	i: usize,
}

impl Cur<'_> {
	/// `n`, but at most the count of items of `size` bytes that the rest of the file can hold. Then a bad count in a file gives an
	/// error, not a memory request that stops the program.
	fn cap(&self, n: usize, size: usize) -> usize {
		n.min(self.b.len().saturating_sub(self.i) / size)
	}
	fn take(&mut self, n: usize) -> Result<&[u8], String> {
		let s = self.b.get(self.i..self.i + n).ok_or_else(|| format!("P3D: file ends at offset {} (need {n} bytes)", self.i))?;
		self.i += n;
		Ok(s)
	}
	fn u32(&mut self) -> Result<u32, String> {
		Ok(u32::from_le_bytes(self.take(4)?.try_into().unwrap()))
	}
	fn f32(&mut self) -> Result<f32, String> {
		Ok(f32::from_le_bytes(self.take(4)?.try_into().unwrap()))
	}
	fn vec3(&mut self) -> Result<[f32; 3], String> {
		Ok([self.f32()?, self.f32()?, self.f32()?])
	}
	fn asciiz(&mut self) -> Result<String, String> {
		let rest = &self.b[self.i.min(self.b.len())..];
		let n = rest.iter().position(|&c| c == 0).ok_or("P3D: string has no end")?;
		self.i += n + 1;
		Ok(String::from_utf8_lossy(&rest[..n]).into_owned())
	}
}

/// Read all LODs of an MLOD file (`MLOD`, version 257, `P3DM` LODs).
pub fn read_mlod(b: &[u8]) -> Result<Vec<MlodLod>, String> {
	let mut c = Cur { b, i: 0 };
	if c.take(4)? != b"MLOD" {
		return Err("P3D: the file does not start with MLOD".into());
	}
	let version = c.u32()?;
	if version != 257 {
		return Err(format!("MLOD version {version} is not supported"));
	}
	let n = c.u32()?;
	let mut lods = Vec::new();
	for _ in 0..n {
		if c.take(4)? != b"P3DM" {
			return Err(format!("MLOD: LOD {} does not start with P3DM", lods.len()));
		}
		let (_major, _minor) = (c.u32()?, c.u32()?);
		let (np, nn, nf, _flags) = (c.u32()? as usize, c.u32()? as usize, c.u32()? as usize, c.u32()?);
		let mut points = Vec::with_capacity(c.cap(np, 16));
		let mut point_flags = Vec::with_capacity(c.cap(np, 16));
		for _ in 0..np {
			points.push(c.vec3()?);
			point_flags.push(c.u32()?);
		}
		let mut normals = Vec::with_capacity(c.cap(nn, 12));
		for _ in 0..nn {
			normals.push(c.vec3()?);
		}
		// A face has at least 74 bytes: the vertex count, 4 vertices, the flags, and two strings.
		let mut faces = Vec::with_capacity(c.cap(nf, 72));
		for _ in 0..nf {
			let count = c.u32()? as usize;
			if !(3..=4).contains(&count) {
				return Err(format!("MLOD: face with {count} vertices"));
			}
			let mut verts = Vec::with_capacity(count);
			for k in 0..4 {
				let v = (c.u32()?, c.u32()?, c.f32()?, c.f32()?);
				if k < count {
					if v.0 as usize >= np || (nn > 0 && v.1 as usize >= nn) {
						return Err("MLOD: face index outside the point or normal list".into());
					}
					verts.push(v);
				}
			}
			c.u32()?;
			faces.push(MlodFace {
				verts,
				texture: c.asciiz()?,
				material: c.asciiz()?,
			});
		}
		if c.take(4)? != b"TAGG" {
			return Err("MLOD: TAGG is missing".into());
		}
		let mut selections = Vec::new();
		let mut components = Vec::new();
		let mut uv1 = Vec::new();
		let mut properties = Vec::new();
		let corners: usize = faces.iter().map(|f| f.verts.len()).sum();
		let mut proxy = vec![false; nf];
		loop {
			c.take(1)?;
			let name = c.asciiz()?;
			let size = c.u32()? as usize;
			let data = c.take(size)?;
			if name == "#EndOfFile#" {
				break;
			}
			// UV set: uint32 index, then u and v (float) for each face corner. Verified with IndustrialShed_01_F (sets 0 and 1).
			if name == "#UVSet#" && size == 4 + corners * 8 && data[0..4] == 1u32.to_le_bytes() {
				let f = |o: usize| f32::from_le_bytes(data[o..o + 4].try_into().unwrap());
				uv1 = (0..corners).map(|k| [f(4 + k * 8), f(8 + k * 8)]).collect();
			}
			// Named selection: one byte (the weight) for each point, then one byte for each face.
			if name.to_ascii_lowercase().starts_with("component") && size == np + nf {
				components.push((name.clone(), (0..np as u32).filter(|&i| data[i as usize] != 0).collect()));
			}
			// Property: 64 bytes name and 64 bytes value, each ends with a zero byte.
			if name == "#Property#" && size == 128 {
				let text = |d: &[u8]| String::from_utf8_lossy(d.split(|&c| c == 0).next().unwrap_or_default()).into_owned();
				properties.push((text(&data[..64]), text(&data[64..])));
			}
			// Selection: one weight byte for each point, then one for each face.
			if name.to_ascii_lowercase().starts_with("proxy:") && size == np + nf {
				for (k, p) in proxy.iter_mut().enumerate() {
					*p |= data[np + k] != 0;
				}
			}
			if !name.starts_with('#') {
				selections.push(name);
			}
		}
		lods.push(MlodLod {
			resolution: c.f32()?,
			points,
			point_flags,
			normals,
			faces,
			selections,
			components,
			uv1,
			properties,
			proxy,
		});
	}
	Ok(lods)
}

/// Clip flag of a vertex on the terrain surface (ODOL `ClipLandOn`). Verified: all 9 vertices of HelipadSquare_F have 0x13F, a fence has 0x3F.
pub const CLIP_LAND_ON: u32 = 0x100;

fn near(r: f32, want: f32) -> bool {
	(r - want).abs() < want * 1e-3
}

/// The `map` named property of the geometry LOD, lower case: the map icon type of the model, for example `tree`, `small tree`, `bush`,
/// `rock`, or `hide`. None when the model has no geometry LOD or no `map` property.
pub fn map_type(b: &[u8]) -> Option<String> {
	let geometry = |r: f32| (r - 1e13).abs() <= 1e10;
	let props = match b.get(0..4)? {
		b"ODOL" | b"glTF" => {
			let o = read_odol(b).ok()?;
			let k = o.resolutions.iter().position(|&r| geometry(r))?;
			odol_lod(b, &o, k).ok()?.properties
		}
		b"MLOD" => read_mlod(b).ok()?.into_iter().find(|l| geometry(l.resolution))?.properties,
		_ => return None,
	};
	props.into_iter().find(|(k, _)| k.eq_ignore_ascii_case("map")).map(|(_, v)| v.trim().to_ascii_lowercase())
}

/// The value of the named property `placement` in lower case (`slope`, `slopelandcontact`, `landcontact`). Empty without the property.
fn placement<'a>(mut props: impl Iterator<Item = &'a (String, String)>) -> String {
	props.find(|(k, _)| k.eq_ignore_ascii_case("placement")).map(|(_, v)| v.trim().to_ascii_lowercase()).unwrap_or_default()
}

/// Read a P3D file and make the mesh of its most detailed visual LOD, or with `low` its least detailed visual LOD.
pub fn mesh(b: &[u8], low: bool) -> Result<Mesh, String> {
	match b.get(0..4) {
		Some(b"MLOD") => {
			let lods = read_mlod(b)?;
			let i = visual_lod(&lods.iter().map(|l| l.resolution).collect::<Vec<_>>(), low).ok_or("P3D: no visual LOD")?;
			let mut m = lods[i].mesh();
			let off = mlod_offset(&lods);
			for p in m.positions.iter_mut() {
				for k in 0..3 {
					p[k] -= off[k];
				}
			}
			let place = placement(lods.iter().filter(|l| near(l.resolution, 1e13)).flat_map(|l| &l.properties));
			m.slope = place == "slope";
			if !place.is_empty() && !m.slope {
				if let Some(l) = lods.iter().find(|l| near(l.resolution, 2e15)) {
					m.land_contact = l.points.iter().map(|p| [p[0] - off[0], p[1] - off[1], p[2] - off[2]]).collect();
				}
			}
			m.bounds();
			m.offset = off;
			Ok(m)
		}
		Some(b"ODOL" | b"glTF") => {
			let o = read_odol(b)?;
			let i = visual_lod(&o.resolutions, low).ok_or("P3D: no visual LOD")?;
			let mut m = odol_lod(b, &o, i)?;
			m.offset = o.bounding_center;
			let lod = |r: f32| o.resolutions.iter().position(|&x| near(x, r)).and_then(|k| odol_lod(b, &o, k).ok());
			let place = lod(1e13).map(|g| placement(g.properties.iter())).unwrap_or_default();
			m.slope = place == "slope";
			if !place.is_empty() && !m.slope {
				m.land_contact = lod(2e15).map(|l| l.positions).unwrap_or_default();
			}
			Ok(m)
		}
		_ => Err("not a P3D file".into()),
	}
}

/// The shift of the binarizer for an MLOD: the center of the bounding box of all LODs (zero with `autocenter = 0`).
/// The WRP and the game use the shifted origin. Verified with 6 vanilla ODOL models and the doorway.
fn mlod_offset(lods: &[MlodLod]) -> [f32; 3] {
	if lods.iter().flat_map(|l| &l.properties).any(|(k, v)| k.eq_ignore_ascii_case("autocenter") && v.trim() == "0") {
		return [0.0; 3];
	}
	let (mut lo, mut hi) = ([f32::MAX; 3], [f32::MIN; 3]);
	for p in lods.iter().flat_map(|l| &l.points) {
		for k in 0..3 {
			lo[k] = lo[k].min(p[k]);
			hi[k] = hi[k].max(p[k]);
		}
	}
	[(lo[0] + hi[0]) / 2.0, (lo[1] + hi[1]) / 2.0, (lo[2] + hi[2]) / 2.0]
}

/// Read a P3D file and make the mesh of its geometry LOD (the footprint of the imprint). A model without a geometry LOD gives
/// its most detailed visual LOD.
pub fn geometry_mesh(b: &[u8]) -> Result<Mesh, String> {
	match b.get(0..4) {
		Some(b"MLOD") => {
			let lods = read_mlod(b)?;
			let Some(l) = lods.iter().find(|l| near(l.resolution, 1e13)) else { return mesh(b, false) };
			let mut m = l.mesh();
			let off = mlod_offset(&lods);
			for p in m.positions.iter_mut() {
				for k in 0..3 {
					p[k] -= off[k];
				}
			}
			m.bounds();
			m.offset = off;
			Ok(m)
		}
		Some(b"ODOL" | b"glTF") => {
			let o = read_odol(b)?;
			let Some(k) = o.resolutions.iter().position(|&x| near(x, 1e13)) else { return mesh(b, false) };
			let mut m = odol_lod(b, &o, k)?;
			m.offset = o.bounding_center;
			Ok(m)
		}
		_ => Err("not a P3D file".into()),
	}
}

/// Index of the most detailed visual LOD (the smallest resolution below 1000). With `low`: the least detailed visual LOD.
pub fn visual_lod(resolutions: &[f32], low: bool) -> Option<usize> {
	let visual = resolutions.iter().enumerate().filter(|(_, &r)| r < 1000.0);
	let lod = if low { visual.max_by(|a, b| a.1.total_cmp(b.1)) } else { visual.min_by(|a, b| a.1.total_cmp(b.1)) };
	lod.map(|(i, _)| i)
}

impl MlodLod {
	/// Make a mesh. Each different (point, normal, uv) becomes one vertex. A quad becomes two triangles.
	pub fn mesh(&self) -> Mesh {
		let mut m = Mesh::default();
		let mut seen = std::collections::HashMap::new();
		// The point of each vertex.
		let mut from = Vec::new();
		let mut corner = 0;
		for (fi, f) in self.faces.iter().enumerate() {
			if self.proxy.get(fi) == Some(&true) {
				corner += f.verts.len();
				continue;
			}
			let gi = m.group(&f.texture, &f.material);
			let ids: Vec<u32> = f
				.verts
				.iter()
				.map(|&(p, n, u, v)| {
					let w = self.uv1.get(corner).copied();
					corner += 1;
					let key = (p, n, u.to_bits(), v.to_bits(), w.map(|w| (w[0].to_bits(), w[1].to_bits())));
					*seen.entry(key).or_insert_with(|| {
						m.positions.push(self.points[p as usize]);
						from.push(p);
						// The same meaning as the ODOL clip flags: 0x100 is "On surface".
						m.clip.push(if self.point_flags.get(p as usize).is_some_and(|f| f & 0xF == 1) { CLIP_LAND_ON } else { 0 });
						m.normals.push(self.normals.get(n as usize).copied().unwrap_or([0.0, 1.0, 0.0]));
						m.uvs.push([u, v]);
						if let Some(w) = w {
							m.uv1.push(w);
						}
						m.positions.len() as u32 - 1
					})
				})
				.collect();
			let tris: &[usize] = if ids.len() == 4 { &[0, 1, 2, 0, 2, 3] } else { &[0, 1, 2] };
			m.groups[gi].indices.extend(tris.iter().map(|&k| ids[k]));
		}
		for (name, points) in &self.components {
			let has: std::collections::HashSet<u32> = points.iter().copied().collect();
			m.selections.push((name.clone(), (0..from.len() as u32).filter(|&v| has.contains(&from[v as usize])).collect()));
		}
		m.bounds();
		m
	}
}

/// Put the proxy models into a mesh, `depth` levels deep. `load` gives the bytes of a proxy model by its path, or None.
/// shortcut: only ODOL proxies are read (MLOD proxies are faces of a selection). Read them when an MLOD model needs them.
pub fn add_proxies(m: &mut Mesh, low: bool, depth: u32, load: &dyn Fn(&str) -> Option<Vec<u8>>) {
	if depth == 0 {
		return;
	}
	for p in std::mem::take(&mut m.proxies) {
		// Flags (flag_f of mast_f) are cloth that the game animates. Their mesh does not show correctly here, so the pole stays without it.
		if p.model.rsplit(['\\', '/']).next().is_some_and(|n| n.to_ascii_lowercase().starts_with("flag")) {
			continue;
		}
		let Some(b) = load(&p.model) else { continue };
		let Ok(mut c) = mesh(&b, low) else { continue };
		add_proxies(&mut c, low, depth - 1, load);
		m.add_proxy(&c, &p.matrix);
	}
}

impl Mesh {
	/// Add a proxy model. The original origin of the proxy model goes to the proxy position (verified with New_WiredFence_10m_F:
	/// its proxy position is minus its own binarizer shift, and the wire is on the posts).
	pub fn add_proxy(&mut self, c: &Mesh, m: &[f32; 12]) {
		let base = self.positions.len() as u32;
		let tf = |p: [f32; 3], w: f32| [0, 1, 2].map(|k| m[k] * p[0] + m[3 + k] * p[1] + m[6 + k] * p[2] + w * m[9 + k]);
		self.positions.extend(c.positions.iter().map(|p| tf([p[0] + c.offset[0], p[1] + c.offset[1], p[2] + c.offset[2]], 1.0)));
		self.normals.extend(c.normals.iter().map(|n| {
			let v = tf(*n, 0.0);
			let l = (v[0] * v[0] + v[1] * v[1] + v[2] * v[2]).sqrt().max(1e-9);
			v.map(|x| x / l)
		}));
		self.uvs.extend(&c.uvs);
		// Optional per-vertex lists: fill the missing part with zeros, so that all lists keep the vertex count.
		let n = self.positions.len();
		if !self.uv1.is_empty() || !c.uv1.is_empty() {
			self.uv1.resize(base as usize, [0.0; 2]);
			self.uv1.extend(&c.uv1);
			self.uv1.resize(n, [0.0; 2]);
		}
		if !self.clip.is_empty() || !c.clip.is_empty() {
			self.clip.resize(base as usize, 0);
			self.clip.extend(&c.clip);
			self.clip.resize(n, 0);
		}
		for g in &c.groups {
			let gi = self.group(&g.texture, &g.material);
			self.groups[gi].indices.extend(g.indices.iter().map(|i| i + base));
		}
		self.bounds();
	}

	/// Index of the group for this texture and material. A new group is added when necessary. A TGA or PNG texture becomes its PAA (see
	/// paa::game_texture).
	pub fn group(&mut self, texture: &str, material: &str) -> usize {
		let (t, mat) = (crate::paa::game_texture(&texture.to_ascii_lowercase()), material.to_ascii_lowercase());
		if let Some(i) = self.groups.iter().position(|g| g.texture == t && g.material == mat) {
			return i;
		}
		self.groups.push(Group {
			texture: t,
			material: mat,
			indices: Vec::new(),
		});
		self.groups.len() - 1
	}
	/// Set `min` and `max` from the positions.
	pub fn bounds(&mut self) {
		let (mut lo, mut hi) = ([f32::MAX; 3], [f32::MIN; 3]);
		for p in &self.positions {
			for k in 0..3 {
				lo[k] = lo[k].min(p[k]);
				hi[k] = hi[k].max(p[k]);
			}
		}
		(self.min, self.max) = (lo, hi);
	}
}

/// Header of an ODOL file and the byte range of each LOD (see binarized.rs).
#[derive(Debug, Clone)]
pub struct Odol {
	pub version: u32,
	pub resolutions: Vec<f32>,
	/// Start and end offset of each LOD, in the order of `resolutions`.
	pub ranges: Vec<(usize, usize)>,
	/// Shift of the binarizer (model info `boundingCenter`).
	pub bounding_center: [f32; 3],
}

/// Read the ODOL header and find the byte range of each LOD. Gives an error for a binarized file that the tool cannot read (see binarized.rs).
/// A GLB file of the glTF export (gltf.rs) reads as an ODOL file.
pub fn read_odol(b: &[u8]) -> Result<Odol, String> {
	if b.starts_with(b"glTF") {
		return crate::gltf::read(b);
	}
	crate::binarized::read_odol(b)
}

/// Read one ODOL LOD and make a mesh. Gives an error for a binarized file that the tool cannot read (see binarized.rs).
pub fn odol_lod(b: &[u8], o: &Odol, lod: usize) -> Result<Mesh, String> {
	if b.starts_with(b"glTF") {
		return crate::gltf::lod(b, o, lod);
	}
	crate::binarized::odol_lod(b, o, lod)
}
