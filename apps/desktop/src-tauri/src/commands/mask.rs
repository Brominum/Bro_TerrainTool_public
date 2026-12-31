//! Commands of the mask: open, colors, layers.cfg, paint, and the tile check.
use crate::*;

/// Make the source mask image of a project from its mask (see `MaskInput`), when it is not in memory yet.
pub(crate) fn mask_source(i: &mut MaskIn, mask: &Mutex<Option<Mask>>) {
	if std::mem::take(&mut i.2) && i.0.is_none() {
		i.0 = mask.lock().unwrap_or_else(PoisonError::into_inner).as_ref().map(Mask::source);
	}
}

#[derive(serde::Serialize)]
pub(crate) struct MaskInfo {
	width: u32,
	height: u32,
	/// Palette colors. A pixel value is an index in this list.
	colors: Vec<[u8; 3]>,
	/// Layer name of each palette color.
	names: Vec<String>,
	/// Pixels that are not an exact palette color. They got the nearest color.
	inexact: u64,
	warnings: Vec<String>,
}

/// Make the mask of the mask painter from the source image and layers.cfg. Colors that are not palette colors get the nearest color.
/// The mask replaces the open mask.
pub(crate) fn build_mask(input: &MaskInput, state: &MaskState) -> Result<MaskInfo, String> {
	let mut i = input.0.lock().unwrap_or_else(PoisonError::into_inner);
	mask_source(&mut i, &state.0);
	let (Some(src), Some(cfg)) = (i.0.as_ref(), i.1.as_ref()) else {
		return Err("load the mask image and layers.cfg first".into());
	};
	// The old mask stays until the new mask is complete, so that a failed import does not lose it (two masks are in memory for a short time).
	let (mask, inexact) = Mask::import_rows(src.rows(), cfg)?;
	let info = mask_info(&mask, cfg, inexact);
	*state.0.lock().unwrap_or_else(PoisonError::into_inner) = Some(mask);
	Ok(info)
}

pub(crate) fn mask_info(mask: &Mask, cfg: &LayersCfg, inexact: u64) -> MaskInfo {
	MaskInfo {
		width: mask.width,
		height: mask.height,
		colors: mask.colors.clone(),
		names: cfg.palette.iter().map(|p| cfg.layers[p.1 as usize].name.clone()).collect(),
		inexact,
		warnings: cfg.warnings.clone(),
	}
}

/// Run a job with the source mask image and layers.cfg on a worker thread. The source image of a project is made first (see `mask_source`).
pub(crate) async fn with_input<T: Send + 'static>(s: &MaskInput, mask: &MaskState, f: impl FnOnce(&mut MaskIn) -> Result<T, String> + Send + 'static) -> Result<T, String> {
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
pub(crate) async fn mask_open(path: String, layers_cfg: String, input: State<'_, MaskInput>, state: State<'_, MaskState>) -> Result<MaskInfo, String> {
	let (i, m) = (input.0.clone(), state.0.clone());
	tauri::async_runtime::spawn_blocking(move || {
		let cfg = read_cfg(&layers_cfg)?;
		let (mask, inexact) = Mask::import(Path::new(&path), &cfg)?;
		let mut g = i.lock().unwrap_or_else(PoisonError::into_inner);
		// A file that is not a plain project mask (colors that are not in the palette): keep its pixels as the source image, as an
		// import does.
		let plain = inexact == 0;
		// Free the old image first.
		g.0 = None;
		if !plain {
			g.0 = Some(Source::read(Path::new(&path))?);
		}
		g.2 = plain;
		let info = mask_info(&mask, &cfg, inexact);
		g.1 = Some(cfg);
		*m.lock().unwrap_or_else(PoisonError::into_inner) = Some(mask);
		Ok(info)
	})
	.await
	.map_err(|e| e.to_string())?
}

#[derive(serde::Serialize)]
pub(crate) struct CfgInfo {
	/// Palette colors.
	colors: Vec<[u8; 3]>,
	/// Layer name of each palette color.
	names: Vec<String>,
	warnings: Vec<String>,
}

/// Read layers.cfg for the mask. It replaces the open layers.cfg. The mask stays the same until `mask_build`.
#[tauri::command]
pub(crate) async fn mask_load_cfg(path: String, input: State<'_, MaskInput>) -> Result<CfgInfo, String> {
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
pub(crate) struct SourceInfo {
	width: u32,
	height: u32,
	/// Number of different colors in the image.
	colors: usize,
}

/// Read the source mask image (PNG or BMP) into memory. It replaces the open source image. The mask stays the same until `mask_build`.
#[tauri::command]
pub(crate) async fn mask_load_image(path: String, input: State<'_, MaskInput>) -> Result<SourceInfo, String> {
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

/// Take the source image of `mask_load_image` away again. The source image comes from the open mask when a tool needs it (see `mask_source`).
#[tauri::command(async)]
pub(crate) fn mask_drop_image(input: State<'_, MaskInput>) {
	let mut i = input.0.lock().unwrap_or_else(PoisonError::into_inner);
	i.0 = None;
	i.2 = true;
}

/// Compare the colors of the source mask image with the palette of layers.cfg.
#[tauri::command]
pub(crate) async fn mask_check(input: State<'_, MaskInput>, state: State<'_, MaskState>) -> Result<mask_src::Check, String> {
	with_input(&input, &state, |i| match (&i.0, &i.1) {
		(Some(src), Some(cfg)) => Ok(src.check(cfg)),
		_ => Err("load the mask image and layers.cfg first".into()),
	})
	.await
}

/// Change colors of the source mask image in memory. Returns the number of changed pixels.
#[tauri::command]
pub(crate) async fn mask_remap(moves: Vec<mask_src::Move>, input: State<'_, MaskInput>, state: State<'_, MaskState>) -> Result<u64, String> {
	with_input(&input, &state, move |i| Ok(i.0.as_mut().ok_or("load the mask image first")?.remap(&moves))).await
}

/// Plan to snap the colors of the source mask image to its main colors. See Source::clean_plan.
#[tauri::command]
pub(crate) async fn mask_clean_plan(tolerance: f32, min_share: f64, input: State<'_, MaskInput>, state: State<'_, MaskState>) -> Result<mask_src::CleanPlan, String> {
	with_input(&input, &state, move |i| Ok(i.0.as_ref().ok_or("load the mask image first")?.clean_plan(tolerance, min_share))).await
}

/// Plan to group the colors of the source mask image into a number of groups. See Source::group_plan.
#[tauri::command]
pub(crate) async fn mask_group_plan(groups: usize, input: State<'_, MaskInput>, state: State<'_, MaskState>) -> Result<mask_src::CleanPlan, String> {
	with_input(&input, &state, move |i| Ok(i.0.as_ref().ok_or("load the mask image first")?.group_plan(groups))).await
}

/// Change the layers of the open mask, as one undo step (see Mask::remap). `map`: the new palette index of each palette index.
#[tauri::command]
pub(crate) async fn mask_remap_layers(map: Vec<u8>, state: State<'_, MaskState>) -> Result<Option<Rect>, String> {
	with_mask(&state, move |m| m.remap(&map)).await
}

/// The number of pixels of each palette index of the open mask.
#[tauri::command]
pub(crate) async fn mask_counts(state: State<'_, MaskState>) -> Result<Vec<u64>, String> {
	with_mask(&state, |m| Ok(m.counts())).await
}

/// Write a new layers.cfg (see layers_cfg::write).
// A command without async runs on the main thread. A slow disk or a lock on the main thread stops the keyboard and mouse input of the
// window (the key releases come late, and the camera keeps its move). Thus each command with file access or a lock is async.
#[tauri::command(async)]
pub(crate) fn layers_cfg_write(path: String, layers: Vec<layers_cfg::NewLayer>) -> Result<(), String> {
	write_atomic(Path::new(&path), layers_cfg::write(&layers)?.as_bytes())
}

/// The ground textures in the model folders, for the mask layers (see Db::ground_textures).
#[tauri::command(async)]
pub(crate) fn ground_textures(models: State<'_, Models>) -> Vec<objdb::GroundTexture> {
	models.0.lock().unwrap_or_else(PoisonError::into_inner).ground_textures()
}

/// Give the open mask the palette of the open layers.cfg (see Mask::set_palette). `map`: the new index of each old index, or null.
#[tauri::command]
pub(crate) async fn mask_set_palette(map: Vec<Option<u8>>, input: State<'_, MaskInput>, state: State<'_, MaskState>) -> Result<MaskInfo, String> {
	let (i, m) = (input.0.clone(), state.0.clone());
	tauri::async_runtime::spawn_blocking(move || {
		let mut i = i.lock().unwrap_or_else(PoisonError::into_inner);
		let mut m = m.lock().unwrap_or_else(PoisonError::into_inner);
		let m = m.as_mut().ok_or("no mask is open")?;
		let cfg = i.1.as_ref().ok_or("no layers.cfg is open")?;
		m.set_palette(&map, cfg.palette.iter().map(|p| p.0).collect())?;
		let info = mask_info(m, cfg, 0);
		// The source mask image has the old colors: it comes from the mask when a tool needs it (see `mask_source`).
		i.0 = None;
		i.2 = true;
		Ok(info)
	})
	.await
	.map_err(|e| e.to_string())?
}

/// True when the open mask has changes (undo steps). `mask_build` replaces them.
#[tauri::command(async)]
pub(crate) fn mask_edited(state: State<'_, MaskState>) -> bool {
	state.0.lock().unwrap_or_else(PoisonError::into_inner).as_ref().is_some_and(|m| m.can_undo())
}

/// Make the mask of the mask painter from the source image and layers.cfg. The mask replaces the open mask.
#[tauri::command]
pub(crate) async fn mask_build(input: State<'_, MaskInput>, state: State<'_, MaskState>) -> Result<MaskInfo, String> {
	let (i, m) = (MaskInput(input.0.clone()), MaskState(state.0.clone()));
	tauri::async_runtime::spawn_blocking(move || build_mask(&i, &m)).await.map_err(|e| e.to_string())?
}

/// Scale the open mask to `size` x `size` pixels (nearest neighbor, see Mask::resized). Its undo steps go.
#[tauri::command]
pub(crate) async fn mask_resize(size: u32, input: State<'_, MaskInput>, state: State<'_, MaskState>) -> Result<(), String> {
	check_size(size)?;
	let (i, m) = (input.0.clone(), state.0.clone());
	tauri::async_runtime::spawn_blocking(move || {
		let mut i = i.lock().unwrap_or_else(PoisonError::into_inner);
		let mut m = m.lock().unwrap_or_else(PoisonError::into_inner);
		let new = m.as_ref().ok_or("no mask is open")?.resized(size, size);
		*m = Some(new);
		// The source mask image comes from the scaled mask when a tool needs it (see `mask_source`).
		i.0 = None;
		i.2 = true;
		Ok(())
	})
	.await
	.map_err(|e| e.to_string())?
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LayerDetail {
	/// The `_co` texture of each layer (game path), empty when the layer RVMAT is not in the model folders.
	co: Vec<String>,
	/// The layer of each palette color (the mask pixel value).
	palette: Vec<u8>,
	/// Diffuse and texture repeat of the first layer: the tile RVMAT files of the game export use them for all layers.
	diffuse: f64,
	repeat: f64,
	/// Layers whose RVMAT did not load, with the reason.
	missing: Vec<String>,
	/// Layers whose RVMAT is not on the disk, but the `_co` texture with the same name is: the view and the surface use that texture.
	no_rvmat: Vec<String>,
	/// The mid detail texture (midDetailTexture of the world in the map config.cpp, else the vanilla one).
	mid: String,
	/// terrainBlendMaxDarkenCoef and terrainBlendMaxBrightenCoef of the world: how much the layer textures can change the satellite color.
	/// shortcut: 0.35 without a value (the value of the user's maps), the CAWorld default is not checked.
	blend: [f64; 2],
	/// The sea color (r, g, b, 0 to 1) from waterTexture of the world in the map config.cpp, when it is a procedural color.
	water: Option<[f64; 3]>,
	/// The clutter of each layer (CfgSurfaces in the map config.cpp), none without a config.cpp.
	clutter: Option<terrain_core::clutter::LayerClutter>,
	/// The `_co` texture of each layer as the game finds it (game path). It is different from `co` for a layer whose texture is a copy that
	/// is not saved yet.
	target: Vec<String>,
	/// The name and the RVMAT (game path) of each layer, in the order of `co`.
	names: Vec<String>,
	materials: Vec<String>,
}

/// The vanilla map configs (below a3\map_* in the model folders) for the clutter of vanilla ground textures. They are read once, and again
/// when the list of configs changes (a new scan of the model folders).
pub(crate) fn vanilla_configs(db: &objdb::Db) -> Arc<Vec<clutter::Vanilla>> {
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
/// `config`, `text`: the text of the map config.cpp and of layers.cfg to use (the Config tab before a save). Without them, the tool reads
/// the files from the disk. `copies`: the RVMAT files that the next save makes (game path in lower case), and the `_co` texture that each
/// one gets a copy of.
#[tauri::command]
pub(crate) async fn layer_detail(layers_cfg: String, config: Option<String>, text: Option<String>, copies: Option<HashMap<String, String>>, models: State<'_, Models>) -> Result<LayerDetail, String> {
	let text_of = |p: &str| std::fs::read(p).map(|b| String::from_utf8_lossy(&b).into_owned()).map_err(|e| format!("{p}: {e}"));
	let cfg = layers_cfg::parse(&text.map_or_else(|| text_of(&layers_cfg), Ok)?).map_err(|e| format!("{layers_cfg}: {e}"))?;
	let copies = copies.unwrap_or_default();
	let copy = |m: &str| copies.get(&m.trim_start_matches('\\').to_ascii_lowercase());
	let db = models.0.lock().unwrap_or_else(PoisonError::into_inner);
	let mut missing = Vec::new();
	// The texture of each layer without an RVMAT (see Db::layer_texture).
	let by_name: Vec<Option<String>> = cfg.layers.iter().map(|l| if copy(&l.material).is_none() && db.file(&l.material).is_none() { db.layer_texture(&l.material) } else { None }).collect();
	let mats: Vec<Option<rvmat::LayerMat>> = cfg
		.layers
		.iter()
		.zip(&by_name)
		.map(|(l, named)| {
			if copy(&l.material).is_some() || named.is_some() {
				return None;
			}
			let r = db
				.file(&l.material)
				.ok_or("not in the model folders".to_string())
				.and_then(|p| std::fs::read(p).map_err(|e| e.to_string()))
				.and_then(|b| rvmat::parse_layer(&b));
			r.map_err(|e| missing.push(format!("{}: {} ({e})", l.name, l.material))).ok()
		})
		.collect();
	// The first layer whose RVMAT is on the disk. A map with only new layers gets the values of a new RVMAT (see ground.ts).
	let first = mats.iter().flatten().next().cloned();
	// The map config.cpp is in the folder of layers.cfg or in a parent folder (bro_laguna: data\Layers.cfg and config.cpp).
	let text = config.or_else(|| Path::new(&layers_cfg).ancestors().skip(1).take(3).map(|d| d.join("config.cpp")).find(|p| p.is_file()).and_then(|p| std::fs::read(p).ok()).map(|b| String::from_utf8_lossy(&b).into_owned()));
	let root = text.as_deref().and_then(|t| terrain_core::cfg::parse(t).ok());
	// The last world class that sets the value (the map class comes after its parents).
	let world = |k: &str| root.as_ref().and_then(|c| c.class("CfgWorlds")).and_then(|w| w.classes().filter_map(|w| w.str(k)).last().map(str::to_string));
	let mid = world("midDetailTexture").unwrap_or_else(|| "a3\\map_data\\middle_mco.paa".into());
	let num = |k: &str| root.as_ref().and_then(|c| c.class("CfgWorlds")).and_then(|w| w.classes().filter_map(|w| w.nums(k).and_then(|n| n.first().copied())).filter(|n| n.is_finite()).last());
	let blend = [num("terrainBlendMaxDarkenCoef").unwrap_or(0.35), num("terrainBlendMaxBrightenCoef").unwrap_or(0.35)];
	let water = world("waterTexture").and_then(|t| rvmat::proc_color(&t));
	let co: Vec<String> = mats.iter().zip(&cfg.layers).zip(&by_name).map(|((m, l), named)| m.as_ref().map(|m| m.co.clone()).or_else(|| copy(&l.material).cloned()).or_else(|| named.clone()).unwrap_or_default()).collect();
	let target: Vec<String> = co.iter().zip(&cfg.layers).map(|(c, l)| if copy(&l.material).is_some() { format!("{}_co.paa", l.material.trim_end_matches(".rvmat")) } else { c.clone() }).collect();
	// A surface matches the _co texture or the RVMAT file name of a layer.
	let files: Vec<Vec<String>> = target.iter().zip(&cfg.layers).map(|(c, l)| vec![c.clone(), l.material.clone()]).collect();
	if root.is_none() {
		if let Some(Err(e)) = text.as_deref().map(terrain_core::cfg::parse) {
			missing.push(format!("clutter: config.cpp ({e})"));
		}
	}
	let v = vanilla_configs(&db);
	let (mut layers, grid) = root.as_ref().map_or_else(|| (vec![None; files.len()], None), |r| clutter::layer_surfaces(r, &files, &v));
	// A layer that has no surface in the map config (or no map config), with a vanilla ground texture (a3\map_*): the clutter of the
	// vanilla map configs.
	let vanilla = |f: &Vec<String>| f.iter().any(|p| clutter::vanilla_folder(p).is_some());
	for (l, f) in layers.iter_mut().zip(&files) {
		if l.is_none() && vanilla(f) {
			*l = clutter::vanilla_clutter(&v, f);
		}
	}
	let clutter = (root.is_some() || layers.iter().any(Option::is_some)).then(|| clutter::LayerClutter { layers: layers.into_iter().map(Option::unwrap_or_default).collect(), grid });
	Ok(LayerDetail {
		mid,
		blend,
		water,
		clutter,
		co,
		target,
		names: cfg.layers.iter().map(|l| l.name.clone()).collect(),
		materials: cfg.layers.iter().map(|l| l.material.clone()).collect(),
		palette: cfg.palette.iter().map(|p| p.1).collect(),
		diffuse: first.as_ref().map_or(1.0, |m| m.diffuse),
		repeat: first.as_ref().map_or(if copies.is_empty() { 5.0 } else { 10.0 }, |m| m.repeat),
		missing,
		no_rvmat: cfg.layers.iter().zip(&by_name).filter(|(_, n)| n.is_some()).map(|(l, _)| l.name.clone()).collect(),
	})
}

/// Binary result: w x h palette indices, row by row. 255 is outside the image. See `Mask::region`.
#[tauri::command]
pub(crate) async fn mask_region(level: u32, x: u32, y: u32, w: u32, h: u32, state: State<'_, MaskState>) -> Result<Response, String> {
	with_mask(&state, move |m| Ok(Response::new(m.region(level, x, y, w, h)))).await
}

/// The game tiles for the limit of 6 layers.
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TileLimit {
	tile_px: u32,
	overlap_px: u32,
	layers_cfg: String,
}

/// Set the limits for the next paint step of the mask (see limits.rs): the rules of the ground, the lines of the distance rule, and the
/// tiles that can have 6 layers. `lines`: null keeps the lines of the last call. The UI calls it before each step. An erase has no limits.
#[tauri::command]
pub(crate) async fn mask_limits(
	rules: Option<limits::Rules>,
	lines: Option<Vec<limits::Line>>,
	tiles: Option<TileLimit>,
	limits: State<'_, LimitState>,
	mask: State<'_, MaskState>,
	sat: State<'_, SatState>,
	terrain: State<'_, TerrainState>,
) -> Result<(), String> {
	let (l, m, s, t) = (limits.0.clone(), mask.0.clone(), sat.0.clone(), terrain.0.clone());
	tauri::async_runtime::spawn_blocking(move || {
		let cfg = tiles.as_ref().map(|t| read_cfg(&t.layers_cfg)).transpose()?;
		let m = m.lock().unwrap_or_else(PoisonError::into_inner);
		let m = m.as_ref().ok_or("no mask is open")?;
		let mut l = l.lock().unwrap_or_else(PoisonError::into_inner);
		let tiles = match (tiles, cfg) {
			(Some(t), Some(c)) => Some((tile_layout(m, &s, t.tile_px, t.overlap_px)?, palette_layers(m, &c))),
			_ => None,
		};
		l.set(rules, lines, tiles, m, t.lock().unwrap_or_else(PoisonError::into_inner).as_ref())
	})
	.await
	.map_err(|e| e.to_string())?
}

/// The tiles (column, row) that already have 6 layers, so the paint since `mask_limits` did not go into them.
#[tauri::command(async)]
pub(crate) fn mask_refused(limits: State<'_, LimitState>) -> Vec<[u32; 2]> {
	limits.0.lock().unwrap_or_else(PoisonError::into_inner).refused()
}

/// Run a paint step with the limits of `mask_limits`. `area`: the pixels that the step can change.
async fn limited(
	limits: &LimitState,
	mask: &MaskState,
	terrain: &TerrainState,
	paint: Paint,
	area: impl FnOnce(&Mask) -> [i64; 4] + Send + 'static,
	f: impl FnOnce(&mut Mask, terrain_core::mask::Allow) -> Option<Rect> + Send + 'static,
) -> Result<Option<Rect>, String> {
	let (l, t) = (limits.0.clone(), terrain.0.clone());
	with_mask(mask, move |m| {
		let Paint::Color(color) = paint else { return Ok(f(m, terrain_core::mask::ALL)) };
		let mut l = l.lock().unwrap_or_else(PoisonError::into_inner);
		let r = area(m);
		l.prepare(m, r, color);
		let t = t.lock().unwrap_or_else(PoisonError::into_inner);
		let (l, t, size) = (&*l, t.as_ref(), (m.width, m.height));
		Ok(f(m, &|x, y| l.allows(t, size, x, y)))
	})
	.await
}

/// All pixels of the mask.
fn everywhere(m: &Mask) -> [i64; 4] {
	[0, 0, m.width as i64, m.height as i64]
}

/// Paint lines of dabs through the points. The result is the changed area or null.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn mask_paint(
	points: Vec<[f64; 2]>,
	radius: f64,
	hardness: f64,
	opacity: f64,
	color: i32,
	seed: u32,
	state: State<'_, MaskState>,
	limits: State<'_, LimitState>,
	terrain: State<'_, TerrainState>,
) -> Result<Option<Rect>, String> {
	let b = Brush {
		radius,
		hardness,
		opacity,
		paint: paint(color),
	};
	let area = points.iter().map(|&p| line_box(p, p, &b)).reduce(|a, r| [a[0].min(r[0]), a[1].min(r[1]), a[2].max(r[2]), a[3].max(r[3])]).unwrap_or_default();
	limited(&limits, &state, &terrain, b.paint, move |_| area, move |m, allow| polyline(&points, |a, z| m.line(a, z, &b, seed, allow))).await
}

/// End the brush stroke. The stroke is one undo step.
#[tauri::command]
pub(crate) async fn mask_end_stroke(state: State<'_, MaskState>) -> Result<(), String> {
	with_mask(&state, |m| {
		m.end_step();
		Ok(())
	})
	.await
}

/// The outline of the mask region at a pixel (pixel corners, see Mask::outline).
#[tauri::command]
pub(crate) async fn mask_outline(x: u32, y: u32, state: State<'_, MaskState>) -> Result<Vec<[f64; 2]>, String> {
	with_mask(&state, move |m| Ok(m.outline(x, y))).await
}

#[tauri::command]
pub(crate) async fn mask_fill(x: u32, y: u32, color: i32, state: State<'_, MaskState>, limits: State<'_, LimitState>, terrain: State<'_, TerrainState>) -> Result<Option<Rect>, String> {
	limited(&limits, &state, &terrain, paint(color), everywhere, move |m, allow| m.fill(x, y, paint(color), allow)).await
}

#[tauri::command]
pub(crate) async fn mask_polygon(points: Vec<[f64; 2]>, color: i32, state: State<'_, MaskState>, limits: State<'_, LimitState>, terrain: State<'_, TerrainState>) -> Result<Option<Rect>, String> {
	limited(&limits, &state, &terrain, paint(color), everywhere, move |m, allow| m.polygon(&points, paint(color), allow)).await
}

/// Paint each pixel of the mask that the limits allow (see `mask_limits`). One undo step.
#[tauri::command]
pub(crate) async fn mask_by_rules(color: u8, state: State<'_, MaskState>, limits: State<'_, LimitState>, terrain: State<'_, TerrainState>) -> Result<Option<Rect>, String> {
	limited(&limits, &state, &terrain, Paint::Color(color), everywhere, move |m, allow| m.paint_where(Paint::Color(color), allow)).await
}

/// Paint the inside of each polygon (pixel coordinates), as one undo step.
#[tauri::command]
pub(crate) async fn mask_polygons(rings: Vec<Vec<[f64; 2]>>, color: i32, state: State<'_, MaskState>) -> Result<Option<Rect>, String> {
	with_mask(&state, move |m| Ok(m.polygons(&rings, paint(color)))).await
}

/// The game tiles, as the export makes them (see tiles::Layout): for the size of the satellite image, or of the mask without one. The
/// images must be square.
pub(crate) fn tile_layout(m: &Mask, sat: &Mutex<Option<Sat>>, tile_px: u32, overlap_px: u32) -> Result<tiles::Layout, String> {
	let sat = sat.lock().unwrap_or_else(PoisonError::into_inner).as_ref().map(|s| (s.width, s.height));
	for (name, (w, h)) in [("mask", (m.width, m.height))].into_iter().chain(sat.map(|s| ("satellite image", s))) {
		if w != h {
			return Err(format!("the {name} must be square. It is {w} x {h} px."));
		}
	}
	tiles::Layout::new(sat.map_or(m.width, |s| s.0), tile_px, overlap_px, 1.0)
}

/// The layer number of each palette index of the mask: the nearest color of layers.cfg, as the export finds it.
pub(crate) fn palette_layers(m: &Mask, cfg: &LayersCfg) -> Vec<u8> {
	m.colors.iter().map(|&c| cfg.nearest(c)).collect()
}

#[derive(serde::Serialize)]
pub(crate) struct TileCheck {
	/// Layer names of layers.cfg (index: layer number).
	names: Vec<String>,
	tiles: Vec<tiles::TileLayers>,
}

/// The layers of each game tile (a tile can have 6 at most).
#[tauri::command]
pub(crate) async fn mask_tile_check(tile_px: u32, overlap_px: u32, layers_cfg: String, state: State<'_, MaskState>, sat: State<'_, SatState>) -> Result<TileCheck, String> {
	let cfg = read_cfg(&layers_cfg)?;
	let sat = sat.0.clone();
	with_mask(&state, move |m| {
		let l = tile_layout(m, &sat, tile_px, overlap_px)?;
		Ok(TileCheck {
			names: cfg.layers.iter().map(|x| x.name.clone()).collect(),
			tiles: m.tile_layers(&l, &palette_layers(m, &cfg)),
		})
	})
	.await
}

#[derive(serde::Serialize)]
pub(crate) struct TileFix {
	rect: Option<Rect>,
	/// The tiles that still have more than 6 layers.
	left: Vec<tiles::TileLayers>,
}

/// Fix the tiles with more than 6 layers, as one undo step (see Mask::fix_tiles). `tile` and `layers`: replace these layer numbers in
/// one tile. Without them: replace the layers with the fewest pixels in each tile with too many layers.
#[tauri::command]
pub(crate) async fn mask_tile_fix(tile_px: u32, overlap_px: u32, layers_cfg: String, tile: Option<[u32; 2]>, layers: Option<Vec<u8>>, state: State<'_, MaskState>, sat: State<'_, SatState>) -> Result<TileFix, String> {
	let cfg = read_cfg(&layers_cfg)?;
	let sat = sat.0.clone();
	with_mask(&state, move |m| {
		let l = tile_layout(m, &sat, tile_px, overlap_px)?;
		let layer = palette_layers(m, &cfg);
		let only = tile.zip(layers.as_deref()).map(|(t, v)| (t[0], t[1], v));
		let (rect, left) = m.fix_tiles(&l, &layer, 6, only);
		Ok(TileFix { rect, left })
	})
	.await
}

#[tauri::command]
pub(crate) async fn mask_undo(redo: bool, state: State<'_, MaskState>) -> Result<Option<Rect>, String> {
	with_mask(&state, move |m| Ok(if redo { m.redo() } else { m.undo() })).await
}

/// Write the mask as one RGB PNG with the palette colors. Without a mask (no layers.cfg), write the source mask image.
#[tauri::command]
pub(crate) async fn mask_export(path: String, input: State<'_, MaskInput>, state: State<'_, MaskState>) -> Result<(), String> {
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

/// Paint a band along a line (mask pixels): full inside `half` pixels, dithered across `feather`. Color -1 is erase.
#[tauri::command]
pub(crate) async fn mask_band(points: Vec<[f64; 2]>, half: f64, feather: f64, color: i32, seed: u32, state: State<'_, MaskState>) -> Result<Option<Rect>, String> {
	with_mask(&state, move |m| Ok(m.band(&points, half, feather, paint(color), seed))).await
}
