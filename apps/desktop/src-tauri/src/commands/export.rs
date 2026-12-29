//! Commands of the game export.
use crate::*;

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GameExport {
	#[serde(flatten)]
	settings: game::Settings,
	/// The converter: when set, the tile PNG files are also converted to PAA (see `to_paa`).
	image_to_paa: Option<String>,
	/// Convert all tile PNG files again, also the files with an up-to-date PAA.
	#[serde(default)]
	paa_force: bool,
}

/// Add one part of the object data of `game_export` (a large body comes in parts, see `gameExport` in data.ts). The header `first` starts new data.
#[tauri::command]
pub(crate) async fn game_export_part(request: tauri::ipc::Request<'_>, parts: State<'_, ExportParts>) -> Result<(), String> {
	let body = body_bytes(&request)?;
	let b: &[u8] = &body;
	let mut v = parts.0.lock().unwrap_or_else(PoisonError::into_inner);
	if request.headers().contains_key("first") {
		v.clear();
	}
	v.extend_from_slice(b);
	Ok(())
}

/// Export for the game: tiles, tile RVMAT files, and the WRP (see `game::export`). The settings are JSON in the header `settings` (URI-encoded).
/// Body: object count u32, 12 f32 for each object (the WRP transform), one u32 model index for each object, then the model names
/// (game paths or model keys) as UTF-8 text with one name on each line. Model keys get their game path from the model folders.
#[tauri::command]
pub(crate) async fn game_export(
	app: tauri::AppHandle,
	request: tauri::ipc::Request<'_>,
	models: State<'_, Models>,
	mask: State<'_, MaskState>,
	sat: State<'_, SatState>,
	terrain: State<'_, TerrainState>,
	parts: State<'_, ExportParts>,
) -> Result<game::Report, String> {
	// With the header `parts`: the object data came before in parts (`game_export_part`), and the body is empty.
	let parted = if request.headers().contains_key("parts") {
		std::borrow::Cow::Owned(std::mem::take(&mut *parts.0.lock().unwrap_or_else(PoisonError::into_inner)))
	} else {
		body_bytes(&request)?
	};
	let b: &[u8] = &parted;
	let head = request.headers().get("settings").and_then(|v| v.to_str().ok()).ok_or("game_export needs the header settings")?;
	let ex: GameExport = serde_json::from_str(&percent_decode(head)).map_err(|e| e.to_string())?;
	let data = game::read_objects(b)?;
	// Only the models of objects need a game path. The model list of the project also keeps models without objects.
	let mut used = vec![false; data.names.len()];
	for &m in &data.models {
		used[m] = true;
	}
	let mut ex = ex;
	let paths: Vec<Option<String>> = {
		let db = models.0.lock().unwrap_or_else(PoisonError::into_inner);
		// The layer RVMAT files: add the folder above each game path that the model folders have (a model folder can be P:\a3 and not P:\).
		if let Ok(cfg) = std::fs::read_to_string(&ex.settings.layers_cfg).map_err(|e| e.to_string()).and_then(|t| layers_cfg::parse(&t)) {
			for l in &cfg.layers {
				let depth = l.material.split(['\\', '/']).filter(|p| !p.is_empty()).count();
				if let Some(root) = db.file(&l.material).and_then(|p| p.ancestors().nth(depth).map(Path::to_path_buf)) {
					if !ex.settings.search_roots.contains(&root) {
						ex.settings.search_roots.push(root);
					}
				}
			}
		}
		data.names.iter().zip(&used).map(|(m, &u)| if u { db.game_path(m) } else { None }).collect()
	};
	let missing: Vec<&str> = data.names.iter().zip(&paths).zip(&used).filter(|((m, p), &u)| u && p.is_none() && !m.is_empty()).map(|((m, _), _)| *m).collect();
	if !missing.is_empty() {
		return Err(format!(
			"{} models are not in the model folders, so their game paths are not known: {}",
			missing.len(),
			missing.iter().take(10).copied().collect::<Vec<_>>().join(", ")
		));
	}
	let mut objects = Vec::with_capacity(data.models.len());
	for (transform, &m) in data.transforms.into_iter().zip(&data.models) {
		let model = paths[m].clone().ok_or("an object has a model without a name")?;
		objects.push(wrp::Object { transform, id: 0, model });
	}
	// The objects have their own data now. Release the parts before the long export.
	drop(parted);
	let (mask, sat, terrain) = (mask.0.clone(), sat.0.clone(), terrain.0.clone());
	let mut p = reporter(&app);
	let r = tauri::async_runtime::spawn_blocking(move || {
		let mut rep = {
			let m = mask.lock().unwrap_or_else(PoisonError::into_inner);
			let s = sat.lock().unwrap_or_else(PoisonError::into_inner);
			let t = terrain.lock().unwrap_or_else(PoisonError::into_inner);
			game::export(&ex.settings, m.as_ref().ok_or("open a mask first")?, s.as_ref(), t.as_ref().ok_or("open a heightmap first")?, objects, &mut p)?
		};
		if let Some(exe) = ex.image_to_paa {
			let r = to_paa(&exe, &ex.settings.layers_dir, ex.paa_force, &mut p).map_err(|e| format!("the WRP and the PNG tiles are written, but the PAA conversion stopped: {e}"))?;
			rep.lines.push(paa_line(&r));
			if !r.failed.is_empty() {
				return Err(format!("the WRP and the PNG tiles are written, but {} PAA files are missing:\n{}", r.failed.len(), r.failed.join("\n")));
			}
		}
		Ok(rep)
	})
	.await
	.map_err(|e| e.to_string());
	job_done(&app);
	r?
}

/// Move files into a new folder. Gives the number of files.
#[tauri::command]
pub(crate) async fn move_files(files: Vec<PathBuf>, to: PathBuf) -> Result<usize, String> {
	tauri::async_runtime::spawn_blocking(move || game::move_files(&files, &to)).await.map_err(|e| e.to_string())?
}

/// The path of the converter program. An empty text is the writer of the tool.
fn converter(exe: &str) -> Option<&Path> {
	(!exe.trim().is_empty()).then(|| Path::new(exe))
}

/// Convert the tile PNG files of the layers folder to PAA (see paaconv.rs). `exe`: Pal2PacE.exe or ImageToPAA.exe of the Arma 3 Tools, or an
/// empty text for the writer of the tool. `force`: also the files with an up-to-date PAA.
pub(crate) fn to_paa(exe: &str, dir: &Path, force: bool, progress: terrain_core::Progress) -> Result<paaconv::Report, String> {
	let plan = paaconv::plan(dir, force)?;
	paaconv::convert(converter(exe), &plan, paaconv::workers(), progress)
}

/// One line for the export report.
pub(crate) fn paa_line(r: &paaconv::Report) -> String {
	let (m, s) = ((r.seconds / 60.0) as u64, (r.seconds % 60.0) as u64);
	format!("PAA: {} tile PNG files, {} converted, {} up to date, {} missing ({m}:{s:02}, {} at the same time)", r.found, r.converted, r.skipped, r.failed.len(), paaconv::workers())
}

/// Convert the tile PNG files of the layers folder to PAA without an export (Export page, "Convert to PAA").
#[tauri::command]
pub(crate) async fn layers_paa(app: tauri::AppHandle, exe: String, dir: String, force: bool) -> Result<paaconv::Report, String> {
	let mut p = reporter(&app);
	let r = tauri::async_runtime::spawn_blocking(move || to_paa(&exe, Path::new(&dir), force, &mut p)).await.map_err(|e| e.to_string());
	job_done(&app);
	r?
}

/// Convert one PNG file to PAA (the satout of the Config tab, see paaconv.rs). Pal2PacE writes the PAA next to the PNG.
#[tauri::command]
pub(crate) async fn png_to_paa(exe: String, png: String) -> Result<(), String> {
	tauri::async_runtime::spawn_blocking(move || {
		let plan = paaconv::Plan { todo: vec![PathBuf::from(&png)], found: 1 };
		let r = paaconv::convert(converter(&exe), &plan, 1, &mut |_: f64| true)?;
		match r.failed.into_iter().next() {
			Some(e) => Err(e),
			None => Ok(()),
		}
	})
	.await
	.map_err(|e| e.to_string())?
}

/// The game folder of the satellite tiles in the tile RVMAT files of a layers folder (see rvmat::tile_folder). None: no tile RVMAT.
#[tauri::command(async)]
pub(crate) fn layers_game_folder(dir: String) -> Option<String> {
	rvmat::tile_folder(std::path::Path::new(&dir))
}
