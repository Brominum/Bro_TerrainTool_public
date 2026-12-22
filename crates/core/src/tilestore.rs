//! Image in tiles of 512 x 512 px with `bpp` bytes for each pixel. The mask painter (1 byte) and the satellite painter (3 bytes, RGB) use it.
//! Tiles with the same content share memory, and a change copies only that tile. The tiles of the import stay available (erase).
//! Undo keeps the before-image of each changed tile for each step.
//! shortcut: all tiles stay in memory. The user's PC has 96 GB. Add a disk cache if a smaller PC must open the target map.
use std::collections::HashMap;
use std::io::BufWriter;
use std::path::Path;
use std::sync::Arc;

pub const TILE: u32 = 512;
pub(crate) const TILE_PX: usize = (TILE * TILE) as usize;

pub(crate) type Tile = Arc<Vec<u8>>;

/// Rectangle of image pixels: x0, y0 (included), x1, y1 (not included). Row 0 is the north row.
pub type Rect = [u32; 4];

pub(crate) fn union(a: Option<Rect>, b: Rect) -> Rect {
	match a {
		None => b,
		Some(a) => [a[0].min(b[0]), a[1].min(b[1]), a[2].max(b[2]), a[3].max(b[3])],
	}
}

/// Call `line` for each pair of points that follow each other (one point: a line from the point to itself). Returns the union of the changed areas.
/// The view sends the mouse points of a stroke in groups, so that the requests do not wait in a queue.
pub fn polyline(pts: &[[f64; 2]], mut line: impl FnMut([f64; 2], [f64; 2]) -> Option<Rect>) -> Option<Rect> {
	if pts.len() == 1 {
		return line(pts[0], pts[0]);
	}
	let mut dirty = None;
	for w in pts.windows(2) {
		if let Some(r) = line(w[0], w[1]) {
			dirty = Some(union(dirty, r));
		}
	}
	dirty
}

/// One undo step: the tiles before (or after, in the redo list) the change.
#[derive(Default)]
struct Step {
	tiles: Vec<(usize, Tile)>,
	rect: Option<Rect>,
}

pub struct Store {
	pub width: u32,
	pub height: u32,
	pub bpp: usize,
	pub(crate) cols: u32,
	pub(crate) tiles: Vec<Tile>,
	pub(crate) orig: Vec<Tile>,
	undo: Vec<Step>,
	redo: Vec<Step>,
	open: Option<Step>,
	/// Tiles that are in the open step.
	saved: Vec<bool>,
	/// Memory limit of the undo list in bytes.
	pub undo_limit: usize,
	/// Goes up with each change, undo, and redo. A save writes the image only when the version changed.
	pub version: u64,
	/// Goes up with each undo step that `end_step` removes for the memory limit. It starts at the number of the image (as `version`),
	/// so that the UI can find a new image. The undo list of the UI removes the same steps (see Editor.trimImages).
	pub dropped: u64,
	/// True when the image came from a PNG that the tool cannot read in bands (see `load_png_bands`): a PNG of an older version of the
	/// tool, or of another program. The next project save writes the image again, so that the next load is fast.
	pub plain_png: bool,
}

static NEXT_IMAGE: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

/// The memory limits of the undo lists in bytes, by the bytes of a pixel: 1 the mask, 3 the satellite image, 4 the heights. The Settings
/// tab sets them (`set_undo_limit`). A new image takes the limit of its kind. The user's PC has 96 GB: a satellite tile has 768 KB, so
/// 4 GB keeps about 5000 changed tiles.
static UNDO_LIMITS: [std::sync::atomic::AtomicUsize; 5] = [
	std::sync::atomic::AtomicUsize::new(512 << 20),
	std::sync::atomic::AtomicUsize::new(512 << 20),
	std::sync::atomic::AtomicUsize::new(512 << 20),
	std::sync::atomic::AtomicUsize::new(4 << 30),
	std::sync::atomic::AtomicUsize::new(512 << 20),
];

/// The undo memory limit in bytes for a new image with `bpp` bytes for each pixel.
pub fn undo_limit(bpp: usize) -> usize {
	UNDO_LIMITS.get(bpp).map_or(512 << 20, |a| a.load(std::sync::atomic::Ordering::Relaxed))
}

/// Set the undo memory limit in bytes for the new images with `bpp` bytes for each pixel. An open image keeps its own `undo_limit`.
pub fn set_undo_limit(bpp: usize, bytes: usize) {
	if let Some(a) = UNDO_LIMITS.get(bpp) {
		a.store(bytes, std::sync::atomic::Ordering::Relaxed);
	}
}

/// Write a file: first a temporary file on the disk, then a rename. So a failure does not destroy the old file.
pub fn write_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
	let err = |e: &dyn std::fmt::Display| format!("{}: {e}", path.display());
	let mut tmp = path.as_os_str().to_owned();
	tmp.push(".tmp");
	let mut f = std::fs::File::create(&tmp).map_err(|e| err(&e))?;
	std::io::Write::write_all(&mut f, bytes).and_then(|_| f.sync_all()).map_err(|e| err(&e))?;
	drop(f);
	std::fs::rename(&tmp, path).map_err(|e| err(&e))
}

impl Store {
	/// Tile number and pixel number in the tile.
	pub(crate) fn index(&self, x: u32, y: u32) -> (usize, usize) {
		((y / TILE * self.cols + x / TILE) as usize, ((y % TILE) * TILE + x % TILE) as usize)
	}
	pub fn get(&self, x: u32, y: u32) -> &[u8] {
		let (t, o) = self.index(x, y);
		&self.tiles[t][o * self.bpp..(o + 1) * self.bpp]
	}
	/// The tile for a change. The first change of a tile in a step keeps its before-image.
	pub(crate) fn tile_mut(&mut self, t: usize) -> &mut Vec<u8> {
		if !self.saved[t] {
			self.saved[t] = true;
			self.open.get_or_insert_with(Default::default).tiles.push((t, self.tiles[t].clone()));
		}
		Arc::make_mut(&mut self.tiles[t])
	}
	/// The same as `apply`, on all CPU cores for a large area. `f(x, y, current, imported, out)` must not depend on the other pixels
	/// of the change.
	pub(crate) fn apply_par(&mut self, r: [i64; 4], f: impl Fn(u32, u32, &[u8], &[u8], &mut [u8]) -> bool + Sync) -> Option<Rect> {
		let c = self.clip(r)?;
		// A small area (most brush dabs) is faster on one core.
		if ((c[2] - c[0]) as u64) * ((c[3] - c[1]) as u64) < 1 << 16 {
			return self.apply(r, f);
		}
		let n = self.bpp;
		let cols = self.cols;
		let tiles: Vec<usize> = (c[1] / TILE..=(c[3] - 1) / TILE).flat_map(|ty| (c[0] / TILE..=(c[2] - 1) / TILE).map(move |tx| (ty * cols + tx) as usize)).collect();
		self.par_tiles(&tiles, c, |t, orig, out| {
			let (tx, ty) = ((t as u32 % cols) * TILE, (t as u32 / cols) * TILE);
			let a = [c[0].max(tx), c[1].max(ty), c[2].min(tx + TILE), c[3].min(ty + TILE)];
			let mut changed = false;
			let mut px = [0u8; 4];
			for y in a[1]..a[3] {
				for x in a[0]..a[2] {
					let o = ((y - ty) * TILE + x - tx) as usize * n;
					px[..n].copy_from_slice(&out[o..o + n]);
					let before = px;
					if f(x, y, &before[..n], &orig[o..o + n], &mut px[..n]) && px[..n] != before[..n] {
						out[o..o + n].copy_from_slice(&px[..n]);
						changed = true;
					}
				}
			}
			changed
		}, &mut |_| true)
		.ok()
		.flatten()
	}
	/// Put new content in a tile. The first change of a tile in a step keeps its before-image.
	pub(crate) fn set_tile(&mut self, t: usize, v: Vec<u8>) {
		if !self.saved[t] {
			self.saved[t] = true;
			self.open.get_or_insert_with(Default::default).tiles.push((t, self.tiles[t].clone()));
		}
		self.tiles[t] = Arc::new(v);
	}
	pub(crate) fn clip(&self, r: [i64; 4]) -> Option<Rect> {
		let c = [r[0].max(0), r[1].max(0), r[2].min(self.width as i64), r[3].min(self.height as i64)];
		(c[0] < c[2] && c[1] < c[3]).then(|| c.map(|v| v as u32))
	}
	/// Add an area to the changed area of the open step.
	pub(crate) fn mark(&mut self, r: Rect) {
		self.version += 1;
		let s = self.open.get_or_insert_with(Default::default);
		s.rect = Some(union(s.rect, r));
	}
	/// Call `f(x, y, now, before, imported)` for each pixel that the last undo step changed.
	pub(crate) fn last_changes(&self, mut f: impl FnMut(u32, u32, &[u8], &[u8], &[u8])) {
		let Some(step) = self.undo.last() else { return };
		let n = self.bpp;
		for (t, before) in &step.tiles {
			let (tx, ty) = ((*t as u32 % self.cols) * TILE, (*t as u32 / self.cols) * TILE);
			let (now, orig) = (&self.tiles[*t], &self.orig[*t]);
			for y in ty..(ty + TILE).min(self.height) {
				for x in tx..(tx + TILE).min(self.width) {
					let o = ((y - ty) * TILE + x - tx) as usize * n;
					if now[o..o + n] != before[o..o + n] {
						f(x, y, &now[o..o + n], &before[o..o + n], &orig[o..o + n]);
					}
				}
			}
		}
	}
	/// Call `f(x, y, before)` for each pixel of the rectangle in the tiles that the last undo step changed.
	pub(crate) fn last_before(&self, r: Rect, mut f: impl FnMut(u32, u32, &[u8])) {
		let Some(step) = self.undo.last() else { return };
		let n = self.bpp;
		for (t, before) in &step.tiles {
			let (tx, ty) = ((*t as u32 % self.cols) * TILE, (*t as u32 / self.cols) * TILE);
			for y in ty.max(r[1])..(ty + TILE).min(r[3]) {
				for x in tx.max(r[0])..(tx + TILE).min(r[2]) {
					let o = ((y - ty) * TILE + x - tx) as usize * n;
					f(x, y, &before[o..o + n]);
				}
			}
		}
	}
	pub(crate) fn has_changes(&self) -> bool {
		self.open.as_ref().is_some_and(|s| !s.tiles.is_empty())
	}
	/// Call `f(x, y, current, imported, out)` for each pixel in the rectangle. `out` starts as the current pixel. Return true to set it.
	/// Only tiles with a change are copied. Returns the changed area (the part of each changed tile in the rectangle).
	pub(crate) fn apply(&mut self, r: [i64; 4], mut f: impl FnMut(u32, u32, &[u8], &[u8], &mut [u8]) -> bool) -> Option<Rect> {
		let r = self.clip(r)?;
		let n = self.bpp;
		let mut dirty = None;
		let mut changes: Vec<(usize, [u8; 4])> = Vec::new();
		for ty in r[1] / TILE..=(r[3] - 1) / TILE {
			for tx in r[0] / TILE..=(r[2] - 1) / TILE {
				let t = (ty * self.cols + tx) as usize;
				let a = [r[0].max(tx * TILE), r[1].max(ty * TILE), r[2].min((tx + 1) * TILE), r[3].min((ty + 1) * TILE)];
				changes.clear();
				let (cur, orig) = (&self.tiles[t], &self.orig[t]);
				for y in a[1]..a[3] {
					for x in a[0]..a[2] {
						let o = ((y % TILE) * TILE + x % TILE) as usize * n;
						let mut px = [0u8; 4];
						px[..n].copy_from_slice(&cur[o..o + n]);
						if f(x, y, &cur[o..o + n], &orig[o..o + n], &mut px[..n]) && px[..n] != cur[o..o + n] {
							changes.push((o, px));
						}
					}
				}
				if !changes.is_empty() {
					let d = self.tile_mut(t);
					for (o, px) in &changes {
						d[*o..*o + n].copy_from_slice(&px[..n]);
					}
					dirty = Some(union(dirty, a));
				}
			}
		}
		if let Some(d) = dirty {
			self.mark(d);
		}
		dirty
	}
	/// Change the tiles `tiles` on all CPU cores, in groups. `f(t, imported, out)` gets the tile number, the imported tile, and a copy of
	/// the current tile, and returns true when it changed the copy. `clip`: the area of the change (the changed area is the part of each
	/// changed tile in it). `progress` gets the part that is done after each group. When it returns false, the call stops and returns
	/// Err: the open step keeps the groups that are done (see `abort_step`).
	pub(crate) fn par_tiles(&mut self, tiles: &[usize], clip: Rect, f: impl Fn(usize, &[u8], &mut Vec<u8>) -> bool + Sync, progress: crate::Progress) -> Result<Option<Rect>, ()> {
		// A group of tiles at a time, so that the copies do not use much memory.
		let group = std::thread::available_parallelism().map_or(4, |n| n.get()) * 4;
		let mut dirty = None;
		for (g, part) in tiles.chunks(group).enumerate() {
			let done = {
				let (cur, orig) = (&self.tiles, &self.orig);
				crate::par_map(part.len(), |i| {
					let t = part[i];
					let mut out = cur[t].as_ref().clone();
					f(t, &orig[t], &mut out).then_some(out)
				})
			};
			for (&t, out) in part.iter().zip(done) {
				let Some(out) = out else { continue };
				self.set_tile(t, out);
				let (tx, ty) = ((t as u32 % self.cols) * TILE, (t as u32 / self.cols) * TILE);
				let a = [clip[0].max(tx), clip[1].max(ty), clip[2].min(tx + TILE).min(self.width), clip[3].min(ty + TILE).min(self.height)];
				if a[0] < a[2] && a[1] < a[3] {
					dirty = Some(union(dirty, a));
				}
			}
			if !progress(((g + 1) * group).min(tiles.len()) as f64 / tiles.len().max(1) as f64) {
				if let Some(d) = dirty {
					self.mark(d);
				}
				return Err(());
			}
		}
		if let Some(d) = dirty {
			self.mark(d);
		}
		Ok(dirty)
	}
	/// Remove the open step and put its tiles back (a cancelled job). Returns the area of the step.
	pub(crate) fn abort_step(&mut self) -> Option<Rect> {
		let s = self.open.take()?;
		for (t, before) in s.tiles {
			self.saved[t] = false;
			self.tiles[t] = before;
		}
		self.version += 1;
		s.rect
	}
	/// Close the open step and put it in the undo list.
	pub fn end_step(&mut self) {
		let Some(s) = self.open.take() else { return };
		for (t, _) in &s.tiles {
			self.saved[*t] = false;
		}
		if s.tiles.is_empty() {
			return;
		}
		self.undo.push(s);
		self.redo.clear();
		// shortcut: each kept tile counts its full size, also when it shares memory, and the tiles are not compressed. Compress them if the limit is too small.
		let size = TILE_PX * self.bpp;
		while self.undo.len() > 1 && self.undo.iter().map(|s| s.tiles.len() * size).sum::<usize>() > self.undo_limit {
			self.undo.remove(0);
			self.dropped += 1;
		}
	}
	fn swap(&mut self, mut s: Step) -> Step {
		self.version += 1;
		for (t, tile) in &mut s.tiles {
			std::mem::swap(&mut self.tiles[*t], tile);
		}
		s
	}
	/// Undo the last step. Returns the changed area.
	pub fn undo(&mut self) -> Option<Rect> {
		self.end_step();
		let s = self.undo.pop()?;
		let s = self.swap(s);
		let r = s.rect;
		self.redo.push(s);
		r
	}
	pub fn redo(&mut self) -> Option<Rect> {
		self.end_step();
		let s = self.redo.pop()?;
		let s = self.swap(s);
		let r = s.rect;
		self.undo.push(s);
		r
	}
	pub fn can_undo(&self) -> bool {
		!self.undo.is_empty() || self.has_changes()
	}
	pub fn can_redo(&self) -> bool {
		!self.redo.is_empty()
	}
	#[cfg(test)]
	pub(crate) fn undo_len(&self) -> usize {
		self.undo.len()
	}
	/// Write one 8-bit RGB PNG. `rgb` gives the color of each pixel. The tool writes a temporary file first, then renames it.
	/// Bands of rows are compressed on all cores and joined into one zlib stream (as pigz does): each band but the last ends with a
	/// full flush, so the next band starts on a byte boundary and does not use the data of the band before it. One core took about
	/// 30 s for a large satellite image. Each band is one IDAT chunk, and the private chunk `ttBA` (before the first IDAT) has the
	/// number of rows of a band. With these, `load_png_bands` reads the bands on all cores. Other programs read the file as a usual PNG.
	pub(crate) fn export_png(&self, path: &Path, rgb: impl Fn(&[u8]) -> [u8; 3] + Sync) -> Result<(), String> {
		let err = |e: &dyn std::fmt::Display| format!("{}: {e}", path.display());
		let (w, h) = (self.width as usize, self.height);
		let bands = h.div_ceil(BAND) as usize;
		// Row y as RGB. The pixels come tile by tile (one slice for each tile).
		let read = |y: u32, out: &mut [u8]| {
			let n = self.bpp;
			let r = ((y % TILE) * TILE) as usize * n;
			for (tx, part) in out.chunks_mut(TILE as usize * 3).enumerate() {
				let t = &self.tiles[(y / TILE * self.cols) as usize + tx];
				for (p, src) in part.chunks_exact_mut(3).zip(t[r..].chunks_exact(n)) {
					p.copy_from_slice(&rgb(src));
				}
			}
		};
		// Compressed data and Adler-32 of the filtered rows of each band.
		let done: Vec<std::sync::Mutex<Option<Result<(Vec<u8>, u32, usize), String>>>> = (0..bands).map(|_| Default::default()).collect();
		let next = std::sync::atomic::AtomicUsize::new(0);
		let threads = std::thread::available_parallelism().map_or(4, |n| n.get()).min(bands.max(1));
		std::thread::scope(|sc| {
			for _ in 0..threads {
				sc.spawn(|| {
					let (mut prev, mut row) = (vec![0u8; w * 3], vec![0u8; w * 3]);
					loop {
						let b = next.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
						if b >= bands {
							break;
						}
						let (y0, y1) = (b as u32 * BAND, ((b as u32 + 1) * BAND).min(h));
						// The first row of a band has no filter (type 0), so that a band does not need the band above it (see `load_png_bands`).
						// The other rows have the filter Up (type 2): the difference to the row above.
						let mut raw = Vec::with_capacity((y1 - y0) as usize * (1 + w * 3));
						for y in y0..y1 {
							read(y, &mut row);
							if y == y0 {
								raw.push(0);
								raw.extend_from_slice(&row);
							} else {
								raw.push(2);
								raw.extend(row.iter().zip(&prev).map(|(a, b)| a.wrapping_sub(*b)));
							}
							std::mem::swap(&mut prev, &mut row);
						}
						let last = b + 1 == bands;
						*done[b].lock().unwrap() = Some(deflate_band(&raw, last).map(|z| (z, adler32(&raw), raw.len())));
					}
				});
			}
		});
		let f = std::fs::File::create(path.with_extension("tmp.png")).map_err(|e| err(&e))?;
		let mut e = png::Encoder::new(BufWriter::new(f), self.width, self.height);
		e.set_color(png::ColorType::Rgb);
		e.set_depth(png::BitDepth::Eight);
		let mut wr = e.write_header().map_err(|e| err(&e))?;
		wr.write_chunk(BAND_CHUNK, &BAND.to_be_bytes()).map_err(|e| err(&e))?;
		// zlib header: deflate, 32 KB window, fastest level.
		wr.write_chunk(png::chunk::IDAT, &[0x78, 0x01]).map_err(|e| err(&e))?;
		let mut adler = 1u32;
		for d in done {
			let (z, a, len) = d.into_inner().unwrap().ok_or("PNG band was not compressed")?.map_err(|e| err(&e))?;
			wr.write_chunk(png::chunk::IDAT, &z).map_err(|e| err(&e))?;
			adler = adler32_combine(adler, a, len);
		}
		wr.write_chunk(png::chunk::IDAT, &adler.to_be_bytes()).map_err(|e| err(&e))?;
		wr.finish().map_err(|e| err(&e))?;
		std::fs::rename(path.with_extension("tmp.png"), path).map_err(|e| err(&e))
	}
}

/// Rows of one band of `export_png`. It must divide the tile size.
const BAND: u32 = 128;
/// Private PNG chunk of `export_png`: ancillary, private, not safe to copy (a program that changes the image must not keep it).
/// Data: the number of rows of a band (u32, big endian).
const BAND_CHUNK: png::chunk::ChunkType = png::chunk::ChunkType(*b"ttBA");

/// Raw deflate of one band at the fastest level. The last band finishes the stream, the others end with a full flush.
fn deflate_band(raw: &[u8], last: bool) -> Result<Vec<u8>, String> {
	use flate2::{Compress, Compression, FlushCompress, Status};
	let mut c = Compress::new(Compression::fast(), false);
	let mut out = Vec::with_capacity(raw.len() / 2 + 1024);
	let flush = if last { FlushCompress::Finish } else { FlushCompress::Full };
	loop {
		if out.capacity() - out.len() < 1024 {
			out.reserve(out.capacity().max(1 << 16));
		}
		let st = c.compress_vec(&raw[c.total_in() as usize..], &mut out, flush).map_err(|e| e.to_string())?;
		let all_in = c.total_in() as usize == raw.len();
		// A flush is complete when the output buffer did not fill up.
		if (last && st == Status::StreamEnd) || (!last && all_in && out.capacity() - out.len() >= 1024) {
			return Ok(out);
		}
	}
}

const ADLER_MOD: u32 = 65521;

fn adler32(d: &[u8]) -> u32 {
	let (mut a, mut b) = (1u32, 0u32);
	// 5552 bytes is the most that can be added before b can overflow 32 bits.
	for chunk in d.chunks(5552) {
		for &x in chunk {
			a += x as u32;
			b += a;
		}
		a %= ADLER_MOD;
		b %= ADLER_MOD;
	}
	b << 16 | a
}

/// Adler-32 of two joined pieces from the values of each piece and the length of the second piece (as adler32_combine of zlib).
fn adler32_combine(a1: u32, a2: u32, len2: usize) -> u32 {
	let m = ADLER_MOD as u64;
	let rem = len2 as u64 % m;
	let (s1a, s2a, s1b, s2b) = ((a1 & 0xffff) as u64, (a1 >> 16) as u64, (a2 & 0xffff) as u64, (a2 >> 16) as u64);
	let s1 = (s1a + s1b + m - 1) % m;
	let s2 = (rem * s1a + s2a + s2b + m - rem) % m;
	(s2 << 16 | s1) as u32
}

/// Collects rows into tiles. Uniform tiles of one pixel value share one buffer.
pub(crate) struct Builder {
	w: u32,
	h: u32,
	bpp: usize,
	cols: u32,
	band: Vec<Vec<u8>>,
	tiles: Vec<Tile>,
	uniform: HashMap<Vec<u8>, Tile>,
}

impl Builder {
	pub(crate) fn new(w: u32, h: u32, bpp: usize) -> Builder {
		let cols = w.div_ceil(TILE);
		Builder {
			w,
			h,
			bpp,
			cols,
			band: vec![vec![0; TILE_PX * bpp]; cols as usize],
			tiles: Vec::new(),
			uniform: HashMap::new(),
		}
	}
	/// Add image row y (`bpp` bytes for each pixel). The rows must come in order.
	pub(crate) fn row(&mut self, y: u32, px: &[u8]) {
		let n = self.bpp;
		let r = ((y % TILE) * TILE) as usize * n;
		for (tx, t) in self.band.iter_mut().enumerate() {
			let x0 = tx * TILE as usize;
			let k = (self.w as usize - x0).min(TILE as usize);
			t[r..r + k * n].copy_from_slice(&px[x0 * n..(x0 + k) * n]);
			// Pixels outside the image repeat the first pixel of the tile, so that a uniform edge tile can share memory.
			let first = t[..n].to_vec();
			for p in t[r + k * n..r + TILE as usize * n].chunks_exact_mut(n) {
				p.copy_from_slice(&first);
			}
		}
		if y % TILE == TILE - 1 || y + 1 == self.h {
			let last = (y % TILE + 1) as usize * TILE as usize * n;
			for t in 0..self.cols as usize {
				let mut b = std::mem::replace(&mut self.band[t], vec![0; TILE_PX * n]);
				let first = b[..n].to_vec();
				for p in b[last..].chunks_exact_mut(n) {
					p.copy_from_slice(&first);
				}
				let tile = if b.chunks_exact(n).all(|p| p == first) {
					self.uniform.entry(first).or_insert_with(|| Arc::new(b)).clone()
				} else {
					Arc::new(b)
				};
				self.tiles.push(tile);
			}
		}
	}
	pub(crate) fn finish(self) -> Store {
		Store::from_tiles(self.w, self.h, self.bpp, self.tiles)
	}
}

impl Store {
	fn from_tiles(width: u32, height: u32, bpp: usize, tiles: Vec<Tile>) -> Store {
		let n = tiles.len();
		// Each new image starts at its own number, so that a saved version of an older image never matches.
		let image = NEXT_IMAGE.fetch_add(1, std::sync::atomic::Ordering::Relaxed) << 32;
		Store {
			width,
			height,
			bpp,
			cols: width.div_ceil(TILE),
			orig: tiles.clone(),
			tiles,
			undo: Vec::new(),
			redo: Vec::new(),
			open: None,
			saved: vec![false; n],
			undo_limit: undo_limit(bpp),
			version: image,
			dropped: image,
			plain_png: false,
		}
	}
	/// An image of another size, on all CPU cores. `row(tiles, y, out)` makes the new row y from the tiles of this image. The new image
	/// has no undo steps. Its imported tiles come from the imported tiles of this image.
	pub(crate) fn scaled(&self, w: u32, h: u32, row: impl Fn(&[Tile], u32, &mut [u8]) + Sync) -> Store {
		let make = |tiles: &[Tile]| {
			let mut b = Builder::new(w, h, self.bpp);
			// A group of rows at a time, so that the rows do not use much memory.
			for y0 in (0..h).step_by(TILE as usize) {
				let rows = crate::par_map(TILE.min(h - y0) as usize, |i| {
					let mut out = vec![0u8; w as usize * self.bpp];
					row(tiles, y0 + i as u32, &mut out);
					out
				});
				for (i, r) in rows.iter().enumerate() {
					b.row(y0 + i as u32, r);
				}
			}
			b.finish()
		};
		let mut s = make(&self.tiles);
		if self.tiles.iter().zip(&self.orig).any(|(a, b)| !Arc::ptr_eq(a, b)) {
			s.orig = make(&self.orig).tiles;
		}
		s
	}
	/// Read a PNG of `export_png` on all cores: each worker reads the bands of one row of tiles. None: the file is not such a PNG
	/// (the caller reads it row by row). `rows()` gives each worker its own function `f(rgb, out)`, which makes `bpp` bytes for each
	/// pixel of one row from its RGB bytes.
	pub(crate) fn load_png_bands<F: FnMut(&[u8], &mut [u8])>(path: &Path, bpp: usize, rows: impl Fn() -> F + Sync) -> Result<Option<Store>, String> {
		use std::io::{Read, Seek, SeekFrom};
		let err = |e: &dyn std::fmt::Display| format!("{}: {e}", path.display());
		let mut f = std::fs::File::open(path).map_err(|e| err(&e))?;
		let len = f.metadata().map_err(|e| err(&e))?.len();
		let mut sig = [0u8; 8];
		if f.read_exact(&mut sig).is_err() || sig != [137, 80, 78, 71, 13, 10, 26, 10] {
			return Ok(None);
		}
		// The chunks: length (u32, big endian), type, data, CRC.
		let (mut size, mut band, mut idat) = (None, None, Vec::new());
		let mut at = 8u64;
		while at + 12 <= len {
			let mut h = [0u8; 8];
			f.seek(SeekFrom::Start(at)).and_then(|_| f.read_exact(&mut h)).map_err(|e| err(&e))?;
			let n = u32::from_be_bytes([h[0], h[1], h[2], h[3]]) as u64;
			match &h[4..] {
				b"IHDR" if n == 13 => {
					let mut d = [0u8; 13];
					f.read_exact(&mut d).map_err(|e| err(&e))?;
					// 8-bit RGB, not interlaced.
					if d[8..] != [8, 2, 0, 0, 0] {
						return Ok(None);
					}
					size = Some((u32::from_be_bytes([d[0], d[1], d[2], d[3]]), u32::from_be_bytes([d[4], d[5], d[6], d[7]])));
				}
				b"ttBA" if n == 4 && idat.is_empty() => {
					let mut d = [0u8; 4];
					f.read_exact(&mut d).map_err(|e| err(&e))?;
					band = Some(u32::from_be_bytes(d));
				}
				b"IDAT" => idat.push((at + 8, n as usize)),
				b"IEND" => break,
				_ => {}
			}
			at += 12 + n;
		}
		let (Some((w, h)), Some(band)) = (size, band) else { return Ok(None) };
		if w == 0 || h == 0 || band == 0 || !TILE.is_multiple_of(band) {
			return Ok(None);
		}
		// The zlib header, one chunk for each band, then the Adler-32.
		let bands = h.div_ceil(band) as usize;
		if idat.len() != bands + 2 || idat[0].1 != 2 || idat[bands + 1].1 != 4 || idat.iter().any(|c| c.0 + c.1 as u64 + 4 > len) {
			return Ok(None);
		}
		let trows = h.div_ceil(TILE) as usize;
		let row_len = 1 + w as usize * 3;
		type Part = Result<(Vec<Tile>, HashMap<Vec<u8>, Tile>), String>;
		let done: Vec<std::sync::Mutex<Option<Part>>> = (0..trows).map(|_| Default::default()).collect();
		let next = std::sync::atomic::AtomicUsize::new(0);
		let threads = std::thread::available_parallelism().map_or(4, |n| n.get()).min(trows);
		let idat = &idat;
		std::thread::scope(|sc| {
			for _ in 0..threads {
				sc.spawn(|| {
					let mut row_fn = rows();
					let mut file = std::fs::File::open(path);
					let (mut z, mut raw, mut out) = (Vec::new(), Vec::new(), vec![0u8; w as usize * bpp]);
					loop {
						let ty = next.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
						if ty >= trows {
							break;
						}
						let (y0, y1) = (ty as u32 * TILE, ((ty as u32 + 1) * TILE).min(h));
						let mut part = || -> Result<(Vec<Tile>, HashMap<Vec<u8>, Tile>), String> {
							let f = file.as_mut().map_err(|e| e.to_string())?;
							let mut b = Builder::new(w, y1 - y0, bpp);
							for k in (y0 / band)..y1.div_ceil(band) {
								let n = ((k + 1) * band).min(h) - k * band;
								let (at, len) = idat[k as usize + 1];
								// The data and the CRC of the chunk (the CRC is of the type and the data).
								z.resize(len + 4, 0);
								f.seek(SeekFrom::Start(at)).and_then(|_| f.read_exact(&mut z)).map_err(|e| e.to_string())?;
								let mut crc = flate2::Crc::new();
								crc.update(b"IDAT");
								crc.update(&z[..len]);
								if crc.sum().to_be_bytes() != z[len..] {
									return Err("the PNG has a damaged band (CRC)".into());
								}
								raw.resize(n as usize * row_len, 0);
								inflate_band(&z[..len], &mut raw)?;
								for i in 0..n as usize {
									let (before, row) = raw.split_at_mut(i * row_len);
									match row[0] {
										// Up: add the row above. The first row of a band has no filter.
										2 if i > 0 => row[1..row_len].iter_mut().zip(&before[(i - 1) * row_len + 1..]).for_each(|(a, b)| *a = a.wrapping_add(*b)),
										0 => {}
										t => return Err(format!("PNG filter {t} in a band is not possible")),
									}
									row_fn(&row[1..row_len], &mut out);
									b.row(k * band - y0 + i as u32, &out);
								}
							}
							Ok((b.tiles, b.uniform))
						};
						*done[ty].lock().unwrap() = Some(part());
					}
				});
			}
		});
		// Uniform tiles of one pixel value share one buffer, also between the workers.
		let mut tiles = Vec::with_capacity(trows * w.div_ceil(TILE) as usize);
		let mut uniform: HashMap<Vec<u8>, Tile> = HashMap::new();
		for d in done {
			let (part, shared) = d.into_inner().unwrap().ok_or("a PNG band was not read")?.map_err(|e| err(&e))?;
			for t in part {
				let key = &t[..bpp];
				if shared.get(key).is_some_and(|u| Arc::ptr_eq(u, &t)) {
					tiles.push(uniform.entry(key.to_vec()).or_insert(t).clone());
				} else {
					tiles.push(t);
				}
			}
		}
		Ok(Some(Store::from_tiles(w, h, bpp, tiles)))
	}
}

/// Raw inflate of one band of `export_png` into `out`. The band must give the full length of `out`.
fn inflate_band(z: &[u8], out: &mut [u8]) -> Result<(), String> {
	use flate2::{Decompress, FlushDecompress, Status};
	let mut d = Decompress::new(false);
	loop {
		let (i, o) = (d.total_in() as usize, d.total_out() as usize);
		let st = d.decompress(&z[i..], &mut out[o..], FlushDecompress::None).map_err(|e| e.to_string())?;
		let (i2, o2) = (d.total_in() as usize, d.total_out() as usize);
		if o2 == out.len() {
			return Ok(());
		}
		if st == Status::StreamEnd || (i2 == i && o2 == o) {
			return Err("a PNG band ends too early".into());
		}
	}
}

#[cfg(test)]
mod tests {
	#[test]
	fn polyline_calls_each_segment() {
		let mut seen = Vec::new();
		let r = super::polyline(&[[1.0, 1.0], [5.0, 2.0], [3.0, 9.0]], |a, z| {
			seen.push((a, z));
			Some([a[0].min(z[0]) as u32, a[1].min(z[1]) as u32, a[0].max(z[0]) as u32 + 1, a[1].max(z[1]) as u32 + 1])
		});
		assert_eq!(seen, vec![([1.0, 1.0], [5.0, 2.0]), ([5.0, 2.0], [3.0, 9.0])]);
		assert_eq!(r, Some([1, 1, 6, 10]));
		seen.clear();
		super::polyline(&[[4.0, 4.0]], |a, z| {
			seen.push((a, z));
			None
		});
		assert_eq!(seen, vec![([4.0, 4.0], [4.0, 4.0])]);
	}
	#[test]
	fn a_new_image_takes_the_undo_limit_of_its_kind() {
		// 2 bytes for each pixel: no image of the tool uses it, so the tests that run at the same time do not see the change.
		super::set_undo_limit(2, 12345);
		let mut b = super::Builder::new(16, 16, 2);
		for y in 0..16 {
			b.row(y, &[0; 32]);
		}
		assert_eq!(b.finish().undo_limit, 12345);
		assert_eq!(super::undo_limit(3), 4 << 30);
	}

	#[test]
	fn removed_undo_steps_are_counted() {
		let mut b = super::Builder::new(1024, 512, 1);
		for y in 0..512 {
			b.row(y, &[0; 1024]);
		}
		let mut s = b.finish();
		let image = s.dropped;
		// The limit keeps one tile, and each step changes one tile.
		s.undo_limit = super::TILE_PX;
		for v in 1..=3u8 {
			s.apply([0, 0, 1, 1], |_, _, _, _, out| {
				out[0] = v;
				true
			});
			s.end_step();
		}
		assert_eq!((s.undo_len(), s.dropped - image), (1, 2));
	}
}
