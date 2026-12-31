//! Export for the game: the satellite and mask tiles, the tile RVMAT files, and the editable WRP, from the images and heights in memory.
//! The tile steps are the same as in `tiles.rs`. The WRP is made new: heights, the RVMAT of each texture layer cell, and the objects.
use crate::height::Heights;
use crate::layers_cfg;
use crate::mask::Mask;
use crate::rvmat::LayerMat;
use crate::sat::{Sat, Texture};
use crate::tiles::{self, Layout, MaskJob, Rows};
use crate::tilestore::write_atomic;
use crate::wrp::{Body, Object, Wrp};
use std::collections::HashSet;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
	/// Output WRP file.
	pub wrp: PathBuf,
	/// Folder for the tiles and the tile RVMAT files.
	pub layers_dir: PathBuf,
	/// Game path of the layers folder, for example `bromine\bro_msi\data\layers\`.
	pub prefix: String,
	pub tile_px: u32,
	pub overlap_px: u32,
	/// Texture layer size in meters.
	pub layer_size: f64,
	pub layers_cfg: PathBuf,
	/// Folders to find the layer RVMAT files of layers.cfg (for example `P:\`).
	pub search_roots: Vec<PathBuf>,
	/// Write the satellite tiles.
	pub satellite: bool,
	/// The satout (PAA or PNG). When set, the satellite tile border outside the map gets the satout color, not the nearest edge pixel.
	#[serde(default)]
	pub satout: Option<PathBuf>,
	/// The fade from the satellite image to the satout inside the map edge, in meters. 0: a hard edge.
	#[serde(default)]
	pub satout_fade: f64,
}

/// Result: the written files (`S_` and `M_` tiles, PNG) and one line for each step or warning.
#[derive(Debug, Default, serde::Serialize)]
pub struct Report {
	pub pngs: Vec<PathBuf>,
	pub lines: Vec<String>,
}

/// True when the texture layer size is the terrain cell times 1, 2, 4, 8, ... A WRP with a different size does not binarize.
/// The same rule as layerFits in GameExport.tsx.
fn layer_fits(layer: f64, cell: f64) -> bool {
	let k = (layer / cell).log2();
	k > -1e-6 && (k - k.round()).abs() < 1e-6
}

/// Write the tiles, the RVMAT files, and the WRP. `objects` are in the WRP form (model game path, transform). Their IDs are set here.
/// With a satellite image of another size than the mask, the mask is scaled to it (nearest neighbor), so all tiles have one layout.
/// `progress`: see `Progress`. The satellite tiles are the first half when they are written, then the mask tiles, then the WRP.
pub fn export(s: &Settings, mask: &Mask, sat: Option<&Sat>, heights: &Heights, mut objects: Vec<Object>, progress: crate::Progress) -> Result<Report, String> {
	let mut rep = Report::default();
	for (name, w, h) in [("mask", mask.width, mask.height)].into_iter().chain(sat.map(|s| ("satellite image", s.width, s.height))) {
		if w != h {
			return Err(format!("the {name} must be square. It is {w} x {h} px."));
		}
	}
	if heights.ncols != heights.nrows {
		return Err(format!("the heightmap must be square. It is {} x {} cells.", heights.ncols, heights.nrows));
	}
	let scaled = sat.filter(|s| s.width != mask.width).map(|s| mask.resized(s.width, s.height));
	if let Some(m) = &scaled {
		rep.lines.push(format!("the mask is scaled from {} px to the {} px of the satellite image (nearest neighbor)", mask.width, m.width));
	}
	let mask = scaled.as_ref().unwrap_or(mask);
	let px = mask.width;
	let size = heights.ncols as f64 * heights.cellsize;
	let mpp = size / px as f64;
	// The division can give 31.9999999999 for 32.
	let cell_px = (s.layer_size / mpp).round();
	if (s.layer_size / mpp - cell_px).abs() > 1e-6 {
		return Err(format!("the texture layer size {} m is not a whole number of mask pixels ({mpp} m for each pixel)", s.layer_size));
	}
	if !layer_fits(s.layer_size, heights.cellsize) {
		return Err(format!("the texture layer size {} m does not fit the terrain grid. It must be the terrain cell ({} m) times 1, 2, 4, 8, ...", s.layer_size, heights.cellsize));
	}
	let l = Layout::new(px, s.tile_px, s.overlap_px, mpp)?;
	rep.lines.push(format!("map {size} m, mask {px} px ({mpp} m/px), {} x {} tiles of {} px", l.n, l.n, l.tile_px));
	let text = std::fs::read_to_string(&s.layers_cfg).map_err(|e| format!("{}: {e}", s.layers_cfg.display()))?;
	let cfg = layers_cfg::parse(&text)?;
	rep.lines.extend(cfg.warnings.iter().map(|w| format!("layers.cfg: {w}")));
	// Diffuse and repeat come from the first layer RVMAT.
	let found = tiles::find_layer_mats(&cfg, &s.search_roots);
	// A layer without its RVMAT has no ground detail textures in the game, so stop.
	let bad: Vec<String> = found.iter().filter_map(|f| f.mat.as_ref().err().map(|e| format!("layer {}: {} ({e})", f.layer, f.material))).collect();
	if !bad.is_empty() {
		return Err(format!("the layer RVMAT files of layers.cfg must be in the model folders:\n{}", bad.join("\n")));
	}
	let first = found.first().and_then(|f| f.mat.as_ref().ok());
	let (diffuse, repeat) = (first.map_or(1.0, |m| m.diffuse), first.map_or(5.0, |m| m.repeat));
	let mats: Vec<LayerMat> = found
		.into_iter()
		.map(|f| {
			f.mat.unwrap_or(LayerMat {
				diffuse,
				repeat,
				nopx: String::new(),
				co: String::new(),
			})
		})
		.collect();
	let mut prefix = s.prefix.trim().to_string();
	if !prefix.is_empty() && !prefix.ends_with('\\') {
		prefix.push('\\');
	}
	// All checks before the first file, so that an error does not leave a part of a new export with a part of the old one.
	let layer: Vec<u8> = mask.colors.iter().map(|&c| cfg.nearest(c)).collect();
	let mut bad = Vec::new();
	for t in mask.tile_layers(&l, &layer).iter().filter(|t| t.layers.len() > 6) {
		let mut present: Vec<u8> = t.layers.iter().map(|v| v.0).collect();
		present.sort_unstable();
		bad.push(tiles::too_many_layers(t.tx, t.ty, &present, &cfg));
	}
	if !bad.is_empty() {
		return Err(format!("{} tiles have more than 6 layers (a tile can have 6 at most):\n{}", bad.len(), bad.join("\n")));
	}
	std::fs::create_dir_all(&s.layers_dir).map_err(|e| format!("{}: {e}", s.layers_dir.display()))?;
	if let (true, Some(sat)) = (s.satellite, sat) {
		let satout = s.satout.as_deref().map(Texture::load).transpose().map_err(|e| format!("satout: {e}"))?;
		let rows = Rows::from_fn(px, px, |y| (0..px).flat_map(|x| sat.get(x, y)).collect());
		let border = satout.as_ref().map(|texture| tiles::SatoutBorder {
			texture,
			fade_px: s.satout_fade.max(0.0) / mpp,
		});
		let n = tiles::satellite_tiles_from(rows, &l, &s.layers_dir, border.as_ref(), &mut |v| progress(v * 0.5))?;
		rep.lines.push(match &s.satout {
			Some(p) => format!("{n} satellite tiles, the border outside the map from the satout {} (fade {} m)", p.display(), s.satout_fade.max(0.0)),
			None => format!("{n} satellite tiles"),
		});
		rep.pngs.extend(names(&l, "S", "lco"));
	}
	let job = MaskJob {
		layout: l,
		layers: &cfg,
		mats: &mats,
		cell_px: cell_px as u32,
		prefix,
		diffuse,
		repeat,
	};
	let rows = Rows::from_fn(px, px, |y| (0..px).flat_map(|x| mask.colors[mask.get(x, y) as usize]).collect());
	let first = if s.satellite && sat.is_some() { 0.5 } else { 0.0 };
	let mt = tiles::mask_tiles_from(rows, &job, &s.layers_dir, &mut |v| progress(first + v * (0.95 - first)))?;
	rep.lines.push(format!("{} mask tiles, {} RVMAT files in {}", mt.tiles, mt.rvmats.len(), s.layers_dir.display()));
	rep.pngs.extend(names(&l, "M", "lca"));
	let cells = px / cell_px as u32;
	let values = heights.values();
	let south: Vec<f32> = values.chunks(heights.ncols).rev().flatten().copied().collect();
	let count = objects.len();
	for (i, o) in objects.iter_mut().enumerate() {
		o.id = i as u32;
	}
	// End marker: NaN matrix and an empty model path. shortcut: its ID in TB files has an unknown meaning (bro_range: 21228356); the object count is used.
	objects.push(Object {
		transform: [f32::NAN; 12],
		id: count as u32,
		model: String::new(),
	});
	let mut w = Wrp {
		layers: (cells, cells),
		grid: (heights.ncols as u32, heights.nrows as u32),
		layer_size: s.layer_size as f32,
		heights: south,
		rest: Vec::new(),
		body: Ok(Body {
			material_index: Vec::new(),
			materials: Vec::new(),
			objects,
		}),
	};
	w.set_materials(&mt.cells)?;
	if let Some(d) = s.wrp.parent() {
		std::fs::create_dir_all(d).map_err(|e| format!("{}: {e}", d.display()))?;
	}
	write_atomic(&s.wrp, &w.write())?;
	rep.lines.push(format!(
		"{}: {} x {} heights, {} materials, {count} objects",
		s.wrp.display(),
		w.grid.0,
		w.grid.1,
		w.body.as_ref().map_or(0, |b| b.materials.len())
	));
	// The new files are complete: the tile files of an earlier export (other tile numbers or other layers) would only go into the PBO.
	let used: HashSet<String> = names(&l, "S", "lco").into_iter().chain(names(&l, "M", "lca")).flat_map(|p| [p.with_extension("paa"), p]).map(|p| p.to_string_lossy().to_ascii_lowercase()).chain(mt.rvmats.iter().map(|n| n.to_ascii_lowercase())).collect();
	let mut old = old_tiles(&s.layers_dir, &used)?;
	if rep.pngs.iter().all(|p| p.to_string_lossy().starts_with('M')) {
		// This export wrote no satellite tiles, so the old ones can be the only copy.
		let all = old.len();
		old.retain(|f| !f.file_name().is_some_and(|n| n.to_string_lossy().to_ascii_lowercase().starts_with('s')));
		if old.len() < all {
			rep.lines.push(format!("{} satellite tile files of an earlier export stay, because this export did not write satellite tiles", all - old.len()));
		}
	}
	let (mut gone, mut locked) = (0, Vec::new());
	for f in &old {
		match std::fs::remove_file(f) {
			Ok(()) => gone += 1,
			Err(e) => locked.push(format!("{}: {e}", f.display())),
		}
	}
	if gone > 0 {
		rep.lines.push(format!("{gone} tile files of an earlier export deleted"));
	}
	if !locked.is_empty() {
		rep.lines.push(format!("{} tile files of an earlier export could not be deleted, and they go into the PBO:\n{}", locked.len(), locked.join("\n")));
	}
	Ok(rep)
}

/// The tile files (`S_000_000_lco`, `M_000_000_lca` as PNG and PAA, `P_000-000_*.rvmat`) in `dir` that are not in `used` (lower case).
fn old_tiles(dir: &Path, used: &HashSet<String>) -> Result<Vec<PathBuf>, String> {
	let tile = |n: &str| {
		let b = n.as_bytes();
		// The two tile numbers and the character between them.
		let at = |sep: u8| b.len() > 10 && b[1] == b'_' && b[5] == sep && b[9] == b'_' && [2, 3, 4, 6, 7, 8].iter().all(|&i| b[i].is_ascii_digit());
		match b.first() {
			Some(b's') => at(b'_') && matches!(&n[10..], "lco.png" | "lco.paa"),
			Some(b'm') => at(b'_') && matches!(&n[10..], "lca.png" | "lca.paa"),
			Some(b'p') => at(b'-') && n.ends_with(".rvmat"),
			_ => false,
		}
	};
	let mut out = Vec::new();
	for f in std::fs::read_dir(dir).map_err(|e| format!("{}: {e}", dir.display()))?.flatten() {
		let name = f.file_name().to_string_lossy().to_ascii_lowercase();
		if tile(&name) && !used.contains(&name) && f.path().is_file() {
			out.push(f.path());
		}
	}
	out.sort();
	Ok(out)
}

/// The objects of the game export from the UI (see objectBytes in GameExport.tsx).
pub struct ObjectData<'a> {
	pub transforms: Vec<[f32; 12]>,
	/// The index in `names` of each object.
	pub models: Vec<usize>,
	pub names: Vec<&'a str>,
}

/// Read the object bytes of the UI: object count u32, 12 f32 for each object (the WRP transform), one u32 model index for each object,
/// then the model names (game paths or model keys) as UTF-8 text with one name on each line.
pub fn read_objects(b: &[u8]) -> Result<ObjectData<'_>, String> {
	let short = "the object data is too short";
	let u = |o: usize| b.get(o..o + 4).map(|x| u32::from_le_bytes(x.try_into().unwrap())).ok_or(short);
	let n = u(0)? as usize;
	let names: Vec<&str> = std::str::from_utf8(b.get(4 + n * 52..).ok_or(short)?).map_err(|e| e.to_string())?.split('\n').collect();
	let mut transforms = Vec::with_capacity(n);
	let mut models = Vec::with_capacity(n);
	for i in 0..n {
		let mut t = [0f32; 12];
		for (k, v) in t.iter_mut().enumerate() {
			*v = f32::from_bits(u(4 + i * 48 + k * 4)?);
		}
		transforms.push(t);
		let m = u(4 + n * 48 + i * 4)? as usize;
		if m >= names.len() {
			return Err("an object has a model index that is not in the list".into());
		}
		models.push(m);
	}
	Ok(ObjectData { transforms, models, names })
}

fn names(l: &Layout, kind: &str, end: &str) -> Vec<PathBuf> {
	(0..l.n).flat_map(|ty| (0..l.n).map(move |tx| PathBuf::from(format!("{kind}_{tx:03}_{ty:03}_{end}.png")))).collect()
}

#[cfg(test)]
mod tests {
	use super::*;
	use crate::asc::Asc;
	#[test]
	fn reads_the_object_bytes_of_the_ui() {
		// The same bytes as in GameExport.test.ts: one object with the model 1 of "m1" and "m2".
		let t: [f32; 12] = [1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0, 2.0, 0.0, 0.0];
		let mut b = 1u32.to_le_bytes().to_vec();
		b.extend(t.iter().flat_map(|v| v.to_le_bytes()));
		b.extend(1u32.to_le_bytes());
		b.extend(b"m1\nm2");
		let d = read_objects(&b).unwrap();
		assert_eq!((d.transforms, d.models, d.names), (vec![t], vec![1], vec!["m1", "m2"]));
		// A model index outside the list, and data that is too short, are errors.
		b[52] = 2;
		assert!(read_objects(&b).is_err());
		assert!(read_objects(&b[..40]).is_err());
	}
	#[test]
	fn writes_tiles_and_a_wrp_that_reads_back() {
		let dir = std::env::temp_dir().join(format!("terrain_game_{}", std::process::id()));
		let _ = std::fs::remove_dir_all(&dir);
		let cfg_path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../tests/fixtures/bro_msi/Layers.cfg");
		// The sample files are not in the repository.
		let Ok(text) = std::fs::read_to_string(&cfg_path) else {
			eprintln!("SKIPPED: {} is missing", cfg_path.display());
			return;
		};
		let cfg = layers_cfg::parse(&text).unwrap();
		let colors: Vec<[u8; 3]> = cfg.palette.iter().map(|p| p.0).collect();
		// 256 px mask at 1 m: left half the first palette color, right half the second one.
		let mask = Mask::from_fn(256, 256, colors, |x, _| (x >= 128) as u8);
		let sat = Sat::from_fn(256, 256, |x, y| [x as u8, y as u8, 7]);
		let south: Vec<f32> = (0..128 * 128).map(|i| (i / 128) as f32).collect();
		let h = Heights::from_asc(&Asc::from_south_rows(128, 128, &south, 0.0, 0.0, 2.0));
		let s = Settings {
			wrp: dir.join("map.wrp"),
			layers_dir: dir.join("layers"),
			prefix: "x\\map\\data\\layers".into(),
			tile_px: 256,
			overlap_px: 64,
			layer_size: 32.0,
			layers_cfg: cfg_path,
			search_roots: vec![PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../tests/fixtures/bro_msi/P")],
			satellite: true,
			satout: None,
			satout_fade: 0.0,
		};
		let obj = Object {
			transform: [1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0, 10.0, 5.0, 20.0],
			id: 99,
			model: "a3\\x\\y.p3d".into(),
		};
		// 48 m is 24 terrain cells of 2 m: an error before the first file.
		let bad = Settings { layer_size: 48.0, ..s.clone() };
		assert!(export(&bad, &mask, Some(&sat), &h, vec![], &mut |_| true).unwrap_err().contains("does not fit the terrain grid"));
		assert!(!bad.layers_dir.exists());
		assert!(layer_fits(30.0, 7.5) && layer_fits(7.5, 7.5) && !layer_fits(40.0, 7.5) && !layer_fits(3.75, 7.5));
		let mut last = 0.0;
		let rep = export(&s, &mask, Some(&sat), &h, vec![obj.clone(), obj.clone()], &mut |v| {
			assert!(v >= last);
			last = v;
			true
		})
		.unwrap();
		assert!(last > 0.5);
		// A cancel stops the export.
		assert_eq!(export(&s, &mask, Some(&sat), &h, vec![], &mut |v| v < 0.3).unwrap_err(), crate::CANCELLED);
		// Files of an earlier export with more tiles and other layers: only these are old.
		assert!(!rep.lines.iter().any(|l| l.contains("earlier export")), "{:?}", rep.lines);
		let old = ["M_007_000_lca.png", "P_000-000_L04_L05.rvmat", "S_007_000_lco.paa"].map(|n| s.layers_dir.join(n));
		for f in &old {
			std::fs::write(f, "x").unwrap();
		}
		for n in ["readme.txt", "m_x.png"] {
			std::fs::write(s.layers_dir.join(n), "x").unwrap();
		}
		let again = export(&s, &mask, Some(&sat), &h, vec![obj.clone(), obj], &mut |_| true).unwrap();
		assert!(again.lines.contains(&"3 tile files of an earlier export deleted".to_string()), "{:?}", again.lines);
		assert!(old.iter().all(|f| !f.exists()));
		// The other files and the tiles of the map stay.
		assert!(["readme.txt", "m_x.png"].iter().all(|n| s.layers_dir.join(n).is_file()));
		assert!(again.pngs.iter().all(|p| s.layers_dir.join(p).is_file()));
		// Without new satellite tiles, the old ones stay.
		for f in &old {
			std::fs::write(f, "x").unwrap();
		}
		let no_sat = export(&Settings { satellite: false, ..s.clone() }, &mask, Some(&sat), &h, vec![], &mut |_| true).unwrap();
		assert_eq!(old.iter().map(|f| f.exists()).collect::<Vec<_>>(), [false, false, true], "{:?}", no_sat.lines);
		std::fs::remove_file(&old[2]).unwrap();
		// A heightmap that is not square, and tiles with too many layers, stop the export before the first file.
		let none = Settings { layers_dir: dir.join("none"), wrp: dir.join("none.wrp"), ..s.clone() };
		let wide = Heights::from_asc(&Asc::from_south_rows(128, 64, &south[..128 * 64], 0.0, 0.0, 2.0));
		assert!(export(&none, &mask, Some(&sat), &wide, vec![], &mut |_| true).unwrap_err().contains("square"));
		let layers: String = (0..7).map(|i| format!("class l{i} {{ material=\"{}\"; }};\n", cfg.layers[0].material)).collect();
		let legend: String = (0..7).map(|i| format!("l{i}[]={{{{{},0,0}}}};\n", i * 30)).collect();
		std::fs::write(dir.join("many.cfg"), format!("class Layers {{\n{layers}}};\nclass Legend {{ class Colors {{\n{legend}}}; }};\n")).unwrap();
		let none = Settings { layers_cfg: dir.join("many.cfg"), ..none };
		let many = Mask::from_fn(256, 256, (0..7).map(|i| [i * 30, 0, 0]).collect(), |x, _| (x / 37) as u8);
		assert!(export(&none, &many, Some(&sat), &h, vec![], &mut |_| true).unwrap_err().contains("more than 6 layers"));
		assert!(!none.layers_dir.exists());
		assert!(rep.pngs.iter().all(|p| s.layers_dir.join(p).is_file()), "{:?}", rep.pngs);
		// A mask of half the size gives the same tile files.
		let half = Settings { layers_dir: dir.join("half"), wrp: dir.join("half.wrp"), ..s.clone() };
		let small = mask.resized(128, 128);
		let r = export(&half, &small, Some(&sat), &h, vec![], &mut |_| true).unwrap();
		assert_eq!(r.pngs, rep.pngs);
		for p in &r.pngs {
			assert_eq!(std::fs::read(half.layers_dir.join(p)).unwrap(), std::fs::read(s.layers_dir.join(p)).unwrap(), "{p:?}");
		}
		let w = crate::wrp::read(&std::fs::read(&s.wrp).unwrap()).unwrap();
		assert_eq!((w.layers, w.grid, w.layer_size), ((8, 8), (128, 128), 32.0));
		assert_eq!((w.heights[0], w.heights[128 * 127]), (0.0, 127.0));
		let b = w.body.unwrap();
		assert_eq!(b.objects.iter().map(|o| o.id).collect::<Vec<_>>(), [0, 1, 2]);
		assert!(b.objects[2].transform[0].is_nan() && b.objects[2].model.is_empty());
		assert!(b.materials[1].starts_with("x\\map\\data\\layers\\P_000-000_"), "{:?}", b.materials);
		assert!(b.material_index.iter().all(|&i| i > 0));
		std::fs::remove_dir_all(&dir).unwrap();
	}
}
