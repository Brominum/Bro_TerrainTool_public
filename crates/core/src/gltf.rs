//! Models from the glTF export of the Arma 3 Tools (binarize_x64.exe -extractP3D). Terrain Tool uses it to read ODOL models (see
//! binarized.rs). binarize writes a .gltf and a .bin file next to the model. The tool moves the two
//! files into the glTF folder, at the path of the model without its drive (`P:\a3\x\house.p3d` gives `<folder>\a3\x\house.gltf` and
//! house.bin), and sets the buffer URI of the .gltf to the .bin file name, so that other programs (for example Blender) open it. The
//! user can delete the glTF folder at any time: the tool exports the models again when it needs them. The .gltf keeps the model path
//! in `asset.extras["bi:source"]`. In memory, the tool packs the two files into GLB: `p3d` reads GLB bytes as an ODOL file.
//! The export has the least detailed visual LOD and the special LODs (geometry, memory, land contact, roadway, paths). It has no
//! proxies, and no clip flag for each vertex: the extras flag `bi:surfaceSnap` puts all vertices of a LOD "On surface" (see `lod`). The export flips z (glTF is right-handed). The reader flips z back, so that the mesh is
//! in the same model space as the ODOL reader gives.
use crate::p3d::{Mesh, Odol, CLIP_LAND_ON};
use serde_json::Value;
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::sync::{Mutex, PoisonError};
use std::time::{Duration, Instant, SystemTime};

/// binarize_x64.exe and the glTF folder (Settings tab, Paths). None: the tool does not export models.
static SETTINGS: Mutex<Option<(PathBuf, PathBuf)>> = Mutex::new(None);
/// Up to 4 exports at a time (4 binarize processes). A model always uses the same lock (from the hash of its path), because two
/// exports of one model write the same files next to the model.
/// shortcut: two models with the same lock wait for each other; use a queue if the exports of a large project are still slow.
static EXPORT: [Mutex<()>; 4] = [const { Mutex::new(()) }; 4];

/// The binarize argument for the glTF export.
const EXPORT_ARG: &str = "-extractP3D";

/// Set the path of binarize_x64.exe and the glTF folder. An empty binarize path uses the binarize of the Arma 3 Tools in Steam
/// (see find_binarize). An empty folder, or no binarize, stops the export.
pub fn set(binarize: &str, folder: &str) {
	let f = folder.trim();
	let b = match binarize.trim() {
		"" => find_binarize(),
		b => Some(PathBuf::from(b)),
	};
	*SETTINGS.lock().unwrap_or_else(PoisonError::into_inner) = b.filter(|_| !f.is_empty()).map(|b| (b, PathBuf::from(f)));
}

/// binarize_x64.exe of the Arma 3 Tools in a Steam library, for an empty binarize setting. The registry gives the Steam folder
/// (SteamPath). Its steamapps\libraryfolders.vdf gives the other libraries (for example a library on another drive).
pub fn find_binarize() -> Option<PathBuf> {
	let mut libs: Vec<PathBuf> = steam_path().into_iter().chain([PathBuf::from(r"C:\Program Files (x86)\Steam")]).collect();
	let vdf = libs.iter().find_map(|l| std::fs::read_to_string(l.join("steamapps").join("libraryfolders.vdf")).ok()).unwrap_or_default();
	libs.extend(library_paths(&vdf));
	libs.iter().map(|l| l.join(r"steamapps\common\Arma 3 Tools\Binarize\binarize_x64.exe")).find(|p| p.is_file())
}

/// The Steam folder from the registry (HKCU\Software\Valve\Steam, SteamPath). None when Steam or reg.exe is not there.
fn steam_path() -> Option<PathBuf> {
	let mut cmd = std::process::Command::new("reg");
	cmd.args(["query", r"HKCU\Software\Valve\Steam", "/v", "SteamPath"]);
	crate::paaconv::hide_window(&mut cmd);
	let out = cmd.output().ok()?;
	let text = String::from_utf8_lossy(&out.stdout);
	let v = text.lines().find_map(|l| l.split_once("REG_SZ"))?.1.trim();
	(!v.is_empty()).then(|| PathBuf::from(v))
}

/// The library folders (the "path" values) of a Steam libraryfolders.vdf text.
fn library_paths(vdf: &str) -> Vec<PathBuf> {
	vdf.lines()
		.filter_map(|l| l.trim().strip_prefix("\"path\""))
		.map(|v| PathBuf::from(v.trim().trim_matches('"').replace("\\\\", "\\")))
		.collect()
}

/// Read a model file. An ODOL model comes from its export in the glTF folder, as GLB bytes. The tool exports the model again when the .gltf file is not there or is older than the model.
pub fn read_model(model: &Path) -> Result<Vec<u8>, String> {
	let b = std::fs::read(model).map_err(|e| format!("{}: {e}", model.display()))?;
	if !b.starts_with(b"ODOL") {
		return Ok(b);
	}
	let Some((exe, folder)) = SETTINGS.lock().unwrap_or_else(PoisonError::into_inner).clone() else {
		return Err(format!(
			"{}: Terrain Tool cannot read binarized P3D files. Set binarize in the Settings (Paths).",
			model.display()
		));
	};
	let out = gltf_path(&folder, model);
	if let Some(b) = fresh(&out, model) {
		return Ok(b);
	}
	export(&exe, model, &out)
}

/// Check that the binarize of the settings can export models.
pub fn check() -> Result<(), String> {
	match SETTINGS.lock().unwrap_or_else(PoisonError::into_inner).clone() {
		Some((exe, _)) => can_export(&exe),
		None => Err("Terrain Tool cannot show binarized models: binarize_x64.exe (Arma 3 Tools) was not found. Set its path in the Settings (Paths).".into()),
	}
}

/// Check that this binarize has the glTF export. Old versions do not have it: they stop with an error or crash. A version with the
/// export has the name of the argument in its help text. The result stays in memory until the file changes (an update of the Arma 3
/// Tools), because the file is large.
fn can_export(exe: &Path) -> Result<(), String> {
	static LAST: Mutex<Option<(PathBuf, Option<SystemTime>, bool)>> = Mutex::new(None);
	if !exe.is_file() {
		return Err(format!(
			"{}: binarize is not there. Set the path of binarize_x64.exe (Arma 3 Tools, Binarize) in the Settings (Paths).",
			exe.display()
		));
	}
	let time = std::fs::metadata(exe).and_then(|m| m.modified()).ok();
	let mut last = LAST.lock().unwrap_or_else(PoisonError::into_inner);
	let known = last.as_ref().filter(|l| l.0 == exe && l.1 == time).map(|l| l.2);
	let ok = match known {
		Some(ok) => ok,
		None => {
			let b = std::fs::read(exe).map_err(|e| format!("{}: {e}", exe.display()))?;
			let ok = b.windows(EXPORT_ARG.len()).any(|w| w == EXPORT_ARG.as_bytes());
			*last = Some((exe.to_path_buf(), time, ok));
			ok
		}
	};
	if ok {
		return Ok(());
	}
	Err("This binarize cannot export glTF files".into())
}

/// The .gltf file of a model in the glTF folder: the model path without its drive, in `folder`, with the extension .gltf. The .bin
/// file has the same path with the extension .bin.
pub fn gltf_path(folder: &Path, model: &Path) -> PathBuf {
	let rel: PathBuf = model.components().filter(|c| matches!(c, Component::Normal(_))).collect();
	folder.join(rel).with_extension("gltf")
}

/// The GLB bytes of an export in the glTF folder when its .gltf file is not older than the model.
fn fresh(out: &Path, model: &Path) -> Option<Vec<u8>> {
	let time = |p: &Path| std::fs::metadata(p).and_then(|m| m.modified()).ok();
	if time(out)? < time(model)? {
		return None;
	}
	glb(&std::fs::read(out).ok()?, &std::fs::read(out.with_extension("bin")).ok()?).ok()
}

/// Export a model with binarize and move the .gltf and .bin files to `out` (the .gltf path in the glTF folder). Gives the GLB bytes.
fn export(exe: &Path, model: &Path, out: &Path) -> Result<Vec<u8>, String> {
	let slot = {
		use std::hash::{Hash, Hasher};
		let mut h = std::collections::hash_map::DefaultHasher::new();
		model.hash(&mut h);
		h.finish() as usize % EXPORT.len()
	};
	let _one = EXPORT[slot].lock().unwrap_or_else(PoisonError::into_inner);
	// Another thread can have exported the model while this thread waited.
	if let Some(b) = fresh(out, model) {
		return Ok(b);
	}
	can_export(exe)?;
	let gltf = model.with_extension("gltf");
	// binarize writes over files with these names. Do not remove a file that the user made. An export of this model that did not get
	// to its end (the PC or the tool stopped) can go.
	let own = is_export_of(&gltf, model);
	for p in [&gltf, &model.with_extension("bin")] {
		if !own && p.exists() {
			return Err(format!("{}: this file is next to the model. The export would write over it. Move it, then try again.", p.display()));
		}
	}
	let mut cmd = std::process::Command::new(exe);
	cmd.arg(EXPORT_ARG);
	// binarize reads the quotes itself (-inputFile="P:\a b\x.p3d"). Rust would put the quotes around all of the argument.
	#[cfg(windows)]
	std::os::windows::process::CommandExt::raw_arg(&mut cmd, format!("-inputFile=\"{}\"", model.display()));
	#[cfg(not(windows))]
	cmd.arg(format!("-inputFile={}", model.display()));
	crate::paaconv::hide_window(&mut cmd);
	let Some(code) = run(&mut cmd, TIME_LIMIT).map_err(|e| format!("{}: {e}", exe.display()))? else {
		for p in [&gltf, &model.with_extension("bin")] {
			let _ = std::fs::remove_file(p);
		}
		return Err(format!("{}: binarize did not end in {} s", model.display(), TIME_LIMIT.as_secs()));
	};
	let text = std::fs::read_to_string(&gltf).map_err(|_| format!("{}: binarize did not export the model (exit code {code:?})", model.display()))?;
	let j: Value = serde_json::from_str(&text).map_err(|e| format!("{}: {e}", gltf.display()))?;
	let uri = j["buffers"][0]["uri"].as_str().ok_or_else(|| format!("{}: no buffer", gltf.display()))?;
	let bin_file = gltf.with_file_name(Path::new(uri).file_name().unwrap_or_default());
	let bin = std::fs::read(&bin_file).map_err(|e| format!("{}: {e}", bin_file.display()))?;
	let out_bin = out.with_extension("bin");
	let name = out_bin.file_name().unwrap_or_default().to_string_lossy();
	let text = set_uri(&text, uri, &name)?;
	if let Some(d) = out.parent() {
		std::fs::create_dir_all(d).map_err(|e| format!("{}: {e}", d.display()))?;
	}
	// The .gltf goes last: its time tells that the export is complete (see fresh).
	std::fs::write(&out_bin, &bin).map_err(|e| format!("{}: {e}", out_bin.display()))?;
	std::fs::write(out, &text).map_err(|e| format!("{}: {e}", out.display()))?;
	// The .gltf goes last: it tells that the files are an export (see is_export_of).
	let _ = std::fs::remove_file(&bin_file);
	let _ = std::fs::remove_file(&gltf);
	glb(text.as_bytes(), &bin)
}

/// The longest time of one binarize run. A large building takes some seconds.
const TIME_LIMIT: Duration = Duration::from_secs(300);

/// Run a program. Gives its exit code, or None when it does not end in the time `limit` (it is stopped then).
fn run(cmd: &mut std::process::Command, limit: Duration) -> std::io::Result<Option<Option<i32>>> {
	let end = Instant::now() + limit;
	let mut child = cmd.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn()?;
	loop {
		if let Some(s) = child.try_wait()? {
			return Ok(Some(s.code()));
		}
		if Instant::now() > end {
			child.kill()?;
			child.wait()?;
			return Ok(None);
		}
		std::thread::sleep(Duration::from_millis(20));
	}
}

/// True when the .gltf file is an export of this model by binarize (`bi:source`).
fn is_export_of(gltf: &Path, model: &Path) -> bool {
	let norm = |s: &str| s.replace('/', "\\").to_ascii_lowercase();
	let source = std::fs::read(gltf).ok().and_then(|b| serde_json::from_slice::<Value>(&b).ok()).and_then(|j| j["asset"]["extras"]["bi:source"].as_str().map(norm));
	source.is_some_and(|s| s == norm(&model.to_string_lossy()))
}

/// Replace the buffer URI `old` of a .gltf text with `new`. The text keeps its format. When the text has the URI in another form,
/// the JSON is written again.
fn set_uri(text: &str, old: &str, new: &str) -> Result<String, String> {
	let (o, n) = (serde_json::to_string(old).map_err(|e| e.to_string())?, serde_json::to_string(new).map_err(|e| e.to_string())?);
	if text.contains(&o) {
		return Ok(text.replacen(&o, &n, 1));
	}
	let mut j: Value = serde_json::from_str(text).map_err(|e| e.to_string())?;
	j["buffers"][0]["uri"] = Value::from(new);
	serde_json::to_string_pretty(&j).map_err(|e| e.to_string())
}

/// Pack a .gltf file and its .bin file into GLB. The buffer gets no URI: it is the BIN chunk.
pub fn glb(json: &[u8], bin: &[u8]) -> Result<Vec<u8>, String> {
	let mut j: Value = serde_json::from_slice(json).map_err(|e| format!("glTF: {e}"))?;
	if j["buffers"].as_array().is_some_and(|b| b.len() != 1) {
		return Err("glTF: the model must have one buffer".into());
	}
	if let Some(b) = j["buffers"][0].as_object_mut() {
		b.remove("uri");
	}
	let mut js = serde_json::to_vec(&j).map_err(|e| e.to_string())?;
	let mut bn = bin.to_vec();
	// Chunks start on 4-byte boundaries. JSON pads with spaces, BIN with zeros.
	js.resize(js.len().next_multiple_of(4), b' ');
	bn.resize(bn.len().next_multiple_of(4), 0);
	let mut b = Vec::with_capacity(28 + js.len() + bn.len());
	for v in [0x4654_6C67, 2, (28 + js.len() + bn.len()) as u32, js.len() as u32, 0x4E4F_534A] {
		b.extend(u32::to_le_bytes(v));
	}
	b.extend(&js);
	b.extend((bn.len() as u32).to_le_bytes());
	b.extend(0x004E_4942u32.to_le_bytes());
	b.extend(&bn);
	Ok(b)
}

/// The JSON and the BIN chunk of a GLB file.
fn parse(b: &[u8]) -> Result<(Value, &[u8]), String> {
	let u = |i: usize| b.get(i..i + 4).map(|s| u32::from_le_bytes(s.try_into().unwrap()));
	if !b.starts_with(b"glTF") || u(4) != Some(2) {
		return Err("not a GLB file (glTF 2)".into());
	}
	let n = u(12).ok_or("GLB: no JSON chunk")? as usize;
	let j = serde_json::from_slice(b.get(20..20 + n).ok_or("GLB: the JSON chunk is not complete")?).map_err(|e| format!("GLB: {e}"))?;
	let bin = match u(20 + n) {
		Some(m) => b.get(28 + n..28 + n + m as usize).ok_or("GLB: the BIN chunk is not complete")?,
		None => &[],
	};
	Ok((j, bin))
}

/// The LOD resolution of a node name of the export. Visual LODs have their resolution as name.
fn resolution(name: &str) -> Option<f32> {
	Some(match name.to_ascii_lowercase().as_str() {
		"geometry" => 1e13,
		"memory" => 1e15,
		"landcontact" => 2e15,
		"roadway" => 3e15,
		"paths" => 4e15,
		n => n.parse().ok()?,
	})
}

/// Read the LOD list of a GLB file, as for an ODOL file. The range of a LOD is its node index. Nodes of other LODs (for example
/// the shadow volume) are not in the list.
pub fn read(b: &[u8]) -> Result<Odol, String> {
	let (j, _) = parse(b)?;
	let (mut resolutions, mut ranges) = (Vec::new(), Vec::new());
	for (i, n) in j["nodes"].as_array().into_iter().flatten().enumerate() {
		if let (Some(_), Some(r)) = (n["mesh"].as_u64(), resolution(n["name"].as_str().unwrap_or(""))) {
			resolutions.push(r);
			ranges.push((i, i));
		}
	}
	let c = &j["asset"]["extras"]["bi:boundingCenter"];
	let bounding_center = [0, 1, 2].map(|k| c[k].as_f64().unwrap_or(0.0) as f32);
	Ok(Odol {
		version: 0,
		resolutions,
		ranges,
		bounding_center,
	})
}

/// The data of an accessor and its component type. Only tightly packed data (no byte stride).
fn accessor<'a>(j: &Value, bin: &'a [u8], i: &Value) -> Result<(&'a [u8], u64), String> {
	let a = &j["accessors"][i.as_u64().ok_or("glTF: no accessor")? as usize];
	let v = &j["bufferViews"][a["bufferView"].as_u64().ok_or("glTF: an accessor has no buffer view")? as usize];
	if v.get("byteStride").is_some() {
		return Err("glTF: byte stride is not supported".into());
	}
	let comps = match a["type"].as_str() {
		Some("SCALAR") => 1,
		Some("VEC2") => 2,
		Some("VEC3") => 3,
		t => return Err(format!("glTF: accessor type {t:?} is not supported")),
	};
	let ct = a["componentType"].as_u64().unwrap_or(0);
	let size = match ct {
		5121 => 1,
		5123 => 2,
		5125 | 5126 => 4,
		_ => return Err(format!("glTF: component type {ct} is not supported")),
	};
	let start = (v["byteOffset"].as_u64().unwrap_or(0) + a["byteOffset"].as_u64().unwrap_or(0)) as usize;
	let len = a["count"].as_u64().unwrap_or(0) as usize * comps * size;
	Ok((bin.get(start..start + len).ok_or("glTF: an accessor is out of the buffer")?, ct))
}

fn floats(j: &Value, bin: &[u8], i: &Value) -> Result<Vec<f32>, String> {
	match accessor(j, bin, i)? {
		(d, 5126) => Ok(d.chunks_exact(4).map(|c| f32::from_le_bytes(c.try_into().unwrap())).collect()),
		_ => Err("glTF: a vertex attribute is not float".into()),
	}
}

fn ints(j: &Value, bin: &[u8], i: &Value) -> Result<Vec<u32>, String> {
	Ok(match accessor(j, bin, i)? {
		(d, 5121) => d.iter().map(|&x| x as u32).collect(),
		(d, 5123) => d.chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]]) as u32).collect(),
		(d, 5125) => d.chunks_exact(4).map(|c| u32::from_le_bytes(c.try_into().unwrap())).collect(),
		_ => return Err("glTF: indices are not integers".into()),
	})
}

/// Read one LOD of a GLB file and make a mesh, as `p3d::odol_lod`. Positions and normals get z flipped back to the model space of
/// the tool. Primitives with the same positions share their vertices.
pub fn lod(b: &[u8], o: &Odol, lod: usize) -> Result<Mesh, String> {
	let (j, bin) = parse(b)?;
	let node = o.ranges.get(lod).ok_or("glTF: no such LOD")?.0;
	let mesh = &j["meshes"][j["nodes"][node]["mesh"].as_u64().ok_or("glTF: the node has no mesh")? as usize];
	let mut m = Mesh::default();
	let mut bases: Vec<(u64, u32)> = Vec::new();
	let mut has_uv1 = false;
	for p in mesh["primitives"].as_array().into_iter().flatten() {
		let a = &p["attributes"];
		let key = a["POSITION"].as_u64().ok_or("glTF: a primitive has no positions")?;
		let base = match bases.iter().find(|b| b.0 == key) {
			Some(b) => b.1,
			None => {
				let base = m.positions.len() as u32;
				let pos = floats(&j, bin, &a["POSITION"])?;
				let n = pos.len() / 3;
				let flip = |v: &[f32]| [v[0], v[1], -v[2]];
				m.positions.extend(pos.chunks_exact(3).map(flip));
				let nrm = if a["NORMAL"].is_null() { vec![0.0; n * 3] } else { floats(&j, bin, &a["NORMAL"])? };
				m.normals.extend(nrm.chunks_exact(3).map(flip));
				let uv = |k: &str| -> Result<Vec<[f32; 2]>, String> {
					let v = if a[k].is_null() { vec![0.0; n * 2] } else { floats(&j, bin, &a[k])? };
					Ok(v.chunks_exact(2).map(|c| [c[0], c[1]]).collect())
				};
				m.uvs.extend(uv("TEXCOORD_0")?);
				has_uv1 |= !a["TEXCOORD_1"].is_null();
				m.uv1.extend(uv("TEXCOORD_1")?);
				if m.normals.len() != m.positions.len() || m.uvs.len() != m.positions.len() || m.uv1.len() != m.positions.len() {
					return Err("glTF: vertex, normal, and UV counts do not agree".into());
				}
				bases.push((key, base));
				base
			}
		};
		// Mode 4: triangles. The memory and land contact LODs are points (mode 0), with no indices.
		if p["mode"].as_u64().unwrap_or(4) != 4 || p["indices"].is_null() {
			continue;
		}
		let mat = &j["materials"][p["material"].as_u64().unwrap_or(u64::MAX) as usize];
		let material = mat["name"].as_str().filter(|n| *n != "default").unwrap_or("");
		let image = mat["pbrMetallicRoughness"]["baseColorTexture"]["index"].as_u64().and_then(|t| j["textures"][t as usize]["source"].as_u64());
		let texture = image.and_then(|s| j["images"][s as usize]["uri"].as_str()).unwrap_or("");
		let gi = m.group(texture, material);
		let idx = ints(&j, bin, &p["indices"])?;
		if idx.iter().any(|&i| (base + i) as usize >= m.positions.len()) {
			return Err("glTF: an index is out of the vertex list".into());
		}
		m.groups[gi].indices.extend(idx.iter().map(|i| i + base));
	}
	if !has_uv1 {
		m.uv1.clear();
	}
	let extras = &mesh["extras"];
	// "On surface": the game puts the vertices on the terrain (decals). No export with the flag is known yet, so it can be on the mesh,
	// the node, or the file.
	if [extras, &j["nodes"][node]["extras"], &j["asset"]["extras"]].iter().any(|e| e["bi:surfaceSnap"] == true) {
		m.clip = vec![CLIP_LAND_ON; m.positions.len()];
	}
	m.properties = extras["bi:properties"]
		.as_object()
		.into_iter()
		.flatten()
		.map(|(k, v)| (k.clone(), v.as_str().map_or_else(|| v.to_string(), str::to_string)))
		.collect();
	// shortcut: the selection points are indices of the first vertex list. All samples (house, fence, runway) have one list for each LOD.
	m.selections = extras["bi:namedSelections"]
		.as_array()
		.into_iter()
		.flatten()
		.map(|s| {
			(
				s["name"].as_str().unwrap_or("").to_string(),
				s["points"].as_array().into_iter().flatten().filter_map(|p| p.as_u64().map(|p| p as u32)).collect(),
			)
		})
		.collect();
	m.bounds();
	Ok(m)
}

#[cfg(test)]
mod tests {
	use super::*;
	use serde_json::json;

	#[test]
	fn reads_steam_libraries() {
		let vdf = "\"libraryfolders\"\n{\n\t\"0\"\n\t{\n\t\t\"path\"\t\t\"C:\\\\Program Files (x86)\\\\Steam\"\n\t\t\"label\"\t\t\"\"\n\t}\n\t\"1\"\n\t{\n\t\t\"path\"\t\t\"D:\\\\SteamLibrary\"\n\t}\n}\n";
		assert_eq!(library_paths(vdf), [PathBuf::from(r"C:\Program Files (x86)\Steam"), PathBuf::from(r"D:\SteamLibrary")]);
	}

	/// A small export: a visual LOD (one triangle), a geometry LOD with properties and a selection, and land contact points.
	fn sample() -> Vec<u8> {
		sample_with(json!({}))
	}

	/// `node`: the extras of the node of the visual LOD.
	fn sample_with(node: Value) -> Vec<u8> {
		let mut bin = Vec::new();
		let mut put = |v: &[f32]| v.iter().for_each(|x| bin.extend(x.to_le_bytes()));
		// Visual positions (0), normals (36), uvs (72), geometry positions (96), land contact (132).
		put(&[0.0, 0.0, 1.0, 1.0, 0.0, 1.0, 0.0, 1.0, 1.0]);
		put(&[0.0, 0.0, -1.0, 0.0, 0.0, -1.0, 0.0, 0.0, -1.0]);
		put(&[0.0, 0.0, 1.0, 0.0, 0.0, 1.0]);
		put(&[0.0, 0.0, 2.0, 1.0, 0.0, 2.0, 0.0, 1.0, 2.0]);
		put(&[0.0, -0.5, 0.0, 1.0, -0.5, 0.0]);
		for i in [0u16, 1, 2] {
			bin.extend(i.to_le_bytes());
		}
		let view = |o: u32, l: u32| json!({"buffer": 0, "byteOffset": o, "byteLength": l});
		let acc = |v: u32, t: &str, n: u32, c: u32| json!({"bufferView": v, "type": t, "count": n, "componentType": c});
		let j = json!({
			"asset": {"version": "2.0", "extras": {"bi:source": "p:\\a3\\x\\house.p3d", "bi:boundingCenter": [0.5, 1.0, -2.0]}},
			"buffers": [{"uri": "P:\\a3\\x\\house.bin", "byteLength": bin.len()}],
			"bufferViews": [view(0, 36), view(36, 36), view(72, 24), view(96, 36), view(132, 24), view(156, 6)],
			"accessors": [acc(0, "VEC3", 3, 5126), acc(1, "VEC3", 3, 5126), acc(2, "VEC2", 3, 5126), acc(3, "VEC3", 3, 5126), acc(4, "VEC3", 2, 5126), acc(5, "SCALAR", 3, 5123)],
			"meshes": [
				{"primitives": [{"attributes": {"POSITION": 0, "NORMAL": 1, "TEXCOORD_0": 2}, "indices": 5, "material": 0, "mode": 4}]},
				{"primitives": [{"attributes": {"POSITION": 3}, "indices": 5, "material": 1, "mode": 4}],
					"extras": {"bi:properties": {"placement": "slopelandcontact", "map": "house"}, "bi:namedSelections": [{"name": "door_1", "points": [1, 2]}]}},
				{"primitives": [{"attributes": {"POSITION": 4}, "mode": 0}]}
			],
			"nodes": [{"name": "4", "mesh": 0, "extras": node}, {"name": "geometry", "mesh": 1}, {"name": "shadowVolume", "mesh": 0}, {"name": "landContact", "mesh": 2}],
			"materials": [
				{"name": "a3\\x\\data\\house.rvmat", "pbrMetallicRoughness": {"baseColorTexture": {"index": 0}}},
				{"name": "default"}
			],
			"textures": [{"source": 0}],
			"images": [{"uri": "a3\\x\\data\\house_co.paa"}]
		});
		glb(&serde_json::to_vec_pretty(&j).unwrap(), &bin).unwrap()
	}

	#[test]
	fn glb_export_reads_as_odol_lods() {
		let b = sample();
		assert_eq!(b.len() % 4, 0);
		let o = read(&b).unwrap();
		assert_eq!(o.resolutions, vec![4.0, 1e13, 2e15]);
		assert_eq!(o.bounding_center, [0.5, 1.0, -2.0]);
		let v = lod(&b, &o, 0).unwrap();
		assert_eq!(v.positions, vec![[0.0, 0.0, -1.0], [1.0, 0.0, -1.0], [0.0, 1.0, -1.0]]);
		assert_eq!(v.normals[0], [0.0, 0.0, 1.0]);
		assert_eq!(v.uvs[1], [1.0, 0.0]);
		assert!(v.uv1.is_empty());
		assert_eq!((v.groups[0].texture.as_str(), v.groups[0].material.as_str()), ("a3\\x\\data\\house_co.paa", "a3\\x\\data\\house.rvmat"));
		assert_eq!(v.groups[0].indices, vec![0, 1, 2]);
		let g = lod(&b, &o, 1).unwrap();
		assert_eq!((g.groups[0].texture.as_str(), g.groups[0].material.as_str()), ("", ""));
		assert_eq!(g.selections, vec![("door_1".to_string(), vec![1, 2])]);
		assert!(g.properties.contains(&("map".to_string(), "house".to_string())));
		assert_eq!(lod(&b, &o, 2).unwrap().positions.len(), 2);
		// The p3d functions read the GLB as an ODOL model.
		let m = crate::p3d::mesh(&b, true).unwrap();
		assert_eq!(m.offset, [0.5, 1.0, -2.0]);
		assert_eq!(m.land_contact, vec![[0.0, -0.5, 0.0], [1.0, -0.5, 0.0]]);
		assert_eq!(crate::p3d::geometry_mesh(&b).unwrap().positions[0], [0.0, 0.0, -2.0]);
		assert_eq!(crate::p3d::map_type(&b).as_deref(), Some("house"));
		assert_eq!(crate::building::model_info(&b).unwrap().doors.len(), 1);
	}

	#[test]
	fn surface_snap_puts_the_vertices_of_a_lod_on_the_terrain() {
		let b = sample_with(json!({"bi:surfaceSnap": true}));
		let o = read(&b).unwrap();
		assert_eq!(lod(&b, &o, 0).unwrap().clip, vec![CLIP_LAND_ON; 3]);
		assert!(lod(&b, &o, 1).unwrap().clip.is_empty());
		let b = sample_with(json!({"bi:surfaceSnap": false}));
		assert!(lod(&b, &read(&b).unwrap(), 0).unwrap().clip.is_empty());
	}

	#[test]
	fn knows_the_exports_of_a_model() {
		let d = std::env::temp_dir().join(format!("terrain_gltf_own_{}", std::process::id()));
		std::fs::create_dir_all(&d).unwrap();
		let f = d.join("house.gltf");
		assert!(!is_export_of(&f, Path::new("P:\\a3\\x\\House.p3d")));
		std::fs::write(&f, r#"{"asset": {"extras": {"bi:source": "p:\\a3\\x\\house.p3d"}}}"#).unwrap();
		assert!(is_export_of(&f, Path::new("P:\\a3\\x\\House.p3d")));
		assert!(!is_export_of(&f, Path::new("P:\\a3\\y\\House.p3d")));
		std::fs::write(&f, r#"{"asset": {}}"#).unwrap();
		assert!(!is_export_of(&f, Path::new("P:\\a3\\x\\House.p3d")));
		std::fs::remove_dir_all(&d).unwrap();
	}

	#[cfg(unix)]
	#[test]
	fn a_program_that_does_not_end_is_stopped() {
		let sh = |t: &str| {
			let mut c = std::process::Command::new("sh");
			c.args(["-c", t]);
			c
		};
		assert_eq!(run(&mut sh("exit 3"), Duration::from_secs(9)).unwrap(), Some(Some(3)));
		assert_eq!(run(&mut sh("exec sleep 60"), Duration::from_millis(100)).unwrap(), None);
	}

	#[test]
	fn an_old_binarize_gives_an_error() {
		let exe = std::env::temp_dir().join(format!("tt_binarize_{}.exe", std::process::id()));
		let _ = std::fs::remove_file(&exe);
		assert!(can_export(&exe).unwrap_err().contains("is not there"));
		std::fs::write(&exe, b"MZ\0-texheader\0").unwrap();
		assert!(can_export(&exe).unwrap_err().contains("cannot export glTF"));
		// An update of the Arma 3 Tools changes the file: the tool reads it again.
		std::fs::write(&exe, b"MZ\0-texheader\0\t-extractP3D export\0").unwrap();
		let f = std::fs::File::options().write(true).open(&exe).unwrap();
		f.set_modified(SystemTime::now() + Duration::from_secs(60)).unwrap();
		assert_eq!(can_export(&exe), Ok(()));
		std::fs::remove_file(&exe).unwrap();
	}

	#[test]
	fn gltf_path_keeps_the_model_path() {
		assert_eq!(gltf_path(Path::new("/g"), Path::new("/a3/x/House.p3d")), Path::new("/g/a3/x/House.gltf"));
	}

	#[test]
	fn set_uri_keeps_the_format() {
		let t = "{\n    \"buffers\": [\n        {\n            \"uri\": \"P:\\\\a3\\\\House.bin\",\n            \"byteLength\": 4\n        }\n    ]\n}";
		assert_eq!(set_uri(t, "P:\\a3\\House.bin", "House.bin").unwrap(), t.replace("P:\\\\a3\\\\House.bin", "House.bin"));
		let other = set_uri("{\"buffers\":[{\"uri\":\"P:\\/a3\\/House.bin\"}]}", "P:/a3/House.bin", "House.bin").unwrap();
		assert_eq!(serde_json::from_str::<Value>(&other).unwrap()["buffers"][0]["uri"], "House.bin");
	}

	#[test]
	fn bad_files_give_errors() {
		assert!(read(b"ODOL").is_err());
		let b = sample();
		assert!(read(&b[..b.len() - 8]).is_err());
	}
}
