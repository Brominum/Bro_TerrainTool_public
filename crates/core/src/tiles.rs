//! Tile pipeline: cut the satellite and the mask into tiles, encode the mask tiles, and write the tile RVMAT files.
//! The tool reads the source images row by row. It keeps only the rows of one tile row in memory.
use crate::layers_cfg::LayersCfg;
use crate::rvmat::{self, LayerMat, TileMat};
use crate::sat::Texture;
use std::collections::{BTreeSet, HashMap, VecDeque};
use std::fs::File;
use std::io::{BufReader, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

/// Mask tile code (R, G, B, A) for each slot. Slots 3 to 5 are all blue: only the alpha tells them apart (see `spread_alpha`).
pub const SLOT_CODES: [[u8; 4]; 6] = [[0, 0, 0, 255], [255, 0, 0, 255], [0, 255, 0, 255], [0, 0, 255, 255], [0, 0, 255, 128], [0, 0, 255, 0]];

/// The distance in pixels that `spread_alpha` reaches. Verified with the TB tiles of bro_msi (7 and 9 do not agree).
const ALPHA_REACH: usize = 8;

/// Give the pixels near a blue area (slots 3 to 5) the alpha of the nearest blue pixel, as TB does. The color does not change.
/// The game filters the mask: a mix of alpha 255 (next to it) and alpha 0 (slot 5) is the alpha of slot 4, so without this step a line
/// of a wrong layer can show at the border. Distance: the larger of the distances in x and y. Equal distance: the lower alpha.
fn spread_alpha(rgba: &mut [u8], size: usize) {
	let mut alpha: Vec<u8> = rgba.chunks_exact(4).map(|p| if p[2] == 255 { p[3] } else { 255 }).collect();
	// The step that reached a pixel. 0: blue.
	let mut step: Vec<u8> = rgba.chunks_exact(4).map(|p| if p[2] == 255 { 0 } else { u8::MAX }).collect();
	let near = |i: usize| {
		let (x, y) = (i % size, i / size);
		(y.saturating_sub(1)..(y + 2).min(size)).flat_map(move |v| (x.saturating_sub(1)..(x + 2).min(size)).map(move |u| v * size + u))
	};
	let mut edge: Vec<usize> = (0..step.len()).filter(|&i| step[i] == 0 && near(i).any(|j| step[j] != 0)).collect();
	for s in 1..=ALPHA_REACH as u8 {
		let mut next = Vec::new();
		for &i in &edge {
			for j in near(i) {
				if step[j] == u8::MAX {
					step[j] = s;
					alpha[j] = alpha[i];
					next.push(j);
				} else if step[j] == s {
					alpha[j] = alpha[j].min(alpha[i]);
				}
			}
		}
		edge = next;
	}
	for (p, a) in rgba.chunks_exact_mut(4).zip(alpha) {
		p[3] = a;
	}
}

/// Put the layers of a tile (ascending layer numbers) in the order of their slots. With 5 or 6 layers, the 3 layers with the most pixels
/// get slots 0 to 2 (ascending layer number), as in the TB tiles of bro_msi: these slots do not use the alpha. The other layers follow,
/// the most pixels first, so that the rarest layers have the alpha codes. `count`: the pixels of each layer number.
/// shortcut: the order of TB in slots 3 to 5 is not known. Any order is correct when the mask tile and the RVMAT agree.
fn slot_order(layers: &mut [u8], count: &[u64; 256]) {
	if layers.len() > 4 {
		layers.sort_by_key(|&i| (std::cmp::Reverse(count[i as usize]), i));
		layers[..3].sort();
	}
}

#[derive(Debug, Clone, Copy)]
pub struct Layout {
	pub image_px: u32,
	pub tile_px: u32,
	pub overlap_px: u32,
	pub mpp: f64,
	/// Tiles for each axis.
	pub n: u32,
}

impl Layout {
	pub fn new(image_px: u32, tile_px: u32, overlap_px: u32, mpp: f64) -> Result<Layout, String> {
		if overlap_px >= tile_px || !overlap_px.is_multiple_of(2) {
			return Err(format!("overlap {overlap_px} px must be even and less than the tile size {tile_px} px"));
		}
		let n = image_px.div_ceil(tile_px - overlap_px);
		Ok(Layout { image_px, tile_px, overlap_px, mpp, n })
	}
	pub fn step_px(&self) -> u32 {
		self.tile_px - self.overlap_px
	}
	/// Image pixel of tile pixel 0 on one axis. It can be less than 0 (the border).
	pub fn origin(&self, t: u32) -> i64 {
		t as i64 * self.step_px() as i64 - (self.overlap_px / 2) as i64
	}
	/// TexGen uvTransform of tile (tx, ty): aside, up, dir, pos.
	/// The V axis uses the image size. In the samples, the image size is equal to the tile size T.
	pub fn uv(&self, tx: u32, ty: u32) -> [[f64; 3]; 4] {
		let t = self.tile_px as f64 * self.mpp;
		let step = self.step_px() as f64 * self.mpp;
		let h = (self.overlap_px / 2) as f64 * self.mpp;
		let size = self.image_px as f64 * self.mpp;
		[[1.0 / t, 0.0, 0.0], [0.0, 0.0, 1.0 / t], [0.0, -1.0 / t, 0.0], [(h - tx as f64 * step) / t, (size + h - ty as f64 * step) / t, 0.0]]
	}
	/// True when each texture layer cell of `cell_px` pixels lies fully inside the tile that owns it (the tile of its first pixel).
	/// Each cell uses one tile RVMAT, so a cell must not cross the edge of its tile.
	pub fn cells_fit(&self, cell_px: u32) -> bool {
		if cell_px == 0 || !self.image_px.is_multiple_of(cell_px) {
			return false;
		}
		(0..self.image_px / cell_px).all(|c| {
			let start = (c * cell_px) as i64 - self.origin((c * cell_px / self.step_px()).min(self.n - 1));
			start >= 0 && start + cell_px as i64 <= self.tile_px as i64
		})
	}
	/// The lowest even overlap (2 px or more, as in TB) at which the texture layer cells fit in their tiles. None: no overlap fits.
	pub fn lowest_overlap(image_px: u32, tile_px: u32, cell_px: u32, mpp: f64) -> Option<u32> {
		(2..tile_px).step_by(2).find(|&o| Layout::new(image_px, tile_px, o, mpp).is_ok_and(|l| l.cells_fit(cell_px)))
	}
	/// Overlapped area as TB shows it: 1 - (step / tile)^2.
	pub fn overlapped_area(&self) -> f64 {
		1.0 - (self.step_px() as f64 / self.tile_px as f64).powi(2)
	}
}

impl Layout {
	/// The pixels of a tile in a mask of `size` x `size` pixels: x0, y0, x1, y1 (see `TileLayers::rect`).
	pub fn rect_in(&self, size: u32, tx: u32, ty: u32) -> [u32; 4] {
		let px = |o: u32| crate::mask::nearest(o, self.image_px, size);
		let span = |t: u32| [px(self.origin(t).max(0) as u32), px((self.origin(t) + self.tile_px as i64).min(self.image_px as i64) as u32 - 1) + 1];
		let ([x0, x1], [y0, y1]) = (span(tx), span(ty));
		[x0, y0, x1, y1]
	}
}

/// The layers of one tile.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
pub struct TileLayers {
	/// Tile column (from the west) and row (from the north), as in the file name `M_<tx>_<ty>_lca.png`.
	pub tx: u32,
	pub ty: u32,
	/// The mask pixels of the tile: x0, y0, x1, y1 (x1 and y1 are not in it). Row 0 is the north row. The border outside the image
	/// repeats the edge pixels, so it adds no layer.
	pub rect: [u32; 4],
	/// Layer number and pixel count, the most pixels first.
	pub layers: Vec<(u8, u64)>,
}

/// The layers of each tile, as the mask step finds them. `layer(x, y)` is the layer number of a mask pixel. The mask has `size` x `size`
/// pixels: when the tiles are for an image of another size, the export scales the mask to it (nearest neighbor), and the result here has
/// the mask pixels that a tile then uses. shortcut: with a mask larger than the image, this also counts mask pixels that the scale skips.
pub fn tile_layers(l: &Layout, size: u32, layer: impl Fn(u32, u32) -> u8 + Sync) -> Vec<TileLayers> {
	crate::par_map((l.n * l.n) as usize, |t| {
		let (tx, ty) = (t as u32 % l.n, t as u32 / l.n);
		let [x0, y0, x1, y1] = l.rect_in(size, tx, ty);
		let mut count = [0u64; 256];
		for y in y0..y1 {
			for x in x0..x1 {
				count[layer(x, y) as usize] += 1;
			}
		}
		let mut layers: Vec<(u8, u64)> = (0..=255u8).filter(|&i| count[i as usize] > 0).map(|i| (i, count[i as usize])).collect();
		layers.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(&b.0)));
		TileLayers { tx, ty, rect: [x0, y0, x1, y1], layers }
	})
}

/// The error line of a tile with more than 6 layers. `present`: its layer numbers.
pub fn too_many_layers(tx: u32, ty: u32, present: &[u8], cfg: &LayersCfg) -> String {
	let names: Vec<&str> = present.iter().map(|&i| cfg.layers[i as usize].name.as_str()).collect();
	format!("tile ({tx},{ty}) has {} layers: {}", present.len(), names.join(", "))
}

/// Source image (PNG or 24/32-bit BMP, or rows from memory) that the tool reads row by row. Each row is RGB.
pub struct Rows<'a> {
	src: Src<'a>,
	pub(crate) width: u32,
	pub(crate) height: u32,
	next: u32,
	first: u32,
	buf: VecDeque<Vec<u8>>,
}

enum Src<'a> {
	/// Function that gives row y as RGB (an image in memory).
	Fn(Box<dyn FnMut(u32) -> Vec<u8> + 'a>),
	Png(png::Reader<BufReader<File>>, png::ColorType),
	/// File, offset of the pixel data, row stride, bytes for each pixel, rows are stored bottom-up.
	Bmp(File, u64, usize, usize, bool),
}

impl<'a> Rows<'a> {
	/// Rows from memory: `row(y)` gives row y (row 0 is the north row) as RGB, 3 bytes for each pixel.
	pub fn from_fn(width: u32, height: u32, row: impl FnMut(u32) -> Vec<u8> + 'a) -> Rows<'a> {
		Rows {
			src: Src::Fn(Box::new(row)),
			width,
			height,
			next: 0,
			first: 0,
			buf: VecDeque::new(),
		}
	}
	pub(crate) fn open(path: &Path) -> Result<Rows<'static>, String> {
		let err = |e: &dyn std::fmt::Display| format!("{}: {e}", path.display());
		let mut f = File::open(path).map_err(|e| err(&e))?;
		let mut head = [0u8; 54];
		let is_bmp = f.read_exact(&mut head).is_ok() && &head[0..2] == b"BM";
		f.seek(SeekFrom::Start(0)).map_err(|e| err(&e))?;
		if is_bmp {
			let u32_at = |o: usize| u32::from_le_bytes(head[o..o + 4].try_into().unwrap());
			let (width, h) = (u32_at(18), u32_at(22) as i32);
			let bpp = u16::from_le_bytes([head[28], head[29]]) as usize;
			let compression = u32_at(30);
			// Compression 3 (bit fields) is accepted for 32-bit files, which use the BGRA order.
			if !(bpp == 24 && compression == 0 || bpp == 32 && (compression == 0 || compression == 3)) {
				return Err(err(&format!("BMP with {bpp} bits and compression {compression} is not supported. Use 24-bit RGB.")));
			}
			let stride = (width as usize * bpp).div_ceil(32) * 4;
			let src = Src::Bmp(f, u32_at(10) as u64, stride, bpp / 8, h > 0);
			return Ok(Rows {
				src,
				width,
				height: h.unsigned_abs(),
				next: 0,
				first: 0,
				buf: VecDeque::new(),
			});
		}
		let mut d = png::Decoder::new(BufReader::new(f));
		d.set_transformations(png::Transformations::EXPAND | png::Transformations::STRIP_16);
		let reader = d.read_info().map_err(|e| err(&e))?;
		if reader.info().interlaced {
			return Err(err(&"interlaced PNG files are not supported. Save the file without interlace."));
		}
		let (width, height) = (reader.info().width, reader.info().height);
		let color = reader.output_color_type().0;
		Ok(Rows {
			src: Src::Png(reader, color),
			width,
			height,
			next: 0,
			first: 0,
			buf: VecDeque::new(),
		})
	}
	/// Read rows until row `last` is in memory.
	pub(crate) fn fill_to(&mut self, last: u32) -> Result<(), String> {
		while self.next <= last {
			let rgb: Vec<u8> = match &mut self.src {
				Src::Fn(f) => f(self.next),
				Src::Png(reader, color) => {
					let row = reader.next_row().map_err(|e| e.to_string())?.ok_or("PNG ends too early")?;
					let d = row.data();
					match color {
						png::ColorType::Rgb => d.to_vec(),
						png::ColorType::Rgba => d.chunks_exact(4).flat_map(|p| [p[0], p[1], p[2]]).collect(),
						png::ColorType::Grayscale => d.iter().flat_map(|&g| [g, g, g]).collect(),
						png::ColorType::GrayscaleAlpha => d.chunks_exact(2).flat_map(|p| [p[0], p[0], p[0]]).collect(),
						png::ColorType::Indexed => return Err("indexed PNG was not expanded".into()),
					}
				}
				Src::Bmp(f, data, stride, bytes, bottom_up) => {
					let r = if *bottom_up { self.height - 1 - self.next } else { self.next };
					let mut d = vec![0u8; *stride];
					f.seek(SeekFrom::Start(*data + r as u64 * *stride as u64)).map_err(|e| e.to_string())?;
					f.read_exact(&mut d).map_err(|_| "BMP ends too early".to_string())?;
					d.chunks_exact(*bytes).take(self.width as usize).flat_map(|p| [p[2], p[1], p[0]]).collect()
				}
			};
			self.buf.push_back(rgb);
			self.next += 1;
		}
		Ok(())
	}
	pub(crate) fn drop_before(&mut self, r: u32) {
		while self.first < r && !self.buf.is_empty() {
			self.buf.pop_front();
			self.first += 1;
		}
	}
	pub(crate) fn row(&self, r: u32) -> &[u8] {
		&self.buf[(r - self.first) as usize]
	}
	/// The rows in memory: the number of the first row, and the rows.
	fn band(&self) -> (u32, &VecDeque<Vec<u8>>) {
		(self.first, &self.buf)
	}
	/// Load the rows of tile row `ty`. Rows outside the image are clamped.
	fn load_band(&mut self, l: &Layout, ty: u32) -> Result<(), String> {
		let o = l.origin(ty);
		let lo = o.clamp(0, self.height as i64 - 1) as u32;
		let hi = (o + l.tile_px as i64 - 1).clamp(0, self.height as i64 - 1) as u32;
		self.fill_to(hi)?;
		self.drop_before(lo);
		Ok(())
	}
}

/// Write a tile PNG. A file with the same bytes stays as it is (its time does not change), so that the PAA conversion skips it
/// (see paaconv.rs).
fn write_png(path: &Path, w: u32, h: u32, color: png::ColorType, data: &[u8]) -> Result<(), String> {
	let mut bytes = Vec::new();
	{
		let mut e = png::Encoder::new(&mut bytes, w, h);
		e.set_color(color);
		e.set_depth(png::BitDepth::Eight);
		let mut wr = e.write_header().map_err(|e| e.to_string())?;
		wr.write_image_data(data).map_err(|e| format!("{}: {e}", path.display()))?;
	}
	if std::fs::metadata(path).is_ok_and(|m| m.len() == bytes.len() as u64) && std::fs::read(path).is_ok_and(|old| old == bytes) {
		return Ok(());
	}
	std::fs::write(path, &bytes).map_err(|e| format!("{}: {e}", path.display()))
}

fn check_size(rows: &Rows, l: &Layout, what: &str) -> Result<(), String> {
	if rows.width != l.image_px || rows.height != l.image_px {
		return Err(format!("{what} is {} x {} px. The settings need {} x {} px.", rows.width, rows.height, l.image_px, l.image_px));
	}
	Ok(())
}

/// Write the satellite tiles `S_<tx>_<ty>_lco.png`. Returns the number of tiles.
/// The border outside the image repeats the nearest edge pixel. Verified with the bro_msi sample tiles.
pub fn satellite_tiles(src: &Path, l: &Layout, out: &Path) -> Result<u32, String> {
	satellite_tiles_from(Rows::open(src)?, l, out, None, &mut |_| true)
}

/// The same as `satellite_tiles`, from rows in memory.
/// `satout`: the border outside the image gets the satout color, not the nearest edge pixel, with a fade inside the map (see `SatoutBorder`).
/// `progress` gets the part of the tile rows that is done.
pub fn satellite_tiles_from(mut rows: Rows, l: &Layout, out: &Path, satout: Option<&SatoutBorder>, progress: crate::Progress) -> Result<u32, String> {
	check_size(&rows, l, "satellite image")?;
	let tp = l.tile_px as usize;
	let last = l.image_px as i64 - 1;
	for ty in 0..l.n {
		if !progress(ty as f64 / l.n as f64) {
			return Err(crate::CANCELLED.into());
		}
		rows.load_band(l, ty)?;
		let (first, band) = rows.band();
		let done = crate::par_map(l.n as usize, |tx| {
			let tx = tx as u32;
			let mut tile = vec![0u8; tp * tp * 3];
			for r in 0..tp {
				let y = l.origin(ty) + r as i64;
				let src = &band[(y.clamp(0, last) as u32 - first) as usize];
				let dst = &mut tile[r * tp * 3..(r + 1) * tp * 3];
				for c in 0..tp {
					let x = l.origin(tx) + c as i64;
					let s = x.clamp(0, last) as usize * 3;
					let p = [src[s], src[s + 1], src[s + 2]];
					dst[c * 3..c * 3 + 3].copy_from_slice(&satout.map_or(p, |b| b.color(l.image_px, x, y, p)));
				}
			}
			write_png(&out.join(format!("S_{tx:03}_{ty:03}_lco.png")), l.tile_px, l.tile_px, png::ColorType::Rgb, &tile)
		});
		done.into_iter().collect::<Result<(), String>>()?;
	}
	Ok(l.n * l.n)
}

/// The satout color at image pixel (x, y), which can be outside the image. Bilinear, and the satout repeats.
/// shortcut: the satout repeats once in the map size and its row 0 is at the south edge, as in the 3D view (outside.ts DEFAULT_SHAPE.tile,
/// viewer.ts OFFMAP_COLOR). The game mapping is not known yet. Change both when a grid test satout shows it.
fn satout_at(t: &Texture, image_px: u32, x: i64, y: i64) -> [u8; 3] {
	let u = (x as f64 + 0.5) / image_px as f64 * t.width as f64 - 0.5;
	let v = (1.0 - (y as f64 + 0.5) / image_px as f64) * t.height as f64 - 0.5;
	let (x0, y0) = (u.floor(), v.floor());
	let (fx, fy) = (u - x0, v - y0);
	let at = |i: f64, j: f64, c: usize| t.rgb[(j.rem_euclid(t.height as f64) as usize * t.width + i.rem_euclid(t.width as f64) as usize) * 3 + c] as f64;
	std::array::from_fn(|c| {
		let a = at(x0, y0, c) * (1.0 - fx) + at(x0 + 1.0, y0, c) * fx;
		let b = at(x0, y0 + 1.0, c) * (1.0 - fx) + at(x0 + 1.0, y0 + 1.0, c) * fx;
		(a * (1.0 - fy) + b * fy).round() as u8
	})
}

/// The satellite tile border from the satout: the satout color outside the map, and a fade from the satellite image to the satout in the
/// last `fade_px` pixels inside the map edge. The fade uses the distance to the map made smaller by `fade_px` on each side, so the corners
/// of the fade are round. The fade is a smoothstep curve.
pub struct SatoutBorder<'a> {
	pub texture: &'a Texture,
	/// Fade distance in image pixels. 0: a hard edge at the map border.
	pub fade_px: f64,
}

impl SatoutBorder<'_> {
	/// The satout part (0 to 1) at image pixel (x, y), which can be outside the image.
	pub fn weight(&self, image_px: u32, x: i64, y: i64) -> f64 {
		let n = image_px as f64;
		let f = self.fade_px.min(n / 2.0);
		if f <= 0.0 {
			return if (0..image_px as i64).contains(&x) && (0..image_px as i64).contains(&y) { 0.0 } else { 1.0 };
		}
		let d = |v: i64| (f - (v as f64 + 0.5)).max(v as f64 + 0.5 - (n - f)).max(0.0);
		let t = (d(x).hypot(d(y)) / f).min(1.0);
		t * t * (3.0 - 2.0 * t)
	}
	/// The color of image pixel (x, y): `sat` (the image pixel, or the nearest edge pixel outside) mixed with the satout.
	pub fn color(&self, image_px: u32, x: i64, y: i64, sat: [u8; 3]) -> [u8; 3] {
		let w = self.weight(image_px, x, y);
		if w <= 0.0 {
			return sat;
		}
		let s = satout_at(self.texture, image_px, x, y);
		std::array::from_fn(|c| (sat[c] as f64 + (s[c] as f64 - sat[c] as f64) * w).round() as u8)
	}
}

/// Preview of the satout border at the south-east corner of the map: `size` x `size` RGBA pixels. The view is 3 times the fade distance
/// (64 px at least): 2 parts inside the map and 1 part outside. `sat(x, y)` gives an image pixel.
pub fn satout_preview(b: &SatoutBorder, image_px: u32, size: u32, sat: impl Fn(u32, u32) -> [u8; 3]) -> Vec<u8> {
	let span = 3.0 * b.fade_px.max(64.0).min(image_px as f64 / 2.0);
	let first = image_px as f64 - span * 2.0 / 3.0;
	let last = image_px as i64 - 1;
	let at = |i: u32| (first + (i as f64 + 0.5) * span / size as f64).floor() as i64;
	(0..size * size)
		.flat_map(|i| {
			let (x, y) = (at(i % size), at(i / size));
			let [r, g, bl] = b.color(image_px, x, y, sat(x.clamp(0, last) as u32, y.clamp(0, last) as u32));
			[r, g, bl, 255]
		})
		.collect()
}

/// Input of the mask step.
pub struct MaskJob<'a> {
	pub layout: Layout,
	pub layers: &'a LayersCfg,
	/// One item for each layer. Layers without a found RVMAT have empty texture paths.
	pub mats: &'a [LayerMat],
	/// Texture layer cell size in pixels.
	pub cell_px: u32,
	pub prefix: String,
	pub diffuse: f64,
	pub repeat: f64,
}

#[derive(Debug, Default)]
pub struct MaskReport {
	pub tiles: u32,
	/// The file names of the tile RVMAT files.
	pub rvmats: Vec<String>,
	/// One line for each tile with more than 6 layers.
	pub errors: Vec<String>,
	/// RVMAT path (prefix and file name) of each texture layer cell. Row 0 is the north row.
	pub cells: Vec<String>,
}

/// Write the mask tiles `M_<tx>_<ty>_lca.png` and the tile RVMAT files.
pub fn mask_tiles(src: &Path, job: &MaskJob, out: &Path) -> Result<MaskReport, String> {
	mask_tiles_from(Rows::open(src)?, job, out, &mut |_| true)
}

/// The same as `mask_tiles`, from rows in memory.
/// `progress` gets the part of the tile rows that is done.
pub fn mask_tiles_from(mut rows: Rows, job: &MaskJob, out: &Path, progress: crate::Progress) -> Result<MaskReport, String> {
	let l = &job.layout;
	if job.cell_px == 0 || !l.image_px.is_multiple_of(job.cell_px) {
		return Err(format!("the texture layer cell ({} px) must divide the image ({} px). Change the texture layer size.", job.cell_px, l.image_px));
	}
	if !l.cells_fit(job.cell_px) {
		let low = Layout::lowest_overlap(l.image_px, l.tile_px, job.cell_px, l.mpp);
		return Err(format!(
			"with an overlap of {} px, some texture layer cells ({} px) cross the edge of their tile. {}",
			l.overlap_px,
			job.cell_px,
			low.map_or("No overlap fits with this tile size: change the tile size.".into(), |o| format!("The lowest overlap that fits is {o} px."))
		));
	}
	check_size(&rows, l, "mask image")?;
	let tp = l.tile_px as usize;
	let palette: HashMap<[u8; 3], u8> = job.layers.palette.iter().map(|&(c, i)| (c, i)).collect();
	let last = l.image_px as i64 - 1;
	let cells = l.image_px / job.cell_px;
	let mut rep = MaskReport {
		cells: vec![String::new(); (cells * cells) as usize],
		..Default::default()
	};
	let owner = |c: u32| (c * job.cell_px / l.step_px()).min(l.n - 1);
	for ty in 0..l.n {
		if !progress(ty as f64 / l.n as f64) {
			return Err(crate::CANCELLED.into());
		}
		rows.load_band(l, ty)?;
		let (first, band) = rows.band();
		let done = crate::par_map(l.n as usize, |tx| {
			let tx = tx as u32;
			let mut cache = palette.clone();
			let mut ids = vec![0u8; tp * tp];
			let mut rgba = vec![0u8; tp * tp * 4];
			let mut count = [0u64; 256];
			// The border outside the image repeats the nearest edge pixel, as in the satellite tiles. Verified with bro_msi.
			for r in 0..tp {
				let row = &band[((l.origin(ty) + r as i64).clamp(0, last) as u32 - first) as usize];
				for c in 0..tp {
					let x = (l.origin(tx) + c as i64).clamp(0, last) as usize;
					let key = [row[x * 3], row[x * 3 + 1], row[x * 3 + 2]];
					let id = *cache.entry(key).or_insert_with(|| job.layers.nearest(key));
					count[id as usize] += 1;
					ids[r * tp + c] = id;
				}
			}
			let mut present: Vec<u8> = (0..=255u8).filter(|&i| count[i as usize] > 0).collect();
			if present.len() > 6 {
				return Ok(Err(too_many_layers(tx, ty, &present, job.layers)));
			}
			slot_order(&mut present, &count);
			let mut slot = [0u8; 256];
			for (s, &i) in present.iter().enumerate() {
				slot[i as usize] = s as u8;
			}
			for (px, &id) in rgba.chunks_exact_mut(4).zip(&ids) {
				px.copy_from_slice(&SLOT_CODES[slot[id as usize] as usize]);
			}
			// Only slots 4 and 5 have an alpha below 255.
			if present.len() > 4 {
				spread_alpha(&mut rgba, tp);
			}
			write_png(&out.join(format!("M_{tx:03}_{ty:03}_lca.png")), l.tile_px, l.tile_px, png::ColorType::Rgba, &rgba)?;
			// Combinations: the set of slots in each texture layer cell that this tile owns.
			let mut combos = BTreeSet::new();
			let mut owned = Vec::new();
			for cy in (0..cells).filter(|&c| owner(c) == ty) {
				for cx in (0..cells).filter(|&c| owner(c) == tx) {
					let mut bits = 0u8;
					for y in 0..job.cell_px as i64 {
						let r = (cy * job.cell_px) as i64 + y - l.origin(ty);
						for x in 0..job.cell_px as i64 {
							let c = (cx * job.cell_px) as i64 + x - l.origin(tx);
							bits |= 1 << slot[ids[r as usize * tp + c as usize] as usize];
						}
					}
					combos.insert(bits);
					owned.push(((cy * cells + cx) as usize, bits));
				}
			}
			let uv = l.uv(tx, ty);
			let file = |bits: u8| {
				let names: Vec<String> = present.iter().enumerate().map(|(s, &i)| if bits & (1 << s) != 0 { format!("L{i:02}") } else { "N".into() }).collect();
				format!("P_{tx:03}-{ty:03}_{}.rvmat", names.join("_"))
			};
			let mut rvmats = Vec::with_capacity(combos.len());
			for bits in combos {
				let slots: Vec<Option<&LayerMat>> = present.iter().enumerate().map(|(s, &i)| (bits & (1 << s) != 0).then(|| &job.mats[i as usize])).collect();
				let t = TileMat {
					sat: format!("{}s_{tx:03}_{ty:03}_lco.png", job.prefix).to_ascii_lowercase(),
					mask: format!("{}m_{tx:03}_{ty:03}_lca.png", job.prefix).to_ascii_lowercase(),
					uv,
					diffuse: job.diffuse,
					repeat: job.repeat,
					slots,
				};
				rvmats.push(file(bits));
				let path = out.join(file(bits));
				std::fs::write(&path, rvmat::write_tile(&t)).map_err(|e| format!("{}: {e}", path.display()))?;
			}
			Ok(Ok((rvmats, owned.into_iter().map(|(cell, bits)| (cell, format!("{}{}", job.prefix, file(bits)))).collect::<Vec<_>>())))
		});
		for tile in done.into_iter().collect::<Result<Vec<Result<_, String>>, String>>()? {
			match tile {
				Err(e) => rep.errors.push(e),
				Ok((rvmats, cells)) => {
					rep.tiles += 1;
					rep.rvmats.extend(rvmats);
					for (cell, path) in cells {
						rep.cells[cell] = path;
					}
				}
			}
		}
	}
	Ok(rep)
}

/// Result of the search for one layer RVMAT.
pub struct Found {
	pub layer: String,
	pub material: String,
	pub path: Option<PathBuf>,
	pub mat: Result<LayerMat, String>,
}

/// Find and read the layer RVMAT files in the search roots.
/// shortcut: loose files only. Paths inside PBO files (for example `a3\...`) are not found. Extract the game data to P:\a3 (the tool has no PBO index).
pub fn find_layer_mats(cfg: &LayersCfg, roots: &[PathBuf]) -> Vec<Found> {
	cfg.layers
		.iter()
		.map(|l| {
			let rel = l.material.replace('\\', std::path::MAIN_SEPARATOR_STR);
			let path = roots.iter().map(|r| r.join(&rel)).find(|p| p.is_file());
			let mat = match &path {
				None => Err("not found".to_string()),
				Some(p) => std::fs::read(p).map_err(|e| e.to_string()).and_then(|b| rvmat::parse_layer(&b)),
			};
			Found {
				layer: l.name.clone(),
				material: l.material.clone(),
				path,
				mat,
			}
		})
		.collect()
}

#[cfg(test)]
mod tests {
	use super::*;
	fn tmp(name: &str) -> PathBuf {
		let d = std::env::temp_dir().join(format!("terrain_tiles_{name}_{}", std::process::id()));
		let _ = std::fs::remove_dir_all(&d);
		std::fs::create_dir_all(&d).unwrap();
		d
	}
	fn read_png(p: &Path) -> (u32, Vec<u8>) {
		let mut r = png::Decoder::new(File::open(p).unwrap()).read_info().unwrap();
		let mut b = vec![0; r.output_buffer_size()];
		let i = r.next_frame(&mut b).unwrap();
		b.truncate(i.buffer_size());
		(i.width, b)
	}
	#[test]
	fn tile_layers_counts_the_overlap_in_both_tiles() {
		// 8 px image, 6 px tiles, 4 px overlap: step 2, so 4 tiles. Tile 0 covers x -2..4 (0..4 in the image).
		let l = Layout::new(8, 6, 4, 1.0).unwrap();
		assert_eq!(l.n, 4);
		let t = tile_layers(&l, 8, |x, _| if x == 7 { 9 } else { (x / 2) as u8 });
		assert_eq!(t.len(), 16);
		assert_eq!((t[0].rect, &t[0].layers), ([0, 0, 4, 4], &vec![(0, 8), (1, 8)]));
		// Tile 3 covers x 4..10 (4..8 in the image): layers 2, 3 (x 6), and 9 (x 7). The most pixels first.
		assert_eq!((t[3].tx, t[3].ty, t[3].rect), (3, 0, [4, 0, 8, 4]));
		assert_eq!(t[3].layers, vec![(2, 8), (3, 4), (9, 4)]);
		assert_eq!((t[4].tx, t[4].ty), (0, 1));
	}
	#[test]
	fn the_rarest_layers_get_the_alpha_slots() {
		let mut count = [0u64; 256];
		for (i, n) in [(0, 900), (1, 80), (2, 55), (3, 170), (4, 400), (5, 46)] {
			count[i] = n;
		}
		let mut l = [0, 1, 2, 3, 4, 5];
		slot_order(&mut l, &count);
		assert_eq!(l, [0, 3, 4, 1, 2, 5]);
		// 4 layers or less do not use the alpha: the order of layers.cfg.
		let mut l = [1, 2, 3, 4];
		slot_order(&mut l, &count);
		assert_eq!(l, [1, 2, 3, 4]);
	}
	#[test]
	fn alpha_of_the_blue_slots_goes_into_the_near_pixels() {
		// One row of 32 px (in a 32 px tile): slot 5 at x 0 to 3, slot 2 at x 4 to 27, slot 4 at x 28 to 31.
		let mut t: Vec<u8> = (0..32 * 32).flat_map(|i| SLOT_CODES[match i % 32 { 0..=3 => 5, 28.. => 4, _ => 2 }]).collect();
		spread_alpha(&mut t, 32);
		let a = |x: usize| t[(5 * 32 + x) * 4 + 3];
		assert_eq!((a(0), a(4), a(11), a(12), a(19), a(20), a(27), a(28)), (0, 0, 0, 255, 255, 128, 128, 128));
		// The color stays.
		assert_eq!(&t[4 * 4..4 * 4 + 3], &SLOT_CODES[2][..3]);
		// Between two blue areas: the nearest one, and the lower alpha at the same distance (x 4 is 1 px from the two).
		let mut t: Vec<u8> = (0..16 * 16).flat_map(|i| SLOT_CODES[match i % 16 { 0..=3 => 3, 4 => 0, 5 => 5, _ => 0 }]).collect();
		spread_alpha(&mut t, 16);
		assert_eq!(t[4 * 4 + 3], 0);
	}
	#[test]
	fn lowest_overlap_keeps_cells_in_their_tiles() {
		// bro_msi: 64 px cells, 2048 px tiles, overlap 512 (TB) fits; the lowest is 64 (the step 1984 is then 31 cells).
		assert!(Layout::new(2048, 2048, 512, 1.0).unwrap().cells_fit(64));
		assert_eq!(Layout::lowest_overlap(2048, 2048, 64, 1.0), Some(64));
		// 5120 px, 32 px cells, 1024 px tiles: the step must be a multiple of 32, so 32 px.
		assert_eq!(Layout::lowest_overlap(5120, 1024, 32, 1.0), Some(32));
		assert!(!Layout::new(5120, 1024, 2, 1.0).unwrap().cells_fit(32));
	}
	#[test]
	fn uv_matches_the_samples() {
		let r = Layout::new(2048, 2048, 512, 0.5).unwrap();
		assert_eq!(r.n, 2);
		assert_eq!(r.uv(0, 0)[3], [0.125, 1.125, 0.0]);
		assert_eq!(r.uv(0, 1)[3], [0.125, 0.375, 0.0]);
		assert_eq!(r.uv(1, 0)[3], [-0.625, 1.125, 0.0]);
		assert_eq!(r.uv(1, 1)[0], [0.0009765625, 0.0, 0.0]);
		let m = Layout::new(2048, 2048, 512, 1.0).unwrap();
		assert_eq!(m.uv(1, 1)[3], [-0.625, 0.375, 0.0]);
		assert_eq!(m.overlapped_area(), 0.4375);
		assert_eq!(Layout::new(16384, 2048, 512, 1.0).unwrap().n, 11);
	}
	#[test]
	fn cuts_and_encodes_small_image() {
		let d = tmp("small");
		let l = Layout::new(24, 16, 4, 1.0).unwrap();
		assert_eq!(l.n, 2);
		// Satellite: pixel value = x for red, y for green.
		let sat: Vec<u8> = (0..24u8).flat_map(|y| (0..24u8).flat_map(move |x| [x, y, 7])).collect();
		write_png(&d.join("sat.png"), 24, 24, png::ColorType::Rgb, &sat).unwrap();
		assert_eq!(satellite_tiles(&d.join("sat.png"), &l, &d).unwrap(), 4);
		let (w, t) = read_png(&d.join("S_001_000_lco.png"));
		assert_eq!(w, 16);
		// Tile (1,0) pixel (r=5, c=3) is image pixel (y=3, x=13).
		assert_eq!(&t[(5 * 16 + 3) * 3..(5 * 16 + 3) * 3 + 3], &[13, 3, 7]);
		// Border pixel (r=0, c=0) of tile (0,0) repeats image pixel (0,0).
		let (_, t0) = read_png(&d.join("S_000_000_lco.png"));
		assert_eq!(&t0[0..3], &[0, 0, 7]);
		// With a flat satout, the border has the satout color and the image pixels stay.
		let flat = Texture {
			width: 2,
			height: 2,
			rgb: [9, 8, 6].repeat(4),
		};
		let rows = Rows::open(&d.join("sat.png")).unwrap();
		let e = d.join("satout");
		std::fs::create_dir_all(&e).unwrap();
		satellite_tiles_from(rows, &l, &e, Some(&SatoutBorder { texture: &flat, fade_px: 0.0 }), &mut |_| true).unwrap();
		let (_, s0) = read_png(&e.join("S_000_000_lco.png"));
		assert_eq!(&s0[0..3], &[9, 8, 6]);
		let (_, s1) = read_png(&e.join("S_001_000_lco.png"));
		assert_eq!(&s1[(5 * 16 + 3) * 3..(5 * 16 + 3) * 3 + 3], &[13, 3, 7]);
		// Tile (1,0) column 13 is image x 23 (the last column), column 14 is image x 24 (outside at the east).
		assert_eq!(&s1[(5 * 16 + 13) * 3..(5 * 16 + 13) * 3 + 3], &[23, 3, 7]);
		assert_eq!(&s1[(5 * 16 + 14) * 3..(5 * 16 + 14) * 3 + 3], &[9, 8, 6]);
		// The fade: no satout in the middle, all satout outside, half at 4 px (the fade distance / 2) from the edge, round corners.
		let b = SatoutBorder { texture: &flat, fade_px: 8.0 };
		assert_eq!(b.weight(24, 12, 12), 0.0);
		assert_eq!(b.weight(24, -1, 12), 1.0);
		assert!(b.weight(24, 19, 12) < 0.5 && b.weight(24, 20, 12) > 0.5);
		assert!(b.weight(24, 23, 23) > b.weight(24, 23, 12));
		assert_eq!(b.color(24, 12, 12, [1, 2, 3]), [1, 2, 3]);
		assert_eq!(satout_preview(&b, 24, 4, |_, _| [1, 2, 3]).len(), 64);
		// Mask: x < 11 is layer 2 (red), the rest is layer 0 (green), with one blue pixel of layer 1.
		let cfg = crate::layers_cfg::parse("class Layers { class a { material=\"a.rvmat\"; }; class b { material=\"b.rvmat\"; }; class c { material=\"c.rvmat\"; }; };\nclass Legend { class Colors { a[]={{0,255,0}}; b[]={{0,0,255}}; c[]={{255,0,0}}; }; };").unwrap();
		let mut mask: Vec<u8> = (0..24 * 24).flat_map(|i| if i % 24 < 11 { [250, 3, 0] } else { [0, 255, 0] }).collect();
		mask[(20 * 24 + 20) * 3..(20 * 24 + 20) * 3 + 3].copy_from_slice(&[0, 0, 255]);
		write_png(&d.join("mask.png"), 24, 24, png::ColorType::Rgb, &mask).unwrap();
		let mats: Vec<LayerMat> = ["a", "b", "c"]
			.iter()
			.map(|n| LayerMat {
				diffuse: 1.0,
				repeat: 5.0,
				nopx: format!("{n}_nopx.paa"),
				co: format!("{n}_co.paa"),
			})
			.collect();
		let job = MaskJob {
			layout: l,
			layers: &cfg,
			mats: &mats,
			cell_px: 2,
			prefix: "x\\layers\\".into(),
			diffuse: 1.0,
			repeat: 5.0,
		};
		let rep = mask_tiles(&d.join("mask.png"), &job, &d).unwrap();
		assert_eq!((rep.tiles, rep.errors.len()), (4, 0));
		// Tile (0,0) has layers 0 and 2: slot 0 = layer 0 (black), slot 1 = layer 2 (red).
		let (_, m) = read_png(&d.join("M_000_000_lca.png"));
		let px = |r: usize, c: usize| &m[(r * 16 + c) * 4..(r * 16 + c) * 4 + 4];
		assert_eq!(px(4, 4), &[255, 0, 0, 255]);
		assert_eq!(px(4, 15), &[0, 0, 0, 255]);
		// The border repeats the nearest edge pixel: red at the left, green (slot 0, black) at the right.
		assert_eq!(px(0, 0), &[255, 0, 0, 255]);
		assert_eq!(px(0, 15), &[0, 0, 0, 255]);
		let mut names: Vec<String> = std::fs::read_dir(&d)
			.unwrap()
			.map(|e| e.unwrap().file_name().into_string().unwrap())
			.filter(|n| n.starts_with("P_000-000"))
			.collect();
		names.sort();
		assert_eq!(names, ["P_000-000_L00_L02.rvmat", "P_000-000_N_L02.rvmat"]);
		let r = std::fs::read_to_string(d.join("P_000-000_N_L02.rvmat")).unwrap();
		assert!(r.contains("texture=\"x\\layers\\s_000_000_lco.png\";"));
		assert!(r.contains("c_co.paa"));
		// Tile (1,1) has the blue pixel: three layers, slot 1 = layer 1 = blue.
		let (_, m11) = read_png(&d.join("M_001_001_lca.png"));
		let o = (10 * 16 + 10) * 4;
		assert_eq!(&m11[o..o + 4], &[255, 0, 0, 255]);
		std::fs::remove_dir_all(&d).unwrap();
	}
	#[test]
	fn reads_bottom_up_bmp_with_row_padding() {
		let d = tmp("bmp");
		// 3 x 2 pixels, 24-bit: each row has 9 bytes and 3 bytes of padding. The file stores the bottom row first.
		let mut b = b"BM".to_vec();
		b.extend([0u8; 8]);
		b.extend(54u32.to_le_bytes());
		b.extend(40u32.to_le_bytes());
		b.extend(3i32.to_le_bytes());
		b.extend(2i32.to_le_bytes());
		b.extend(1u16.to_le_bytes());
		b.extend(24u16.to_le_bytes());
		b.extend([0u8; 24]);
		b.extend([3, 2, 1, 6, 5, 4, 9, 8, 7, 0, 0, 0, 30, 20, 10, 60, 50, 40, 90, 80, 70, 0, 0, 0]);
		std::fs::write(d.join("a.bmp"), &b).unwrap();
		let mut r = Rows::open(&d.join("a.bmp")).unwrap();
		r.fill_to(1).unwrap();
		assert_eq!((r.width, r.height), (3, 2));
		assert_eq!(r.row(0), &[10, 20, 30, 40, 50, 60, 70, 80, 90]);
		assert_eq!(r.row(1), &[1, 2, 3, 4, 5, 6, 7, 8, 9]);
		std::fs::remove_dir_all(&d).unwrap();
	}
	#[test]
	fn reports_tiles_with_too_many_layers() {
		let d = tmp("many");
		let l = Layout::new(8, 8, 2, 1.0).unwrap();
		let mut cls = String::new();
		let mut cols = String::new();
		for i in 0..7 {
			cls += &format!("class l{i} {{ material=\"\"; }};");
			cols += &format!("l{i}[]={{{{{},0,0}}}};", i * 30);
		}
		let cfg = crate::layers_cfg::parse(&format!("class Layers {{ {cls} }}; class Legend {{ class Colors {{ {cols} }}; }};")).unwrap();
		let mask: Vec<u8> = (0..64).flat_map(|i| [(i % 7) as u8 * 30, 0, 0]).collect();
		write_png(&d.join("mask.png"), 8, 8, png::ColorType::Rgb, &mask).unwrap();
		let mats = vec![
			LayerMat {
				diffuse: 1.0,
				repeat: 5.0,
				nopx: String::new(),
				co: String::new()
			};
			7
		];
		let job = MaskJob {
			layout: l,
			layers: &cfg,
			mats: &mats,
			cell_px: 1,
			prefix: String::new(),
			diffuse: 1.0,
			repeat: 5.0,
		};
		let rep = mask_tiles(&d.join("mask.png"), &job, &d).unwrap();
		assert!(!rep.errors.is_empty());
		assert!(rep.errors[0].starts_with("tile (0,0) has 7 layers"));
		std::fs::remove_dir_all(&d).unwrap();
	}
}
