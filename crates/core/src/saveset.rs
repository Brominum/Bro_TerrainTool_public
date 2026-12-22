//! A project save writes many files (images, objects, the project file) that must agree. All new files go into the folder `_save`
//! in the project data folder first. `commit` puts them on the disk, writes the marker file, and moves them to their places.
//! After a stop of the PC before the marker, the old project is complete. After the marker, `finish` (the next save or open) moves the rest.
use crate::tilestore::write_atomic;
use std::path::{Path, PathBuf};

/// The new project file (.ttproj) in the `_save` folder. Its place is next to the data folder.
pub const PROJECT: &str = "project.ttproj";
/// The marker: the files in the `_save` folder are complete. It has the name of the project file.
const MARKER: &str = "complete.txt";

fn folder(dir: &Path) -> PathBuf {
	dir.join("_save")
}

fn files(dir: &Path) -> Result<Vec<PathBuf>, String> {
	let err = |e: std::io::Error| format!("{}: {e}", dir.display());
	std::fs::read_dir(dir).map_err(err)?.map(|f| f.map(|f| f.path()).map_err(err)).collect()
}

/// Start a save: the empty `_save` folder of the data folder `dir`.
pub fn start(dir: &Path) -> Result<PathBuf, String> {
	finish(dir)?;
	let s = folder(dir);
	std::fs::create_dir_all(&s).map_err(|e| format!("{}: {e}", s.display()))?;
	// Files of a save that did not get to its end.
	for f in files(&s)? {
		std::fs::remove_file(&f).map_err(|e| format!("{}: {e}", f.display()))?;
	}
	Ok(s)
}

/// End a save: `project` is the path of the project file. Its folder has the data folder `dir`.
pub fn commit(dir: &Path, project: &Path) -> Result<(), String> {
	let s = folder(dir);
	for f in files(&s)? {
		// The disk has all data of the file after this call.
		std::fs::OpenOptions::new().write(true).open(&f).and_then(|h| h.sync_all()).map_err(|e| format!("{}: {e}", f.display()))?;
	}
	let name = project.file_name().and_then(|n| n.to_str()).ok_or_else(|| format!("{}: the name is not correct", project.display()))?;
	write_atomic(&s.join(MARKER), name.as_bytes())?;
	finish(dir)
}

/// Move the files of a complete save to their places. No complete save: no change.
pub fn finish(dir: &Path) -> Result<(), String> {
	let s = folder(dir);
	let marker = s.join(MARKER);
	let Ok(name) = std::fs::read_to_string(&marker) else {
		return Ok(());
	};
	for f in files(&s)? {
		if f == marker {
			continue;
		}
		let to = if f.ends_with(PROJECT) { dir.with_file_name(&name) } else { dir.join(f.file_name().unwrap()) };
		std::fs::rename(&f, &to).map_err(|e| format!("{}: {e}", to.display()))?;
	}
	std::fs::remove_file(&marker).map_err(|e| format!("{}: {e}", marker.display()))?;
	// An empty folder that stays is not an error.
	let _ = std::fs::remove_dir(&s);
	Ok(())
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn a_save_replaces_all_files_or_none() {
		let root = std::env::temp_dir().join(format!("tt_saveset_{}", std::process::id()));
		let dir = root.join("map_data");
		std::fs::create_dir_all(&dir).unwrap();
		let project = root.join("map.ttproj");
		let read = |p: &Path| std::fs::read_to_string(p).unwrap();
		let save = |text: &str| {
			let s = start(&dir).unwrap();
			std::fs::write(s.join("objects.bin"), text).unwrap();
			std::fs::write(s.join(PROJECT), text).unwrap();
			s
		};
		save("one");
		commit(&dir, &project).unwrap();
		assert_eq!((read(&project), read(&dir.join("objects.bin"))), ("one".into(), "one".into()));
		assert!(!dir.join("_save").exists());
		// A stop before the marker: the old files stay, and the next save starts with an empty folder.
		std::fs::write(save("two").join("old.txt"), "").unwrap();
		finish(&dir).unwrap();
		assert_eq!((read(&project), read(&dir.join("objects.bin"))), ("one".into(), "one".into()));
		// A stop after the marker and one move: finish moves the rest.
		let s = save("three");
		assert!(!s.join("old.txt").exists());
		std::fs::write(s.join(MARKER), "map.ttproj").unwrap();
		std::fs::rename(s.join("objects.bin"), dir.join("objects.bin")).unwrap();
		finish(&dir).unwrap();
		assert_eq!((read(&project), read(&dir.join("objects.bin"))), ("three".into(), "three".into()));
		std::fs::remove_dir_all(&root).unwrap();
	}
}
