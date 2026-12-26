//! Commands of the models and the textures, and the object fill.
use crate::*;

pub(crate) async fn with_fill<T: Send + 'static>(mask: &MaskState, terrain: &TerrainState, polygon: Option<Vec<[f64; 2]>>, f: impl FnOnce(&Mask, &Heights) -> Result<T, String> + Send + 'static) -> Result<T, String> {
	let (m, t) = (mask.0.clone(), terrain.0.clone());
	tauri::async_runtime::spawn_blocking(move || {
		let m = m.lock().unwrap_or_else(PoisonError::into_inner);
		let t = t.lock().unwrap_or_else(PoisonError::into_inner);
		let t = t.as_ref().ok_or("open a heightmap (ASC, WRP, or TB project) first")?;
		let Some(ring) = polygon else { return f(m.as_ref().ok_or("open a mask in the mask view first")?, t) };
		let (sx, sy) = (t.ncols as f64 * t.cellsize, t.nrows as f64 * t.cellsize);
		let (w, h) = m.as_ref().map_or((sx.round() as u32, sy.round() as u32), |m| (m.width, m.height));
		let px: Vec<[f64; 2]> = ring.iter().map(|p| [p[0] / (sx / w as f64), (sy - p[1]) / (sy / h as f64)]).collect();
		f(&Mask::polygon_mask(w, h, &[px]), t)
	})
	.await
	.map_err(|e| e.to_string())?
}

/// Expected object count of a fill before the rules.
#[tauri::command]
pub(crate) async fn fill_estimate(settings: fill::Settings, polygon: Option<Vec<[f64; 2]>>, mask: State<'_, MaskState>, terrain: State<'_, TerrainState>) -> Result<f64, String> {
	let mut settings = settings;
	if polygon.is_some() {
		settings.colors = vec![1];
	}
	with_fill(&mask, &terrain, polygon, move |m, t| Ok(fill::estimate(m, t, &settings))).await
}

/// Binary result: object count u32, truncated u32 (1 when the fill stopped at the limit), objects without a free place u32,
/// then for each object x, y, yaw, pitch, roll, scale (f32) and the recipe entry (u32).
#[tauri::command]
pub(crate) async fn fill_run(app: tauri::AppHandle, settings: fill::Settings, limit: usize, polygon: Option<Vec<[f64; 2]>>, mask: State<'_, MaskState>, terrain: State<'_, TerrainState>) -> Result<Response, String> {
	let mut settings = settings;
	if polygon.is_some() {
		settings.colors = vec![1];
	}
	// The live preview (a window) is short: it has no progress bar, and it does not touch the cancel state of another job.
	let live = settings.window.is_some();
	let mut p: Box<dyn FnMut(f64) -> bool + Send> = if live { Box::new(|_| true) } else { Box::new(reporter(&app)) };
	let r = with_fill(&mask, &terrain, polygon, move |m, t| {
		let r = fill::run_with(m, t, &settings, limit, &mut *p)?;
		let mut b = Vec::with_capacity(12 + r.objects.len() * 28);
		b.extend((r.objects.len() as u32).to_le_bytes());
		b.extend((r.truncated as u32).to_le_bytes());
		b.extend((r.missed as u32).to_le_bytes());
		for o in &r.objects {
			for v in [o.x, o.y, o.yaw, o.pitch, o.roll, o.scale] {
				b.extend(v.to_le_bytes());
			}
			b.extend(o.entry.to_le_bytes());
		}
		Ok(Response::new(b))
	})
	.await;
	if !live {
		job_done(&app);
	}
	r
}

/// The patches of the recipe models for the scatter brush (see fill::Patches): the offset and the part of the area of each model.
#[tauri::command]
pub(crate) async fn fill_patches(settings: fill::Settings) -> Result<fill::Patches, String> {
	tauri::async_runtime::spawn_blocking(move || fill::Patches::new(&settings, &[])).await.map_err(|e| e.to_string())
}

/// The `map` property of each model (see p3d::map_type), for the categories of the Hide Terrain Objects modules. None: the model is
/// not in the model folders, or it has no `map` property.
#[tauri::command]
pub(crate) async fn model_map_types(names: Vec<String>, models: State<'_, Models>) -> Result<Vec<Option<String>>, String> {
	let paths: Vec<_> = {
		let db = models.0.lock().unwrap_or_else(PoisonError::into_inner);
		names.iter().map(|n| db.find(n).map(|p| p.to_path_buf())).collect()
	};
	tauri::async_runtime::spawn_blocking(move || paths.into_iter().map(|p| p.and_then(|p| p3d::map_type(&gltf::read_model(&p).ok()?))).collect())
		.await
		.map_err(|e| e.to_string())
}

/// For each game path of a model: the game path of the file with the same name that the 3D view shows, when no file is at the path.
#[tauri::command]
pub(crate) fn models_other_path(names: Vec<String>, models: State<'_, Models>) -> Vec<Option<String>> {
	let db = models.0.lock().unwrap_or_else(PoisonError::into_inner);
	names.iter().map(|n| db.other_path(n)).collect()
}

#[derive(serde::Serialize)]
pub(crate) struct ScanResult {
	/// Model keys (see `objdb::Db::listed`): the file name, or the game path when the file name is in more than one folder.
	keys: Vec<String>,
	/// Game path of each key, in the order of `keys`.
	paths: Vec<String>,
	/// The object catalog of the configs in the model folders, without the vanilla folder (the UI has it built in), and its warnings.
	catalog: catalog::Catalog,
	notes: Vec<String>,
	textures: usize,
	/// Key and paths of each model name that is in more than one place.
	duplicates: Vec<(String, Vec<String>)>,
}

/// Scan the model folders and keep the result as the object database. The scan uses the scan cache in the data folder (see
/// `objdb::scan_cached`): it lists only the folders that changed after the last scan, and reads the configs only when one of them
/// changed. `full` (the Rescan button) lists all folders again.
#[tauri::command]
pub(crate) async fn scan_models(app: tauri::AppHandle, roots: Vec<String>, full: Option<bool>, models: State<'_, Models>, layers: State<'_, LayerTextures>, data: State<'_, DataDir>) -> Result<ScanResult, String> {
	let roots: Vec<std::path::PathBuf> = roots.iter().map(Into::into).collect();
	let mut p = reporter(&app);
	let (scan_file, catalog_file) = (data.0.join("model_scan.json"), data.0.join("model_catalog.json"));
	// shortcut: a config path with \a3\ is vanilla (built into the UI). A mod folder named a3 would be left out too.
	let db = tauri::async_runtime::spawn_blocking(move || {
		let db = if full == Some(true) { objdb::scan_fresh(&roots, &scan_file, &mut p) } else { objdb::scan_cached(&roots, &scan_file, &mut p) };
		db.map(|db| {
			let c = catalog::of_db_cached(&db, Some("\\a3\\"), &catalog_file);
			(db, c)
		})
	})
	.await
	.map_err(|e| e.to_string());
	job_done(&app);
	// After a cancel, the old model list stays.
	let (db, (catalog, notes)) = db?.ok_or(terrain_core::CANCELLED)?;
	let (keys, paths) = db.listed().into_iter().unzip();
	let r = ScanResult {
		keys,
		paths,
		catalog,
		notes,
		textures: db.texture_count(),
		duplicates: db.duplicates().map(|(k, v)| (k.clone(), v.iter().map(|p| p.display().to_string()).collect())).collect(),
	};
	*models.0.lock().unwrap_or_else(PoisonError::into_inner) = db;
	// A layer texture can have another file now.
	layers.0.lock().unwrap_or_else(PoisonError::into_inner).clear();
	Ok(r)
}

/// Binary result: vertex count u32, group count u32, min and max (6 f32), offset of the binarizer (3 f32), positions (3 f32), normals (3 f32), uvs (2 f32),
/// second uvs (2 f32, zero when the model has no second UV set), "on surface" (1 f32: 1 or 0),
/// then for each group: index count u32, texture path length u32, the path, material path length u32, the path
/// (each path UTF-8, padded to 4 bytes), the indices (u32). At the end: LandContact point count u32, the points (3 f32),
/// then 1 (u32) for a model with `placement = slope`, else 0.
/// Positions are in Arma model space (x right, y up, z forward). `low` selects the least detailed visual LOD.
#[tauri::command]
pub(crate) async fn model_mesh(app: tauri::AppHandle, name: String, low: bool, models: State<'_, Models>) -> Result<Response, String> {
	let path = models
		.0
		.lock()
		.unwrap_or_else(PoisonError::into_inner)
		.find(&name)
		.map(|p| p.to_path_buf())
		.ok_or_else(|| format!("model {name} is not in the model folders"))?;
	work(move || {
		let bytes = gltf::read_model(&path)?;
		let mut m = p3d::mesh(&bytes, low).map_err(|e| format!("{}: {e}", path.display()))?;
		// Proxy models (for example the wire of a fence) become part of the mesh, two levels deep.
		use tauri::Manager;
		let load = |model: &str| {
			let p = app.state::<Models>().0.lock().unwrap_or_else(PoisonError::into_inner).find(model).map(|p| p.to_path_buf())?;
			gltf::read_model(&p).ok()
		};
		p3d::add_proxies(&mut m, low, 2, &load);
		let mut b = Vec::new();
		b.extend((m.positions.len() as u32).to_le_bytes());
		b.extend((m.groups.len() as u32).to_le_bytes());
		let uv1 = if m.uv1.is_empty() { vec![[0.0; 2]; m.positions.len()] } else { m.uv1.clone() };
		let land: Vec<f32> = (0..m.positions.len()).map(|i| if m.clip.get(i).is_some_and(|c| c & p3d::CLIP_LAND_ON != 0) { 1.0 } else { 0.0 }).collect();
		for v in m
			.min
			.iter()
			.chain(&m.max)
			.chain(&m.offset)
			.chain(m.positions.iter().flatten())
			.chain(m.normals.iter().flatten())
			.chain(m.uvs.iter().flatten())
			.chain(uv1.iter().flatten())
			.chain(&land)
		{
			b.extend(v.to_le_bytes());
		}
		for g in &m.groups {
			b.extend((g.indices.len() as u32).to_le_bytes());
			for text in [&g.texture, &g.material] {
				b.extend((text.len() as u32).to_le_bytes());
				b.extend(text.as_bytes());
				b.resize(b.len().next_multiple_of(4), 0);
			}
			for i in &g.indices {
				b.extend(i.to_le_bytes());
			}
		}
		b.extend((m.land_contact.len() as u32).to_le_bytes());
		for v in m.land_contact.iter().flatten() {
			b.extend(v.to_le_bytes());
		}
		b.extend((m.slope as u32).to_le_bytes());
		Ok(b)
	})
	.await
}

/// The footprint, the front, and the roadway LOD of a model (see building.rs).
#[tauri::command]
pub(crate) async fn building_info(name: String, models: State<'_, Models>) -> Result<building::ModelInfo, String> {
	let path = models
		.0
		.lock()
		.unwrap_or_else(PoisonError::into_inner)
		.find(&name)
		.map(|p| p.to_path_buf())
		.ok_or_else(|| format!("model {name} is not in the model folders"))?;
	tauri::async_runtime::spawn_blocking(move || building::model_info(&gltf::read_model(&path)?).map_err(|e| format!("{}: {e}", path.display())))
		.await
		.map_err(|e| e.to_string())?
}

/// The mean color (r, g, b) of a texture (game path below one of the model folders). The shape panel paints a road with it on the satellite image.
#[tauri::command]
pub(crate) async fn texture_mean(path: String, models: State<'_, Models>) -> Result<[u8; 3], String> {
	let file = models
		.0
		.lock()
		.unwrap_or_else(PoisonError::into_inner)
		.file(&path)
		.map(|p| p.to_path_buf())
		.ok_or_else(|| format!("texture {path} is not in the model folders or on the work drive"))?;
	tauri::async_runtime::spawn_blocking(move || {
		let m = sat::Texture::load(&file)?.resized(1);
		Ok([m.rgb[0], m.rgb[1], m.rgb[2]])
	})
	.await
	.map_err(|e| e.to_string())?
}

/// Binary result: a small picture of a texture (PAA, game path): width u32, height u32, then RGBA. It is the smallest mipmap with at least
/// `size` pixels on the longer edge.
#[tauri::command]
pub(crate) async fn texture_thumb(path: String, size: u32, models: State<'_, Models>) -> Result<Response, String> {
	let file = models.0.lock().unwrap_or_else(PoisonError::into_inner).file(&path).ok_or_else(|| format!("texture {path} is not in the model folders or on the work drive"))?;
	work(move || {
		let err = |e: String| format!("{}: {e}", file.display());
		let p = paa::read(&std::fs::read(&file).map_err(|e| err(e.to_string()))?).map_err(err)?;
		let m = p.mips.iter().rev().find(|m| m.width.max(m.height) as u32 >= size).or(p.mips.first()).ok_or_else(|| err("the PAA has no mipmap".into()))?;
		let mut b = Vec::new();
		b.extend((m.width as u32).to_le_bytes());
		b.extend((m.height as u32).to_le_bytes());
		b.extend(sat::decode_dxt_rgba(p.format, m.width as usize, m.height as usize, &m.data).map_err(err)?);
		Ok(b)
	})
	.await
}

/// Binary result: format u32 (1 = DXT1, 5 = DXT5, plus 0x100 when the PAA flag tells that the texture has alpha), mipmap count u32, then for each mipmap: width u16, height u16, size u32, DXT data.
/// The path is a game path (for example `a3\data_f\x_co.paa`) below one of the model folders.
#[tauri::command]
pub(crate) async fn texture(path: String, models: State<'_, Models>, times: State<'_, TextureTimes>) -> Result<Response, String> {
	let file = {
		let db = models.0.lock().unwrap_or_else(PoisonError::into_inner);
		db.file(&path)
			.map(|p| p.to_path_buf())
			.ok_or_else(|| format!("texture {path} is not in the model folders ({} PAA files were found in the scan) or on the work drive", db.texture_count()))?
	};
	let time = std::fs::metadata(&file).and_then(|m| m.modified()).ok();
	times.0.lock().unwrap_or_else(PoisonError::into_inner).insert(path, (file.clone(), time));
	work(move || {
		let p = paa::read(&std::fs::read(&file).map_err(|e| format!("{}: {e}", file.display()))?).map_err(|e| format!("{}: {e}", file.display()))?;
		let mut b = Vec::new();
		b.extend(((if p.format == paa::Format::Dxt1 { 1u32 } else { 5 }) | if p.alpha() { 0x100 } else { 0 }).to_le_bytes());
		b.extend((p.mips.len() as u32).to_le_bytes());
		for m in &p.mips {
			b.extend(m.width.to_le_bytes());
			b.extend(m.height.to_le_bytes());
			b.extend((m.data.len() as u32).to_le_bytes());
			b.extend(&m.data);
		}
		Ok(b)
	})
	.await
}

/// The game paths of the loaded textures whose file changed since the load: a new time of change, another file (after a scan), or no
/// file. The next call does not give them again.
#[tauri::command(async)]
pub(crate) fn textures_changed(models: State<'_, Models>, times: State<'_, TextureTimes>) -> Vec<String> {
	let db = models.0.lock().unwrap_or_else(PoisonError::into_inner);
	let mut t = times.0.lock().unwrap_or_else(PoisonError::into_inner);
	let mut out = Vec::new();
	t.retain(|path, (file, time)| {
		let now = db.file(path).map(|p| p.to_path_buf());
		let same = now.as_ref() == Some(&*file) && std::fs::metadata(&*file).and_then(|m| m.modified()).ok() == *time;
		if !same {
			out.push(path.clone());
		}
		same
	});
	out
}

/// Read a model material (RVMAT, text or binarized) by its game path.
#[tauri::command]
pub(crate) async fn material(path: String, models: State<'_, Models>) -> Result<rvmat::Material, String> {
	let file = models
		.0
		.lock()
		.unwrap_or_else(PoisonError::into_inner)
		.file(&path)
		.map(|p| p.to_path_buf())
		.ok_or_else(|| format!("material {path} is not in the model folders or on the work drive"))?;
	tauri::async_runtime::spawn_blocking(move || {
		let b = std::fs::read(&file).map_err(|e| format!("{}: {e}", file.display()))?;
		rvmat::read_material(&b).map_err(|e| format!("{}: {e}", file.display()))
	})
	.await
	.map_err(|e| e.to_string())?
}
