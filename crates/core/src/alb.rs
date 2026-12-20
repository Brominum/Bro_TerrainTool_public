//! Reader for the ALB1 format of Terrain Builder (`.tv4p` project, `.tv4l` layer, `.tv4s` shapes).
//! Verified with the bro_msi project.
//! Layout: `ALB1`, 12 bytes, a table of field names, a table of class names, then the root object (uint16 class, uint32 ID, fields).
//! Table: uint16, byte, uint32 count, then for each name: uint16 ID, uint16 length, characters.
//! Field: uint16 name ID, byte type, value.

#[derive(Debug, Clone, PartialEq)]
pub enum Node {
	Int(i64),
	Float(f64),
	Bool(bool),
	Char(u8),
	Str(String),
	Doubles(Vec<f64>),
	Null,
	/// Reference to an object: class name and object ID.
	Ref(String, u32),
	/// Object or key-value pair: class name (`pair` for a pair), object ID, fields.
	Obj(String, u32, Vec<(String, Node)>),
	/// List: count and items.
	List(u32, Vec<(String, Node)>),
	/// A block that this reader cannot decode, for example the object tree of a layer.
	Raw(Vec<u8>),
}

impl Node {
	/// The first field with this name, in an object or a list.
	pub fn get(&self, name: &str) -> Option<&Node> {
		self.fields().iter().find(|(n, _)| n == name).map(|(_, v)| v)
	}
	pub fn fields(&self) -> &[(String, Node)] {
		match self {
			Node::Obj(_, _, f) | Node::List(_, f) => f,
			_ => &[],
		}
	}
	pub fn str(&self) -> Option<&str> {
		if let Node::Str(s) = self {
			Some(s)
		} else {
			None
		}
	}
	pub fn num(&self) -> Option<f64> {
		match self {
			Node::Int(v) => Some(*v as f64),
			Node::Float(v) => Some(*v),
			_ => None,
		}
	}
}

struct R<'a> {
	b: &'a [u8],
	names: std::collections::HashMap<u16, String>,
	classes: std::collections::HashMap<u16, String>,
}

impl R<'_> {
	fn take(&self, o: usize, n: usize) -> Result<&[u8], String> {
		self.b.get(o..o + n).ok_or_else(|| format!("ALB1: file ends at offset {o}"))
	}
	fn u16(&self, o: usize) -> Result<u16, String> {
		Ok(u16::from_le_bytes(self.take(o, 2)?.try_into().unwrap()))
	}
	fn u32(&self, o: usize) -> Result<u32, String> {
		Ok(u32::from_le_bytes(self.take(o, 4)?.try_into().unwrap()))
	}
	fn class(&self, id: u16) -> String {
		self.classes.get(&id).cloned().unwrap_or_else(|| id.to_string())
	}
	fn fields(&self, mut o: usize, end: usize) -> Result<Vec<(String, Node)>, String> {
		let mut out = Vec::new();
		while o < end {
			let (name, (v, next)) = self.field(o)?;
			out.push((name, v));
			o = next;
		}
		if o != end {
			return Err(format!("ALB1: fields end at offset {o}, not {end}"));
		}
		Ok(out)
	}
	fn field(&self, o: usize) -> Result<(String, (Node, usize)), String> {
		let id = self.u16(o)?;
		let name = self.names.get(&id).cloned().unwrap_or_else(|| id.to_string());
		Ok((name, self.value(o + 3, self.take(o + 2, 1)?[0])?))
	}
	fn value(&self, o: usize, t: u8) -> Result<(Node, usize), String> {
		Ok(match t {
			0x01 => (Node::Char(self.take(o, 1)?[0]), o + 1),
			0x05 => (Node::Int(self.u32(o)? as i32 as i64), o + 4),
			// 0x08: a color (ARGB), verified in the shape layers (.tv4s) of a TB project.
			0x06 | 0x07 | 0x08 => (Node::Int(self.u32(o)? as i64), o + 4),
			0x09 => (Node::Bool(self.take(o, 1)?[0] != 0), o + 1),
			0x0a => (Node::Float(f32::from_le_bytes(self.take(o, 4)?.try_into().unwrap()) as f64), o + 4),
			0x14 => (Node::Float(f64::from_le_bytes(self.take(o, 8)?.try_into().unwrap())), o + 8),
			0x0b => {
				let n = self.u16(o)? as usize;
				(Node::Str(String::from_utf8_lossy(self.take(o + 2, n)?).into_owned()), o + 2 + n)
			}
			0x13 => (Node::Null, o),
			// Doubles: byte count, then the values.
			0x15 => {
				let n = self.take(o, 1)?[0] as usize;
				let d = self.take(o + 1, 8 * n)?;
				(Node::Doubles(d.chunks_exact(8).map(|c| f64::from_le_bytes(c.try_into().unwrap())).collect()), o + 1 + 8 * n)
			}
			0x0e => (Node::Ref(self.class(self.u16(o)?), self.u32(o + 2)?), o + 6),
			// Pair: two fields without a size.
			0x0f => {
				let (k, (kv, o2)) = self.field(o)?;
				let (v, (vv, o3)) = self.field(o2)?;
				(Node::Obj("pair".into(), 0, vec![(k, kv), (v, vv)]), o3)
			}
			// Object: uint32 size (from after the size), uint16 class, uint32 ID, fields.
			0x0d => {
				let end = o + 4 + self.u32(o)? as usize;
				(Node::Obj(self.class(self.u16(o + 4)?), self.u32(o + 6)?, self.fields(o + 10, end)?), end)
			}
			// List: uint32 size (from after the size), uint32 count, fields. Some lists hold other data: keep them as raw bytes.
			0x0c => {
				let end = o + 4 + self.u32(o)? as usize;
				match self.fields(o + 8, end) {
					Ok(f) => (Node::List(self.u32(o + 4)?, f), end),
					Err(_) => (Node::Raw(self.take(o + 4, end - o - 4)?.to_vec()), end),
				}
			}
			t => return Err(format!("ALB1: value type 0x{t:02X} at offset {o} is not known")),
		})
	}
}

/// Read an ALB1 file. Returns the root object.
pub fn read(b: &[u8]) -> Result<Node, String> {
	if !b.starts_with(b"ALB1") {
		return Err("the file does not start with ALB1".into());
	}
	let mut r = R {
		b,
		names: Default::default(),
		classes: Default::default(),
	};
	let mut o = 16;
	for k in 0..2 {
		let n = r.u32(o + 3)? as usize;
		o += 7;
		let mut map = std::collections::HashMap::new();
		for _ in 0..n {
			let (id, len) = (r.u16(o)?, r.u16(o + 2)? as usize);
			map.insert(id, String::from_utf8_lossy(r.take(o + 4, len)?).into_owned());
			o += 4 + len;
		}
		if k == 0 {
			r.names = map;
		} else {
			r.classes = map;
		}
	}
	Ok(Node::Obj(r.class(r.u16(o)?), r.u32(o + 2)?, r.fields(o + 6, b.len())?))
}

/// The parts of a Terrain Builder project that the tool uses.
#[derive(Debug, Clone, Default, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Tv4p {
	pub name: String,
	/// Name of the map frame (often the world class of the map, for example `bro_msi`).
	pub frame_name: String,
	/// Map frame: x min, y min, x max, y max (TB coordinates, with the TB offset).
	pub map_frame: Vec<f64>,
	/// Folder for the WRP export, for example `p:\bromine\bro_msi`.
	pub wrp_folder: String,
	/// layers.cfg as a game path.
	pub layers_cfg: String,
	/// Texture layer size in meters.
	pub texture_layer: f64,
	/// Satellite tile size and overlap in pixels, and meters for each pixel.
	pub tile_px: i64,
	pub overlap_px: i64,
	pub meters_per_px: f64,
	/// Imported files: heightmap (ASC), satellite image, and mask image. Empty when the project has none.
	pub heightmap: String,
	pub satellite: String,
	pub mask: String,
	/// Template libraries (`.tml`), relative to the project folder.
	pub libs: Vec<String>,
	/// The center shift of each model (`objManager.mobjectsDelta`, x and z in model space), by its lowercase game path (see
	/// `model_key`). The layers keep the position of the model origin. The object text and the WRP export add this shift (see
	/// `center_shift`).
	#[serde(skip)]
	pub deltas: std::collections::HashMap<String, [f64; 2]>,
}

/// The key of a model path in `Tv4p::deltas`: lowercase, `\`, no leading `\`.
pub fn model_key(path: &str) -> String {
	path.replace('/', "\\").trim_start_matches('\\').to_ascii_lowercase()
}

/// The shift (east, north) from the position that a TB layer keeps (the model origin) to the position of the object text and
/// the WRP (the centered origin): the center shift `delta` of the model, turned by the yaw (degrees) and scaled.
/// Verified with the walls of a TB project (Wall_L_2m5_EP1 and others, against the TB object text, to 0.001 mm).
/// shortcut: the pitch and the roll are not used, and the scale is not verified (the walls have scale 1). Check a tilted, scaled
/// object against the TB object text when one is available.
pub fn center_shift(delta: [f64; 2], yaw: f64, scale: f64) -> [f64; 2] {
	let (s, c) = yaw.to_radians().sin_cos();
	[scale * (delta[0] * c + delta[1] * s), scale * (delta[1] * c - delta[0] * s)]
}

/// Read the project settings and the imported files of a `.tv4p` file.
pub fn tv4p(b: &[u8]) -> Result<Tv4p, String> {
	let root = read(b)?;
	let mut p = Tv4p {
		name: root.get("mname").and_then(Node::str).unwrap_or("").into(),
		libs: root.get("libs").map(Node::fields).unwrap_or_default().iter().filter_map(|(_, v)| v.str().map(String::from)).collect(),
		..Default::default()
	};
	let frame = root.get("objManager").and_then(|m| m.get("mapFrame")).and_then(|m| m.get("mframe")).and_then(|l| l.get("item"));
	if let Some(f) = frame {
		p.frame_name = f.get("name").and_then(Node::str).unwrap_or("").into();
		if let Some(Node::Doubles(d)) = f.get("mpos") {
			p.map_frame = d.clone();
		}
		if let Some(c) = f.get("config") {
			let s = |k: &str| c.get(k).and_then(Node::str).unwrap_or("").to_string();
			let n = |k: &str| c.get(k).and_then(Node::num).unwrap_or(0.0);
			p.wrp_folder = s("wrpdirexport");
			p.layers_cfg = s("wrpfilecfg");
			p.texture_layer = n("gridX");
			p.tile_px = n("texcell") as i64;
			p.overlap_px = n("texoverlap") as i64;
			p.meters_per_px = n("imageryResolution");
		}
	}
	for (_, pair) in root.get("objManager").and_then(|m| m.get("mobjectsDelta")).map(Node::fields).unwrap_or_default() {
		let (Some(path), Some(d)) = (pair.get("key").and_then(Node::str), pair.get("data")) else { continue };
		let v = |k: &str| d.get(k).and_then(Node::num).unwrap_or(0.0);
		p.deltas.insert(model_key(path), [v("x"), v("z")]);
	}
	// Imported files: type 0 = heightmap, 1 = satellite, 2 = mask. The heightfield cache of TB has type 0 and no file name.
	let contents = root.get("world").and_then(|w| w.get("mcontents")).and_then(|m| m.get("mcontents"));
	for (_, pair) in contents.map(Node::fields).unwrap_or_default() {
		let Some(item) = pair.get("data") else { continue };
		let file = item.get("filename").and_then(Node::str).unwrap_or("");
		let slot = match item.get("type").and_then(Node::num) {
			Some(t) if t == 0.0 && file.to_ascii_lowercase().ends_with(".asc") => &mut p.heightmap,
			Some(1.0) => &mut p.satellite,
			Some(2.0) => &mut p.mask,
			_ => continue,
		};
		*slot = file.to_string();
	}
	Ok(p)
}

/// One object of a TB object layer. x and y have the TB offset. The angles are in degrees, z is the height above the terrain.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct TbObject {
	/// The `Hash` of the template in the template library (see `tml`).
	pub hash: i32,
	pub x: f64,
	pub y: f64,
	pub yaw: f32,
	pub pitch: f32,
	pub roll: f32,
	pub scale: f32,
	pub z: f32,
}

/// An object layer of TB (`.tv4l`).
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Tv4l {
	pub name: String,
	pub visible: bool,
	pub locked: bool,
	pub objects: Vec<TbObject>,
}

/// Read an object layer of TB (`.tv4l`). The objects are in the field `tree` (see `tree`).
pub fn tv4l(b: &[u8]) -> Result<Tv4l, String> {
	let root = read(b)?;
	let objects = match root.get("tree") {
		// The raw list has its uint32 count first (see `R::value`).
		Some(Node::Raw(r)) if r.len() >= 4 => tree(&r[4..])?,
		_ => Vec::new(),
	};
	Ok(Tv4l {
		name: root.get("mname").and_then(Node::str).unwrap_or("").into(),
		visible: !matches!(root.get("mbVisible"), Some(Node::Bool(false))),
		locked: matches!(root.get("mbLocked"), Some(Node::Bool(true))),
		objects,
	})
}

/// The object tree of a `.tv4l` layer: a quadtree in pre-order. Verified with the layers of a TB project (5,097,597 objects in
/// 219 MB, the same count as `objectCount`, and the yaw and scale of the exported WRP).
/// Node: byte type, 4 float64 (x min, y min, x max, y max), uint32 depth, uint32 color, then by type:
/// 0x01 children: byte mask (bit i: child i), then the child nodes; 0xFF empty: one byte 0; 0x10 cells: byte mask, then the cells.
/// Cell: 4 float64 (the area), uint32 color, int32, uint32 group count, then the groups.
/// Group: uint32 object count, int32 template hash, then for each object: 2 float64 (x, y), 5 float32 (yaw, pitch, roll, scale, z),
/// uint32 object ID.
pub fn tree(t: &[u8]) -> Result<Vec<TbObject>, String> {
	let get = |o: usize, n: usize| t.get(o..o + n).ok_or_else(|| format!("tv4l: the object tree ends at offset {o}"));
	let u32_at = |o: usize| get(o, 4).map(|b| u32::from_le_bytes(b.try_into().unwrap()));
	let f32_at = |o: usize| get(o, 4).map(|b| f32::from_le_bytes(b.try_into().unwrap()));
	let f64_at = |o: usize| get(o, 8).map(|b| f64::from_le_bytes(b.try_into().unwrap()));
	let mut out = Vec::new();
	// Stack of the nodes to read: true for a node, false for a cell. Children are pushed in reverse, so they are read in order.
	let mut o = 0;
	let mut todo = vec![true];
	while let Some(is_node) = todo.pop() {
		if !is_node {
			let groups = u32_at(o + 40)?;
			o += 44;
			for _ in 0..groups {
				let (n, hash) = (u32_at(o)?, u32_at(o + 4)? as i32);
				o += 8;
				for _ in 0..n {
					out.push(TbObject { hash, x: f64_at(o)?, y: f64_at(o + 8)?, yaw: f32_at(o + 16)?, pitch: f32_at(o + 20)?, roll: f32_at(o + 24)?, scale: f32_at(o + 28)?, z: f32_at(o + 32)? });
					o += 40;
				}
			}
			continue;
		}
		let kind = get(o, 1)?[0];
		o += 41;
		match kind {
			0x01 | 0x10 => {
				let mask = get(o, 1)?[0];
				o += 1;
				todo.extend((0..4).rev().filter(|i| mask >> i & 1 == 1).map(|_| kind == 0x01));
			}
			0xff => o += 1,
			k => return Err(format!("tv4l: node type 0x{k:02X} at tree offset {} is not known", o - 41)),
		}
	}
	if o != t.len() {
		return Err(format!("tv4l: the object tree ends at offset {o}, but it has {} bytes", t.len()));
	}
	Ok(out)
}

/// Template hash and model path of each template in a TB template library (`.tml`, XML).
pub fn tml(text: &str) -> Vec<(i32, String)> {
	text.split("<Template>")
		.skip(1)
		.filter_map(|t| {
			let tag = |k: &str| t.split(&format!("<{k}>")).nth(1)?.split(&format!("</{k}>")).next().map(str::trim);
			Some((tag("Hash")?.parse().ok()?, tag("File")?.to_string()))
		})
		.collect()
}

/// A shape layer of TB (`.tv4s`): its name and its areas, as shapefile shapes with their attributes.
#[derive(Debug, Clone, Default, PartialEq, serde::Serialize)]
pub struct Tv4s {
	pub name: String,
	pub shapes: Vec<(crate::shp::Kind, crate::shp::Shape)>,
}

/// Read a shape layer of TB (`.tv4s`). Verified with the 5 shape layers of a TB project, where all areas are `CPolylineArea`.
/// shortcut: the area classes of polygons and points are a guess (a class name with "Polygon" or "Point"). Check them with a project that has them.
pub fn tv4s(b: &[u8]) -> Result<Tv4s, String> {
	use crate::shp::{Kind, Shape};
	let root = read(b)?;
	let mut shapes = Vec::new();
	for (_, area) in root.get("mareas").map(Node::fields).unwrap_or_default() {
		let Node::Obj(class, _, _) = area else { continue };
		let kind = if class.contains("Polyline") {
			Kind::Line
		} else if class.contains("Polygon") {
			Kind::Polygon
		} else if class.contains("Point") {
			Kind::Point
		} else {
			return Err(format!("tv4s: the area class {class} is not known"));
		};
		if matches!(area.get("mdeleted"), Some(Node::Bool(true))) {
			continue;
		}
		let points = area.get("mpVertices").map(Node::fields).unwrap_or_default().iter().filter_map(|(_, v)| match v.get("center") {
			Some(Node::Doubles(d)) if d.len() >= 2 => Some([d[0], d[1]]),
			_ => None,
		});
		let props = area.get("mdata").and_then(|d| d.get("mrawData")).map(Node::fields).unwrap_or_default().iter().filter_map(|(_, pair)| {
			let d = pair.get("data")?;
			Some((d.get("mname")?.str()?.to_string(), d.get("mvalue")?.str()?.to_string()))
		});
		shapes.push((kind, Shape { parts: vec![points.collect()], props: props.collect() }));
	}
	Ok(Tv4s { name: root.get("mname").and_then(Node::str).unwrap_or("").into(), shapes })
}

#[cfg(test)]
mod tests {
	use super::*;

	// One tree with a root (child 0 only), a cell node (cell 1 only), and one cell with one group of two objects.
	#[test]
	fn shifts_the_layer_position_to_the_center() {
		// Wall_L_2m5_EP1 of a TB project: the position in the layer, and the position in the object text of TB.
		let d = super::center_shift([-1.2499985694885254, 0.20266717672348022], 332.57269287109375, 1.0);
		assert!((204191.98409438133 + d[0] - 204190.781247).abs() < 1e-5);
		assert!((4671.45448268618 + d[1] - 4671.058591).abs() < 1e-5);
		assert_eq!(super::model_key("\\CA/Structures_E\\x.p3d"), "ca\\structures_e\\x.p3d");
	}

	#[test]
	fn reads_object_tree() {
		let node = |kind: u8, extra: &[u8]| {
			let mut b = vec![kind];
			for v in [0.0f64, 0.0, 100.0, 100.0] {
				b.extend(v.to_le_bytes());
			}
			b.extend([0u8; 8]);
			b.extend(extra);
			b
		};
		let mut t = node(0x01, &[0b0001]);
		t.extend(node(0x10, &[0b0010]));
		for v in [0.0f64, 0.0, 50.0, 50.0] {
			t.extend(v.to_le_bytes());
		}
		t.extend([0u8; 8]);
		t.extend(1u32.to_le_bytes());
		t.extend(2u32.to_le_bytes());
		t.extend((-5i32).to_le_bytes());
		for (x, id) in [(200010.5f64, 7u32), (200020.25, 8)] {
			t.extend(x.to_le_bytes());
			t.extend(30.0f64.to_le_bytes());
			for v in [90.0f32, 0.0, 0.0, 1.5, 0.25] {
				t.extend(v.to_le_bytes());
			}
			t.extend(id.to_le_bytes());
		}
		let o = tree(&t).unwrap();
		assert_eq!(o.len(), 2);
		assert_eq!(o[1], TbObject { hash: -5, x: 200020.25, y: 30.0, yaw: 90.0, pitch: 0.0, roll: 0.0, scale: 1.5, z: 0.25 });
		assert!(tree(&t[..t.len() - 1]).is_err());
		// An empty node has one byte 0 after the node.
		assert_eq!(tree(&node(0xff, &[0])).unwrap(), vec![]);
	}

	#[test]
	fn reads_template_library() {
		let t = "<Library>\n<Template>\n<Name>t_a</Name>\n<File>a3\\x\\t_a.p3d</File>\n<Hash>-1566923419</Hash>\n</Template>\n<Template><File>b.p3d</File></Template></Library>";
		assert_eq!(tml(t), vec![(-1566923419, "a3\\x\\t_a.p3d".to_string())]);
	}
}
