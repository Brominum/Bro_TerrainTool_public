//! Convert the layer tile PNG files to PAA with the writer of the tool (paawrite.rs), or with a program of the Arma 3 Tools (Pal2PacE.exe of
//! TexView2, or ImageToPAA.exe).
//! The same steps as the All_Pal2PacE.ps1 script of the user: all `S_`, `M_`, and `N_` PNG files of the layers folder, only the files
//! that have no PAA or an older PAA, the largest files first, the number of CPU threads less 2 at the same time, then a check that each
//! PNG has its PAA.
use crate::paawrite::{self, Kind};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Mutex;
use std::time::SystemTime;

/// The files to convert, from `plan`.
#[derive(Debug, Default)]
pub struct Plan {
	/// The PNG files to convert, the largest first.
	pub todo: Vec<PathBuf>,
	/// All tile PNG files in the folder.
	pub found: usize,
}

/// A tile PNG of the layers folder: `S_`, `M_`, or `N_` (any case), then `.png`.
pub fn is_tile_png(name: &str) -> bool {
	let n = name.to_ascii_lowercase();
	n.len() > 6 && matches!(&n[..2], "s_" | "m_" | "n_") && n.ends_with(".png")
}

/// Find the tile PNG files in `dir`. `force` false: a PNG with a PAA that is not older than the PNG is skipped.
pub fn plan(dir: &Path, force: bool) -> Result<Plan, String> {
	let rd = std::fs::read_dir(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
	let mut all: Vec<(u64, PathBuf)> = Vec::new();
	for e in rd.flatten() {
		let p = e.path();
		let Ok(m) = e.metadata() else { continue };
		if !m.is_file() || !p.file_name().and_then(|n| n.to_str()).is_some_and(is_tile_png) {
			continue;
		}
		all.push((m.len(), p));
	}
	let found = all.len();
	let modified = |p: &Path| std::fs::metadata(p).and_then(|m| m.modified()).ok();
	let mut todo: Vec<(u64, PathBuf)> = all
		.into_iter()
		.filter(|(_, p)| {
			if force {
				return true;
			}
			let (png, paa) = (modified(p), modified(&p.with_extension("paa")));
			!matches!((png, paa), (Some(a), Some(b)) if b >= a)
		})
		.collect();
	// The largest first: the long jobs start early, and the small jobs fill the end.
	todo.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
	Ok(Plan {
		todo: todo.into_iter().map(|(_, p)| p).collect(),
		found,
	})
}

/// The number of conversions at the same time: the CPU threads less 2 (for the system), at least 1.
pub fn workers() -> usize {
	std::thread::available_parallelism().map_or(4, |n| n.get()).saturating_sub(2).max(1)
}

/// Result of `convert`.
#[derive(Debug, Default, serde::Serialize)]
pub struct Report {
	pub found: usize,
	pub converted: usize,
	pub skipped: usize,
	/// One line for each file without a PAA after the conversion.
	pub failed: Vec<String>,
	pub seconds: f64,
}

/// The RGBA pixels of an 8-bit PNG.
fn read_png(path: &Path) -> Result<(usize, usize, Vec<u8>), String> {
	let err = |e: &dyn std::fmt::Display| format!("{}: {e}", path.display());
	let mut d = png::Decoder::new(std::io::BufReader::new(std::fs::File::open(path).map_err(|e| err(&e))?));
	// Palette and gray images become RGB too.
	d.set_transformations(png::Transformations::EXPAND | png::Transformations::STRIP_16);
	let mut r = d.read_info().map_err(|e| err(&e))?;
	let mut b = vec![0; r.output_buffer_size()];
	let i = r.next_frame(&mut b).map_err(|e| err(&e))?;
	b.truncate(i.buffer_size());
	let px = match i.color_type {
		png::ColorType::Rgba => b,
		png::ColorType::Rgb => b.chunks_exact(3).flat_map(|p| [p[0], p[1], p[2], 255]).collect(),
		_ => return Err(err(&"the PNG must be RGB or RGBA")),
	};
	Ok((i.width as usize, i.height as usize, px))
}

/// Convert one PNG with the writer of the tool. A mask tile (`_lca`) gets DXT5, all other images DXT1.
fn write_own(src: &Path, dst: &Path) -> Result<(), String> {
	let name = src.file_stem().and_then(|n| n.to_str()).unwrap_or_default().to_ascii_lowercase();
	if ["_nohq", "_no", "_nopx", "_novhq", "_nofhq"].iter().any(|e| name.ends_with(e)) {
		return Err(format!("{}: the built-in converter does not make normal maps. Use Pal2PacE for this file.", src.display()));
	}
	let kind = if name.ends_with("_lca") { Kind::Mask } else { Kind::Color };
	let (w, h, px) = read_png(src)?;
	let paa = paawrite::encode(&px, w, h, kind).map_err(|e| format!("{}: {e}", src.display()))?;
	crate::tilestore::write_atomic(dst, &paa)
}

/// Run a converter program. Pal2PacE gets the PNG only (it writes the PAA next to it, as in the script), other programs get the PNG and
/// the PAA path.
fn run(exe: &Path, pal2pace: bool, src: &Path, dst: &Path) -> Result<(), String> {
	let mut cmd = std::process::Command::new(exe);
	cmd.arg(src);
	if !pal2pace {
		cmd.arg(dst);
	}
	hide_window(&mut cmd);
	let before = std::fs::metadata(dst).and_then(|m| m.modified()).ok();
	match cmd.output() {
		Ok(o) if o.status.success() && fresh(dst, before) => Ok(()),
		Ok(o) => Err(format!("{}: {} {}", src.display(), String::from_utf8_lossy(&o.stdout).trim(), String::from_utf8_lossy(&o.stderr).trim())),
		Err(e) => Err(format!("{}: {e}", exe.display())),
	}
}

/// Convert the PNG files of `plan` with the program `exe`, or with the writer of the tool (None). `progress` gets the part of the files
/// that is done; false stops the job (the conversions that run finish, no new conversion starts).
pub fn convert(exe: Option<&Path>, plan: &Plan, workers: usize, progress: crate::Progress) -> Result<Report, String> {
	if let Some(exe) = exe.filter(|e| !e.is_file()) {
		return Err(format!("{}: the converter is not there. Set the path of Pal2PacE.exe (Arma 3 Tools, TexView2), or use the built-in converter.", exe.display()));
	}
	let start = std::time::Instant::now();
	let pal2pace = exe.and_then(Path::file_stem).and_then(|s| s.to_str()).is_some_and(|s| s.to_ascii_lowercase().starts_with("pal2pac"));
	let next = AtomicUsize::new(0);
	let done = AtomicUsize::new(0);
	let stop = AtomicBool::new(false);
	let failed = Mutex::new(Vec::new());
	let total = plan.todo.len();
	std::thread::scope(|sc| {
		for _ in 0..workers.clamp(1, total.max(1)) {
			sc.spawn(|| loop {
				if stop.load(Ordering::Relaxed) {
					break;
				}
				let Some(src) = plan.todo.get(next.fetch_add(1, Ordering::Relaxed)) else { break };
				let dst = src.with_extension("paa");
				let done_one = match exe {
					Some(exe) => run(exe, pal2pace, src, &dst),
					None => write_own(src, &dst),
				};
				if let Err(e) = done_one {
					failed.lock().unwrap_or_else(std::sync::PoisonError::into_inner).push(e);
				}
				done.fetch_add(1, Ordering::Relaxed);
			});
		}
		// The progress runs on this thread: the callback is not Send.
		while done.load(Ordering::Relaxed) < total {
			if !progress(done.load(Ordering::Relaxed) as f64 / total.max(1) as f64) {
				stop.store(true, Ordering::Relaxed);
				break;
			}
			std::thread::sleep(std::time::Duration::from_millis(100));
		}
	});
	if stop.load(Ordering::Relaxed) {
		return Err(crate::CANCELLED.into());
	}
	let failed = failed.into_inner().unwrap_or_else(std::sync::PoisonError::into_inner);
	Ok(Report {
		found: plan.found,
		converted: total - failed.len(),
		skipped: plan.found - total,
		failed,
		seconds: start.elapsed().as_secs_f64(),
	})
}

/// The PAA is there, and it is new when there was an old PAA before the conversion.
fn fresh(dst: &Path, before: Option<SystemTime>) -> bool {
	match (std::fs::metadata(dst).and_then(|m| m.modified()).ok(), before) {
		(Some(now), Some(old)) => now > old,
		(Some(_), None) => true,
		_ => false,
	}
}

/// No console window for each conversion (the same as -WindowStyle Hidden in the script).
#[cfg(windows)]
pub(crate) fn hide_window(cmd: &mut std::process::Command) {
	use std::os::windows::process::CommandExt;
	const CREATE_NO_WINDOW: u32 = 0x0800_0000;
	cmd.creation_flags(CREATE_NO_WINDOW);
}
#[cfg(not(windows))]
pub(crate) fn hide_window(_: &mut std::process::Command) {}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn tile_names() {
		assert!(is_tile_png("S_000_001_lco.png"));
		assert!(is_tile_png("m_010_002_lca.PNG"));
		assert!(is_tile_png("N_000_000_nohq.png"));
		assert!(!is_tile_png("P_000_000.rvmat"));
		assert!(!is_tile_png("satellite.png"));
		assert!(!is_tile_png("S_000_000_lco.paa"));
	}

	#[test]
	fn plan_skips_new_paa_and_sorts_by_size() {
		let d = std::env::temp_dir().join(format!("terrain_paaconv_{}", std::process::id()));
		let _ = std::fs::remove_dir_all(&d);
		std::fs::create_dir_all(&d).unwrap();
		std::fs::write(d.join("S_000_000_lco.png"), [0u8; 10]).unwrap();
		std::fs::write(d.join("M_000_000_lca.png"), [0u8; 30]).unwrap();
		std::fs::write(d.join("S_001_000_lco.png"), [0u8; 20]).unwrap();
		std::fs::write(d.join("other.png"), [0u8; 50]).unwrap();
		// A PAA after its PNG: up to date.
		std::thread::sleep(std::time::Duration::from_millis(20));
		std::fs::write(d.join("S_001_000_lco.paa"), [0u8; 1]).unwrap();
		let p = plan(&d, false).unwrap();
		assert_eq!(p.found, 3);
		let names: Vec<_> = p.todo.iter().map(|x| x.file_name().unwrap().to_str().unwrap().to_string()).collect();
		assert_eq!(names, ["M_000_000_lca.png", "S_000_000_lco.png"]);
		assert_eq!(plan(&d, true).unwrap().todo.len(), 3);
		let _ = std::fs::remove_dir_all(&d);
	}

	#[test]
	fn the_own_writer_converts_tiles() {
		let d = std::env::temp_dir().join(format!("terrain_paaconv_own_{}", std::process::id()));
		let _ = std::fs::remove_dir_all(&d);
		std::fs::create_dir_all(&d).unwrap();
		let png = |name: &str, n: u32, c: png::ColorType, px: &[u8]| {
			let mut e = png::Encoder::new(std::fs::File::create(d.join(name)).unwrap(), n, n);
			e.set_color(c);
			e.write_header().unwrap().write_image_data(px).unwrap();
		};
		png("S_000_000_lco.png", 8, png::ColorType::Rgb, &[200, 100, 40].repeat(64));
		png("M_000_000_lca.png", 8, png::ColorType::Rgba, &[0, 0, 255, 128].repeat(64));
		png("S_001_000_lco.png", 6, png::ColorType::Rgb, &[1, 2, 3].repeat(36));
		png("N_000_000_nohq.png", 8, png::ColorType::Rgb, &[1, 2, 3].repeat(64));
		let r = convert(None, &plan(&d, false).unwrap(), 2, &mut |_| true).unwrap();
		assert_eq!((r.converted, r.failed.len()), (2, 2), "{:?}", r.failed);
		let read = |n: &str| crate::paa::read(&std::fs::read(d.join(n)).unwrap()).unwrap();
		assert_eq!(read("S_000_000_lco.paa").format, crate::paa::Format::Dxt1);
		assert!(read("M_000_000_lca.paa").alpha());
		let _ = std::fs::remove_dir_all(&d);
	}

	// A shell script in the place of Pal2PacE: it gets the PNG only and writes the PAA next to it. One PNG fails.
	#[cfg(unix)]
	#[test]
	fn convert_runs_the_tool_and_checks_the_output() {
		use std::os::unix::fs::PermissionsExt;
		let d = std::env::temp_dir().join(format!("terrain_paaconv_run_{}", std::process::id()));
		let _ = std::fs::remove_dir_all(&d);
		std::fs::create_dir_all(&d).unwrap();
		let exe = d.join("Pal2PacE");
		std::fs::write(&exe, "#!/bin/sh\ncase \"$1\" in *bad*) exit 1;; esac\n[ $# -eq 1 ] && touch \"${1%.png}.paa\"\n").unwrap();
		std::fs::set_permissions(&exe, std::fs::Permissions::from_mode(0o755)).unwrap();
		for n in ["S_000_000_lco.png", "M_000_000_lca.png", "S_bad_lco.png"] {
			std::fs::write(d.join(n), [0u8; 8]).unwrap();
		}
		let p = plan(&d, false).unwrap();
		let r = convert(Some(&exe), &p, 2, &mut |_| true).unwrap();
		assert_eq!((r.found, r.converted, r.skipped, r.failed.len()), (3, 2, 0, 1));
		assert!(d.join("S_000_000_lco.paa").is_file() && d.join("M_000_000_lca.paa").is_file());
		// The second run converts only the file without a PAA.
		assert_eq!(plan(&d, false).unwrap().todo.len(), 1);
		let _ = std::fs::remove_dir_all(&d);
	}
}
