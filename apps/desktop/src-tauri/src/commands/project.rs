//! Commands that open and save maps: the project, a WRP, a TB project, and a mission.
use crate::*;

/// The count of the undo steps that each image removed for its memory limit (see Store::dropped). Null: the image is not open.
#[derive(serde::Serialize)]
pub(crate) struct Dropped {
	mask: Option<u64>,
	sat: Option<u64>,
	heights: Option<u64>,
}

/// For the undo list of the UI: see Editor.trimImages.
#[tauri::command]
pub(crate) async fn undo_dropped(mask: State<'_, MaskState>, sat: State<'_, SatState>, terrain: State<'_, TerrainState>) -> Result<Dropped, String> {
	Ok(Dropped {
		mask: mask.0.lock().unwrap_or_else(PoisonError::into_inner).as_ref().map(|x| x.s.dropped),
		sat: sat.0.lock().unwrap_or_else(PoisonError::into_inner).as_ref().map(|x| x.s.dropped),
		heights: terrain.0.lock().unwrap_or_else(PoisonError::into_inner).as_ref().map(|x| x.s.dropped),
	})
}

/// The undo memory limits in MB (Settings tab) of the satellite image, the mask, and the heights. The images that open next take them,
/// and the open images too: the new limit applies at their next change.
#[tauri::command(async)]
pub(crate) fn set_undo_limits(sat_mb: usize, mask_mb: usize, heights_mb: usize, mask: State<'_, MaskState>, sat: State<'_, SatState>, terrain: State<'_, TerrainState>) {
	let bytes = |mb: usize| mb.max(1) << 20;
	tilestore::set_undo_limit(3, bytes(sat_mb));
	tilestore::set_undo_limit(1, bytes(mask_mb));
	tilestore::set_undo_limit(4, bytes(heights_mb));
	if let Some(x) = sat.0.lock().unwrap_or_else(PoisonError::into_inner).as_mut() {
		x.s.undo_limit = bytes(sat_mb);
	}
	if let Some(x) = mask.0.lock().unwrap_or_else(PoisonError::into_inner).as_mut() {
		x.s.undo_limit = bytes(mask_mb);
	}
	if let Some(x) = terrain.0.lock().unwrap_or_else(PoisonError::into_inner).as_mut() {
		x.s.undo_limit = bytes(heights_mb);
	}
}

/// Close the open map: the heights, the stamp, the Blend reference, the source mask image, layers.cfg, the mask, the satellite image, and the save versions. The model folders stay.
/// The window loads the UI again after this ("New map": as a new start).
#[tauri::command(async)]
pub(crate) fn reset_state(terrain: State<'_, TerrainState>, input: State<'_, MaskInput>, mask: State<'_, MaskState>, sat: State<'_, SatState>, shade: State<'_, ShadeState>, blend: State<'_, BlendState>, colors: State<'_, ColorState>, saved: State<'_, Saved>) {
	*shade.0.lock().unwrap_or_else(PoisonError::into_inner) = None;
	*blend.0.lock().unwrap_or_else(PoisonError::into_inner) = None;
	*colors.0.lock().unwrap_or_else(PoisonError::into_inner) = None;
	*input.0.lock().unwrap_or_else(PoisonError::into_inner) = (None, None, false);
	*terrain.0.lock().unwrap_or_else(PoisonError::into_inner) = None;
	*terrain.1.lock().unwrap_or_else(PoisonError::into_inner) = None;
	*terrain.2.lock().unwrap_or_else(PoisonError::into_inner) = None;
	*mask.0.lock().unwrap_or_else(PoisonError::into_inner) = None;
	*sat.0.lock().unwrap_or_else(PoisonError::into_inner) = None;
	saved.0.lock().unwrap_or_else(PoisonError::into_inner).clear();
}

/// The objects and the Hide Terrain Objects modules of an Eden mission.sqm (text or binarized), see mission.rs.
#[tauri::command]
pub(crate) async fn mission_read(path: String) -> Result<mission::Mission, String> {
	tauri::async_runtime::spawn_blocking(move || {
		let b = std::fs::read(&path).map_err(|e| format!("{path}: {e}"))?;
		mission::read(&b).map_err(|e| format!("{path}: {e}"))
	})
	.await
	.map_err(|e| e.to_string())?
}

/// Start a save of the project folder `dir` (see saveset.rs): write the open images `mask.png`, `satellite.png`, `heights.bin` (and
/// `source.asc`). An image is written only when it changed after the last save into this folder, or when its file is missing.
/// The result is the folder of the new files. The UI writes the other files into it, then calls `project_commit`.
#[tauri::command]
pub(crate) async fn project_save(dir: String, mask: State<'_, MaskState>, sat: State<'_, SatState>, terrain: State<'_, TerrainState>, saved: State<'_, Saved>) -> Result<String, String> {
	let dir = PathBuf::from(dir);
	std::fs::create_dir_all(&dir).map_err(|e| format!("{}: {e}", dir.display()))?;
	let (m, s, t) = (mask.0.clone(), sat.0.clone(), terrain.0.clone());
	let todo = |kind: &'static str, file: &str, version: u64| {
		let last = saved.0.lock().unwrap_or_else(PoisonError::into_inner).get(&(kind, dir.clone())).copied();
		last != Some(version) || !dir.join(file).is_file()
	};
	let mv = m.lock().unwrap_or_else(PoisonError::into_inner).as_ref().map(|x| x.s.version);
	let sv = s.lock().unwrap_or_else(PoisonError::into_inner).as_ref().map(|x| x.s.version);
	let tv = t.lock().unwrap_or_else(PoisonError::into_inner).as_ref().map(|x| x.s.version);
	let want = (
		mv.filter(|&v| todo("mask", "mask.png", v)),
		sv.filter(|&v| todo("satellite", "satellite.png", v)),
		tv.filter(|&v| todo("heights", "heights.bin", v)),
	);
	let d = dir.clone();
	let to = tauri::async_runtime::spawn_blocking(move || {
		let to = saveset::start(&d)?;
		if want.0.is_some() {
			m.lock().unwrap_or_else(PoisonError::into_inner).as_ref().unwrap().export_png(&to.join("mask.png"))?;
		}
		if want.1.is_some() {
			s.lock().unwrap_or_else(PoisonError::into_inner).as_ref().unwrap().export_png(&to.join("satellite.png"))?;
		}
		if want.2.is_some() {
			t.lock().unwrap_or_else(PoisonError::into_inner).as_ref().unwrap().save(&to, &d)?;
		}
		Ok::<_, String>(to)
	})
	.await
	.map_err(|e| e.to_string())??;
	let mut map = saved.0.lock().unwrap_or_else(PoisonError::into_inner);
	map.retain(|(_, d), _| d != &to);
	for (kind, v) in [("mask", want.0), ("satellite", want.1), ("heights", want.2)] {
		if let Some(v) = v {
			map.insert((kind, to.clone()), v);
		}
	}
	Ok(to.to_string_lossy().into_owned())
}

/// End a save: move the new files (`from`, the result of `project_save`) to their places. `path` is the project file.
#[tauri::command]
pub(crate) async fn project_commit(dir: String, from: String, path: String, saved: State<'_, Saved>) -> Result<(), String> {
	let (dir, from) = (PathBuf::from(dir), PathBuf::from(from));
	let d = dir.clone();
	tauri::async_runtime::spawn_blocking(move || saveset::commit(&d, Path::new(&path))).await.map_err(|e| e.to_string())??;
	let mut map = saved.0.lock().unwrap_or_else(PoisonError::into_inner);
	for kind in ["mask", "satellite", "heights"] {
		if let Some(v) = map.remove(&(kind, from.clone())) {
			map.insert((kind, dir.clone()), v);
		}
	}
	Ok(())
}

/// Before a project is opened: complete a save that stopped between its last steps (see saveset.rs).
#[tauri::command(async)]
pub(crate) fn project_finish(dir: String) -> Result<(), String> {
	saveset::finish(Path::new(&dir))
}

/// Load the heights of a project folder. Binary result: the terrain block (see `terrain_bytes`).
#[tauri::command]
pub(crate) async fn project_heights(dir: String, terrain: State<'_, TerrainState>) -> Result<Response, String> {
	let keep = terrain.0.clone();
	work(move || {
		let h = Heights::load(Path::new(&dir))?;
		let b = terrain_bytes(&h);
		*keep.lock().unwrap_or_else(PoisonError::into_inner) = Some(h);
		Ok(b)
	})
	.await
}

/// After a project is opened: its images are the saved state of its folder, so the next save does not write them again.
/// An image from a PNG that the tool cannot read in bands (a project of an older version, see `Store::plain_png`) is not the saved
/// state: the next save writes it one time, and then the project opens faster.
#[tauri::command]
pub(crate) async fn project_saved(dir: String, mask: State<'_, MaskState>, sat: State<'_, SatState>, terrain: State<'_, TerrainState>, saved: State<'_, Saved>) -> Result<(), String> {
	let dir = PathBuf::from(dir);
	let mut map = saved.0.lock().unwrap_or_else(PoisonError::into_inner);
	map.retain(|(_, d), _| d != &dir);
	if let Some(v) = mask.0.lock().unwrap_or_else(PoisonError::into_inner).as_ref().filter(|x| !x.s.plain_png).map(|x| x.s.version) {
		map.insert(("mask", dir.clone()), v);
	}
	if let Some(v) = sat.0.lock().unwrap_or_else(PoisonError::into_inner).as_ref().filter(|x| !x.s.plain_png).map(|x| x.s.version) {
		map.insert(("satellite", dir.clone()), v);
	}
	if let Some(v) = terrain.0.lock().unwrap_or_else(PoisonError::into_inner).as_ref().map(|x| x.s.version) {
		map.insert(("heights", dir), v);
	}
	Ok(())
}



/// The result stays in the core for `result_part` (a large map gives hundreds of MB). Returns the length of the terrain block and
/// the length of the result. Result: terrain block length u32, the terrain block (see `terrain_bytes`, xllcorner and yllcorner are 0),
/// then the objects: object count u32, model count u32, 12 f32 for each object (aside, up, dir, position),
/// one u32 model index for each object, then the model paths as UTF-8 text with one path on each line.
/// The end marker of the WRP is not sent.
#[tauri::command]
pub(crate) async fn open_wrp(path: String, terrain: State<'_, TerrainState>, big: State<'_, BigResult>) -> Result<(usize, usize), String> {
	let keep = terrain.0.clone();
	let out = big.0.clone();
	tauri::async_runtime::spawn_blocking(move || {
		let bytes = std::fs::read(&path).map_err(|e| format!("{path}: {e}"))?;
		let w = wrp::read(&bytes)?;
		let (nx, ny) = (w.grid.0 as usize, w.grid.1 as usize);
		let cell = w.layers.0 as f64 * w.layer_size as f64 / nx as f64;
		let a = Heights::from_asc(&asc::Asc::from_south_rows(nx, ny, &w.heights, 0.0, 0.0, cell));
		let t = terrain_bytes(&a);
		let body = w.body.map_err(|e| format!("the objects of the WRP are not decoded: {e}"))?;
		// Replace the heights only when the WRP is complete. After an error, the UI and the core keep the old terrain.
		*keep.lock().unwrap_or_else(PoisonError::into_inner) = Some(a);
		let objects: Vec<&wrp::Object> = body.objects.iter().filter(|o| !o.model.is_empty()).collect();
		let mut models: Vec<&str> = objects.iter().map(|o| o.model.as_str()).collect();
		models.sort_unstable();
		models.dedup();
		let n = t.len();
		let mut b = Vec::with_capacity(4 + n + objects.len() * 52);
		b.extend((n as u32).to_le_bytes());
		b.extend(t);
		b.extend((objects.len() as u32).to_le_bytes());
		b.extend((models.len() as u32).to_le_bytes());
		for o in &objects {
			for t in o.transform {
				b.extend(t.to_le_bytes());
			}
		}
		for o in &objects {
			b.extend((models.binary_search(&o.model.as_str()).unwrap() as u32).to_le_bytes());
		}
		b.extend(models.join("\n").as_bytes());
		let total = b.len();
		*out.lock().unwrap_or_else(PoisonError::into_inner) = b;
		Ok::<_, String>((n, total))
	})
	.await
	.map_err(|e| e.to_string())?
}

/// `len` bytes from `offset` of the large result (see `BigResult`). The read that gets to the end releases the result.
#[tauri::command]
pub(crate) async fn result_part(offset: usize, len: usize, big: State<'_, BigResult>) -> Result<Response, String> {
	let mut b = big.0.lock().unwrap_or_else(PoisonError::into_inner);
	let end = offset.saturating_add(len).min(b.len());
	let part = b.get(offset..end).ok_or("result_part: the offset is after the end of the result")?.to_vec();
	if end == b.len() {
		*b = Vec::new();
	}
	Ok(Response::new(part))
}

#[derive(serde::Serialize)]
pub(crate) struct Project {
	#[serde(flatten)]
	tv4p: alb::Tv4p,
	/// The exported WRP (`<WRP folder>\<map frame name>.wrp`, else `<WRP folder>\<project name>.wrp`), when the file exists.
	wrp: Option<String>,
}

/// Read a Terrain Builder project (`.tv4p`): the settings and the paths of the imported files.
#[tauri::command]
pub(crate) async fn open_tv4p(path: String) -> Result<Project, String> {
	tauri::async_runtime::spawn_blocking(move || {
		let tv4p = alb::tv4p(&std::fs::read(&path).map_err(|e| format!("{path}: {e}"))?).map_err(|e| format!("{path}: {e}"))?;
		let wrp = [&tv4p.frame_name, &tv4p.name].into_iter().filter(|n| !n.is_empty()).map(|n| Path::new(&tv4p.wrp_folder).join(format!("{n}.wrp"))).find(|w| w.is_file()).map(|w| w.display().to_string());
		Ok(Project { tv4p, wrp })
	})
	.await
	.map_err(|e| e.to_string())?
}

/// An object layer of a TB project (see `open_tb_layers`).
#[derive(serde::Serialize)]
pub(crate) struct TbLayer {
	name: String,
	visible: bool,
	locked: bool,
	count: usize,
}

/// The object layers and the shape layers of a TB project (see `open_tb_layers`).
#[derive(serde::Serialize)]
pub(crate) struct TbLayers {
	layers: Vec<TbLayer>,
	models: Vec<String>,
	/// The center (x, z) that the project keeps for each model in `models` (see `alb::Tv4p::deltas`). Zero when it has none.
	centers: Vec<[f64; 2]>,
	/// Objects with a template that no library has. They are not sent.
	unknown: usize,
	/// The template libraries that were read.
	libs: Vec<String>,
	shapes: Vec<alb::Tv4s>,
	/// The files that did not read, with the error.
	errors: Vec<String>,
}

/// The model paths of the templates in TB template libraries (`.tml`), each path one time. For Import TML of the asset folders.
#[tauri::command(async)]
pub(crate) fn tml_models(paths: Vec<String>) -> Result<Vec<String>, String> {
	let mut out = std::collections::BTreeSet::new();
	for p in &paths {
		let b = std::fs::read(p).map_err(|e| format!("{p}: {e}"))?;
		out.extend(alb::tml(&String::from_utf8_lossy(&b)).into_iter().map(|(_, m)| m));
	}
	Ok(out.into_iter().collect())
}

/// Read the object layers (`<name>.Layers\*.tv4l`) and the shape layers (`<name>.Shapes\*.tv4s`) of a TB project. The model of an
/// object comes from the template libraries of the project, then from the libraries in `templates` (for example P:\TemplateLibs).
/// The objects of the layers are in the large result (see `BigResult`), in the order of the layers: 7 f32 for each object (x and y in
/// map meters, from the corner `xll`, `yll`, then yaw, pitch, roll, scale, z of TB), then one u32 model index for each object.
/// The position is the model origin, as in the layer. `Editor.setTbLayers` moves it to the centered origin.
#[tauri::command]
pub(crate) async fn open_tb_layers(path: String, templates: String, xll: f64, yll: f64, big: State<'_, BigResult>) -> Result<TbLayers, String> {
	let out = big.0.clone();
	tauri::async_runtime::spawn_blocking(move || {
		let project = Path::new(&path);
		let tv4p = alb::tv4p(&std::fs::read(project).map_err(|e| format!("{path}: {e}"))?)?;
		let (dir, stem) = (project.parent().unwrap_or(Path::new("")), project.file_stem().and_then(|s| s.to_str()).unwrap_or(""));
		// The files of a folder of the project (or an absolute folder) with this extension, in name order.
		let files = |sub: String, ext: &str| -> Vec<PathBuf> {
			let mut v: Vec<PathBuf> = std::fs::read_dir(dir.join(sub)).into_iter().flatten().flatten().map(|e| e.path()).filter(|p| p.extension().is_some_and(|x| x.eq_ignore_ascii_case(ext))).collect();
			v.sort();
			v
		};
		let mut errors = Vec::new();
		// The libraries of the project first: a template in a project library and in `templates` is the one of the project.
		let mut libs = Vec::new();
		let mut hashes = HashMap::new();
		for lib in tv4p.libs.iter().map(|l| dir.join(l)).chain(files(templates, "tml")) {
			match std::fs::read(&lib) {
				Ok(b) => {
					for (h, m) in alb::tml(&String::from_utf8_lossy(&b)) {
						hashes.entry(h).or_insert(m);
					}
					libs.push(lib.display().to_string());
				}
				Err(e) => errors.push(format!("{}: {e}", lib.display())),
			}
		}
		let (mut layers, mut models, mut index, mut unknown) = (Vec::new(), Vec::new(), HashMap::new(), 0);
		let (mut values, mut model) = (Vec::new(), Vec::new());
		for f in files(format!("{stem}.Layers"), "tv4l") {
			let l = match std::fs::read(&f).map_err(|e| e.to_string()).and_then(|b| alb::tv4l(&b)) {
				Ok(l) => l,
				Err(e) => {
					errors.push(format!("{}: {e}", f.display()));
					continue;
				}
			};
			let mut count = 0;
			for o in &l.objects {
				let Some(m) = hashes.get(&o.hash) else {
					unknown += 1;
					continue;
				};
				let k = *index.entry(m.clone()).or_insert_with(|| {
					models.push(m.clone());
					models.len() - 1
				});
				for v in [(o.x - xll) as f32, (o.y - yll) as f32, o.yaw, o.pitch, o.roll, o.scale, o.z] {
					values.extend(v.to_le_bytes());
				}
				model.extend((k as u32).to_le_bytes());
				count += 1;
			}
			layers.push(TbLayer { name: l.name, visible: l.visible, locked: l.locked, count });
		}
		let mut shapes = Vec::new();
		for f in files(format!("{stem}.Shapes"), "tv4s") {
			match std::fs::read(&f).map_err(|e| e.to_string()).and_then(|b| alb::tv4s(&b)) {
				Ok(s) => shapes.push(s),
				Err(e) => errors.push(format!("{}: {e}", f.display())),
			}
		}
		values.extend(model);
		*out.lock().unwrap_or_else(PoisonError::into_inner) = values;
		let centers = models.iter().map(|m| tv4p.deltas.get(&alb::model_key(m)).copied().unwrap_or_default()).collect();
		Ok(TbLayers { layers, models, centers, unknown, libs, shapes, errors })
	})
	.await
	.map_err(|e| e.to_string())?
}
