//! Source mask image as RGB in memory, before it becomes palette indices (see mask.rs).
//! The tool counts the colors of the image, compares them with the palette of layers.cfg, and changes colors of the image (remap and clean).
use crate::layers_cfg::LayersCfg;
use crate::tiles::Rows;
use crate::tilestore::Builder;
use std::collections::HashMap;
use std::path::Path;

pub struct Source {
	pub width: u32,
	pub height: u32,
	/// RGB, 3 bytes for each pixel, row by row. Row 0 is the north row.
	pub rgb: Vec<u8>,
	/// Each color of the image and its number of pixels. The most frequent color is first.
	pub hist: Vec<([u8; 3], u64)>,
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct Matched {
	pub color: [u8; 3],
	pub count: u64,
	/// Index in the palette of layers.cfg.
	pub entry: usize,
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct Unknown {
	pub color: [u8; 3],
	pub count: u64,
	/// Index in the palette of the nearest palette color (CIELAB distance).
	pub nearest: usize,
	/// CIELAB distance (delta E 1976) to the nearest palette color.
	pub dist: f32,
}

/// Result of the compare of the image colors with the palette of layers.cfg.
#[derive(Debug, Clone, serde::Serialize)]
pub struct Check {
	pub total: u64,
	/// Image colors that are palette colors.
	pub matched: Vec<Matched>,
	/// Image colors that are not palette colors. The most frequent color is first.
	pub unknown: Vec<Unknown>,
	/// Palette indices that the image does not use.
	pub unused: Vec<usize>,
}

/// A change of one image color to another color.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, PartialEq)]
pub struct Move {
	pub from: [u8; 3],
	pub to: [u8; 3],
	pub count: u64,
}

/// Result of `clean_plan`.
#[derive(Debug, Clone, serde::Serialize)]
pub struct CleanPlan {
	/// The main colors (the targets of the snap) and their number of pixels.
	pub main: Vec<([u8; 3], u64)>,
	/// The colors that move to a main color.
	pub moves: Vec<Move>,
	/// Colors that are not main colors and are farther than the tolerance from all main colors. They stay.
	pub kept: u64,
	/// Number of pixels of the kept colors.
	pub kept_px: u64,
}

fn key(c: [u8; 3]) -> u32 {
	(c[0] as u32) << 16 | (c[1] as u32) << 8 | c[2] as u32
}

fn unkey(k: u32) -> [u8; 3] {
	[(k >> 16) as u8, (k >> 8) as u8, k as u8]
}

/// Number of worker threads for a job on `n` parts.
fn threads(n: usize) -> usize {
	std::thread::available_parallelism().map_or(4, |t| t.get()).min(n.max(1))
}

/// sRGB to CIELAB (D65 white).
pub fn lab(c: [u8; 3]) -> [f32; 3] {
	let lin = |v: u8| {
		let v = v as f32 / 255.0;
		if v <= 0.04045 {
			v / 12.92
		} else {
			((v + 0.055) / 1.055).powf(2.4)
		}
	};
	let (r, g, b) = (lin(c[0]), lin(c[1]), lin(c[2]));
	let x = (0.4124 * r + 0.3576 * g + 0.1805 * b) / 0.95047;
	let y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
	let z = (0.0193 * r + 0.1192 * g + 0.9505 * b) / 1.08883;
	let f = |t: f32| if t > 0.008856 { t.cbrt() } else { 7.787 * t + 16.0 / 116.0 };
	let (fx, fy, fz) = (f(x), f(y), f(z));
	[116.0 * fy - 16.0, 500.0 * (fx - fy), 200.0 * (fy - fz)]
}

fn dist(a: &[f32; 3], b: &[f32; 3]) -> f32 {
	((a[0] - b[0]).powi(2) + (a[1] - b[1]).powi(2) + (a[2] - b[2]).powi(2)).sqrt()
}

/// Index and distance of the nearest color in `list` (CIELAB). The first entry wins when two are equal.
fn nearest(c: [u8; 3], list: &[[f32; 3]]) -> (usize, f32) {
	nearest_lab(&lab(c), list)
}

fn nearest_lab(l: &[f32; 3], list: &[[f32; 3]]) -> (usize, f32) {
	list.iter().enumerate().map(|(i, p)| (i, dist(l, p))).fold((0, f32::MAX), |a, b| if b.1 < a.1 { b } else { a })
}

impl Source {
	/// Read a source mask (PNG or 24/32-bit BMP) into memory.
	pub fn read(path: &Path) -> Result<Source, String> {
		let mut rows = Rows::open(path)?;
		let (w, h) = (rows.width, rows.height);
		let mut rgb = Vec::with_capacity(w as usize * h as usize * 3);
		for y in 0..h {
			rows.fill_to(y).map_err(|e| format!("{}: {e}", path.display()))?;
			rgb.extend_from_slice(rows.row(y));
			rows.drop_before(y + 1);
		}
		Ok(Source::from_rgb(w, h, rgb))
	}
	pub fn from_rgb(width: u32, height: u32, rgb: Vec<u8>) -> Source {
		let mut s = Source { width, height, rgb, hist: Vec::new() };
		s.count();
		s
	}
	/// Count the colors again (after a change of the pixels).
	fn count(&mut self) {
		let row = self.width as usize * 3;
		let rows = self.height as usize;
		let n = threads(rows);
		let per = rows.div_ceil(n.max(1)).max(1) * row;
		let maps: Vec<HashMap<u32, u64>> = std::thread::scope(|sc| {
			let jobs: Vec<_> = self
				.rgb
				.chunks(per.max(3))
				.map(|part| {
					sc.spawn(move || {
						let mut m: HashMap<u32, u64> = HashMap::new();
						// Masks have long runs of one color: count each run one time.
						let mut run = (u32::MAX, 0u64);
						for p in part.chunks_exact(3) {
							let k = key([p[0], p[1], p[2]]);
							if k == run.0 {
								run.1 += 1;
							} else {
								if run.1 > 0 {
									*m.entry(run.0).or_default() += run.1;
								}
								run = (k, 1);
							}
						}
						if run.1 > 0 {
							*m.entry(run.0).or_default() += run.1;
						}
						m
					})
				})
				.collect();
			jobs.into_iter().map(|j| j.join().unwrap()).collect()
		});
		let mut all: HashMap<u32, u64> = HashMap::new();
		for m in maps {
			for (k, v) in m {
				*all.entry(k).or_default() += v;
			}
		}
		let mut hist: Vec<([u8; 3], u64)> = all.into_iter().map(|(k, v)| (unkey(k), v)).collect();
		hist.sort_by(|a, b| b.1.cmp(&a.1).then(key(a.0).cmp(&key(b.0))));
		self.hist = hist;
	}
	pub fn total(&self) -> u64 {
		self.width as u64 * self.height as u64
	}
	/// Compare the image colors with the palette of layers.cfg.
	pub fn check(&self, cfg: &LayersCfg) -> Check {
		// Exact colors first. With two equal palette colors, the first entry wins.
		let exact: HashMap<[u8; 3], usize> = cfg.palette.iter().enumerate().rev().map(|(i, p)| (p.0, i)).collect();
		let labs: Vec<[f32; 3]> = cfg.palette.iter().map(|p| lab(p.0)).collect();
		let mut used = vec![false; cfg.palette.len()];
		let (mut matched, mut unknown) = (Vec::new(), Vec::new());
		for &(color, count) in &self.hist {
			if let Some(&entry) = exact.get(&color) {
				used[entry] = true;
				matched.push(Matched { color, count, entry });
			} else {
				let (nearest, dist) = nearest(color, &labs);
				unknown.push(Unknown { color, count, nearest, dist });
			}
		}
		// A palette color is in use when an exact image color uses it (the first entry of two equal colors counts for both).
		let unused = (0..cfg.palette.len()).filter(|&i| !used[i] && !used[exact[&cfg.palette[i].0]]).collect();
		Check {
			total: self.total(),
			matched,
			unknown,
			unused,
		}
	}
	/// Change the image colors. Returns the number of changed pixels.
	pub fn remap(&mut self, moves: &[Move]) -> u64 {
		let map: HashMap<u32, [u8; 3]> = moves.iter().filter(|m| m.from != m.to).map(|m| (key(m.from), m.to)).collect();
		if map.is_empty() {
			return 0;
		}
		let row = self.width as usize * 3;
		let n = threads(self.height as usize);
		let per = (self.height as usize).div_ceil(n.max(1)).max(1) * row;
		let changed: u64 = std::thread::scope(|sc| {
			let map = &map;
			let jobs: Vec<_> = self
				.rgb
				.chunks_mut(per.max(3))
				.map(|part| {
					sc.spawn(move || {
						let mut n = 0u64;
						let mut last: (u32, Option<[u8; 3]>) = (u32::MAX, None);
						for p in part.chunks_exact_mut(3) {
							let k = key([p[0], p[1], p[2]]);
							if k != last.0 {
								last = (k, map.get(&k).copied());
							}
							if let Some(t) = last.1 {
								p.copy_from_slice(&t);
								n += 1;
							}
						}
						n
					})
				})
				.collect();
			jobs.into_iter().map(|j| j.join().unwrap()).sum()
		});
		self.count();
		changed
	}
	/// Plan to snap colors to the main colors of the image (no layers.cfg necessary). A main color has at least `min_share` (0 to 1)
	/// of the pixels. Each other color within `tolerance` (CIELAB delta E) of a main color moves to the nearest main color.
	pub fn clean_plan(&self, tolerance: f32, min_share: f64) -> CleanPlan {
		let limit = (self.total() as f64 * min_share).ceil().max(1.0) as u64;
		let mut main: Vec<([u8; 3], u64)> = self.hist.iter().copied().filter(|h| h.1 >= limit).collect();
		if main.is_empty() {
			main.extend(self.hist.first().copied());
		}
		let labs: Vec<[f32; 3]> = main.iter().map(|m| lab(m.0)).collect();
		let (mut moves, mut kept, mut kept_px) = (Vec::new(), 0, 0);
		for &(color, count) in &self.hist[main.len()..] {
			let (i, d) = nearest(color, &labs);
			if d <= tolerance {
				moves.push(Move { from: color, to: main[i].0, count });
			} else {
				kept += 1;
				kept_px += count;
			}
		}
		CleanPlan { main, moves, kept, kept_px }
	}
	/// Plan to group the image colors into `groups` groups at most (no layers.cfg necessary). The groups come from k-means in CIELAB,
	/// with the pixel count of each color as its weight. The most frequent color of a group is its main color. Each other color moves
	/// to the main color of its group. `kept` is 0.
	pub fn group_plan(&self, groups: usize) -> CleanPlan {
		let n = self.hist.len();
		let labs: Vec<[f32; 3]> = self.hist.iter().map(|h| lab(h.0)).collect();
		let w: Vec<f32> = self.hist.iter().map(|h| h.1 as f32).collect();
		// Seeds: the most frequent color, then each time the color with the largest pixel count x squared distance to its nearest seed.
		// So a color between two main colors (a soft edge, few pixels) does not become a seed before a real main color.
		let mut centers: Vec<[f32; 3]> = labs.first().copied().into_iter().collect();
		let mut near: Vec<f32> = labs.iter().map(|l| dist(l, &labs[0]).powi(2)).collect();
		while centers.len() < groups.min(n) {
			let i = (0..n).max_by(|&a, &b| (w[a] * near[a]).total_cmp(&(w[b] * near[b]))).unwrap();
			if near[i] == 0.0 {
				break;
			}
			centers.push(labs[i]);
			for (d, l) in near.iter_mut().zip(&labs) {
				*d = d.min(dist(l, &labs[i]).powi(2));
			}
		}
		let mut group = vec![usize::MAX; n];
		for _ in 0..30 {
			let per = n.div_ceil(threads(n)).max(1);
			let next: Vec<usize> = std::thread::scope(|sc| {
				let centers = &centers;
				let jobs: Vec<_> = labs.chunks(per).map(|part| sc.spawn(move || part.iter().map(|l| nearest_lab(l, centers).0).collect::<Vec<_>>())).collect();
				jobs.into_iter().flat_map(|j| j.join().unwrap()).collect()
			});
			let done = next == group;
			group = next;
			if done {
				break;
			}
			let mut sum = vec![[0f64; 4]; centers.len()];
			for (j, &g) in group.iter().enumerate() {
				for c in 0..3 {
					sum[g][c] += labs[j][c] as f64 * w[j] as f64;
				}
				sum[g][3] += w[j] as f64;
			}
			for (c, s) in centers.iter_mut().zip(&sum) {
				if s[3] > 0.0 {
					*c = [(s[0] / s[3]) as f32, (s[1] / s[3]) as f32, (s[2] / s[3]) as f32];
				}
			}
		}
		// The histogram is sorted by pixel count, so the first color of a group is its main color.
		let mut main_of = vec![usize::MAX; centers.len()];
		let (mut main, mut moves) = (Vec::new(), Vec::new());
		for (j, &g) in group.iter().enumerate() {
			if main_of[g] == usize::MAX {
				main_of[g] = j;
				main.push(self.hist[j]);
			} else {
				moves.push(Move {
					from: self.hist[j].0,
					to: self.hist[main_of[g]].0,
					count: self.hist[j].1,
				});
			}
		}
		CleanPlan { main, moves, kept: 0, kept_px: 0 }
	}
	/// The rows of the image, for `Mask::import_rows`.
	pub fn rows(&self) -> Rows<'_> {
		let row = self.width as usize * 3;
		Rows::from_fn(self.width, self.height, move |y| self.rgb[y as usize * row..(y as usize + 1) * row].to_vec())
	}
	/// Write the image as one RGB PNG.
	pub fn export_png(&self, path: &Path) -> Result<(), String> {
		let row = self.width as usize * 3;
		let mut b = Builder::new(self.width, self.height, 3);
		for y in 0..self.height {
			b.row(y, &self.rgb[y as usize * row..(y as usize + 1) * row]);
		}
		b.finish().export_png(path, |p| [p[0], p[1], p[2]])
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	fn cfg() -> LayersCfg {
		let t = "class Layers {\n\tclass A { material = \"a\"; };\n\tclass B { material = \"b\"; };\n\tclass C { material = \"c\"; };\n};\nclass Legend {\n\tclass Colors {\n\t\tA[] = {{255, 0, 0}};\n\t\tB[] = {{0, 255, 0}};\n\t\tC[] = {{0, 0, 255}};\n\t};\n};\n";
		crate::layers_cfg::parse(t).unwrap()
	}

	/// 10 x 10: red left half, green right half, two pixels of a near-red color, one pixel of an unknown gray.
	fn src() -> Source {
		let mut rgb = Vec::new();
		for y in 0..10u32 {
			for x in 0..10u32 {
				let c = match (x, y) {
					(1, 1) | (2, 2) => [250, 5, 5],
					(9, 9) => [128, 128, 128],
					_ if x < 5 => [255, 0, 0],
					_ => [0, 255, 0],
				};
				rgb.extend_from_slice(&c);
			}
		}
		Source::from_rgb(10, 10, rgb)
	}

	#[test]
	fn counts_and_checks_the_colors() {
		let s = src();
		assert_eq!(s.hist[0], ([0, 255, 0], 49));
		assert_eq!(s.hist.iter().map(|h| h.1).sum::<u64>(), 100);
		let c = s.check(&cfg());
		assert_eq!(c.matched.len(), 2);
		assert_eq!(c.unknown.len(), 2);
		assert_eq!(c.unknown[0].color, [250, 5, 5]);
		assert_eq!(c.unknown[0].nearest, 0);
		assert_eq!(c.unused, vec![2]);
	}

	#[test]
	fn remap_changes_the_pixels_and_counts_again() {
		let mut s = src();
		let n = s.remap(&[Move {
			from: [128, 128, 128],
			to: [0, 0, 255],
			count: 1,
		}]);
		assert_eq!(n, 1);
		assert_eq!(&s.rgb[297..300], &[0, 0, 255]);
		assert!(s.check(&cfg()).unused.is_empty());
	}

	#[test]
	fn clean_snaps_near_colors_to_the_main_colors() {
		let mut s = src();
		let p = s.clean_plan(10.0, 0.05);
		assert_eq!(p.main.len(), 2);
		assert_eq!(
			p.moves,
			vec![Move {
				from: [250, 5, 5],
				to: [255, 0, 0],
				count: 2
			}]
		);
		assert_eq!((p.kept, p.kept_px), (1, 1));
		s.remap(&p.moves);
		assert_eq!(s.hist[0], ([255, 0, 0], 50));
	}

	#[test]
	fn group_merges_near_colors_into_the_main_colors() {
		let mut s = src();
		let p = s.group_plan(2);
		assert_eq!(p.main.iter().map(|m| m.0).collect::<Vec<_>>(), vec![[0, 255, 0], [255, 0, 0]]);
		assert!(p.moves.contains(&Move {
			from: [250, 5, 5],
			to: [255, 0, 0],
			count: 2
		}));
		assert_eq!(p.moves.len(), 2);
		s.remap(&p.moves);
		assert_eq!(s.hist.len(), 2);
		// More groups than colors: each color is a group.
		let p = src().group_plan(10);
		assert_eq!((p.main.len(), p.moves.len()), (4, 0));
	}

	#[test]
	fn rows_give_the_same_mask_as_the_file_import() {
		let s = src();
		let (m, inexact, _) = crate::mask::Mask::import_rows(s.rows(), &cfg(), None).unwrap();
		assert_eq!(inexact, 3);
		assert_eq!(m.get(0, 0), 0);
		assert_eq!(m.get(9, 0), 1);
	}
}
