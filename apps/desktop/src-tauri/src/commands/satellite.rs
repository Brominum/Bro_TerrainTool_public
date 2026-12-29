//! Commands of the satellite image: open, paint, blend with the mask, shade, and imprint.
use crate::*;

/// Paint the satellite image under the last mask change (see Sat::from_mask). `textures`: the game path of the texture of each palette
/// index ("" for none); `repeat`: the texture repeat in image pixels. One undo step of the satellite image.
#[tauri::command]
pub(crate) async fn sat_from_mask(textures: Vec<String>, repeat: f64, mask: State<'_, MaskState>, sat: State<'_, SatState>, models: State<'_, Models>, cache: State<'_, LayerTextures>) -> Result<Option<Rect>, String> {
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
pub(crate) async fn mask_blend_set(textures: Vec<String>, repeat: f64, layers: Vec<maskblend::LayerBlend>, opacity: f32, on: bool, blend: State<'_, BlendState>, sat: State<'_, SatState>, models: State<'_, Models>, cache: State<'_, LayerTextures>) -> Result<Option<Rect>, String> {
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
pub(crate) async fn mask_blend_apply(blend: State<'_, BlendState>, mask: State<'_, MaskState>, sat: State<'_, SatState>) -> Result<Option<Rect>, String> {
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
/// whole image without polygons. `ragged`: the borders between the layers go in and out by this number of image pixels. One undo step.
#[tauri::command]
pub(crate) async fn sat_paint_mask(textures: Vec<String>, repeat: f64, ragged: f64, rings: Option<Vec<Vec<[f64; 2]>>>, mask: State<'_, MaskState>, sat: State<'_, SatState>, models: State<'_, Models>, cache: State<'_, LayerTextures>) -> Result<Option<Rect>, String> {
	let tex = layer_textures(&textures, repeat, &models, &cache).await?;
	if tex.iter().all(Option::is_none) {
		return Err("no ground textures: select the map folder (layers.cfg) and scan the model folders with the layer RVMAT files".into());
	}
	let (m, s) = (mask.0.clone(), sat.0.clone());
	tauri::async_runtime::spawn_blocking(move || {
		let m = m.lock().unwrap_or_else(PoisonError::into_inner);
		let m = m.as_ref().ok_or("open a mask first")?;
		let mut s = s.lock().unwrap_or_else(PoisonError::into_inner);
		Ok(s.as_mut().ok_or("open a satellite image first")?.paint_from_mask(m, &tex, repeat, ragged, rings.as_deref()))
	})
	.await
	.map_err(|e| e.to_string())?
}

/// The ground texture of each palette index, at the size of one repeat (`repeat` pixels). None without a texture (or when its file is
/// not in the model folders). The textures stay in the cache.
pub(crate) async fn layer_textures(textures: &[String], repeat: f64, models: &State<'_, Models>, cache: &State<'_, LayerTextures>) -> Result<Vec<Option<Arc<sat::Texture>>>, String> {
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

/// Binary result: the preview of the satout border at the south-east map corner, size x size RGBA pixels (see `tiles::satout_preview`).
/// `path`: the satout (PAA or PNG). `fade_px`: the fade distance in satellite image pixels.
#[tauri::command]
pub(crate) async fn satout_preview(path: String, fade_px: f64, size: u32, state: State<'_, SatState>) -> Result<Response, String> {
	let t = tauri::async_runtime::spawn_blocking(move || sat::Texture::load(Path::new(&path))).await.map_err(|e| e.to_string())??;
	with_sat(&state, move |s| {
		let b = tiles::SatoutBorder { texture: &t, fade_px };
		Ok(Response::new(tiles::satout_preview(&b, s.width, size, |x, y| s.get(x, y))))
	})
	.await
}

/// Read the satellite image (PNG or BMP). It replaces the open image. The result is the width and the height.
#[tauri::command]
pub(crate) async fn sat_open(path: String, state: State<'_, SatState>) -> Result<(u32, u32), String> {
	let s = state.0.clone();
	tauri::async_runtime::spawn_blocking(move || {
		// The old image stays until the new image is complete, so that a failed import does not lose it (two images are in memory for a short time).
		Ok(use_sat(Sat::import(std::path::Path::new(&path))?, &s))
	})
	.await
	.map_err(|e| e.to_string())?
}

/// Make a new satellite image the open image. Returns the image size.
pub(crate) fn use_sat(img: Sat, s: &Mutex<Option<Sat>>) -> (u32, u32) {
	let size = (img.width, img.height);
	*s.lock().unwrap_or_else(PoisonError::into_inner) = Some(img);
	size
}

/// Scale the open satellite image to `size` x `size` pixels (see Sat::resized). Its undo steps and the shade layer go.
#[tauri::command]
pub(crate) async fn sat_resize(size: u32, state: State<'_, SatState>, shade: State<'_, ShadeState>) -> Result<(), String> {
	check_size(size)?;
	let shade = shade.0.clone();
	with_sat(&state, move |s| {
		*s = s.resized(size, size);
		Ok(())
	})
	.await?;
	*shade.lock().unwrap_or_else(PoisonError::into_inner) = None;
	Ok(())
}


/// Binary result: w x h RGBA pixels at a level of the mip pyramid. Alpha 0 is outside the image. See `Sat::region`.
#[tauri::command]
pub(crate) async fn sat_region(level: u32, x: u32, y: u32, w: u32, h: u32, state: State<'_, SatState>, shade: State<'_, ShadeState>, colors: State<'_, ColorState>, blend: State<'_, BlendState>, mask: State<'_, MaskState>) -> Result<Response, String> {
	let (mut px, size) = with_sat(&state, move |s| Ok((s.region(level, x, y, w, h), (s.width, s.height)))).await?;
	// The previews over the image, from the bottom up: the color change and the satellite blend (Paint tab), and the shade layer (Objects
	// tab, Imprint).
	// The satellite lock is free here (see ShadeState).
	let (shade, colors, blend, mask) = (shade.0.clone(), colors.0.clone(), blend.0.clone(), mask.0.clone());
	tauri::async_runtime::spawn_blocking(move || {
		let sh = shade.lock().unwrap_or_else(PoisonError::into_inner);
		let co = colors.lock().unwrap_or_else(PoisonError::into_inner);
		let bl = blend.lock().unwrap_or_else(PoisonError::into_inner);
		let m = mask.lock().unwrap_or_else(PoisonError::into_inner);
		if let Some(c) = co.as_ref() {
			c.composite(&mut px, level, x, y, w, h, [size.0, size.1], m.as_ref());
		}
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
pub(crate) struct ShadeInfo {
	/// The area of the preview to show again.
	rect: Option<Rect>,
	/// The number of objects with a shade in the layer.
	objects: usize,
}

/// Set the blur (pixels), the opacity (0 to 1), and the excluded mask layers (one value for each palette index) of the shade layer.
#[tauri::command]
pub(crate) async fn shade_set(blur: u32, opacity: f32, exclude: Vec<bool>, shade: State<'_, ShadeState>) -> Result<ShadeInfo, String> {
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
pub(crate) async fn shade_apply(shade: State<'_, ShadeState>, mask: State<'_, MaskState>, sat: State<'_, SatState>) -> Result<Option<Rect>, String> {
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
pub(crate) fn shade_clear(shade: State<'_, ShadeState>) -> Option<Rect> {
	shade.0.lock().unwrap_or_else(PoisonError::into_inner).take().and_then(|s| s.shown())
}

/// Paint lines of dabs through the points. Tool: "color" (uses color), "clone" (uses offset, source minus destination), "smooth", or "texture".
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn sat_paint(points: Vec<[f64; 2]>, radius: f64, hardness: f64, opacity: f64, tool: String, color: [u8; 3], offset: [f64; 2], state: State<'_, SatState>) -> Result<Option<Rect>, String> {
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
pub(crate) async fn sat_end_stroke(state: State<'_, SatState>) -> Result<(), String> {
	with_sat(&state, |s| {
		s.end_step();
		Ok(())
	})
	.await
}

/// Set the preview of a color change (see maskblend::LayerColors): `all` for the whole image, and one value for each palette index.
/// `soft`: the soft border between the layers in image pixels. The result is the area of the preview to show again (the whole image), or None when there was no preview and no value changes a color.
#[tauri::command]
pub(crate) async fn sat_colors_set(all: sat::Adjust, layers: Vec<sat::Adjust>, soft: f32, colors: State<'_, ColorState>, sat: State<'_, SatState>) -> Result<Option<Rect>, String> {
	let new = maskblend::LayerColors::new(all, layers, soft);
	let on = new.is_some();
	let was = std::mem::replace(&mut *colors.0.lock().unwrap_or_else(PoisonError::into_inner), new).is_some();
	with_sat(&sat, move |s| Ok((was || on).then_some([0, 0, s.width, s.height]))).await
}

/// Paint a color change into the satellite image (one undo step), and remove its preview. The result is the changed area.
#[tauri::command]
pub(crate) async fn sat_colors_apply(all: sat::Adjust, layers: Vec<sat::Adjust>, soft: f32, colors: State<'_, ColorState>, mask: State<'_, MaskState>, sat: State<'_, SatState>) -> Result<Option<Rect>, String> {
	let (colors, mask, sat) = (colors.0.clone(), mask.0.clone(), sat.0.clone());
	tauri::async_runtime::spawn_blocking(move || {
		let mut c = colors.lock().unwrap_or_else(PoisonError::into_inner);
		let m = mask.lock().unwrap_or_else(PoisonError::into_inner);
		let mut s = sat.lock().unwrap_or_else(PoisonError::into_inner);
		let s = s.as_mut().ok_or("open a satellite image first")?;
		*c = None;
		Ok(maskblend::LayerColors::new(all, layers, soft).and_then(|l| l.apply(s, m.as_ref())))
	})
	.await
	.map_err(|e| e.to_string())?
}

/// Undo or redo in the satellite image.
#[tauri::command]
pub(crate) async fn sat_undo(redo: bool, state: State<'_, SatState>) -> Result<Option<Rect>, String> {
	with_sat(&state, move |s| Ok(if redo { s.redo() } else { s.undo() })).await
}

/// The color of one pixel.
#[tauri::command]
pub(crate) async fn sat_pick(x: u32, y: u32, state: State<'_, SatState>) -> Result<[u8; 3], String> {
	with_sat(&state, move |s| if x < s.width && y < s.height { Ok(s.get(x, y)) } else { Err("the point is outside the image".into()) }).await
}

/// Load the texture of the texture brush (PNG, BMP, or PAA). One repeat covers size x size pixels. The result is the texture size.
#[tauri::command]
pub(crate) async fn sat_texture(path: String, size: usize, state: State<'_, SatState>) -> Result<(usize, usize), String> {
	with_sat(&state, move |s| {
		let t = sat::Texture::load(std::path::Path::new(&path))?;
		s.set_texture(&t, size);
		Ok((t.width, t.height))
	})
	.await
}

/// Write the satellite image as one 8-bit RGB PNG.
#[tauri::command]
pub(crate) async fn sat_export(path: String, state: State<'_, SatState>) -> Result<(), String> {
	with_sat(&state, move |s| s.export_png(std::path::Path::new(&path))).await
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ImprintJob {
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
pub(crate) struct Imprinted {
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
pub(crate) async fn imprint(app: tauri::AppHandle, request: tauri::ipc::Request<'_>, mask: State<'_, MaskState>, sat: State<'_, SatState>, shade: State<'_, ShadeState>, parts: State<'_, ExportParts>) -> Result<Imprinted, String> {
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
		let textures: Mutex<HashMap<String, Option<Arc<imprint::Rgba>>>> = Mutex::default();
		let tex = |path: &str| {
			if let Some(t) = textures.lock().unwrap_or_else(PoisonError::into_inner).get(path) {
				return t.clone();
			}
			let t = file(path, false).and_then(|f| std::fs::read(f).ok()).and_then(|b| imprint::Rgba::from_paa(&b).ok()).map(Arc::new);
			textures.lock().unwrap_or_else(PoisonError::into_inner).entry(path.to_string()).or_insert(t).clone()
		};
		let load = |model: &str| file(model, true).and_then(|f| gltf::read_model(&f).ok());
		let mut used = vec![false; data.names.len()];
		for &m in &data.models {
			used[m] = true;
		}
		// The height and the sprite of each model, on all CPU cores.
		let made = terrain_core::par_map(data.names.len(), |k| {
			if !used[k] {
				return (0f32, None);
			}
			let mesh = load(data.names[k]).ok_or_else(|| "not in the model folders".to_string()).and_then(|b| {
				if job.geometry && !is_sat {
					p3d::geometry_mesh(&b)
				} else {
					let mut m = p3d::mesh(&b, false)?;
					p3d::add_proxies(&mut m, false, 2, &load);
					Ok(m)
				}
			});
			let Ok(m) = mesh else { return (0.0, None) };
			let height = m.max[1] - m.min[1];
			// The shade of a taller model reaches farther.
			let s = imprint::Settings { reach: settings.reach + job.per_meter * height, ..settings };
			(height, imprint::sprite(&m, &mut |p: &str| tex(p), cell, &s))
		});
		let failed: Vec<String> = (0..made.len()).filter(|&k| used[k] && made[k].1.is_none()).map(|k| data.names[k].to_string()).collect();
		let (heights, sprites): (Vec<f32>, Vec<Option<imprint::Sprite>>) = made.into_iter().unzip();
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
