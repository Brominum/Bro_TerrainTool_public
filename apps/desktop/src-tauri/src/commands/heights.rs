//! Commands of the heightmap: open, brushes, shape actions, and export.
use crate::*;

/// The least-cost path from a to b (local meters) on the open heights, with the cost factors of the mask layers when a mask is open.
#[tauri::command]
pub(crate) async fn path_segment(app: tauri::AppHandle, a: [f64; 2], b: [f64; 2], settings: lcp::Settings, mask: State<'_, MaskState>, terrain: State<'_, TerrainState>) -> Result<lcp::Path, String> {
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

/// The water courses of the open heights (see flow.rs): they start where `min_ha` hectares drain over a point. The sea is below 0 m.
#[tauri::command]
pub(crate) async fn water_courses(min_ha: f64, min_length: f64, terrain: State<'_, TerrainState>) -> Result<Vec<flow::Course>, String> {
	with_heights(&terrain, move |h| Ok(flow::Flow::new(flow::Field::heights(h, flow::MAX_NODES), 0.0).courses(min_ha, min_length))).await
}

/// Run a job with the open heights on a worker thread.
pub(crate) async fn with_heights<T: Send + 'static>(t: &TerrainState, f: impl FnOnce(&mut Heights) -> Result<T, String> + Send + 'static) -> Result<T, String> {
	let h = t.0.clone();
	tauri::async_runtime::spawn_blocking(move || f(h.lock().unwrap_or_else(PoisonError::into_inner).as_mut().ok_or("open a heightmap first")?))
		.await
		.map_err(|e| e.to_string())?
}

/// Paint lines of dabs through the points (local meters). Tool: "raise", "lower", "smooth", "flatten" (to `value`),
/// "plane" (through `plane`: x, y, height of two points), or "noise" (size `value` in meters). The result is the changed area in cells.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn height_paint(points: Vec<[f64; 2]>, radius: f64, hardness: f64, strength: f64, tool: String, value: f64, plane: [f64; 6], seed: u32, state: State<'_, TerrainState>) -> Result<Option<Rect>, String> {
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
pub(crate) async fn height_end_stroke(state: State<'_, TerrainState>) -> Result<(), String> {
	with_heights(&state, |h| {
		h.end_step();
		Ok(())
	})
	.await
}

#[tauri::command]
pub(crate) async fn height_undo(redo: bool, state: State<'_, TerrainState>) -> Result<Option<Rect>, String> {
	with_heights(&state, move |h| Ok(if redo { h.redo() } else { h.undo() })).await
}

/// Binary result: the heights of a rectangle of cells (f32, row by row, row 0 is the north row). `before`: before the last undo step.
#[tauri::command]
pub(crate) async fn height_region(c0: usize, r0: usize, w: usize, h: usize, before: bool, state: State<'_, TerrainState>) -> Result<Response, String> {
	with_heights(&state, move |t| Ok(Response::new(if before { t.region_before(c0, r0, w, h) } else { t.region(c0, r0, w, h) }.iter().flat_map(|v| v.to_le_bytes()).collect::<Vec<u8>>()))).await
}

/// Height at local meters.
#[tauri::command]
pub(crate) async fn height_pick(x: f64, y: f64, state: State<'_, TerrainState>) -> Result<f64, String> {
	with_heights(&state, move |h| Ok(h.at(x, y))).await
}

/// Load the image of the stamp tool (PNG or BMP). The result is its size.
#[tauri::command]
pub(crate) async fn height_stamp_load(path: String, state: State<'_, TerrainState>) -> Result<(usize, usize), String> {
	let s = height::Stamp::load(Path::new(&path))?;
	let size = (s.width, s.height);
	*state.1.lock().unwrap_or_else(PoisonError::into_inner) = Some(s);
	Ok(size)
}

/// Put the stamp at local meters (see `Heights::stamp`).
#[tauri::command]
pub(crate) async fn height_stamp(x: f64, y: f64, size: f64, height: f64, max: bool, state: State<'_, TerrainState>) -> Result<Option<Rect>, String> {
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
pub(crate) struct ReferenceInfo {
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
pub(crate) async fn height_reference_load(path: String, state: State<'_, TerrainState>) -> Result<ReferenceInfo, String> {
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
pub(crate) async fn height_blend(points: Vec<[f64; 2]>, radius: f64, hardness: f64, strength: f64, place: height::Place, state: State<'_, TerrainState>) -> Result<Option<Rect>, String> {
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
pub(crate) async fn height_reference_offset(place: height::Place, at: Option<[f64; 2]>, state: State<'_, TerrainState>) -> Result<Option<f64>, String> {
	let rf = state.2.clone();
	with_heights(&state, move |h| {
		let g = rf.lock().unwrap_or_else(PoisonError::into_inner);
		Ok(g.as_ref().and_then(|r| h.reference_offset(r, &place, at)))
	})
	.await
}

/// Write the heights as an ASC. Rows without a change keep their text. `decimals` null: as in the source.
#[tauri::command]
pub(crate) async fn height_export(path: String, decimals: Option<usize>, state: State<'_, TerrainState>) -> Result<(), String> {
	with_heights(&state, move |h| h.export_asc(Path::new(&path), decimals)).await
}

/// Write the heights as a Terragen file (.ter). The result is the height step of the file in meters.
#[tauri::command]
pub(crate) async fn height_export_ter(path: String, state: State<'_, TerrainState>) -> Result<f64, String> {
	with_heights(&state, move |h| h.export_ter(Path::new(&path))).await
}

/// Flatten each polygon (local meters) to a height (null: the mean inside it), with a feather outside, as one undo step.
#[tauri::command]
pub(crate) async fn height_flatten_polygons(rings: Vec<Vec<[f64; 2]>>, target: Option<f64>, feather: f64, state: State<'_, TerrainState>) -> Result<Option<Rect>, String> {
	with_heights(&state, move |h| Ok(h.flatten_polygons(&rings, target, feather))).await
}

/// Flatten the ground under new buildings (convex outlines, local meters), as one undo step. The ground on the roads does not change.
/// See Heights::flatten_buildings.
#[tauri::command]
pub(crate) async fn height_flatten_buildings(rings: Vec<Vec<[f64; 2]>>, margin: f64, feather: f64, roads: Vec<height::Road>, state: State<'_, TerrainState>) -> Result<Option<Rect>, String> {
	with_heights(&state, move |h| Ok(h.flatten_buildings(&rings, margin, feather, &roads))).await
}

/// Flatten the ground of whole plots with their buildings (local meters), as one undo step. The ground on the roads does not change.
/// See Heights::flatten_lots.
#[tauri::command]
pub(crate) async fn height_flatten_lots(lots: Vec<height::Lot>, margin: f64, feather: f64, roads: Vec<height::Road>, state: State<'_, TerrainState>) -> Result<Option<Rect>, String> {
	with_heights(&state, move |h| Ok(h.flatten_lots(&lots, margin, feather, &roads))).await
}

/// Put the ground at the level of objects: a flat pad under each outline, as one undo step. The ground on the roads does not change.
/// With `free`, the levels can move too. The result has the changed area and the level of each pad. See Heights::pads.
#[tauri::command]
pub(crate) async fn height_pads(pads: Vec<height::Pad>, grow: f64, feather: f64, free: bool, roads: Vec<height::Road>, state: State<'_, TerrainState>) -> Result<(Option<Rect>, Vec<f64>), String> {
	with_heights(&state, move |h| Ok(h.pads(&pads, grow, feather, free, &roads))).await
}

/// Raise (or lower, with a negative value) all heights by `dh` meters.
#[tauri::command]
pub(crate) async fn height_offset(dh: f32, state: State<'_, TerrainState>) -> Result<Option<Rect>, String> {
	with_heights(&state, move |h| Ok(h.offset(dh))).await
}

/// Cut or fill along lines (local meters): roads or runways, as one undo step. The ground in the outlines `keep` (buildings) does not
/// change. See Heights::roads.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn height_road(lines: Vec<Vec<[f64; 2]>>, width: f64, feather: f64, smooth: f64, max_slope: f64, max_tilt: f64, keep: Vec<Vec<[f64; 2]>>, state: State<'_, TerrainState>) -> Result<Option<Rect>, String> {
	with_heights(&state, move |h| Ok(h.roads(&lines, width, feather, smooth, max_slope, max_tilt, &keep))).await
}

/// Cut or fill along drives (local meters), as one undo step: each one goes from a road to a flat plot. The ground on the roads `beds` and
/// in the outlines `keep` does not change. See Heights::drives.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn height_drives(lines: Vec<Vec<[f64; 2]>>, width: f64, feather: f64, smooth: f64, max_slope: f64, max_tilt: f64, keep: Vec<Vec<[f64; 2]>>, beds: Vec<height::Road>, state: State<'_, TerrainState>) -> Result<Option<Rect>, String> {
	with_heights(&state, move |h| Ok(h.drives(&lines, width, feather, smooth, max_slope, max_tilt, &keep, &beds))).await
}

/// Set the heights of the Deformer edits in a mission.sqm (text or binarized), as one undo step.
#[tauri::command]
pub(crate) async fn height_deformer(path: String, state: State<'_, TerrainState>) -> Result<deformer::Applied, String> {
	let b = std::fs::read(&path).map_err(|e| format!("{path}: {e}"))?;
	let pts = deformer::read_mission(&b).map_err(|e| format!("{path}: {e}"))?;
	with_heights(&state, move |h| Ok(deformer::apply(h, &pts))).await
}

/// Binary result: the terrain block (see `terrain_bytes`).
#[tauri::command]
pub(crate) async fn open_asc(path: String, terrain: State<'_, TerrainState>) -> Result<Response, String> {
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

/// Scale the open heights to a grid of `size` x `size` points (see `Heights::resized`). The undo steps of the heights go. The result is
/// as `open_asc`.
#[tauri::command]
pub(crate) async fn height_resize(size: usize, state: State<'_, TerrainState>) -> Result<Response, String> {
	with_heights(&state, move |h| {
		*h = h.resized(size)?;
		Ok(Response::new(terrain_bytes(h)))
	})
	.await
}

/// New flat terrain: ncols x nrows cells of `cell` meters, the corner at (xll, yll), all heights `height`. The result is as `open_asc`.
#[tauri::command]
pub(crate) async fn new_terrain(ncols: usize, nrows: usize, cell: f64, xll: f64, yll: f64, height: f32, terrain: State<'_, TerrainState>) -> Result<Response, String> {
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
