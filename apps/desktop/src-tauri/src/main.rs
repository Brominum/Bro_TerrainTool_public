//! Tauri shell of Terrain Tool. The commands (see commands/) read files with the core library and send binary data to the UI. This file
//! has the open data of the session, the helpers that more than one command file uses, and the start of the app.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
mod commands;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, PoisonError};
// The locks use `unwrap_or_else(PoisonError::into_inner)`: after a panic in a job, the data stays usable (above all, the project can
// still be saved). With `unwrap`, each later command on that data would fail until a restart.
use tauri::ipc::Response;
use tauri::State;
use terrain_core::height::{self, Heights};
use terrain_core::layers_cfg::LayersCfg;
use terrain_core::mask::{line_box, Brush, Mask, Paint, Rect};
use terrain_core::mask_src::{self, Source};
use terrain_core::sat::{self, Sat};
use terrain_core::tilestore::{self, polyline, write_atomic};
use terrain_core::{alb, asc, building, catalog, clutter, deformer, fill, flow, game, gltf, imprint, layers_cfg, lcp, limits, maskblend, mission, objdb, p3d, paa, paaconv, roads, rvmat, saveset, shp, ter, tiles, wrp};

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

/// The limits of the paint steps of the mask (see limits.rs). Lock order: the mask, then this state, then the satellite image and the terrain.
#[derive(Default)]
struct LimitState(Arc<Mutex<limits::Limits>>);

/// The source mask image (RGB) and layers.cfg, before they become the mask of the mask painter (see mask_src.rs in the core library).
/// The third value is true for a project: its source image is the imported mask, and it is made only when a tool needs it (see `mask_source`).
/// Lock order: this state first, then the mask.
#[derive(Default)]
struct MaskInput(Arc<Mutex<MaskIn>>);
type MaskIn = (Option<Source>, Option<LayersCfg>, bool);

/// The satellite image of the satellite painter.
#[derive(Default)]
struct SatState(Arc<Mutex<Option<Sat>>>);

/// The staging layer of the shade imprint (see imprint::Shade). Lock order: this state, then the mask, then the satellite image.
#[derive(Default)]
struct ShadeState(Arc<Mutex<Option<imprint::Shade>>>);

/// The satellite blend staging layer (Paint tab, see maskblend.rs). Lock order: this state, then the mask, then the satellite image.
#[derive(Default)]
struct BlendState(Arc<Mutex<Option<maskblend::MaskBlend>>>);

/// The preview of a color change of the satellite image (Paint tab, see maskblend::LayerColors). Lock order: the shade, this state, the
/// satellite blend, the mask, then the satellite image.
#[derive(Default)]
struct ColorState(Arc<Mutex<Option<maskblend::LayerColors>>>);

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

/// The size limit of `mask_resize` and `sat_resize`: a wrong number must not use all the memory (32768 px: 3.2 GB for the satellite image).
fn check_size(size: u32) -> Result<(), String> {
	if (16..=32768).contains(&size) {
		Ok(())
	} else {
		Err(format!("{size} px is not possible: the size is 16 to 32768 px"))
	}
}

/// Palette index, or -1 for erase.
fn paint(color: i32) -> Paint {
	if color < 0 {
		Paint::Erase
	} else {
		Paint::Color(color as u8)
	}
}

fn read_cfg(path: &str) -> Result<LayersCfg, String> {
	layers_cfg::parse(&std::fs::read_to_string(path).map_err(|e| format!("{path}: {e}"))?).map_err(|e| format!("{path}: {e}"))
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

/// Cancel the long job that runs.
#[tauri::command]
fn cancel_job() {
	CANCEL.store(true, std::sync::atomic::Ordering::Relaxed);
}

/// Run a job with the open satellite image on a worker thread.
async fn with_sat<T: Send + 'static>(s: &SatState, f: impl FnOnce(&mut Sat) -> Result<T, String> + Send + 'static) -> Result<T, String> {
	let m = s.0.clone();
	tauri::async_runtime::spawn_blocking(move || f(m.lock().unwrap_or_else(PoisonError::into_inner).as_mut().ok_or("no satellite image is open")?))
		.await
		.map_err(|e| e.to_string())?
}

/// The bytes of the request body. After one failed IPC request (for example a very large transfer), Tauri sends all commands of the
/// session as JSON (postMessage), and a byte array comes as a JSON array of numbers. Accept both, so that a save still works then (slowly).
fn body_bytes<'a>(request: &'a tauri::ipc::Request<'_>) -> Result<std::borrow::Cow<'a, [u8]>, String> {
	match request.body() {
		tauri::ipc::InvokeBody::Raw(b) => Ok(std::borrow::Cow::Borrowed(b.as_slice())),
		tauri::ipc::InvokeBody::Json(v) => serde_json::from_value::<Vec<u8>>(v.clone()).map(std::borrow::Cow::Owned).map_err(|e| format!("the request body is not bytes: {e}")),
	}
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

fn main() {
	use commands::{export, files, heights, mask, models, project, satellite};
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
		.manage(LimitState::default())
		.manage(Saved::default())
		.manage(SatState::default())
		.manage(ShadeState::default())
		.manage(BlendState::default())
		.manage(ColorState::default())
		.manage(TerrainState::default())
		.manage(LayerTextures::default())
		.manage(ExportParts::default())
		.manage(BigResult::default())
		.invoke_handler(tauri::generate_handler![
			files::set_gltf,
			files::check_gltf,
			files::default_binarize,
			files::set_work_root,
			project::set_undo_limits,
			export::layers_game_folder,
			files::make_folder,
			files::read_text,
			files::write_text,
			heights::open_asc,
			project::open_wrp,
			project::result_part,
			project::open_tv4p,
			project::open_tb_layers,
			project::tml_models,
			models::scan_models,
			models::model_mesh,
			models::building_info,
			models::texture,
			models::textures_changed,
			models::texture_mean,
			models::material,
			mask::mask_open,
			mask::mask_load_cfg,
			mask::mask_load_image,
			mask::mask_drop_image,
			mask::mask_check,
			mask::mask_remap,
			mask::mask_clean_plan,
			mask::mask_group_plan,
			mask::mask_remap_layers,
			mask::mask_counts,
			mask::layers_cfg_write,
			mask::ground_textures,
			mask::mask_set_palette,
			models::texture_thumb,
			mask::mask_build,
			mask::mask_edited,
			project::undo_dropped,
			mask::mask_region,
			mask::mask_paint,
			mask::mask_end_stroke,
			mask::mask_fill,
			mask::mask_polygon,
			mask::mask_polygons,
			mask::mask_outline,
			heights::path_segment,
			heights::water_courses,
			mask::mask_by_rules,
			mask::mask_limits,
			mask::mask_refused,
			mask::mask_tile_check,
			mask::mask_tile_fix,
			satellite::sat_from_mask,
			satellite::sat_resize,
			mask::mask_resize,
			satellite::mask_blend_set,
			satellite::mask_blend_apply,
			satellite::sat_paint_mask,
			mask::layer_detail,
			files::paths_exist,
			mask::mask_undo,
			mask::mask_export,
			models::fill_estimate,
			models::fill_run,
			models::fill_patches,
			satellite::sat_open,
			satellite::sat_region,
			satellite::satout_preview,
			satellite::sat_paint,
			satellite::sat_end_stroke,
			satellite::sat_undo,
			satellite::sat_pick,
			satellite::sat_texture,
			satellite::sat_export,
			heights::height_paint,
			heights::height_end_stroke,
			heights::height_undo,
			heights::height_region,
			heights::height_pick,
			heights::height_stamp_load,
			heights::height_stamp,
			heights::height_reference_load,
			heights::height_blend,
			heights::height_reference_offset,
			heights::height_export,
			heights::height_export_ter,
			files::read_bytes,
			files::write_bytes,
			files::ipc_fast,
			project::project_save,
			project::project_heights,
			project::project_saved,
			project::project_commit,
			project::project_finish,
			files::file_times,
			mask::mask_band,
			heights::height_flatten_polygons,
			heights::height_flatten_buildings,
			heights::height_flatten_lots,
			heights::height_pads,
			heights::height_road,
			heights::height_drives,
			heights::height_offset,
			heights::height_deformer,
			project::mission_read,
			models::model_map_types,
			models::models_other_path,
			files::shp_write,
			files::shp_read,
			files::roads_read,
			export::game_export,
			export::game_export_part,
			satellite::imprint,
			satellite::shade_set,
			satellite::shade_apply,
			satellite::shade_clear,
			export::layers_paa,
			export::png_to_paa,
			cancel_job,
			satellite::sat_colors_set,
			satellite::sat_colors_apply,
			project::reset_state,
			heights::new_terrain,
			heights::height_resize,
		])
		.run(tauri::generate_context!())
		.expect("Terrain Tool did not start");
}
