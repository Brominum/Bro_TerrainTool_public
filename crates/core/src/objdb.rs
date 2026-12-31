//! Object database: all P3D files in the model folders (for example `P:\`). The key is the file name without the extension, in lower case.
//! Some file names are in more than one folder, and the files can be different models (vanilla rocks). `Db::listed` gives each of
//! these files its game path as the key, so that the model list shows each file.
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, PoisonError};

/// The work drive root (Settings tab, Paths), for `ObjDb::file`. The game finds a texture or a material at its game path below this
/// root, also when no model folder has the file (for example ca\data\detail_maps, a folder without models).
static WORK_ROOT: Mutex<Option<PathBuf>> = Mutex::new(None);

/// Set the work drive root (for example `P:\`). An empty root stops the search on the work drive.
pub fn set_work_root(root: &str) {
	let r = root.trim();
	*WORK_ROOT.lock().unwrap_or_else(PoisonError::into_inner) = (!r.is_empty()).then(|| PathBuf::from(r));
}

/// A texture that a mask layer can use (game paths). `rvmat`: the RVMAT with the name of the texture, when the folder has one.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
pub struct GroundTexture {
	pub co: String,
	pub nopx: String,
	pub rvmat: Option<String>,
}

#[derive(Debug, Default)]
pub struct Db {
	pub roots: Vec<PathBuf>,
	/// Key and all files with that key. More than one file is a duplicate.
	pub models: BTreeMap<String, Vec<PathBuf>>,
	/// Textures (PAA) and materials (RVMAT): file name (lower case) and all files with that name.
	pub files: HashMap<String, Vec<PathBuf>>,
	/// Game configs (`config.cpp` or `config.bin`) and string tables (`stringtable.xml`), for the object catalog (catalog.rs).
	pub configs: Vec<PathBuf>,
	pub strings: Vec<PathBuf>,
}

/// Find all P3D, PAA, and RVMAT files below the roots. For tests and the command line tools: the app uses `scan_cached`.
pub fn scan(roots: &[PathBuf]) -> Db {
	scan_with(roots, &mut |_| true).unwrap()
}

/// The same as `scan`, with progress and cancel (see `Progress`). None: the user cancelled the scan.
/// The progress is the part of the folders found so far that is done, so it can go back when the scan finds more folders.
pub fn scan_with(roots: &[PathBuf], progress: crate::Progress) -> Option<Db> {
	walk(roots, &mut ScanCache::default(), now(), progress)
}

/// Seconds from 1970.
fn now() -> u64 {
	std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |t| t.as_secs())
}

/// What the last scan found in one folder: the files that the database uses, and the folders in it. The order is the order of the scan.
#[derive(Default, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
struct CachedDir {
	/// Change time of the folder: seconds and nanoseconds from 1970.
	m: (u64, u32),
	/// File names (P3D, PAA, RVMAT, config, string table).
	f: Vec<String>,
	/// Folder names. True: the entry is a link or a junction to a folder.
	d: Vec<(String, bool)>,
}

/// The scan cache: each scanned folder by its real path in lower case (see `walk`).
#[derive(Default, serde::Serialize, serde::Deserialize)]
struct ScanCache {
	version: u32,
	dirs: HashMap<String, CachedDir>,
}

const CACHE_VERSION: u32 = 1;

/// The same as `scan_with`, with a cache file, so that a scan does not list the files of a folder that did not change. The file
/// system changes the time of a folder when a file or a folder is added to it, removed from it, or gets a new name. So a folder
/// with the time of the last scan has the same entries, and the tool reads only its time (one request for each folder, not one
/// for each file). A new file content with the same name does not change the result of a scan: the tool reads the files later.
/// A missing or damaged cache file gives a full scan. The cache file is written again when a folder changed.
/// shortcut: a file system that does not change the folder time (exFAT, some network drives) gives old results. The full scan
/// (`scan_with`, the Rescan button) is the fix. Compare the entry count when this is a problem.
pub fn scan_cached(roots: &[PathBuf], cache_file: &Path, progress: crate::Progress) -> Option<Db> {
	let old: ScanCache = std::fs::read(cache_file).ok().and_then(|b| serde_json::from_slice(&b).ok()).filter(|c: &ScanCache| c.version == CACHE_VERSION).unwrap_or_default();
	let mut cache = ScanCache { version: CACHE_VERSION, dirs: old.dirs };
	let before = cache.dirs.clone();
	let db = walk(roots, &mut cache, now(), progress)?;
	if cache.dirs != before {
		save_cache(&cache, cache_file);
	}
	Some(db)
}

/// Write the scan cache of a full scan, so that the next `scan_cached` is fast. The scan is the same as `scan_with`.
pub fn scan_fresh(roots: &[PathBuf], cache_file: &Path, progress: crate::Progress) -> Option<Db> {
	let mut cache = ScanCache { version: CACHE_VERSION, dirs: HashMap::new() };
	let db = walk(roots, &mut cache, now(), progress)?;
	save_cache(&cache, cache_file);
	Some(db)
}

/// A failed write is not an error: the next scan is a full scan.
fn save_cache(cache: &ScanCache, file: &Path) {
	if let Ok(b) = serde_json::to_vec(cache) {
		if let Some(d) = file.parent() {
			let _ = std::fs::create_dir_all(d);
		}
		let _ = crate::tilestore::write_atomic(file, &b);
	}
}

fn mtime(dir: &Path) -> Option<(u64, u32)> {
	let t = std::fs::metadata(dir).ok()?.modified().ok()?.duration_since(std::time::UNIX_EPOCH).ok()?;
	Some((t.as_secs(), t.subsec_nanos()))
}

/// The key of a folder in the scan: its real path in lower case, without a `\` or `/` at the end.
fn real_key(dir: &Path) -> String {
	let real = std::fs::canonicalize(dir).unwrap_or_else(|_| dir.to_path_buf());
	real.to_string_lossy().to_ascii_lowercase().trim_end_matches(['\\', '/']).to_string()
}

/// The scan. `cache` has the folders of the last scans (empty for a full scan). After the scan, it has the folders of this scan, and
/// the folders of the last scans that this scan did not go to (other model folders, for example of another project).
/// `now` is the time of the scan (see `now`).
fn walk(roots: &[PathBuf], cache: &mut ScanCache, now: u64, progress: crate::Progress) -> Option<Db> {
	let mut db = Db {
		roots: roots.to_vec(),
		..Default::default()
	};
	// On a cancel, the cache stays as it was.
	let old = cache.dirs.clone();
	let mut new = HashMap::new();
	// A folder that changed in the last 2 seconds is not kept in the cache: one more change in the same time step of the file
	// system (2 seconds on FAT) would not change its time again.
	// Each folder with its real path (see `real_key`). A folder inside another model folder is scanned one time only, and a link
	// (or a junction) to a folder that is already scanned does not scan it again, or loop. Only a root and a link need a request
	// for the real path: the real path of a usual folder is the real path of its parent and its name.
	let mut stack: Vec<(PathBuf, String)> = roots.iter().map(|r| (r.clone(), real_key(r))).collect();
	let mut seen = std::collections::HashSet::new();
	let sep = std::path::MAIN_SEPARATOR;
	while let Some((dir, key)) = stack.pop() {
		if !progress(seen.len() as f64 / (seen.len() + stack.len() + 1) as f64) {
			return None;
		}
		if !seen.insert(key.clone()) {
			continue;
		}
		let time = mtime(&dir);
		let entry = match old.get(&key).filter(|c| time.is_some() && Some(c.m) == time) {
			Some(c) => c.clone(),
			None => {
				let Ok(rd) = std::fs::read_dir(&dir) else { continue };
				let mut c = CachedDir { m: time.unwrap_or_default(), ..Default::default() };
				for e in rd.flatten() {
					let Ok(t) = e.file_type() else { continue };
					let name = e.file_name().to_string_lossy().into_owned();
					// A link or a junction to a folder (for example P:\bromine) is a folder too.
					if t.is_dir() {
						c.d.push((name, false));
					} else if t.is_symlink() && e.path().is_dir() {
						c.d.push((name, true));
					} else if kind(&name).is_some() {
						c.f.push(name);
					}
				}
				c
			}
		};
		for (name, link) in &entry.d {
			let p = dir.join(name);
			let k = if *link { real_key(&p) } else { format!("{key}{sep}{}", name.to_ascii_lowercase()) };
			stack.push((p, k));
		}
		for name in &entry.f {
			let p = dir.join(name);
			match kind(name) {
				Some(Kind::Model) => db.models.entry(p.file_stem().unwrap().to_string_lossy().to_ascii_lowercase()).or_default().push(p),
				Some(Kind::Config) => db.configs.push(p),
				Some(Kind::Strings) => db.strings.push(p),
				Some(Kind::File) => db.files.entry(name.to_ascii_lowercase()).or_default().push(p),
				None => {}
			}
		}
		if time.is_some_and(|t| t.0 + 2 < now) {
			new.insert(key, entry);
		}
	}
	for (k, v) in old {
		if !seen.contains(&k) {
			new.insert(k, v);
		}
	}
	cache.dirs = new;
	Some(db)
}

enum Kind {
	Model,
	Config,
	Strings,
	/// A texture (PAA) or a material (RVMAT).
	File,
}

/// What the database does with a file name. None: the file is not used.
fn kind(name: &str) -> Option<Kind> {
	let ext = name.rsplit_once('.').map(|(_, e)| e.to_ascii_lowercase());
	if ext.as_deref() == Some("p3d") {
		Some(Kind::Model)
	} else if name.eq_ignore_ascii_case("config.cpp") || name.eq_ignore_ascii_case("config.bin") {
		Some(Kind::Config)
	} else if name.eq_ignore_ascii_case("stringtable.xml") {
		Some(Kind::Strings)
	} else if matches!(ext.as_deref(), Some("paa" | "rvmat")) {
		Some(Kind::File)
	} else {
		None
	}
}

/// True when the file is at the game path (with or without `.p3d`) in one of the model folders.
fn at_game_path(file: &Path, name: &str) -> bool {
	let want = name.trim_start_matches(['\\', '/']).replace('/', "\\").to_ascii_lowercase();
	let want = if want.ends_with(".p3d") { want } else { format!("{want}.p3d") };
	file.to_string_lossy().replace('/', "\\").to_ascii_lowercase().ends_with(&format!("\\{want}"))
}

/// Game path of a model file: its file path without the drive, in lower case.
fn file_game_path(file: &Path) -> String {
	let p = file.to_string_lossy().replace('/', "\\");
	p.split_once(":\\").map_or(p.trim_start_matches('\\'), |(_, r)| r).to_ascii_lowercase()
}

impl Db {
	/// Find a model by key, file name, or game path (for example `a3\plants_f\tree\t_ficusb2s_f.p3d`).
	/// With a game path, the file whose full path ends with it comes first: some models have the same file name in two folders (for
	/// example `a3\rocks_f\sharprock_monolith.p3d`, a small file without a visual LOD, and `a3\rocks_f\sharp\sharprock_monolith.p3d`).
	pub fn find(&self, name: &str) -> Option<&Path> {
		let stem = name.rsplit(['\\', '/']).next().unwrap_or(name);
		let key = stem.strip_suffix(".p3d").or_else(|| stem.strip_suffix(".P3D")).unwrap_or(stem).to_ascii_lowercase();
		let v = self.models.get(&key)?;
		if v.len() > 1 && stem.len() < name.len() {
			// A copy in a different folder (`P:\backup\ca\x.p3d`) has the same end as the file at the game path (`P:\ca\x.p3d`): the
			// shortest path is the file at the game path.
			if let Some(p) = v.iter().filter(|p| at_game_path(p, name)).min_by_key(|p| p.as_os_str().len()) {
				return Some(p.as_path());
			}
		}
		v.first().map(|p| p.as_path())
	}
	/// The game path of the file that `find` gives for the game path `name`, when it is a file with the same name in another folder.
	/// The 3D view shows that file, but the game does not find it.
	pub fn other_path(&self, name: &str) -> Option<String> {
		let p = self.find(name).filter(|_| name.contains(['\\', '/']))?;
		(!at_game_path(p, name)).then(|| file_game_path(p))
	}
	/// Game path of a model (for example `a3\plants_f\tree\t_ficusb2s_f.p3d`): its file path without the drive.
	/// A name that is already a path (it has a `\`) stays as it is.
	/// shortcut: assumes that the model folders are on the work drive (P:\), as the game paths start at its root.
	pub fn game_path(&self, name: &str) -> Option<String> {
		if name.contains('\\') {
			return Some(name.to_string());
		}
		Some(file_game_path(self.find(name)?))
	}
	/// The models for the model list: the key and the game path of each model. A file name that is in one folder has the usual key
	/// (the file name). A file name that is in more than one folder gives one model for each file, and the key of each is its game
	/// path: `find` gets the correct file from it. The usual key of such a name stays valid for `find` (the first file), for old projects.
	pub fn listed(&self) -> Vec<(String, String)> {
		let mut out = Vec::new();
		for (key, files) in &self.models {
			if let [one] = &files[..] {
				out.push((key.clone(), file_game_path(one)));
				continue;
			}
			// Two files on different drives can have the same game path: the list shows the path one time.
			let mut seen = std::collections::HashSet::new();
			for p in files.iter().map(|f| file_game_path(f)).filter(|p| seen.insert(p.clone())) {
				out.push((p.clone(), p));
			}
		}
		out
	}
	/// Find a texture or material by its game path (for example `a3\data_f\x_co.paa`): a file with the same name whose full path
	/// ends with the game path. The model folders can be `P:\`, `P:\a3`, or both. Case and `/` or `\` do not matter.
	/// When no model folder has the file, the file at the game path on the work drive (see set_work_root).
	pub fn file(&self, game_path: &str) -> Option<PathBuf> {
		let want = game_path.trim_start_matches(['\\', '/']).replace('/', "\\").to_ascii_lowercase();
		let name = want.rsplit('\\').next()?;
		let tail = format!("\\{want}");
		let scanned = self.files.get(name).and_then(|f| f.iter().find(|p| p.to_string_lossy().replace('/', "\\").to_ascii_lowercase().ends_with(&tail)));
		scanned.cloned().or_else(|| {
			let p = WORK_ROOT.lock().unwrap_or_else(PoisonError::into_inner).as_ref()?.join(game_path.trim_start_matches(['\\', '/']));
			p.is_file().then_some(p)
		})
	}
	/// The `_co` texture (game path) with the name of a layer RVMAT (`x\gdt_soil.rvmat` gives `x\gdt_soil_co.paa`), when the file is on the
	/// disk. Most vanilla ground textures have no RVMAT, but a layers.cfg can have the path that it would have.
	pub fn layer_texture(&self, material: &str) -> Option<String> {
		let stem = material.trim_start_matches(['\\', '/']).to_ascii_lowercase();
		let co = format!("{}_co.paa", stem.strip_suffix(".rvmat")?);
		self.file(&co).map(|_| co)
	}
	/// The ground textures in the model folders, sorted by game path: each `_co.paa` with a `_nopx.paa` (in the same folder, else from the
	/// RVMAT with the name of the texture). The tiles of a map have no `_nopx.paa`, so they are not in the list.
	pub fn ground_textures(&self) -> Vec<GroundTexture> {
		let sibling = |p: &Path, name: &str| self.files.get(name).and_then(|f| f.iter().find(|q| q.parent() == p.parent()));
		let mut out: Vec<GroundTexture> = Vec::new();
		for (name, files) in &self.files {
			let Some(stem) = name.strip_suffix("_co.paa") else { continue };
			for p in files {
				let rvmat = sibling(p, &format!("{stem}.rvmat"));
				let nopx = sibling(p, &format!("{stem}_nopx.paa")).map(|q| file_game_path(q)).or_else(|| {
					let m = crate::rvmat::parse_layer(&std::fs::read(rvmat?).ok()?).ok()?;
					(!m.nopx.is_empty()).then(|| m.nopx.trim_start_matches('\\').to_ascii_lowercase())
				});
				let Some(nopx) = nopx else { continue };
				out.push(GroundTexture { co: file_game_path(p), nopx, rvmat: rvmat.map(|q| file_game_path(q)) });
			}
		}
		out.sort_by(|a, b| a.co.cmp(&b.co));
		out.dedup_by(|a, b| a.co == b.co);
		out
	}
	/// Number of texture files (PAA).
	pub fn texture_count(&self) -> usize {
		self.files.iter().filter(|(k, _)| k.ends_with(".paa")).map(|(_, v)| v.len()).sum()
	}
	pub fn duplicates(&self) -> impl Iterator<Item = (&String, &Vec<PathBuf>)> {
		self.models.iter().filter(|(_, v)| v.len() > 1)
	}
}

#[cfg(test)]
mod tests {
	#[test]
	fn lists_the_ground_textures() {
		let mut db = super::Db::default();
		for p in ["P:/a3/map_enoch/data/gdt_ensoil.rvmat", "P:/a3/map_enoch/data/gdt_ensoil_co.paa", "P:/a3/map_enoch/data/gdt_ensoil_nopx.paa", "P:/a3/map_data/gdt_dirt_co.paa", "P:/a3/map_data/gdt_dirt_nopx.paa", "P:/a3/data_f/wall_co.paa"] {
			let name = p.rsplit('/').next().unwrap().to_string();
			db.files.entry(name).or_default().push(p.into());
		}
		let t: Vec<_> = db.ground_textures().into_iter().map(|t| (t.co, t.rvmat.is_some())).collect();
		assert!(t.len() == 2 && t[0].0.ends_with("gdt_dirt_co.paa") && !t[0].1 && t[1].0.ends_with("gdt_ensoil_co.paa") && t[1].1);
	}
	#[test]
	fn a_layer_without_an_rvmat_has_the_texture_with_its_name() {
		let mut db = super::Db::default();
		db.files.insert("gdt_soil_co.paa".into(), vec!["P:\\a3\\map_data\\gdt_soil_co.paa".into()]);
		assert_eq!(db.layer_texture("\\A3\\Map_Data\\gdt_soil.rvmat").as_deref(), Some("a3\\map_data\\gdt_soil_co.paa"));
		assert_eq!((db.layer_texture("a3\\map_data\\gdt_x.rvmat"), db.layer_texture("")), (None, None));
	}
	#[test]
	fn a_game_path_gives_the_file_at_the_path_and_not_a_copy_in_a_different_folder() {
		let mut db = super::Db::default();
		let files = ["P:\\backup\\ca\\misc\\stall.p3d", "P:\\ca\\misc\\stall.p3d", "P:\\old\\ca\\misc\\stall.p3d"];
		db.models.insert("stall".into(), files.iter().map(Into::into).collect());
		let find = |n: &str| db.find(n).unwrap().to_string_lossy().into_owned();
		assert_eq!(find("ca\\misc\\stall.p3d"), files[1]);
		// Each key of the model list gives its own file.
		for (key, file) in db.listed().iter().map(|k| &k.0).zip(files) {
			assert_eq!(find(key), file);
		}
	}
	#[test]
	fn scans_keys_and_duplicates() {
		let d = std::env::temp_dir().join(format!("terrain_objdb_{}", std::process::id()));
		let _ = std::fs::remove_dir_all(&d);
		for p in ["a3/plants_f/Tree/T_Ficus.p3d", "mod/t_ficus.P3D", "mod/house.p3d", "mod/house_co.paa", "mod/Config.cpp"] {
			std::fs::create_dir_all(d.join(p).parent().unwrap()).unwrap();
			std::fs::write(d.join(p), b"x").unwrap();
		}
		let db = super::scan(&[d.clone()]);
		assert_eq!(db.models.len(), 2);
		assert_eq!(db.duplicates().count(), 1);
		assert_eq!(db.configs.len(), 1);
		assert!(db.find("a3\\plants_f\\tree\\t_ficus.p3d").is_some());
		assert!(db.find("HOUSE").is_some());
		// The game path selects one of the duplicates.
		assert!(db.find("mod\\t_ficus.p3d").unwrap().to_string_lossy().ends_with("t_ficus.P3D"));
		assert!(db.find("a3\\plants_f\\tree\\T_FICUS").unwrap().to_string_lossy().ends_with("T_Ficus.p3d"));
		assert_eq!(db.other_path("mod\\house"), None);
		assert_eq!(db.other_path("HOUSE"), None);
		assert!(db.other_path("your\\data\\house.p3d").unwrap().ends_with("mod\\house.p3d"));
		assert!(db.file("MOD/House_CO.paa").is_some());
		assert!(db.file("other\\house_co.paa").is_none());
		// A file that no model folder has comes from the work drive.
		let empty = super::scan(&[]);
		super::set_work_root(&d.to_string_lossy());
		let found = empty.file("mod/house_co.paa");
		super::set_work_root("");
		assert!(found.is_some());
		assert!(db.game_path("House").unwrap().ends_with("\\mod\\house.p3d"));
		assert_eq!(db.game_path("a3\\x\\Y.p3d").as_deref(), Some("a3\\x\\Y.p3d"));
		assert_eq!(db.game_path("missing"), None);
		// The model list: a name in one folder keeps its key. A name in two folders gives two models with their game paths as keys.
		let listed = db.listed();
		assert_eq!(listed.len(), 3);
		assert!(listed.iter().any(|(k, p)| k == "house" && p.ends_with("\\mod\\house.p3d")));
		for tail in ["\\a3\\plants_f\\tree\\t_ficus.p3d", "\\mod\\t_ficus.p3d"] {
			let (k, p) = listed.iter().find(|(k, _)| k.ends_with(tail)).unwrap();
			assert_eq!(k, p);
			assert!(db.find(k).unwrap().to_string_lossy().replace('/', "\\").to_ascii_lowercase().ends_with(tail));
			assert_eq!(db.game_path(k).as_deref(), Some(k.as_str()));
		}
		// The same files with the model folders `d` and `d/mod`: the texture path still starts above the folder.
		let db2 = super::scan(&[d.join("mod"), d.clone()]);
		assert!(db2.file("mod\\house_co.paa").is_some());
		assert_eq!((db2.texture_count(), db2.models.len()), (1, 2));
		// A link to a folder outside the root is scanned. A link back to the root does not loop.
		#[cfg(unix)]
		{
			let out = d.with_extension("linked");
			let _ = std::fs::remove_dir_all(&out);
			std::fs::create_dir_all(out.join("bro_laguna")).unwrap();
			std::fs::write(out.join("bro_laguna/road_co.paa"), b"x").unwrap();
			std::os::unix::fs::symlink(&out, d.join("bromine")).unwrap();
			std::os::unix::fs::symlink(&d, d.join("loop")).unwrap();
			assert!(super::scan(&[d.clone()]).file("bromine\\bro_laguna\\road_co.paa").is_some());
			std::fs::remove_dir_all(&out).unwrap();
		}
		std::fs::remove_dir_all(&d).unwrap();
	}
	#[test]
	fn cached_scan_reads_only_changed_folders() {
		use super::*;
		let d = std::env::temp_dir().join(format!("terrain_objdb_cache_{}", std::process::id()));
		let _ = std::fs::remove_dir_all(&d);
		let cache_file = d.join("cache").join("scan.json");
		let root = d.join("p");
		for p in ["a3/plants_f/Tree/T_Ficus.p3d", "a3/plants_f/Tree/t_ficus_co.paa", "mod/house.p3d", "mod/Config.cpp", "mod/data/x.rvmat", "mod/readme.txt"] {
			std::fs::create_dir_all(root.join(p).parent().unwrap()).unwrap();
			std::fs::write(root.join(p), b"x").unwrap();
		}
		let same = |a: &Db, b: &Db| a.models == b.models && a.files == b.files && a.configs == b.configs && a.strings == b.strings;
		let full = scan(&[root.clone()]);
		// The time of the scan is 10 s later, so that the new folders go into the cache (see `walk`).
		let later = now() + 10;
		let run = |cache: &mut ScanCache| walk(&[root.clone()], cache, later, &mut |_| true).unwrap();
		let mut cache = ScanCache::default();
		assert!(same(&run(&mut cache), &full));
		assert_eq!(cache.dirs.len(), 6);
		// A cached folder is not listed again: an entry that is only in the cache shows in the result.
		let key = cache.dirs.keys().find(|k| k.ends_with("mod")).unwrap().clone();
		cache.dirs.get_mut(&key).unwrap().f.push("ghost.p3d".into());
		assert!(run(&mut cache).models.contains_key("ghost"));
		// A new file changes the time of its folder: the folder is listed again, the other folders are not.
		let before = mtime(&root.join("mod")).unwrap();
		for _ in 0..200 {
			std::fs::write(root.join("mod").join("shed.p3d"), b"x").unwrap();
			if mtime(&root.join("mod")).unwrap() != before {
				break;
			}
			std::fs::remove_file(root.join("mod").join("shed.p3d")).unwrap();
			std::thread::sleep(std::time::Duration::from_millis(20));
		}
		let key2 = cache.dirs.keys().find(|k| k.ends_with("tree")).unwrap().clone();
		cache.dirs.get_mut(&key2).unwrap().f.push("ghost2.p3d".into());
		let db = run(&mut cache);
		assert!(db.models.contains_key("shed") && !db.models.contains_key("ghost") && db.models.contains_key("ghost2"));
		// A removed folder goes out of the result. Its cache entry stays for a scan of other model folders, and does no harm.
		std::fs::remove_dir_all(root.join("a3")).unwrap();
		let db = run(&mut cache);
		assert!(db.find("t_ficus").is_none() && db.find("house").is_some());
		// The cache file: a full scan writes it, the next scan gives the same database, and a damaged file gives a full scan.
		let a = scan_fresh(&[root.clone()], &cache_file, &mut |_| true).unwrap();
		let b = scan_cached(&[root.clone()], &cache_file, &mut |_| true).unwrap();
		assert!(cache_file.is_file() && same(&a, &b) && same(&a, &scan(&[root.clone()])));
		std::fs::write(&cache_file, b"{").unwrap();
		assert!(same(&a, &scan_cached(&[root.clone()], &cache_file, &mut |_| true).unwrap()));
		// A cancel gives no database.
		assert!(scan_cached(&[root.clone()], &cache_file, &mut |_| false).is_none());
		std::fs::remove_dir_all(&d).unwrap();
	}
}
