//! Tauri shell of Terrain Tool. The commands read files with the core library and send binary data to the UI.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, PoisonError};
// The locks use `unwrap_or_else(PoisonError::into_inner)`: after a panic in a job, the data stays usable (above all, the project can
// still be saved). With `unwrap`, each later command on that data would fail until a restart.
use tauri::ipc::Response;
use tauri::State;
use terrain_core::height::{self, Heights};
use terrain_core::layers_cfg::LayersCfg;
use terrain_core::mask::{Brush, Mask, Paint, Rect};
use terrain_core::mask_src::{self, Source};
use terrain_core::sat::{self, Sat};
use terrain_core::tilestore::{self, polyline, write_atomic};
use terrain_core::{alb, asc, building, catalog, clutter, deformer, fill, game, gltf, imprint, layers_cfg, lcp, maskblend, mission, objdb, p3d, paa, paaconv, roads, rvmat, shp, ter, tiles, wrp};

/// The object database of the open session.
#[derive(Default)]
struct Models(Mutex<objdb::Db>);

/// The file and its time of change of each texture that the 3D view loaded, by game path. A model scan finds the textures that
/// changed (see `textures_changed`), so that they load again.
#[derive(Default)]
struct TextureTimes(Mutex<HashMap<String, (PathBuf, Option<std::time::SystemTime>)>>);

/// The heights of the open terrain: the height editor, the object fill, and the ASC export use them. Then the stamp image, and the
/// reference heightmap of the Blend brush.
#[derive(Default)]
struct TerrainState(Arc<Mutex<Option<Heights>>>, Mutex<Option<height::Stamp>>, Arc<Mutex<Option<height::Reference>>>);

/// Version of each image (mask, satellite, heights) at the last save into each project folder.
#[derive(Default)]
struct Saved(Mutex<HashMap<(&'static str, PathBuf), u64>>);

/// The layer mask of the mask painter.
#[derive(Default)]
struct MaskState(Arc<Mutex<Option<Mask>>>);

/// The source mask image (RGB) and layers.cfg, before they become the mask of the mask painter (see mask_src.rs in the core library).
/// The third value is true for a project: its source image is the imported mask, and it is made only when a tool needs it (see `mask_source`).
/// Lock order: this state first, then the mask.
#[derive(Default)]
struct MaskInput(Arc<Mutex<MaskIn>>);
type MaskIn = (Option<Source>, Option<LayersCfg>, bool);

/// Make the source mask image of a project from its mask (see `MaskInput`), when it is not in memory yet.
fn mask_source(i: &mut MaskIn, mask: &Mutex<Option<Mask>>) {
	if std::mem::take(&mut i.2) && i.0.is_none() {
		i.0 = mask.lock().unwrap_or_else(PoisonError::into_inner).as_ref().map(Mask::source);
	}
}

/// The satellite image of the satellite painter.
#[derive(Default)]
struct SatState(Arc<Mutex<Option<Sat>>>);

/// The staging layer of the shade imprint (see imprint::Shade). Lock order: this state, then the mask, then the satellite image.
#[derive(Default)]
struct ShadeState(Arc<Mutex<Option<imprint::Shade>>>);

/// The satellite blend staging layer (Paint tab, see maskblend.rs). Lock order: this state, then the mask, then the satellite image.
#[derive(Default)]
struct BlendState(Arc<Mutex<Option<maskblend::MaskBlend>>>);

/// The data folder next to the exe (`TerrainTool_data`): the WebView2 data and the scan cache of the model folders.
struct DataDir(PathBuf);

/// A large result of a command (`open_wrp`) that the UI reads in parts (see `result_part`).
#[derive(Default)]
struct BigResult(Arc<Mutex<Vec<u8>>>);

/// The object data of `game_export` and `imprint` that came in parts (see `game_export_part`).
#[derive(Default)]
struct ExportParts(Mutex<Vec<u8>>);

/// Layer textures for `sat_from_mask`, by game path and size in pixels (resized once).
#[derive(Default)]
struct LayerTextures(Mutex<HashMap<(String, usize), Arc<sat::Texture>>>);

/// Run a job with the open mask on a worker thread.
async fn with_mask<T: Send + 'static>(s: &MaskState, f: impl FnOnce(&mut Mask) -> Result<T, String> + Send + 'static) -> Result<T, String> {
	let m = s.0.clone();
	tauri::async_runtime::spawn_blocking(move || f(m.lock().unwrap_or_else(PoisonError::into_inner).as_mut().ok_or("no mask is open")?))
		.await
		.map_err(|e| e.to_string())?
}

/// Palette index, or -1 for erase.
fn paint(color: i32) -> Paint {
	if color < 0 {
		Paint::Erase
	} else {
		Paint::Color(color as u8)
	}
}

#[derive(serde::Serialize)]
struct MaskInfo {
	width: u32,
	height: u32,
	/// Palette colors. A pixel value is an index in this list.
	colors: Vec<[u8; 3]>,
	/// Layer name of each palette color.
	names: Vec<String>,
	/// Pixels that are not an exact palette color. They got the nearest color.
	inexact: u64,
	warnings: Vec<String>,
	#[serde(rename = "scaledFrom")]
	scaled_from: Option<(u32, u32)>,
}

fn read_cfg(path: &str) -> Result<LayersCfg, String> {
	layers_cfg::parse(&std::fs::read_to_string(path).map_err(|e| format!("{path}: {e}"))?).map_err(|e| format!("{path}: {e}"))
}

/// Make the mask of the mask painter from the source image and layers.cfg. Colors that are not palette colors get the nearest color.
/// The mask replaces the open mask.
fn build_mask(input: &MaskInput, state: &MaskState, sat: &SatState) -> Result<MaskInfo, String> {
	// A mask of another size than the open satellite image is scaled to it (nearest neighbor: the palette indices stay exact).
	let sat_size = sat.0.lock().unwrap_or_else(PoisonError::into_inner).as_ref().map(|s| (s.width, s.height));
	let mut i = input.0.lock().unwrap_or_else(PoisonError::into_inner);
	mask_source(&mut i, &state.0);
	let (Some(src), Some(cfg)) = (i.0.as_ref(), i.1.as_ref()) else {
		return Err("load the mask image and layers.cfg first".into());
	};
	// The old mask stays until the new mask is complete, so that a failed import does not lose it (two masks are in memory for a short time).
	let (mask, inexact, size) = Mask::import_rows(src.rows(), cfg, sat_size)?;
	let info = mask_info(&mask, cfg, inexact, size);
	*state.0.lock().unwrap_or_else(PoisonError::into_inner) = Some(mask);
	Ok(info)
}

/// `size` is the size of the source mask image.
fn mask_info(mask: &Mask, cfg: &LayersCfg, inexact: u64, size: (u32, u32)) -> MaskInfo {
	MaskInfo {
		width: mask.width,
		height: mask.height,
		colors: mask.colors.clone(),
		names: cfg.palette.iter().map(|p| cfg.layers[p.1 as usize].name.clone()).collect(),
		inexact,
		warnings: cfg.warnings.clone(),
		// The size of the source mask when it was scaled to the satellite image.
		scaled_from: (size != (mask.width, mask.height)).then_some(size),
	}
}

/// Run a job with the source mask image and layers.cfg on a worker thread. The source image of a project is made first (see `mask_source`).
async fn with_input<T: Send + 'static>(s: &MaskInput, mask: &MaskState, f: impl FnOnce(&mut MaskIn) -> Result<T, String> + Send + 'static) -> Result<T, String> {
	let (i, m) = (s.0.clone(), mask.0.clone());
	tauri::async_runtime::spawn_blocking(move || {
		let mut i = i.lock().unwrap_or_else(PoisonError::into_inner);
		mask_source(&mut i, &m);
		f(&mut i)
	})
	.await
	.map_err(|e| e.to_string())?
}

/// Read layers.cfg and the mask of a project (PNG), then make the mask. The mask replaces the open mask. The mask.png of a project has
/// only palette colors, so the tool reads it directly as the mask. The source mask image (RGB, 3 bytes for each pixel, with a color
/// count) is made only when a tool needs it (see `mask_source`).
#[tauri::command]
async fn mask_open(path: String, layers_cfg: String, input: State<'_, MaskInput>, state: State<'_, MaskState>, sat: State<'_, SatState>) -> Result<MaskInfo, String> {
	let (i, m, s) = (MaskInput(input.0.clone()), MaskState(state.0.clone()), SatState(sat.0.clone()));
	tauri::async_runtime::spawn_blocking(move || {
		let cfg = read_cfg(&layers_cfg)?;
		let sat_size = s.0.lock().unwrap_or_else(PoisonError::into_inner).as_ref().map(|s| (s.width, s.height));
		let (mask, inexact, size) = Mask::import_sized(Path::new(&path), &cfg, sat_size)?;
		let mut g = i.0.lock().unwrap_or_else(PoisonError::into_inner);
		// A file that is not a plain project mask (colors that are not in the palette, or another size than the satellite image):
		// keep its pixels as the source image, as an import does.
		let plain = inexact == 0 && size == (mask.width, mask.height);
		// Free the old image first.
		g.0 = None;
		if !plain {
			g.0 = Some(Source::read(Path::new(&path))?);
		}
		g.2 = plain;
		let info = mask_info(&mask, &cfg, inexact, size);
		g.1 = Some(cfg);
		*m.0.lock().unwrap_or_else(PoisonError::into_inner) = Some(mask);
		Ok(info)
	})
	.await
	.map_err(|e| e.to_string())?
}

#[derive(serde::Serialize)]
struct CfgInfo {
	/// Palette colors.
	colors: Vec<[u8; 3]>,
	/// Layer name of each palette color.
	names: Vec<String>,
	warnings: Vec<String>,
}

/// Read layers.cfg for the mask. It replaces the open layers.cfg. The mask stays the same until `mask_build`.
#[tauri::command]
async fn mask_load_cfg(path: String, input: State<'_, MaskInput>) -> Result<CfgInfo, String> {
	let i = input.0.clone();
	tauri::async_runtime::spawn_blocking(move || {
		let cfg = read_cfg(&path)?;
		let info = CfgInfo {
			colors: cfg.palette.iter().map(|p| p.0).collect(),
			names: cfg.palette.iter().map(|p| cfg.layers[p.1 as usize].name.clone()).collect(),
			warnings: cfg.warnings.clone(),
		};
		i.lock().unwrap_or_else(PoisonError::into_inner).1 = Some(cfg);
		Ok(info)
	})
	.await
	.map_err(|e| e.to_string())?
}

#[derive(serde::Serialize)]
struct SourceInfo {
	width: u32,
	height: u32,
	/// Number of different colors in the image.
	colors: usize,
}

/// Read the source mask image (PNG or BMP) into memory. It replaces the open source image. The mask stays the same until `mask_build`.
#[tauri::command]
async fn mask_load_image(path: String, input: State<'_, MaskInput>) -> Result<SourceInfo, String> {
	let i = input.0.clone();
	tauri::async_runtime::spawn_blocking(move || {
		let mut i = i.lock().unwrap_or_else(PoisonError::into_inner);
		// Free the old image first.
		i.0 = None;
		i.2 = false;
		let src = Source::read(Path::new(&path))?;
		let info = SourceInfo {
			width: src.width,
			height: src.height,
			colors: src.hist.len(),
		};
		i.0 = Some(src);
		Ok(info)
	})
	.await
	.map_err(|e| e.to_string())?
}

/// Compare the colors of the source mask image with the palette of layers.cfg.
#[tauri::command]
async fn mask_check(input: State<'_, MaskInput>, state: State<'_, MaskState>) -> Result<mask_src::Check, String> {
	with_input(&input, &state, |i| match (&i.0, &i.1) {
		(Some(src), Some(cfg)) => Ok(src.check(cfg)),
		_ => Err("load the mask image and layers.cfg first".into()),
	})
	.await
}

/// Change colors of the source mask image in memory. Returns the number of changed pixels.
#[tauri::command]
async fn mask_remap(moves: Vec<mask_src::Move>, input: State<'_, MaskInput>, state: State<'_, MaskState>) -> Result<u64, String> {
	with_input(&input, &state, move |i| Ok(i.0.as_mut().ok_or("load the mask image first")?.remap(&moves))).await
}

/// Plan to snap the colors of the source mask image to its main colors. See Source::clean_plan.
#[tauri::command]
async fn mask_clean_plan(tolerance: f32, min_share: f64, input: State<'_, MaskInput>, state: State<'_, MaskState>) -> Result<mask_src::CleanPlan, String> {
	with_input(&input, &state, move |i| Ok(i.0.as_ref().ok_or("load the mask image first")?.clean_plan(tolerance, min_share))).await
}

/// Plan to group the colors of the source mask image into a number of groups. See Source::group_plan.
#[tauri::command]
async fn mask_group_plan(groups: usize, input: State<'_, MaskInput>, state: State<'_, MaskState>) -> Result<mask_src::CleanPlan, String> {
	with_input(&input, &state, move |i| Ok(i.0.as_ref().ok_or("load the mask image first")?.group_plan(groups))).await
}

/// Change the layers of the open mask, as one undo step (see Mask::remap). `map`: the new palette index of each palette index.
#[tauri::command]
async fn mask_remap_layers(map: Vec<u8>, state: State<'_, MaskState>) -> Result<Option<Rect>, String> {
	with_mask(&state, move |m| m.remap(&map)).await
}

/// The number of pixels of each palette index of the open mask.
#[tauri::command]
async fn mask_counts(state: State<'_, MaskState>) -> Result<Vec<u64>, String> {
	with_mask(&state, |m| Ok(m.counts())).await
}

/// Write a new layers.cfg (see layers_cfg::write).
// A command without async runs on the main thread. A slow disk or a lock on the main thread stops the keyboard and mouse input of the
// window (the key releases come late, and the camera keeps its move). Thus each command with file access or a lock is async.
#[tauri::command(async)]
fn layers_cfg_write(path: String, layers: Vec<layers_cfg::NewLayer>) -> Result<(), String> {
	write_atomic(Path::new(&path), layers_cfg::write(&layers)?.as_bytes())
}

/// The vanilla ground materials in the model folders, for a new layers.cfg (see Db::vanilla_layer_materials).
#[tauri::command(async)]
fn vanilla_layer_materials(models: State<'_, Models>) -> Vec<String> {
	models.0.lock().unwrap_or_else(PoisonError::into_inner).vanilla_layer_materials()
}

/// The count of the undo steps that each image removed for its memory limit (see Store::dropped). Null: the image is not open.
#[derive(serde::Serialize)]
struct Dropped {
	mask: Option<u64>,
	sat: Option<u64>,
	heights: Option<u64>,
}

/// For the undo list of the UI: see Editor.trimImages.
#[tauri::command]
async fn undo_dropped(mask: State<'_, MaskState>, sat: State<'_, SatState>, terrain: State<'_, TerrainState>) -> Result<Dropped, String> {
	Ok(Dropped {
		mask: mask.0.lock().unwrap_or_else(PoisonError::into_inner).as_ref().map(|x| x.s.dropped),
		sat: sat.0.lock().unwrap_or_else(PoisonError::into_inner).as_ref().map(|x| x.s.dropped),
		heights: terrain.0.lock().unwrap_or_else(PoisonError::into_inner).as_ref().map(|x| x.s.dropped),
	})
}

/// The undo memory limits in MB (Settings tab) of the satellite image, the mask, and the heights. The images that open next take them,
/// and the open images too: the new limit applies at their next change.
#[tauri::command(async)]
fn set_undo_limits(sat_mb: usize, mask_mb: usize, heights_mb: usize, mask: State<'_, MaskState>, sat: State<'_, SatState>, terrain: State<'_, TerrainState>) {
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

/// True when the open mask has changes (undo steps). `mask_build` replaces them.
#[tauri::command(async)]
fn mask_edited(state: State<'_, MaskState>) -> bool {
	state.0.lock().unwrap_or_else(PoisonError::into_inner).as_ref().is_some_and(|m| m.can_undo())
}

/// Make the mask of the mask painter from the source image and layers.cfg. The mask replaces the open mask.
#[tauri::command]
async fn mask_build(input: State<'_, MaskInput>, state: State<'_, MaskState>, sat: State<'_, SatState>) -> Result<MaskInfo, String> {
	let (i, m, s) = (MaskInput(input.0.clone()), MaskState(state.0.clone()), SatState(sat.0.clone()));
	tauri::async_runtime::spawn_blocking(move || build_mask(&i, &m, &s)).await.map_err(|e| e.to_string())?
}

#[derive(serde::Serialize)]
struct LayerDetail {
	/// The `_co` texture of each layer (game path), empty when the layer RVMAT is not in the model folders.
	co: Vec<String>,
	/// The layer of each palette color (the mask pixel value).
	palette: Vec<u8>,
	/// Diffuse and texture repeat of the first layer: the tile RVMAT files of the game export use them for all layers.
	diffuse: f64,
	repeat: f64,
	/// Layers whose RVMAT did not load, with the reason.
	missing: Vec<String>,
	/// The mid detail texture (midDetailTexture of the world in the map config.cpp, else the vanilla one).
	mid: String,
	/// terrainBlendMaxDarkenCoef and terrainBlendMaxBrightenCoef of the world: how much the layer textures can change the satellite color.
	/// shortcut: 0.35 without a value (the value of the user's maps), the CAWorld default is not checked.
	blend: [f64; 2],
	/// The sea color (r, g, b, 0 to 1) from waterTexture of the world in the map config.cpp, when it is a procedural color.
	water: Option<[f64; 3]>,
	/// The clutter of each layer (CfgSurfaces in the map config.cpp), none without a config.cpp.
	clutter: Option<terrain_core::clutter::LayerClutter>,
	/// The name and the RVMAT (game path) of each layer, in the order of `co`.
	names: Vec<String>,
	materials: Vec<String>,
}

/// The vanilla map configs (below a3\map_* in the model folders) for the clutter of vanilla ground textures. They are read once, and again
/// when the list of configs changes (a new scan of the model folders).
fn vanilla_configs(db: &objdb::Db) -> Arc<Vec<clutter::Vanilla>> {
	static CACHE: Mutex<Option<(Vec<PathBuf>, Arc<Vec<clutter::Vanilla>>)>> = Mutex::new(None);
	let paths: Vec<PathBuf> = db.configs.iter().filter(|p| clutter::vanilla_folder(&p.to_string_lossy()).is_some()).cloned().collect();
	let mut c = CACHE.lock().unwrap_or_else(PoisonError::into_inner);
	match &*c {
		Some((p, v)) if *p == paths => v.clone(),
		_ => {
			let v = Arc::new(clutter::load_vanilla(&paths));
			*c = Some((paths, v.clone()));
			v
		}
	}
}

/// The ground detail textures of layers.cfg for the 3D view. The layer RVMAT files are found in the model folders.
/// `config`: the text of the map config.cpp to use (the Config tab before a save). Without it, the tool reads config.cpp from the disk.
#[tauri::command]
async fn layer_detail(layers_cfg: String, config: Option<String>, models: State<'_, Models>) -> Result<LayerDetail, String> {
	let cfg = layers_cfg::parse(&std::fs::read_to_string(&layers_cfg).map_err(|e| format!("{layers_cfg}: {e}"))?).map_err(|e| format!("{layers_cfg}: {e}"))?;
	let db = models.0.lock().unwrap_or_else(PoisonError::into_inner);
	let mut missing = Vec::new();
	let mats: Vec<Option<rvmat::LayerMat>> = cfg
		.layers
		.iter()
		.map(|l| {
			let r = db
				.file(&l.material)
				.ok_or("not in the model folders".to_string())
				.and_then(|p| std::fs::read(p).map_err(|e| e.to_string()))
				.and_then(|b| rvmat::parse_layer(&b));
			r.map_err(|e| missing.push(format!("{}: {} ({e})", l.name, l.material))).ok()
		})
		.collect();
	let first = mats.first().cloned().flatten();
	// The map config.cpp is in the folder of layers.cfg or in a parent folder (bro_laguna: data\Layers.cfg and config.cpp).
	let text = config.or_else(|| Path::new(&layers_cfg).ancestors().skip(1).take(3).map(|d| d.join("config.cpp")).find(|p| p.is_file()).and_then(|p| std::fs::read(p).ok()).map(|b| String::from_utf8_lossy(&b).into_owned()));
	let root = text.as_deref().and_then(|t| terrain_core::cfg::parse(t).ok());
	// The last world class that sets the value (the map class comes after its parents).
	let world = |k: &str| root.as_ref().and_then(|c| c.class("CfgWorlds")).and_then(|w| w.classes().filter_map(|w| w.str(k)).last().map(str::to_string));
	let mid = world("midDetailTexture").unwrap_or_else(|| "a3\\map_data\\middle_mco.paa".into());
	let num = |k: &str| root.as_ref().and_then(|c| c.class("CfgWorlds")).and_then(|w| w.classes().filter_map(|w| w.nums(k).and_then(|n| n.first().copied())).filter(|n| n.is_finite()).last());
	let blend = [num("terrainBlendMaxDarkenCoef").unwrap_or(0.35), num("terrainBlendMaxBrightenCoef").unwrap_or(0.35)];
	let water = world("waterTexture").and_then(|t| rvmat::proc_color(&t));
	let co: Vec<String> = mats.iter().map(|m| m.as_ref().map_or(String::new(), |m| m.co.clone())).collect();
	// A surface matches the _co texture or the RVMAT file name of a layer.
	let files: Vec<Vec<String>> = co.iter().zip(&cfg.layers).map(|(c, l)| vec![c.clone(), l.material.clone()]).collect();
	if root.is_none() {
		if let Some(Err(e)) = text.as_deref().map(terrain_core::cfg::parse) {
			missing.push(format!("clutter: config.cpp ({e})"));
		}
	}
	let (mut layers, grid) = root.as_ref().map_or_else(|| (vec![None; files.len()], None), |r| clutter::layer_surfaces(r, &files));
	// A layer that has no surface in the map config (or no map config), with a vanilla ground texture (a3\map_*): the clutter of the
	// vanilla map configs.
	let vanilla = |f: &Vec<String>| f.iter().any(|p| clutter::vanilla_folder(p).is_some());
	if layers.iter().zip(&files).any(|(l, f)| l.is_none() && vanilla(f)) {
		let v = vanilla_configs(&db);
		for (l, f) in layers.iter_mut().zip(&files) {
			if l.is_none() && vanilla(f) {
				*l = clutter::vanilla_clutter(&v, f);
			}
		}
	}
	let clutter = (root.is_some() || layers.iter().any(Option::is_some)).then(|| clutter::LayerClutter { layers: layers.into_iter().map(Option::unwrap_or_default).collect(), grid });
	Ok(LayerDetail {
		mid,
		blend,
		water,
		clutter,
		co,
		names: cfg.layers.iter().map(|l| l.name.clone()).collect(),
		materials: cfg.layers.iter().map(|l| l.material.clone()).collect(),
		palette: cfg.palette.iter().map(|p| p.1).collect(),
		diffuse: first.as_ref().map_or(1.0, |m| m.diffuse),
		repeat: first.as_ref().map_or(5.0, |m| m.repeat),
		missing,
	})
}

/// Binary result: w x h palette indices, row by row. 255 is outside the image. See `Mask::region`.
#[tauri::command]
async fn mask_region(level: u32, x: u32, y: u32, w: u32, h: u32, state: State<'_, MaskState>) -> Result<Response, String> {
	with_mask(&state, move |m| Ok(Response::new(m.region(level, x, y, w, h)))).await
}

/// Paint lines of dabs through the points. The result is the changed area or null.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn mask_paint(points: Vec<[f64; 2]>, radius: f64, hardness: f64, opacity: f64, color: i32, seed: u32, state: State<'_, MaskState>) -> Result<Option<Rect>, String> {
	let b = Brush {
		radius,
		hardness,
		opacity,
		paint: paint(color),
	};
	with_mask(&state, move |m| Ok(polyline(&points, |a, z| m.line(a, z, &b, seed)))).await
}

/// End the brush stroke. The stroke is one undo step.
#[tauri::command]
async fn mask_end_stroke(state: State<'_, MaskState>) -> Result<(), String> {
	with_mask(&state, |m| {
		m.end_step();
		Ok(())
	})
	.await
}

/// The outline of the mask region at a pixel (pixel corners, see Mask::outline).
#[tauri::command]
async fn mask_outline(x: u32, y: u32, state: State<'_, MaskState>) -> Result<Vec<[f64; 2]>, String> {
	with_mask(&state, move |m| Ok(m.outline(x, y))).await
}

#[tauri::command]
async fn mask_fill(x: u32, y: u32, color: i32, state: State<'_, MaskState>) -> Result<Option<Rect>, String> {
	with_mask(&state, move |m| Ok(m.fill(x, y, paint(color)))).await
}

#[tauri::command]
async fn mask_polygon(points: Vec<[f64; 2]>, color: i32, state: State<'_, MaskState>) -> Result<Option<Rect>, String> {
	with_mask(&state, move |m| Ok(m.polygon(&points, paint(color)))).await
}

/// Paint the mask where the terrain (at the center of each mask pixel) is at `height` or above (`above`), or below it. One undo step.
#[tauri::command]
async fn mask_by_height(height: f64, above: bool, color: i32, mask: State<'_, MaskState>, terrain: State<'_, TerrainState>) -> Result<Option<Rect>, String> {
	let (m, t) = (mask.0.clone(), terrain.0.clone());
	tauri::async_runtime::spawn_blocking(move || {
		// The lock order of all jobs: mask, satellite image, terrain.
		let mut m = m.lock().unwrap_or_else(PoisonError::into_inner);
		let m = m.as_mut().ok_or("open a mask first")?;
		let t = t.lock().unwrap_or_else(PoisonError::into_inner);
		let t = t.as_ref().ok_or("open a heightmap first")?;
		let top = t.nrows as f64 * t.cellsize;
		let (kx, ky) = (t.ncols as f64 * t.cellsize / m.width as f64, top / m.height as f64);
		Ok(m.paint_where(paint(color), |x, y| (t.at((x as f64 + 0.5) * kx, top - (y as f64 + 0.5) * ky) >= height) == above))
	})
	.await
	.map_err(|e| e.to_string())?
}

/// Paint the satellite image under the last mask change (see Sat::from_mask). `textures`: the game path of the texture of each palette
/// index ("" for none); `repeat`: the texture repeat in image pixels. One undo step of the satellite image.
#[tauri::command]
async fn sat_from_mask(textures: Vec<String>, repeat: f64, mask: State<'_, MaskState>, sat: State<'_, SatState>, models: State<'_, Models>, cache: State<'_, LayerTextures>) -> Result<Option<Rect>, String> {
	let tex = layer_textures(&textures, repeat, &models, &cache).await?;
	let (m, s) = (mask.0.clone(), sat.0.clone());
	tauri::async_runtime::spawn_blocking(move || {
		let m = m.lock().unwrap_or_else(PoisonError::into_inner);
		let m = m.as_ref().ok_or("open a mask first")?;
		let mut s = s.lock().unwrap_or_else(PoisonError::into_inner);
		Ok(s.as_mut().ok_or("open a satellite image first")?.from_mask(m, &tex, repeat))
	})
	.await
	.map_err(|e| e.to_string())?
}

/// Set the satellite blend staging layer (see maskblend.rs): the texture of each palette index ("" for none), the repeat in image
/// pixels, the opacity and the mode of each palette index, and the opacity of the layer. `on` false removes it. The result is the area
/// of the preview to show again (the whole image), or None when there was no preview.
#[tauri::command]
async fn mask_blend_set(textures: Vec<String>, repeat: f64, layers: Vec<maskblend::LayerBlend>, opacity: f32, on: bool, blend: State<'_, BlendState>, sat: State<'_, SatState>, models: State<'_, Models>, cache: State<'_, LayerTextures>) -> Result<Option<Rect>, String> {
	let tex = if on { layer_textures(&textures, repeat, &models, &cache).await? } else { Vec::new() };
	if on && tex.iter().all(Option::is_none) {
		return Err("no ground textures: select the map folder (layers.cfg) and scan the model folders with the layer RVMAT files".into());
	}
	let (blend, sat) = (blend.0.clone(), sat.0.clone());
	tauri::async_runtime::spawn_blocking(move || {
		let mut b = blend.lock().unwrap_or_else(PoisonError::into_inner);
		let was = b.is_some();
		*b = on.then(|| maskblend::MaskBlend::new(&tex, layers, opacity, repeat));
		let s = sat.lock().unwrap_or_else(PoisonError::into_inner);
		let s = s.as_ref().ok_or("open a satellite image first")?;
		Ok((was || on).then_some([0, 0, s.width, s.height]))
	})
	.await
	.map_err(|e| e.to_string())?
}

/// Paint the satellite blend into the satellite image (one undo step), then remove the staging layer. The result is the changed area.
#[tauri::command]
async fn mask_blend_apply(blend: State<'_, BlendState>, mask: State<'_, MaskState>, sat: State<'_, SatState>) -> Result<Option<Rect>, String> {
	let (blend, mask, sat) = (blend.0.clone(), mask.0.clone(), sat.0.clone());
	tauri::async_runtime::spawn_blocking(move || {
		let mut b = blend.lock().unwrap_or_else(PoisonError::into_inner);
		let m = mask.lock().unwrap_or_else(PoisonError::into_inner);
		let m = m.as_ref().ok_or("open a mask first")?;
		let mut s = sat.lock().unwrap_or_else(PoisonError::into_inner);
		let s = s.as_mut().ok_or("open a satellite image first")?;
		let Some(layer) = b.as_ref() else { return Ok(None) };
		let r = layer.apply(s, m);
		*b = None;
		Ok(r)
	})
	.await
	.map_err(|e| e.to_string())?
}

/// Paint the satellite image with the ground texture of the mask layer of each pixel: inside the polygons (pixel coordinates), or the
/// whole image without polygons. One undo step.
#[tauri::command]
async fn sat_paint_mask(textures: Vec<String>, repeat: f64, rings: Option<Vec<Vec<[f64; 2]>>>, mask: State<'_, MaskState>, sat: State<'_, SatState>, models: State<'_, Models>, cache: State<'_, LayerTextures>) -> Result<Option<Rect>, String> {
	let tex = layer_textures(&textures, repeat, &models, &cache).await?;
	if tex.iter().all(Option::is_none) {
		return Err("no ground textures: select the map folder (layers.cfg) and scan the model folders with the layer RVMAT files".into());
	}
	let (m, s) = (mask.0.clone(), sat.0.clone());
	tauri::async_runtime::spawn_blocking(move || {
		let m = m.lock().unwrap_or_else(PoisonError::into_inner);
		let m = m.as_ref().ok_or("open a mask first")?;
		let mut s = s.lock().unwrap_or_else(PoisonError::into_inner);
		Ok(s.as_mut().ok_or("open a satellite image first")?.paint_from_mask(m, &tex, repeat, rings.as_deref()))
	})
	.await
	.map_err(|e| e.to_string())?
}

/// The ground texture of each palette index, at the size of one repeat (`repeat` pixels). None without a texture (or when its file is
/// not in the model folders). The textures stay in the cache.
async fn layer_textures(textures: &[String], repeat: f64, models: &State<'_, Models>, cache: &State<'_, LayerTextures>) -> Result<Vec<Option<Arc<sat::Texture>>>, String> {
	let size = repeat.round().clamp(1.0, 4096.0) as usize;
	let mut tex = Vec::new();
	for path in textures {
		let key = (path.to_ascii_lowercase(), size);
		let have = cache.0.lock().unwrap_or_else(PoisonError::into_inner).get(&key).cloned();
		let file = models.0.lock().unwrap_or_else(PoisonError::into_inner).file(path).map(|p| p.to_path_buf());
		let t = match (have, file) {
			_ if path.is_empty() => None,
			(Some(t), _) => Some(t),
			(None, None) => None,
			(None, Some(file)) => {
				let t = Arc::new(
					tauri::async_runtime::spawn_blocking(move || sat::Texture::load(&file).map(|t| t.resized(size)))
						.await
						.map_err(|e| e.to_string())??,
				);
				cache.0.lock().unwrap_or_else(PoisonError::into_inner).insert(key, t.clone());
				Some(t)
			}
		};
		tex.push(t);
	}
	Ok(tex)
}

/// Paint the inside of each polygon (pixel coordinates), as one undo step.
#[tauri::command]
async fn mask_polygons(rings: Vec<Vec<[f64; 2]>>, color: i32, state: State<'_, MaskState>) -> Result<Option<Rect>, String> {
	with_mask(&state, move |m| Ok(m.polygons(&rings, paint(color)))).await
}

/// The game tiles of the open mask, as the export makes them (see tiles::Layout). The mask must be square.
fn tile_layout(m: &Mask, tile_px: u32, overlap_px: u32) -> Result<tiles::Layout, String> {
	if m.width != m.height {
		return Err(format!("the mask must be square. It is {} x {} px.", m.width, m.height));
	}
	tiles::Layout::new(m.width, tile_px, overlap_px, 1.0)
}

/// The layer number of each palette index of the mask: the nearest color of layers.cfg, as the export finds it.
fn palette_layers(m: &Mask, cfg: &LayersCfg) -> Vec<u8> {
	m.colors.iter().map(|&c| cfg.nearest(c)).collect()
}

#[derive(serde::Serialize)]
struct TileCheck {
	/// Layer names of layers.cfg (index: layer number).
	names: Vec<String>,
	tiles: Vec<tiles::TileLayers>,
}

/// The layers of each game tile (a tile can have 6 at most).
#[tauri::command]
async fn mask_tile_check(tile_px: u32, overlap_px: u32, layers_cfg: String, state: State<'_, MaskState>) -> Result<TileCheck, String> {
	let cfg = read_cfg(&layers_cfg)?;
	with_mask(&state, move |m| {
		let l = tile_layout(m, tile_px, overlap_px)?;
		Ok(TileCheck {
			names: cfg.layers.iter().map(|x| x.name.clone()).collect(),
			tiles: m.tile_layers(&l, &palette_layers(m, &cfg)),
		})
	})
	.await
}

#[derive(serde::Serialize)]
struct TileFix {
	rect: Option<Rect>,
	/// The tiles that still have more than 6 layers.
	left: Vec<tiles::TileLayers>,
}

/// Fix the tiles with more than 6 layers, as one undo step (see Mask::fix_tiles). `tile` and `layers`: replace these layer numbers in
/// one tile. Without them: replace the layers with the fewest pixels in each tile with too many layers.
#[tauri::command]
async fn mask_tile_fix(tile_px: u32, overlap_px: u32, layers_cfg: String, tile: Option<[u32; 2]>, layers: Option<Vec<u8>>, state: State<'_, MaskState>) -> Result<TileFix, String> {
	let cfg = read_cfg(&layers_cfg)?;
	with_mask(&state, move |m| {
		let l = tile_layout(m, tile_px, overlap_px)?;
		let layer = palette_layers(m, &cfg);
		let only = tile.zip(layers.as_deref()).map(|(t, v)| (t[0], t[1], v));
		let (rect, left) = m.fix_tiles(&l, &layer, 6, only);
		Ok(TileFix { rect, left })
	})
	.await
}

#[tauri::command]
async fn mask_undo(redo: bool, state: State<'_, MaskState>) -> Result<Option<Rect>, String> {
	with_mask(&state, move |m| Ok(if redo { m.redo() } else { m.undo() })).await
}

/// Run a job with the open mask and the open terrain on a worker thread.
/// With a polygon (local meters), the area is the polygon, not the mask colors: the fill uses a mask with 1 inside the polygon,
/// with the size of the open mask, or 1 m pixels without a mask.
// Cancel flag of the long jobs (fill, export for the game, model scan).
// shortcut: one flag for all jobs, so Cancel stops each job that runs. Use one flag for each job if jobs run at the same time.
static CANCEL: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// Progress of a long job: sends the event `progress` (0 to 1, at most 10 times a second) and returns false after a cancel.
fn reporter(app: &tauri::AppHandle) -> impl FnMut(f64) -> bool + Send + 'static {
	use tauri::Emitter;
	CANCEL.store(false, std::sync::atomic::Ordering::Relaxed);
	let app = app.clone();
	let mut last: Option<std::time::Instant> = None;
	move |v| {
		if last.is_none_or(|t| t.elapsed().as_millis() >= 100) {
			let _ = app.emit("progress", v);
			last = Some(std::time::Instant::now());
		}
		!CANCEL.load(std::sync::atomic::Ordering::Relaxed)
	}
}

/// The end of a long job (also after an error): the UI hides the progress bar.
fn job_done(app: &tauri::AppHandle) {
	use tauri::Emitter;
	let _ = app.emit("progress", 1.0);
}

/// Close the open map: the heights, the stamp, the Blend reference, the source mask image, layers.cfg, the mask, the satellite image, and the save versions. The model folders stay.
/// The window loads the UI again after this ("New map": as a new start).
#[tauri::command(async)]
fn reset_state(terrain: State<'_, TerrainState>, input: State<'_, MaskInput>, mask: State<'_, MaskState>, sat: State<'_, SatState>, shade: State<'_, ShadeState>, blend: State<'_, BlendState>, saved: State<'_, Saved>) {
	*shade.0.lock().unwrap_or_else(PoisonError::into_inner) = None;
	*blend.0.lock().unwrap_or_else(PoisonError::into_inner) = None;
	*input.0.lock().unwrap_or_else(PoisonError::into_inner) = (None, None, false);
	*terrain.0.lock().unwrap_or_else(PoisonError::into_inner) = None;
	*terrain.1.lock().unwrap_or_else(PoisonError::into_inner) = None;
	*terrain.2.lock().unwrap_or_else(PoisonError::into_inner) = None;
	*mask.0.lock().unwrap_or_else(PoisonError::into_inner) = None;
	*sat.0.lock().unwrap_or_else(PoisonError::into_inner) = None;
	saved.0.lock().unwrap_or_else(PoisonError::into_inner).clear();
}

/// For each path: the file or folder exists.
#[tauri::command(async)]
fn paths_exist(paths: Vec<String>) -> Vec<bool> {
	paths.iter().map(|p| Path::new(p).exists()).collect()
}

/// Cancel the long job that runs.
#[tauri::command]
fn cancel_job() {
	CANCEL.store(true, std::sync::atomic::Ordering::Relaxed);
}

async fn with_fill<T: Send + 'static>(mask: &MaskState, terrain: &TerrainState, polygon: Option<Vec<[f64; 2]>>, f: impl FnOnce(&Mask, &Heights) -> Result<T, String> + Send + 'static) -> Result<T, String> {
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
async fn fill_estimate(settings: fill::Settings, polygon: Option<Vec<[f64; 2]>>, mask: State<'_, MaskState>, terrain: State<'_, TerrainState>) -> Result<f64, String> {
	let mut settings = settings;
	if polygon.is_some() {
		settings.colors = vec![1];
	}
	with_fill(&mask, &terrain, polygon, move |m, t| Ok(fill::estimate(m, t, &settings))).await
}

/// Binary result: object count u32, truncated u32 (1 when the fill stopped at the limit),
/// then for each object x, y, yaw, pitch, roll, scale (f32) and the recipe entry (u32).
#[tauri::command]
async fn fill_run(app: tauri::AppHandle, settings: fill::Settings, limit: usize, polygon: Option<Vec<[f64; 2]>>, mask: State<'_, MaskState>, terrain: State<'_, TerrainState>) -> Result<Response, String> {
	let mut settings = settings;
	if polygon.is_some() {
		settings.colors = vec![1];
	}
	let mut p = reporter(&app);
	let r = with_fill(&mask, &terrain, polygon, move |m, t| {
		let r = fill::run_with(m, t, &settings, limit, &mut p)?;
		let mut b = Vec::with_capacity(8 + r.objects.len() * 28);
		b.extend((r.objects.len() as u32).to_le_bytes());
		b.extend((r.truncated as u32).to_le_bytes());
		for o in &r.objects {
			for v in [o.x, o.y, o.yaw, o.pitch, o.roll, o.scale] {
				b.extend(v.to_le_bytes());
			}
			b.extend(o.entry.to_le_bytes());
		}
		Ok(Response::new(b))
	})
	.await;
	job_done(&app);
	r
}

/// The least-cost path from a to b (local meters) on the open heights, with the cost factors of the mask layers when a mask is open.
#[tauri::command]
async fn path_segment(app: tauri::AppHandle, a: [f64; 2], b: [f64; 2], settings: lcp::Settings, mask: State<'_, MaskState>, terrain: State<'_, TerrainState>) -> Result<lcp::Path, String> {
	let (m, t) = (mask.0.clone(), terrain.0.clone());
	let mut p = reporter(&app);
	let r = tauri::async_runtime::spawn_blocking(move || {
		// The same lock order as with_fill: the mask, then the heights.
		let m = m.lock().unwrap_or_else(PoisonError::into_inner);
		let t = t.lock().unwrap_or_else(PoisonError::into_inner);
		let t = t.as_ref().ok_or("open a heightmap first")?;
		lcp::path(t, m.as_ref(), &settings, a, b, &mut p)
	})
	.await
	.map_err(|e| e.to_string())
	.and_then(|r| r);
	job_done(&app);
	r
}

/// Write the mask as one RGB PNG with the palette colors. Without a mask (no layers.cfg), write the source mask image.
#[tauri::command]
async fn mask_export(path: String, input: State<'_, MaskInput>, state: State<'_, MaskState>) -> Result<(), String> {
	let (i, m) = (input.0.clone(), state.0.clone());
	tauri::async_runtime::spawn_blocking(move || {
		let i = i.lock().unwrap_or_else(PoisonError::into_inner);
		if let Some(mask) = m.lock().unwrap_or_else(PoisonError::into_inner).as_ref() {
			return mask.export_png(Path::new(&path));
		}
		i.0.as_ref().ok_or("no mask is open")?.export_png(Path::new(&path))
	})
	.await
	.map_err(|e| e.to_string())?
}

/// Run a job with the open satellite image on a worker thread.
async fn with_sat<T: Send + 'static>(s: &SatState, f: impl FnOnce(&mut Sat) -> Result<T, String> + Send + 'static) -> Result<T, String> {
	let m = s.0.clone();
	tauri::async_runtime::spawn_blocking(move || f(m.lock().unwrap_or_else(PoisonError::into_inner).as_mut().ok_or("no satellite image is open")?))
		.await
		.map_err(|e| e.to_string())?
}

/// Binary result: the preview of the satout border at the south-east map corner, size x size RGBA pixels (see `tiles::satout_preview`).
/// `path`: the satout (PAA or PNG). `fade_px`: the fade distance in satellite image pixels.
#[tauri::command]
async fn satout_preview(path: String, fade_px: f64, size: u32, state: State<'_, SatState>) -> Result<Response, String> {
	let t = tauri::async_runtime::spawn_blocking(move || sat::Texture::load(Path::new(&path))).await.map_err(|e| e.to_string())??;
	with_sat(&state, move |s| {
		let b = tiles::SatoutBorder { texture: &t, fade_px };
		Ok(Response::new(tiles::satout_preview(&b, s.width, size, |x, y| s.get(x, y))))
	})
	.await
}

/// Read the satellite image (PNG or BMP). It replaces the open image. The result is the width, the height, and true when the open mask
/// was scaled to the new size.
#[tauri::command]
async fn sat_open(path: String, state: State<'_, SatState>, mask: State<'_, MaskState>) -> Result<(u32, u32, bool), String> {
	let (s, m) = (state.0.clone(), mask.0.clone());
	tauri::async_runtime::spawn_blocking(move || {
		// The old image stays until the new image is complete, so that a failed import does not lose it (two images are in memory for a short time).
		Ok(use_sat(Sat::import(std::path::Path::new(&path))?, &s, &m))
	})
	.await
	.map_err(|e| e.to_string())?
}

/// Make a new satellite image the open image. An open mask of another size is scaled to the image (nearest neighbor). Returns the
/// image size and true when the mask changed.
fn use_sat(img: Sat, s: &Mutex<Option<Sat>>, m: &Mutex<Option<Mask>>) -> (u32, u32, bool) {
	let mut mask = m.lock().unwrap_or_else(PoisonError::into_inner);
	let scaled = match mask.as_ref() {
		Some(old) if (old.width, old.height) != (img.width, img.height) => {
			*mask = Some(old.resized(img.width, img.height));
			true
		}
		_ => false,
	};
	let size = (img.width, img.height, scaled);
	*s.lock().unwrap_or_else(PoisonError::into_inner) = Some(img);
	size
}


/// Binary result: w x h RGBA pixels at a level of the mip pyramid. Alpha 0 is outside the image. See `Sat::region`.
#[tauri::command]
async fn sat_region(level: u32, x: u32, y: u32, w: u32, h: u32, state: State<'_, SatState>, shade: State<'_, ShadeState>, blend: State<'_, BlendState>, mask: State<'_, MaskState>) -> Result<Response, String> {
	let (mut px, size) = with_sat(&state, move |s| Ok((s.region(level, x, y, w, h), (s.width, s.height)))).await?;
	// The previews of the satellite blend (Paint tab) and of the shade layer (Objects tab, Imprint) over the image, the shade on top.
	// The satellite lock is free here (see ShadeState).
	let (shade, blend, mask) = (shade.0.clone(), blend.0.clone(), mask.0.clone());
	tauri::async_runtime::spawn_blocking(move || {
		let sh = shade.lock().unwrap_or_else(PoisonError::into_inner);
		let bl = blend.lock().unwrap_or_else(PoisonError::into_inner);
		let m = mask.lock().unwrap_or_else(PoisonError::into_inner);
		if let (Some(b), Some(m)) = (bl.as_ref(), m.as_ref()) {
			b.composite(&mut px, level, x, y, w, h, [size.0, size.1], m);
		}
		if let Some(sh) = sh.as_ref().filter(|s| s.shown().is_some() && (s.width, s.height) == size) {
			sh.composite(&mut px, level, x, y, w, h, m.as_ref());
		}
		Response::new(px)
	})
	.await
	.map_err(|e| e.to_string())
}

#[derive(serde::Serialize)]
struct ShadeInfo {
	/// The area of the preview to show again.
	rect: Option<Rect>,
	/// The number of objects with a shade in the layer.
	objects: usize,
}

/// Set the blur (pixels), the opacity (0 to 1), and the excluded mask layers (one value for each palette index) of the shade layer.
#[tauri::command]
async fn shade_set(blur: u32, opacity: f32, exclude: Vec<bool>, shade: State<'_, ShadeState>) -> Result<ShadeInfo, String> {
	let shade = shade.0.clone();
	tauri::async_runtime::spawn_blocking(move || {
		let mut s = shade.lock().unwrap_or_else(PoisonError::into_inner);
		Ok(match s.as_mut() {
			Some(s) => ShadeInfo { rect: s.set(blur, opacity, exclude), objects: s.objects },
			None => ShadeInfo { rect: None, objects: 0 },
		})
	})
	.await
	.map_err(|e| e.to_string())?
}

/// Paint the shade layer into the satellite image (one undo step), then clear the layer. The result is the changed area.
#[tauri::command]
async fn shade_apply(shade: State<'_, ShadeState>, mask: State<'_, MaskState>, sat: State<'_, SatState>) -> Result<Option<Rect>, String> {
	let (shade, mask, sat) = (shade.0.clone(), mask.0.clone(), sat.0.clone());
	tauri::async_runtime::spawn_blocking(move || {
		let mut sh = shade.lock().unwrap_or_else(PoisonError::into_inner);
		let m = mask.lock().unwrap_or_else(PoisonError::into_inner);
		let mut s = sat.lock().unwrap_or_else(PoisonError::into_inner);
		let s = s.as_mut().ok_or("open a satellite image first")?;
		let Some(layer) = sh.as_ref() else { return Ok(None) };
		if (layer.width, layer.height) != (s.width, s.height) {
			return Err("the satellite image has a new size: clear the shade layer and imprint again".into());
		}
		let r = layer.apply(s, m.as_ref());
		*sh = None;
		Ok(r)
	})
	.await
	.map_err(|e| e.to_string())?
}

/// Clear the shade layer. The result is the area of the preview to show again.
#[tauri::command(async)]
fn shade_clear(shade: State<'_, ShadeState>) -> Option<Rect> {
	shade.0.lock().unwrap_or_else(PoisonError::into_inner).take().and_then(|s| s.shown())
}

/// Paint lines of dabs through the points. Tool: "color" (uses color), "clone" (uses offset, source minus destination), "smooth", or "texture".
#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn sat_paint(points: Vec<[f64; 2]>, radius: f64, hardness: f64, opacity: f64, tool: String, color: [u8; 3], offset: [f64; 2], state: State<'_, SatState>) -> Result<Option<Rect>, String> {
	let tool = match tool.as_str() {
		"color" => sat::Tool::Color(color),
		"clone" => sat::Tool::Clone(offset),
		"smooth" => sat::Tool::Smooth,
		"texture" => sat::Tool::Texture,
		t => return Err(format!("unknown satellite tool {t}")),
	};
	let b = sat::Brush { radius, hardness, opacity, tool };
	with_sat(&state, move |s| Ok(polyline(&points, |a, z| s.line(a, z, &b)))).await
}

#[tauri::command]
async fn sat_end_stroke(state: State<'_, SatState>) -> Result<(), String> {
	with_sat(&state, |s| {
		s.end_step();
		Ok(())
	})
	.await
}

/// Change the colors of the whole satellite image: hue, saturation, lightness, brightness, contrast (see sat::Adjust). One undo step.
#[tauri::command]
async fn sat_adjust(adjust: sat::Adjust, state: State<'_, SatState>) -> Result<Option<Rect>, String> {
	with_sat(&state, move |s| Ok(s.adjust(&adjust))).await
}

/// Undo or redo in the satellite image.
#[tauri::command]
async fn sat_undo(redo: bool, state: State<'_, SatState>) -> Result<Option<Rect>, String> {
	with_sat(&state, move |s| Ok(if redo { s.redo() } else { s.undo() })).await
}

/// The color of one pixel.
#[tauri::command]
async fn sat_pick(x: u32, y: u32, state: State<'_, SatState>) -> Result<[u8; 3], String> {
	with_sat(&state, move |s| if x < s.width && y < s.height { Ok(s.get(x, y)) } else { Err("the point is outside the image".into()) }).await
}

/// Load the texture of the texture brush (PNG, BMP, or PAA). One repeat covers size x size pixels. The result is the texture size.
#[tauri::command]
async fn sat_texture(path: String, size: usize, state: State<'_, SatState>) -> Result<(usize, usize), String> {
	with_sat(&state, move |s| {
		let t = sat::Texture::load(std::path::Path::new(&path))?;
		s.set_texture(&t, size);
		Ok((t.width, t.height))
	})
	.await
}

/// Write the satellite image as one 8-bit RGB PNG.
#[tauri::command]
async fn sat_export(path: String, state: State<'_, SatState>) -> Result<(), String> {
	with_sat(&state, move |s| s.export_png(std::path::Path::new(&path))).await
}

/// Run a job with the open heights on a worker thread.
async fn with_heights<T: Send + 'static>(t: &TerrainState, f: impl FnOnce(&mut Heights) -> Result<T, String> + Send + 'static) -> Result<T, String> {
	let h = t.0.clone();
	tauri::async_runtime::spawn_blocking(move || f(h.lock().unwrap_or_else(PoisonError::into_inner).as_mut().ok_or("open a heightmap first")?))
		.await
		.map_err(|e| e.to_string())?
}

/// Paint lines of dabs through the points (local meters). Tool: "raise", "lower", "smooth", "flatten" (to `value`),
/// "plane" (through `plane`: x, y, height of two points), or "noise" (size `value` in meters). The result is the changed area in cells.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn height_paint(points: Vec<[f64; 2]>, radius: f64, hardness: f64, strength: f64, tool: String, value: f64, plane: [f64; 6], seed: u32, state: State<'_, TerrainState>) -> Result<Option<Rect>, String> {
	let tool = match tool.as_str() {
		"raise" => height::Tool::Raise,
		"lower" => height::Tool::Lower,
		"smooth" => height::Tool::Smooth,
		"flatten" => height::Tool::Flatten(value as f32),
		"plane" => height::Tool::Plane([plane[0], plane[1], plane[2]], [plane[3], plane[4], plane[5]]),
		"noise" => height::Tool::Noise(value, seed),
		t => return Err(format!("unknown height tool {t}")),
	};
	let b = height::Brush { radius, hardness, strength, tool };
	with_heights(&state, move |h| Ok(polyline(&points, |a, z| h.line(a, z, &b)))).await
}

#[tauri::command]
async fn height_end_stroke(state: State<'_, TerrainState>) -> Result<(), String> {
	with_heights(&state, |h| {
		h.end_step();
		Ok(())
	})
	.await
}

#[tauri::command]
async fn height_undo(redo: bool, state: State<'_, TerrainState>) -> Result<Option<Rect>, String> {
	with_heights(&state, move |h| Ok(if redo { h.redo() } else { h.undo() })).await
}

/// Binary result: the heights of a rectangle of cells (f32, row by row, row 0 is the north row).
#[tauri::command]
async fn height_region(c0: usize, r0: usize, w: usize, h: usize, state: State<'_, TerrainState>) -> Result<Response, String> {
	with_heights(&state, move |t| Ok(Response::new(t.region(c0, r0, w, h).iter().flat_map(|v| v.to_le_bytes()).collect::<Vec<u8>>()))).await
}

/// Height at local meters.
#[tauri::command]
async fn height_pick(x: f64, y: f64, state: State<'_, TerrainState>) -> Result<f64, String> {
	with_heights(&state, move |h| Ok(h.at(x, y))).await
}

/// Load the image of the stamp tool (PNG or BMP). The result is its size.
#[tauri::command]
async fn height_stamp_load(path: String, state: State<'_, TerrainState>) -> Result<(usize, usize), String> {
	let s = height::Stamp::load(Path::new(&path))?;
	let size = (s.width, s.height);
	*state.1.lock().unwrap_or_else(PoisonError::into_inner) = Some(s);
	Ok(size)
}

/// Put the stamp at local meters (see `Heights::stamp`).
#[tauri::command]
async fn height_stamp(x: f64, y: f64, size: f64, height: f64, max: bool, state: State<'_, TerrainState>) -> Result<Option<Rect>, String> {
	let stamp = state.1.lock().unwrap_or_else(PoisonError::into_inner).take().ok_or("load a stamp image first")?;
	let h = state.0.clone();
	// The job gives the stamp back also after an error, so that the user does not have to load it again.
	let (r, stamp) = tauri::async_runtime::spawn_blocking(move || {
		let mut g = h.lock().unwrap_or_else(PoisonError::into_inner);
		let r = g.as_mut().ok_or_else(|| "open a heightmap first".to_string()).map(|t| {
			let base = t.at(x, y);
			t.stamp(x, y, &stamp, size, height, max, base)
		});
		(r, stamp)
	})
	.await
	.map_err(|e| e.to_string())?;
	*state.1.lock().unwrap_or_else(PoisonError::into_inner) = Some(stamp);
	r
}

/// The reference heightmap of the Blend brush: its size and corner, and a smaller copy for the preview (`preview`: `pw` x `ph` heights,
/// row 0 is the north row).
#[derive(serde::Serialize)]
struct ReferenceInfo {
	ncols: usize,
	nrows: usize,
	cell: f64,
	xll: f64,
	yll: f64,
	pw: usize,
	ph: usize,
	preview: Vec<f32>,
}

/// Load the reference heightmap of the Blend brush (ASC, or TER with the corner 200000, 0).
#[tauri::command]
async fn height_reference_load(path: String, state: State<'_, TerrainState>) -> Result<ReferenceInfo, String> {
	let keep = state.2.clone();
	tauri::async_runtime::spawn_blocking(move || {
		let a = if path.to_ascii_lowercase().ends_with(".ter") {
			ter::parse(&std::fs::read(&path).map_err(|e| format!("{path}: {e}"))?, 200000.0, 0.0)
		} else {
			asc::parse(&std::fs::read_to_string(&path).map_err(|e| format!("{path}: {e}"))?)
		}
		.map_err(|e| format!("{path}: {e}"))?;
		let r = height::Reference::from_asc(&a)?;
		let (pw, ph, preview) = r.preview(256);
		let info = ReferenceInfo { ncols: r.ncols, nrows: r.nrows, cell: r.cellsize, xll: r.xll, yll: r.yll, pw, ph, preview };
		*keep.lock().unwrap_or_else(PoisonError::into_inner) = Some(r);
		Ok(info)
	})
	.await
	.map_err(|e| e.to_string())?
}

/// Blend brush: lines of dabs through the points (local meters) to the reference at `place`. The result is the changed area in cells.
#[tauri::command]
async fn height_blend(points: Vec<[f64; 2]>, radius: f64, hardness: f64, strength: f64, place: height::Place, state: State<'_, TerrainState>) -> Result<Option<Rect>, String> {
	let rf = state.2.clone();
	with_heights(&state, move |h| {
		let g = rf.lock().unwrap_or_else(PoisonError::into_inner);
		let r = g.as_ref().ok_or("load a reference heightmap first")?;
		Ok(polyline(&points, |a, z| h.blend_line(a, z, radius, hardness, strength, r, &place)))
	})
	.await
}

/// The offset that puts the reference on the terrain (see `Heights::reference_offset`). Null: the reference is not on the map there.
#[tauri::command]
async fn height_reference_offset(place: height::Place, at: Option<[f64; 2]>, state: State<'_, TerrainState>) -> Result<Option<f64>, String> {
	let rf = state.2.clone();
	with_heights(&state, move |h| {
		let g = rf.lock().unwrap_or_else(PoisonError::into_inner);
		Ok(g.as_ref().and_then(|r| h.reference_offset(r, &place, at)))
	})
	.await
}

/// Write the heights as an ASC. Rows without a change keep their text. `decimals` null: as in the source.
#[tauri::command]
async fn height_export(path: String, decimals: Option<usize>, state: State<'_, TerrainState>) -> Result<(), String> {
	with_heights(&state, move |h| h.export_asc(Path::new(&path), decimals)).await
}

/// Paint a band along a line (mask pixels): full inside `half` pixels, dithered across `feather`. Color -1 is erase.
#[tauri::command]
async fn mask_band(points: Vec<[f64; 2]>, half: f64, feather: f64, color: i32, seed: u32, state: State<'_, MaskState>) -> Result<Option<Rect>, String> {
	with_mask(&state, move |m| Ok(m.band(&points, half, feather, paint(color), seed))).await
}

/// Flatten inside a polygon (local meters) to a height (null: the mean inside), with a feather outside.
#[tauri::command]
async fn height_flatten_polygon(points: Vec<[f64; 2]>, target: Option<f64>, feather: f64, state: State<'_, TerrainState>) -> Result<Option<Rect>, String> {
	with_heights(&state, move |h| Ok(h.flatten_polygon(&points, target, feather))).await
}

/// Flatten each polygon (local meters) to the mean height inside it, with a feather outside (building pads), as one undo step.
#[tauri::command]
async fn height_flatten_polygons(rings: Vec<Vec<[f64; 2]>>, feather: f64, state: State<'_, TerrainState>) -> Result<Option<Rect>, String> {
	with_heights(&state, move |h| Ok(h.flatten_polygons(&rings, feather))).await
}

/// Raise (or lower, with a negative value) all heights by `dh` meters.
#[tauri::command]
async fn height_offset(dh: f32, state: State<'_, TerrainState>) -> Result<Option<Rect>, String> {
	with_heights(&state, move |h| Ok(h.offset(dh))).await
}

/// Cut or fill along lines (local meters): roads or runways, as one undo step. See Heights::road.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn height_road(lines: Vec<Vec<[f64; 2]>>, width: f64, feather: f64, smooth: f64, max_slope: f64, max_tilt: f64, state: State<'_, TerrainState>) -> Result<Option<Rect>, String> {
	with_heights(&state, move |h| Ok(h.roads(&lines, width, feather, smooth, max_slope, max_tilt))).await
}

/// Set the heights of the Deformer edits in a mission.sqm (text or binarized), as one undo step.
#[tauri::command]
async fn height_deformer(path: String, state: State<'_, TerrainState>) -> Result<deformer::Applied, String> {
	let b = std::fs::read(&path).map_err(|e| format!("{path}: {e}"))?;
	let pts = deformer::read_mission(&b).map_err(|e| format!("{path}: {e}"))?;
	with_heights(&state, move |h| Ok(deformer::apply(h, &pts))).await
}

/// The objects and the Hide Terrain Objects modules of an Eden mission.sqm (text or binarized), see mission.rs.
#[tauri::command]
async fn mission_read(path: String) -> Result<mission::Mission, String> {
	tauri::async_runtime::spawn_blocking(move || {
		let b = std::fs::read(&path).map_err(|e| format!("{path}: {e}"))?;
		mission::read(&b).map_err(|e| format!("{path}: {e}"))
	})
	.await
	.map_err(|e| e.to_string())?
}

/// The `map` property of each model (see p3d::map_type), for the categories of the Hide Terrain Objects modules. None: the model is
/// not in the model folders, or it has no `map` property.
#[tauri::command]
async fn model_map_types(names: Vec<String>, models: State<'_, Models>) -> Result<Vec<Option<String>>, String> {
	let paths: Vec<_> = {
		let db = models.0.lock().unwrap_or_else(PoisonError::into_inner);
		names.iter().map(|n| db.find(n).map(|p| p.to_path_buf())).collect()
	};
	tauri::async_runtime::spawn_blocking(move || paths.into_iter().map(|p| p.and_then(|p| p3d::map_type(&gltf::read_model(&p).ok()?))).collect())
		.await
		.map_err(|e| e.to_string())
}

/// Write a shapefile set (SHP, SHX, DBF, CPG). The coordinates are as the UI gives them (TB coordinates).
#[tauri::command]
async fn shp_write(path: String, kind: shp::Kind, shapes: Vec<shp::Shape>) -> Result<(), String> {
	tauri::async_runtime::spawn_blocking(move || shp::write(Path::new(&path), kind, &shapes)).await.map_err(|e| e.to_string())?
}

#[derive(serde::Serialize)]
struct ShpFile {
	kind: shp::Kind,
	shapes: Vec<shp::Shape>,
}

/// Read a shapefile and its DBF.
#[tauri::command]
async fn shp_read(path: String) -> Result<ShpFile, String> {
	tauri::async_runtime::spawn_blocking(move || shp::read(Path::new(&path)).map(|(kind, shapes)| ShpFile { kind, shapes }))
		.await
		.map_err(|e| e.to_string())?
}

#[derive(serde::Serialize)]
struct RoadsLib {
	types: Vec<roads::RoadType>,
	warnings: Vec<String>,
}

/// Read a RoadsLib.cfg (the road types of the roads shapefile).
#[tauri::command]
async fn roads_read(path: String) -> Result<RoadsLib, String> {
	let text = std::fs::read_to_string(&path).map_err(|e| format!("{path}: {e}"))?;
	let (types, warnings) = roads::parse(&text).map_err(|e| format!("{path}: {e}"))?;
	Ok(RoadsLib { types, warnings })
}

/// Read a file as bytes. With `len`: only `len` bytes from `offset` (a large file comes in parts, see `readBytes` in data.ts).
#[tauri::command]
async fn read_bytes(path: String, offset: Option<u64>, len: Option<u64>) -> Result<Response, String> {
	work(move || {
		let err = |e: std::io::Error| format!("{path}: {e}");
		let Some(len) = len else {
			return std::fs::read(&path).map_err(err);
		};
		let mut f = std::fs::File::open(&path).map_err(err)?;
		std::io::Seek::seek(&mut f, std::io::SeekFrom::Start(offset.unwrap_or(0))).map_err(err)?;
		let mut b = Vec::new();
		std::io::Read::read_to_end(&mut std::io::Read::take(f, len), &mut b).map_err(err)?;
		Ok(b)
	})
	.await
}

/// The bytes of the request body. After one failed IPC request (for example a very large transfer), Tauri sends all commands of the
/// session as JSON (postMessage), and a byte array comes as a JSON array of numbers. Accept both, so that a save still works then (slowly).
fn body_bytes<'a>(request: &'a tauri::ipc::Request<'_>) -> Result<std::borrow::Cow<'a, [u8]>, String> {
	match request.body() {
		tauri::ipc::InvokeBody::Raw(b) => Ok(std::borrow::Cow::Borrowed(b.as_slice())),
		tauri::ipc::InvokeBody::Json(v) => serde_json::from_value::<Vec<u8>>(v.clone()).map(std::borrow::Cow::Owned).map_err(|e| format!("the request body is not bytes: {e}")),
	}
}

/// False when the IPC of this session is in the slow JSON mode (see `body_bytes`). The UI sends one byte as raw bytes.
#[tauri::command]
fn ipc_fast(request: tauri::ipc::Request<'_>) -> bool {
	matches!(request.body(), tauri::ipc::InvokeBody::Raw(_))
}

/// Write the request body to a file (temporary file, then rename). The path is in the header `path` (URI-encoded).
/// A large file comes in parts (see `writeBytes` in data.ts): the header `part` is `first`, `next`, or `last`. The parts go into the
/// temporary file. The last part renames it.
#[tauri::command]
async fn write_bytes(request: tauri::ipc::Request<'_>) -> Result<(), String> {
	let body = body_bytes(&request)?;
	let bytes: &[u8] = &body;
	let path = request.headers().get("path").and_then(|v| v.to_str().ok()).ok_or("write_bytes needs the header path")?;
	let path = percent_decode(path);
	let Some(part) = request.headers().get("part").and_then(|v| v.to_str().ok()) else {
		return write_atomic(Path::new(&path), bytes);
	};
	let tmp = format!("{path}.tmp");
	let err = |e: std::io::Error| format!("{path}: {e}");
	let first = part == "first";
	let mut f = std::fs::OpenOptions::new().create(true).write(true).append(!first).truncate(first).open(&tmp).map_err(err)?;
	std::io::Write::write_all(&mut f, bytes).map_err(err)?;
	drop(f);
	if part == "last" {
		std::fs::rename(&tmp, &path).map_err(err)?;
	}
	Ok(())
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct GameExport {
	#[serde(flatten)]
	settings: game::Settings,
	/// Pal2PacE.exe (or ImageToPAA.exe) of the Arma 3 Tools. When set, the tile PNG files are also converted to PAA (see paaconv.rs).
	image_to_paa: Option<String>,
	/// Convert all tile PNG files again, also the files with an up-to-date PAA.
	#[serde(default)]
	paa_force: bool,
}

/// Add one part of the object data of `game_export` (a large body comes in parts, see `gameExport` in data.ts). The header `first` starts new data.
#[tauri::command]
async fn game_export_part(request: tauri::ipc::Request<'_>, parts: State<'_, ExportParts>) -> Result<(), String> {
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
async fn game_export(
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
		if let Some(exe) = ex.image_to_paa.filter(|e| !e.trim().is_empty()) {
			let r = to_paa(Path::new(&exe), &ex.settings.layers_dir, ex.paa_force, &mut p).map_err(|e| format!("the WRP and the PNG tiles are written, but the PAA conversion stopped: {e}"))?;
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

/// Convert the tile PNG files of the layers folder to PAA (see paaconv.rs). `force`: also the files with an up-to-date PAA.
fn to_paa(exe: &Path, dir: &Path, force: bool, progress: terrain_core::Progress) -> Result<paaconv::Report, String> {
	let plan = paaconv::plan(dir, force)?;
	paaconv::convert(exe, &plan, paaconv::workers(), progress)
}

/// One line for the export report.
fn paa_line(r: &paaconv::Report) -> String {
	let (m, s) = ((r.seconds / 60.0) as u64, (r.seconds % 60.0) as u64);
	format!("PAA: {} tile PNG files, {} converted, {} up to date, {} missing ({m}:{s:02}, {} at the same time)", r.found, r.converted, r.skipped, r.failed.len(), paaconv::workers())
}

/// Convert the tile PNG files of the layers folder to PAA without an export (Export page, "Convert to PAA").
#[tauri::command]
async fn layers_paa(app: tauri::AppHandle, exe: String, dir: String, force: bool) -> Result<paaconv::Report, String> {
	let mut p = reporter(&app);
	let r = tauri::async_runtime::spawn_blocking(move || to_paa(Path::new(&exe), Path::new(&dir), force, &mut p)).await.map_err(|e| e.to_string());
	job_done(&app);
	r?
}

/// Convert one PNG file to PAA (the satout of the Config tab, see paaconv.rs). Pal2PacE writes the PAA next to the PNG.
#[tauri::command]
async fn png_to_paa(exe: String, png: String) -> Result<(), String> {
	tauri::async_runtime::spawn_blocking(move || {
		let plan = paaconv::Plan { todo: vec![PathBuf::from(&png)], found: 1 };
		let r = paaconv::convert(Path::new(&exe), &plan, 1, &mut |_: f64| true)?;
		match r.failed.into_iter().next() {
			Some(e) => Err(e),
			None => Ok(()),
		}
	})
	.await
	.map_err(|e| e.to_string())?
}

/// Decode %XX in a header value (the UI encodes the path with encodeURIComponent).
fn percent_decode(s: &str) -> String {
	let b = s.as_bytes();
	let mut out = Vec::with_capacity(b.len());
	let mut i = 0;
	while i < b.len() {
		if b[i] == b'%' && i + 2 < b.len() {
			if let Ok(v) = u8::from_str_radix(&s[i + 1..i + 3], 16) {
				out.push(v);
				i += 3;
				continue;
			}
		}
		out.push(b[i]);
		i += 1;
	}
	String::from_utf8_lossy(&out).into_owned()
}

/// What `project_save` wrote.
#[derive(serde::Serialize)]
struct SaveReport {
	mask: bool,
	satellite: bool,
	heights: bool,
}

/// Save the open images into a project folder: `mask.png`, `satellite.png`, `heights.bin` (and `source.asc`).
/// An image is written only when it changed after the last save into this folder, or when its file is missing.
#[tauri::command]
async fn project_save(dir: String, mask: State<'_, MaskState>, sat: State<'_, SatState>, terrain: State<'_, TerrainState>, saved: State<'_, Saved>) -> Result<SaveReport, String> {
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
	tauri::async_runtime::spawn_blocking(move || {
		if want.0.is_some() {
			m.lock().unwrap_or_else(PoisonError::into_inner).as_ref().unwrap().export_png(&d.join("mask.png"))?;
		}
		if want.1.is_some() {
			s.lock().unwrap_or_else(PoisonError::into_inner).as_ref().unwrap().export_png(&d.join("satellite.png"))?;
		}
		if want.2.is_some() {
			t.lock().unwrap_or_else(PoisonError::into_inner).as_ref().unwrap().save(&d)?;
		}
		Ok::<_, String>(())
	})
	.await
	.map_err(|e| e.to_string())??;
	let mut map = saved.0.lock().unwrap_or_else(PoisonError::into_inner);
	for (kind, v) in [("mask", want.0), ("satellite", want.1), ("heights", want.2)] {
		if let Some(v) = v {
			map.insert((kind, dir.clone()), v);
		}
	}
	Ok(SaveReport {
		mask: want.0.is_some(),
		satellite: want.1.is_some(),
		heights: want.2.is_some(),
	})
}

/// Load the heights of a project folder. Binary result: the terrain block (see `terrain_bytes`).
#[tauri::command]
async fn project_heights(dir: String, terrain: State<'_, TerrainState>) -> Result<Response, String> {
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
async fn project_saved(dir: String, mask: State<'_, MaskState>, sat: State<'_, SatState>, terrain: State<'_, TerrainState>, saved: State<'_, Saved>) -> Result<(), String> {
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

#[derive(serde::Serialize)]
struct ScanResult {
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

/// Run blocking file work on a worker thread, so that the window does not stop.
async fn work(f: impl FnOnce() -> Result<Vec<u8>, String> + Send + 'static) -> Result<Response, String> {
	tauri::async_runtime::spawn_blocking(f).await.map_err(|e| e.to_string())?.map(Response::new)
}

/// Terrain block: ncols u32, nrows u32, cellsize f64, xllcorner f64, yllcorner f64, then the heights as f32. Row 0 is the north row.
fn terrain_bytes(a: &Heights) -> Vec<u8> {
	let mut b = Vec::with_capacity(32 + a.ncols * a.nrows * 4);
	b.extend((a.ncols as u32).to_le_bytes());
	b.extend((a.nrows as u32).to_le_bytes());
	for v in [a.cellsize, a.xll, a.yll] {
		b.extend(v.to_le_bytes());
	}
	for h in a.values() {
		b.extend(h.to_le_bytes());
	}
	b
}

/// Read an object text file (TB import). TB writes ANSI text. Each byte becomes one character (Latin-1), so that the export can write the same bytes again.
#[tauri::command]
async fn read_text(path: String) -> Result<String, String> {
	let b = std::fs::read(&path).map_err(|e| format!("{path}: {e}"))?;
	Ok(b.iter().map(|&c| c as char).collect())
}

/// Write an object text file (TB export). Each character becomes one byte (Latin-1). A character above 255 is an error.
#[tauri::command]
async fn write_text(path: String, text: String) -> Result<(), String> {
	let b = text
		.chars()
		.map(|c| u8::try_from(c).map_err(|_| format!("{path}: the character {c:?} is not in the ANSI (Latin-1) range")))
		.collect::<Result<Vec<u8>, String>>()?;
	std::fs::write(&path, b).map_err(|e| format!("{path}: {e}"))
}

/// Binary result: the terrain block (see `terrain_bytes`).
#[tauri::command]
async fn open_asc(path: String, terrain: State<'_, TerrainState>) -> Result<Response, String> {
	let keep = terrain.0.clone();
	work(move || {
		// A Terragen file has no map position: it gets the TB corner 200000, 0.
		let a = if path.to_ascii_lowercase().ends_with(".ter") {
			Heights::from_asc(&ter::parse(&std::fs::read(&path).map_err(|e| format!("{path}: {e}"))?, 200000.0, 0.0).map_err(|e| format!("{path}: {e}"))?)
		} else {
			Heights::parse(std::fs::read_to_string(&path).map_err(|e| format!("{path}: {e}"))?).map_err(|e| format!("{path}: {e}"))?
		};
		let b = terrain_bytes(&a);
		*keep.lock().unwrap_or_else(PoisonError::into_inner) = Some(a);
		Ok(b)
	})
	.await
}

/// New flat terrain: ncols x nrows cells of `cell` meters, the corner at (xll, yll), all heights `height`. The result is as `open_asc`.
#[tauri::command]
async fn new_terrain(ncols: usize, nrows: usize, cell: f64, xll: f64, yll: f64, height: f32, terrain: State<'_, TerrainState>) -> Result<Response, String> {
	if ncols < 2 || nrows < 2 || ncols * nrows > 1 << 28 || !cell.is_finite() || cell <= 0.0 {
		return Err(format!("a terrain of {ncols} x {nrows} cells of {cell} m is not possible"));
	}
	let keep = terrain.0.clone();
	work(move || {
		let a = Heights::from_asc(&asc::Asc::from_south_rows(ncols, nrows, &vec![height; ncols * nrows], xll, yll, cell));
		let b = terrain_bytes(&a);
		*keep.lock().unwrap_or_else(PoisonError::into_inner) = Some(a);
		Ok(b)
	})
	.await
}

/// What the tool can do. `binarized`: it reads binarized files (ODOL P3D, OPRW WRP) without the glTF export.
#[derive(serde::Serialize)]
struct Capabilities {
	binarized: bool,
}

#[tauri::command]
fn capabilities() -> Capabilities {
	Capabilities { binarized: terrain_core::binarized::available() }
}

/// binarize_x64.exe and the glTF folder (Settings tab, Paths): the tool reads ODOL models from their glTF export when no reader for
/// binarized files is registered (see gltf.rs).
#[tauri::command]
fn set_gltf(binarize: String, folder: String) {
	gltf::set(&binarize, &folder);
}

/// The work drive root (Settings tab, Paths): textures and materials that no model folder has come from their game path on it.
#[tauri::command]
fn set_work_root(root: String) {
	objdb::set_work_root(&root);
}

/// binarize_x64.exe of the Arma 3 Tools in Steam, for an empty binarize setting. Empty when it is not there.
#[tauri::command]
fn default_binarize() -> String {
	gltf::find_binarize().map(|p| p.display().to_string()).unwrap_or_default()
}


/// The game folder of the satellite tiles in the tile RVMAT files of a layers folder (see rvmat::tile_folder). None: no tile RVMAT.
#[tauri::command(async)]
fn layers_game_folder(dir: String) -> Option<String> {
	rvmat::tile_folder(std::path::Path::new(&dir))
}


/// The result stays in the core for `result_part` (a large map gives hundreds of MB). Returns the length of the terrain block and
/// the length of the result. Result: terrain block length u32, the terrain block (see `terrain_bytes`, xllcorner and yllcorner are 0),
/// then the objects: object count u32, model count u32, 12 f32 for each object (aside, up, dir, position),
/// one u32 model index for each object, then the model paths as UTF-8 text with one path on each line.
/// The end marker of the WRP is not sent.
#[tauri::command]
async fn open_wrp(path: String, terrain: State<'_, TerrainState>, big: State<'_, BigResult>) -> Result<(usize, usize), String> {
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
async fn result_part(offset: usize, len: usize, big: State<'_, BigResult>) -> Result<Response, String> {
	let mut b = big.0.lock().unwrap_or_else(PoisonError::into_inner);
	let end = offset.saturating_add(len).min(b.len());
	let part = b.get(offset..end).ok_or("result_part: the offset is after the end of the result")?.to_vec();
	if end == b.len() {
		*b = Vec::new();
	}
	Ok(Response::new(part))
}

#[derive(serde::Serialize)]
struct Project {
	#[serde(flatten)]
	tv4p: alb::Tv4p,
	/// The exported WRP (`<WRP folder>\<map frame name>.wrp`, else `<WRP folder>\<project name>.wrp`), when the file exists.
	wrp: Option<String>,
}

/// Read a Terrain Builder project (`.tv4p`): the settings and the paths of the imported files.
#[tauri::command]
async fn open_tv4p(path: String) -> Result<Project, String> {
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
struct TbLayer {
	name: String,
	visible: bool,
	locked: bool,
	count: usize,
}

/// The object layers and the shape layers of a TB project (see `open_tb_layers`).
#[derive(serde::Serialize)]
struct TbLayers {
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
fn tml_models(paths: Vec<String>) -> Result<Vec<String>, String> {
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
async fn open_tb_layers(path: String, templates: String, xll: f64, yll: f64, big: State<'_, BigResult>) -> Result<TbLayers, String> {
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

/// Scan the model folders and keep the result as the object database. The scan uses the scan cache in the data folder (see
/// `objdb::scan_cached`): it lists only the folders that changed after the last scan, and reads the configs only when one of them
/// changed. `full` (the Rescan button) lists all folders again.
#[tauri::command]
async fn scan_models(app: tauri::AppHandle, roots: Vec<String>, full: Option<bool>, models: State<'_, Models>, data: State<'_, DataDir>) -> Result<ScanResult, String> {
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
	Ok(r)
}

/// Binary result: vertex count u32, group count u32, min and max (6 f32), offset of the binarizer (3 f32), positions (3 f32), normals (3 f32), uvs (2 f32),
/// second uvs (2 f32, zero when the model has no second UV set), "on surface" (1 f32: 1 or 0),
/// then for each group: index count u32, texture path length u32, the path, material path length u32, the path
/// (each path UTF-8, padded to 4 bytes), the indices (u32). At the end: LandContact point count u32, the points (3 f32).
/// Positions are in Arma model space (x right, y up, z forward). `low` selects the least detailed visual LOD.
#[tauri::command]
async fn model_mesh(app: tauri::AppHandle, name: String, low: bool, models: State<'_, Models>) -> Result<Response, String> {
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
		Ok(b)
	})
	.await
}

/// The footprint, the front, and the roadway LOD of a model (see building.rs).
#[tauri::command]
async fn building_info(name: String, models: State<'_, Models>) -> Result<building::ModelInfo, String> {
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
async fn texture_mean(path: String, models: State<'_, Models>) -> Result<[u8; 3], String> {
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

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct ImprintJob {
	#[serde(flatten)]
	settings: imprint::Settings,
	/// "sat" or "mask".
	target: String,
	/// The map size in meters (east, north).
	size: [f64; 2],
	/// The mask: palette index, or -1 for erase.
	color: i32,
	/// The mask: the outline of the geometry LOD (true) or of the top view of the visual LOD (false).
	geometry: bool,
	/// The shade: objects lower than this (meters) get no shade.
	#[serde(default)]
	min_height: f32,
	/// The shade: the reach grows by this for each meter of the model height (the reach is `reach` + `per_meter` x height).
	#[serde(default)]
	per_meter: f32,
}

#[derive(serde::Serialize)]
struct Imprinted {
	rect: Option<Rect>,
	/// The models that did not load, or that show nothing from above.
	failed: Vec<String>,
	/// The shade: the objects lower than the minimum height.
	skipped: usize,
	/// The shade: the number of objects with a shade in the layer.
	objects: usize,
}

/// Imprint objects into the satellite image or the mask (one undo step), or their shade into the shade layer (target "shade",
/// see imprint.rs in the core library).
/// The settings are JSON in the header `settings` (URI-encoded). The body is the object data of `game_export` (or, with the header
/// `parts`, it came before in parts).
#[tauri::command]
async fn imprint(app: tauri::AppHandle, request: tauri::ipc::Request<'_>, mask: State<'_, MaskState>, sat: State<'_, SatState>, shade: State<'_, ShadeState>, parts: State<'_, ExportParts>) -> Result<Imprinted, String> {
	let parted = if request.headers().contains_key("parts") {
		std::mem::take(&mut *parts.0.lock().unwrap_or_else(PoisonError::into_inner))
	} else {
		body_bytes(&request)?.into_owned()
	};
	let head = request.headers().get("settings").and_then(|v| v.to_str().ok()).ok_or("imprint needs the header settings")?;
	let job: ImprintJob = serde_json::from_str(&percent_decode(head)).map_err(|e| e.to_string())?;
	let (mask, sat, shade) = (mask.0.clone(), sat.0.clone(), shade.0.clone());
	let mut p = reporter(&app);
	let app2 = app.clone();
	let r = tauri::async_runtime::spawn_blocking(move || {
		use tauri::Manager;
		let data = game::read_objects(&parted)?;
		let is_shade = job.target == "shade";
		let is_sat = job.target == "sat" || is_shade;
		// The cell size of the sprites: half a pixel of the image.
		let px = if is_sat {
			let s = sat.lock().unwrap_or_else(PoisonError::into_inner);
			let s = s.as_ref().ok_or("open a satellite image first")?;
			[s.width, s.height]
		} else {
			let m = mask.lock().unwrap_or_else(PoisonError::into_inner);
			let m = m.as_ref().ok_or("open a mask first")?;
			[m.width, m.height]
		};
		let cell = ((job.size[0] / px[0] as f64).min(job.size[1] / px[1] as f64) / 2.0) as f32;
		// Only the shade needs the shade of the sprites (contact 1 here: the darkness comes at the stamp).
		let settings = imprint::Settings { contact: if is_shade { 1.0 } else { 0.0 }, ..job.settings };
		let file = |name: &str, model: bool| {
			let db = app2.state::<Models>();
			let db = db.0.lock().unwrap_or_else(PoisonError::into_inner);
			if model { db.find(name).map(Path::to_path_buf) } else { db.file(name) }
		};
		let mut textures: HashMap<String, Option<Arc<imprint::Rgba>>> = HashMap::new();
		let mut tex = |path: &str| {
			textures
				.entry(path.to_string())
				.or_insert_with(|| file(path, false).and_then(|f| std::fs::read(f).ok()).and_then(|b| imprint::Rgba::from_paa(&b).ok()).map(Arc::new))
				.clone()
		};
		let load = |model: &str| file(model, true).and_then(|f| gltf::read_model(&f).ok());
		let mut used = vec![false; data.names.len()];
		for &m in &data.models {
			used[m] = true;
		}
		let mut failed = Vec::new();
		let mut heights = vec![0f32; data.names.len()];
		let sprites: Vec<Option<imprint::Sprite>> = data
			.names
			.iter()
			.zip(&used)
			.enumerate()
			.map(|(k, (name, &u))| {
				if !u {
					return None;
				}
				let mesh = load(name).ok_or_else(|| "not in the model folders".to_string()).and_then(|b| {
					if job.geometry && !is_sat {
						p3d::geometry_mesh(&b)
					} else {
						let mut m = p3d::mesh(&b, false)?;
						p3d::add_proxies(&mut m, false, 2, &load);
						Ok(m)
					}
				});
				let Ok(m) = mesh else {
					failed.push(name.to_string());
					return None;
				};
				heights[k] = m.max[1] - m.min[1];
				// The shade of a taller model reaches farther.
				let s = imprint::Settings { reach: settings.reach + job.per_meter * heights[k], ..settings };
				let sp = imprint::sprite(&m, &mut tex, cell, &s);
				if sp.is_none() {
					failed.push(name.to_string());
				}
				sp
			})
			.collect();
		let mut skipped = 0;
		let items: Vec<imprint::Item> = data
			.transforms
			.iter()
			.zip(&data.models)
			.filter(|(t, &m)| {
				// The object height: the model height times the scale (the length of the up axis).
				let low = is_shade && heights[m] * (t[3] * t[3] + t[4] * t[4] + t[5] * t[5]).sqrt() < job.min_height;
				skipped += low as usize;
				!low
			})
			.map(|(t, &m)| imprint::Item { sprite: m, t: *t })
			.collect();
		if is_shade {
			let mut sh = shade.lock().unwrap_or_else(PoisonError::into_inner);
			if sh.as_ref().is_none_or(|s| [s.width, s.height] != px) {
				*sh = Some(imprint::Shade::new(px[0], px[1]));
			}
			let layer = sh.as_mut().unwrap();
			let rect = layer.stamp(&items, &sprites, job.size, job.settings.contact, &mut p)?;
			return Ok(Imprinted { rect, failed, skipped, objects: layer.objects });
		}
		let rect = if is_sat {
			let mut s = sat.lock().unwrap_or_else(PoisonError::into_inner);
			imprint::to_sat(s.as_mut().ok_or("open a satellite image first")?, &items, &sprites, job.size, &settings, &mut p)?
		} else {
			let mut m = mask.lock().unwrap_or_else(PoisonError::into_inner);
			imprint::to_mask(m.as_mut().ok_or("open a mask first")?, &items, &sprites, job.size, paint(job.color), &mut p)?
		};
		Ok(Imprinted { rect, failed, skipped: 0, objects: 0 })
	})
	.await
	.map_err(|e| e.to_string());
	job_done(&app);
	r?
}

/// Binary result: format u32 (1 = DXT1, 5 = DXT5, plus 0x100 when the PAA flag tells that the texture has alpha), mipmap count u32, then for each mipmap: width u16, height u16, size u32, DXT data.
/// The path is a game path (for example `a3\data_f\x_co.paa`) below one of the model folders.
#[tauri::command]
async fn texture(path: String, models: State<'_, Models>, times: State<'_, TextureTimes>) -> Result<Response, String> {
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
fn textures_changed(models: State<'_, Models>, times: State<'_, TextureTimes>) -> Vec<String> {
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
async fn material(path: String, models: State<'_, Models>) -> Result<rvmat::Material, String> {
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

fn main() {
	tauri::Builder::default()
		.plugin(tauri_plugin_dialog::init())
		// Portable: the WebView2 data (the settings in localStorage) goes into a folder next to the exe, not into %LOCALAPPDATA%.
		.setup(|app| {
			let data = std::env::current_exe()?.parent().map(|d| d.join("TerrainTool_data")).ok_or("no exe folder")?;
			use tauri::Manager;
			app.manage(DataDir(data.clone()));
			tauri::WebviewWindowBuilder::new(app, "main", tauri::WebviewUrl::default())
				.title("Terrain Tool")
				.inner_size(1600.0, 950.0)
				.data_directory(data)
				.build()?;
			Ok(())
		})
		.manage(Models::default())
		.manage(TextureTimes::default())
		.manage(MaskInput::default())
		.manage(MaskState::default())
		.manage(Saved::default())
		.manage(SatState::default())
		.manage(ShadeState::default())
		.manage(BlendState::default())
		.manage(TerrainState::default())
		.manage(LayerTextures::default())
		.manage(ExportParts::default())
		.manage(BigResult::default())
		.invoke_handler(tauri::generate_handler![
			capabilities,
			set_gltf,
			default_binarize,
			set_work_root,
			set_undo_limits,
			layers_game_folder,
			read_text,
			write_text,
			open_asc,
			open_wrp,
			result_part,
			open_tv4p,
			open_tb_layers,
			tml_models,
			scan_models,
			model_mesh,
			building_info,
			texture,
			textures_changed,
			texture_mean,
			material,
			mask_open,
			mask_load_cfg,
			mask_load_image,
			mask_check,
			mask_remap,
			mask_clean_plan,
			mask_group_plan,
			mask_remap_layers,
			mask_counts,
			layers_cfg_write,
			vanilla_layer_materials,
			mask_build,
			mask_edited,
			undo_dropped,
			mask_region,
			mask_paint,
			mask_end_stroke,
			mask_fill,
			mask_polygon,
			mask_polygons,
			mask_outline,
			path_segment,
			mask_by_height,
			mask_tile_check,
			mask_tile_fix,
			sat_from_mask,
			mask_blend_set,
			mask_blend_apply,
			sat_paint_mask,
			layer_detail,
			paths_exist,
			mask_undo,
			mask_export,
			fill_estimate,
			fill_run,
			sat_open,
			sat_region,
			satout_preview,
			sat_paint,
			sat_end_stroke,
			sat_undo,
			sat_pick,
			sat_texture,
			sat_export,
			height_paint,
			height_end_stroke,
			height_undo,
			height_region,
			height_pick,
			height_stamp_load,
			height_stamp,
			height_reference_load,
			height_blend,
			height_reference_offset,
			height_export,
			read_bytes,
			write_bytes,
			ipc_fast,
			project_save,
			project_heights,
			project_saved,
			mask_band,
			height_flatten_polygon,
			height_flatten_polygons,
			height_road,
			height_offset,
			height_deformer,
			mission_read,
			model_map_types,
			shp_write,
			shp_read,
			roads_read,
			game_export,
			game_export_part,
			imprint,
			shade_set,
			shade_apply,
			shade_clear,
			layers_paa,
			png_to_paa,
			cancel_job,
			sat_adjust,
			reset_state,
			new_terrain
		])
		.run(tauri::generate_context!())
		.expect("Terrain Tool did not start");
}
