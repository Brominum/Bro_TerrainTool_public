//! Object catalog for the model tree of the UI: the CfgVehicles classes (scope 2, with a model and an editor category) of the game
//! configs, with the display name, the editor category, and the editor subcategory. Classes without an editor category are units and
//! vehicles (the editor sorts them by faction); they are not terrain objects, so they are left out. The class inheritance is resolved over all files. `$STR_` names come from
//! the string tables (`stringtable.xml`: the English text, else the original text). The keys in the result are in lower case.
use crate::cfg::{self, Class, Value};
use std::collections::{BTreeMap, HashMap};

#[derive(Debug, Default, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct Catalog {
	/// Display name of each editor category (CfgEditorCategories) and subcategory (CfgEditorSubcategories), by lower-case key.
	pub cats: BTreeMap<String, String>,
	pub subs: BTreeMap<String, String>,
	/// One row for each class: class name, display name, category key, subcategory key, model game path (lower case, `.p3d`).
	pub entries: Vec<[String; 5]>,
	/// The CfgVehicles classes that are not in `entries` (hidden classes, units, vehicles, and classes without an editor category), for
	/// the class names of a mission: class name, model game path, and base class. The model is empty when these configs do not have it.
	/// Then the base class is the last known class of the inheritance: its model is in other configs (a mod class of a vanilla class).
	#[serde(default)]
	pub classes: Vec<[String; 3]>,
}

/// The texts of a string table (XML), by lower-case key.
pub fn strings(xml: &str, out: &mut HashMap<String, String>) {
	let text = |tag: &str, body: &str| {
		let open = format!("<{tag}>");
		let i = body.find(&open)? + open.len();
		let j = body[i..].find(&format!("</{tag}>"))? + i;
		Some(unescape(body[i..j].trim()))
	};
	let mut rest = xml;
	while let Some(i) = rest.find("<Key ID=\"") {
		rest = &rest[i + 9..];
		let Some(q) = rest.find('"') else { break };
		let key = rest[..q].to_ascii_lowercase();
		let end = rest.find("</Key>").unwrap_or(rest.len());
		let body = &rest[..end];
		if let Some(t) = text("English", body).or_else(|| text("Original", body)) {
			out.entry(key).or_insert(t);
		}
		rest = &rest[end..];
	}
}

fn unescape(s: &str) -> String {
	let s = s.strip_prefix("<![CDATA[").and_then(|x| x.strip_suffix("]]>")).unwrap_or(s);
	s.replace("&lt;", "<").replace("&gt;", ">").replace("&quot;", "\"").replace("&apos;", "'").replace("&amp;", "&")
}

/// The text of a `$STR_` key, or the name as it is. A key that is not in the string tables gives None.
fn resolve(s: &str, strings: &HashMap<String, String>) -> Option<String> {
	match s.strip_prefix('$') {
		Some(k) => strings.get(&k.to_ascii_lowercase()).cloned(),
		None => Some(s.to_string()),
	}
}

/// A readable name from a key that is not in the string tables: `$STR_DN_STRUCTURES` gives "Structures".
fn readable(s: &str) -> String {
	let k = s.trim_start_matches('$').to_ascii_lowercase();
	let k = ["str_dn_", "str_a3_", "str_"].iter().find_map(|p| k.strip_prefix(p)).unwrap_or(&k).replace('_', " ");
	let mut c = k.chars();
	c.next().map_or(String::new(), |f| f.to_uppercase().chain(c).collect())
}

/// The configs in the load order of the game: a config goes after the configs of its `requiredAddons` (CfgPatches).
fn load_order(roots: &[Class]) -> Vec<&Class> {
	let patches: Vec<Vec<&Class>> = roots.iter().map(|r| r.class("CfgPatches").into_iter().flat_map(|p| p.classes()).collect()).collect();
	let mut owner = HashMap::new();
	for (i, list) in patches.iter().enumerate() {
		for p in list {
			owner.entry(p.name.to_ascii_lowercase()).or_insert(i);
		}
	}
	let needs = |i: usize| -> Vec<usize> {
		let names = patches[i].iter().filter_map(|p| p.value("requiredAddons")).flat_map(|v| if let Value::Array(a) = v { a.clone() } else { Vec::new() });
		names.filter_map(|v| if let Value::Str(s) = v { owner.get(&s.to_ascii_lowercase()).copied() } else { None }).collect()
	};
	let mut out = Vec::new();
	let mut seen = vec![false; roots.len()];
	for start in 0..roots.len() {
		// Each item: a config, and true when its required configs are in the result.
		let mut stack = vec![(start, false)];
		while let Some((i, ready)) = stack.pop() {
			if ready {
				out.push(&roots[i]);
			} else if !std::mem::replace(&mut seen[i], true) {
				stack.push((i, true));
				stack.extend(needs(i).into_iter().rev().filter(|&k| !seen[k]).map(|k| (k, false)));
			}
		}
	}
	out
}

/// The catalog of the config files (name for the warnings, and the bytes: text or binarized). A file that does not parse gives a
/// warning. When more than one file has a class, a later file adds to it or changes its values (as in the game).
pub fn catalog(files: &[(String, Vec<u8>)], strings: &HashMap<String, String>) -> (Catalog, Vec<String>) {
	let mut warnings = Vec::new();
	let roots: Vec<Class> = files.iter().filter_map(|(name, b)| cfg::parse_bytes(b).map_err(|e| warnings.push(format!("{name}: {e}"))).ok()).collect();
	let mut out = Catalog::default();
	// The definitions of each class, in the order of the files.
	let mut all: HashMap<String, Vec<&Class>> = HashMap::new();
	for r in load_order(&roots) {
		for (section, map) in [("CfgEditorCategories", &mut out.cats), ("CfgEditorSubcategories", &mut out.subs)] {
			for c in r.class(section).into_iter().flat_map(|s| s.classes()) {
				if let Some(n) = c.str("displayName") {
					map.insert(c.name.to_ascii_lowercase(), resolve(n, strings).unwrap_or_else(|| readable(n)));
				}
			}
		}
		for c in r.class("CfgVehicles").into_iter().flat_map(|v| v.classes()) {
			all.entry(c.name.to_ascii_lowercase()).or_default().push(c);
		}
	}
	// The parent of a class: the last definition that has one (a declaration such as `class House_F;` has none).
	let parent = |defs: &[&Class]| defs.iter().rev().map(|c| c.parent.to_ascii_lowercase()).find(|p| !p.is_empty());
	let get = |name: &str, key: &str| -> Option<&Value> {
		let mut defs = all.get(&name.to_ascii_lowercase())?;
		for _ in 0..64 {
			if let Some(v) = defs.iter().rev().find_map(|c| c.value(key)) {
				return Some(v);
			}
			defs = all.get(&parent(defs)?)?;
		}
		None
	};
	// The last class of the inheritance: it has no parent in these configs.
	let base = |name: &str| {
		let mut k = name.to_ascii_lowercase();
		for _ in 0..64 {
			match all.get(&k).and_then(|d| parent(d)) {
				Some(p) => k = p,
				None => break,
			}
		}
		k
	};
	let text = |name: &str, key: &str| match get(name, key) {
		Some(Value::Str(s)) => s.clone(),
		_ => String::new(),
	};
	let scope = |name: &str| match get(name, "scope") {
		Some(Value::Num(n)) => *n,
		Some(Value::Str(s)) => s.trim().parse().unwrap_or(0.0),
		_ => 0.0,
	};
	let mut names: Vec<&String> = all.keys().collect();
	names.sort();
	for n in names {
		let c = all[n].last().unwrap();
		let model = text(&c.name, "model").trim().trim_start_matches('\\').to_ascii_lowercase();
		let cat = text(&c.name, "editorCategory").to_ascii_lowercase();
		let model = if model.is_empty() || model.ends_with(".p3d") { model } else { format!("{model}.p3d") };
		if model.is_empty() || cat.is_empty() || scope(&c.name) != 2.0 {
			let base = if model.is_empty() { base(n) } else { String::new() };
			if !model.is_empty() || base != *n {
				out.classes.push([c.name.clone(), model, base]);
			}
			continue;
		}
		let display = resolve(&text(&c.name, "displayName"), strings).filter(|d| !d.is_empty()).unwrap_or_else(|| c.name.clone());
		out.entries.push([c.name.clone(), display, cat, text(&c.name, "editorSubcategory").to_ascii_lowercase(), model]);
	}
	(out, warnings)
}

/// The catalog of the configs and string tables of an object database (see objdb.rs). `skip` leaves out the configs whose path
/// has it (lower case, for example the vanilla folder, which the UI has built in).
pub fn of_db(db: &crate::objdb::Db, skip: Option<&str>) -> (Catalog, Vec<String>) {
	let keep = |p: &std::path::Path| skip.is_none_or(|k| !p.to_string_lossy().to_ascii_lowercase().replace('/', "\\").contains(k));
	let mut s = HashMap::new();
	let mut warnings = Vec::new();
	for p in db.strings.iter().filter(|p| keep(p)) {
		match std::fs::read(p) {
			Ok(b) => strings(&String::from_utf8_lossy(&b), &mut s),
			Err(e) => warnings.push(format!("{}: {e}", p.display())),
		}
	}
	let mut files: Vec<(String, Vec<u8>)> = db.configs.iter().filter(|p| keep(p)).filter_map(|p| std::fs::read(p).map_err(|e| warnings.push(format!("{}: {e}", p.display()))).ok().map(|b| (p.display().to_string(), b))).collect();
	// The order of the scan is not the same on each drive.
	files.sort();
	let (c, w) = catalog(&files, &s);
	warnings.extend(w);
	(c, warnings)
}

/// The same as `of_db`, with a cache file: the result of the last call, for the same config files and string tables (path, size,
/// and change time of each file). The tool then reads only the times of the files, not the files. A missing or damaged cache file
/// gives a usual read.
pub fn of_db_cached(db: &crate::objdb::Db, skip: Option<&str>, cache_file: &std::path::Path) -> (Catalog, Vec<String>) {
	use std::hash::{Hash, Hasher};
	let keep = |p: &std::path::Path| skip.is_none_or(|k| !p.to_string_lossy().to_ascii_lowercase().replace('/', "\\").contains(k));
	let mut h = std::collections::hash_map::DefaultHasher::new();
	(CACHE_VERSION, skip).hash(&mut h);
	let mut known = true;
	for p in db.strings.iter().chain(&db.configs).filter(|p| keep(p)) {
		let m = std::fs::metadata(p).ok();
		let time = m.as_ref().and_then(|m| m.modified().ok()).and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok());
		// A file without a time is read each time.
		known &= time.is_some();
		(p, m.map(|m| m.len()), time).hash(&mut h);
	}
	let files = h.finish();
	if known {
		let old: Option<CatalogCache> = std::fs::read(cache_file).ok().and_then(|b| serde_json::from_slice(&b).ok());
		if let Some(c) = old.filter(|c| c.files == files) {
			return (c.catalog, c.notes);
		}
	}
	let (catalog, notes) = of_db(db, skip);
	if known {
		if let Ok(b) = serde_json::to_vec(&CatalogCache { files, catalog: catalog.clone(), notes: notes.clone() }) {
			if let Some(d) = cache_file.parent() {
				let _ = std::fs::create_dir_all(d);
			}
			let _ = crate::tilestore::write_atomic(cache_file, &b);
		}
	}
	(catalog, notes)
}

/// Change this number when the catalog of the same files changes (a change of this file or of the config parser).
const CACHE_VERSION: u32 = 2;

#[derive(serde::Serialize, serde::Deserialize)]
struct CatalogCache {
	/// Hash of the cache version and of the path, size, and change time of each file.
	files: u64,
	catalog: Catalog,
	notes: Vec<String>,
}

#[cfg(test)]
mod tests {
	use super::*;
	#[test]
	fn cached_catalog_follows_the_files() {
		let d = std::env::temp_dir().join(format!("terrain_catalog_cache_{}", std::process::id()));
		let _ = std::fs::remove_dir_all(&d);
		std::fs::create_dir_all(d.join("mod")).unwrap();
		let text = |name: &str| format!(r#"class CfgVehicles {{ class House_F; class Land_Shed: House_F {{ scope = 2; model = "\mod\shed.p3d"; displayName = "{name}"; editorCategory = "EdCat_Structures"; }}; }};"#);
		std::fs::write(d.join("mod").join("config.cpp"), text("Shed")).unwrap();
		let cache = d.join("cache").join("catalog.json");
		let db = crate::objdb::scan(&[d.join("mod")]);
		let first = of_db_cached(&db, None, &cache);
		assert_eq!((first.0.entries.len(), &first.0.entries[0][1]), (1, &"Shed".to_string()));
		assert_eq!(first, of_db(&db, None));
		// The same files: the result comes from the cache file (a change of the cache file shows in the result).
		let mut c: CatalogCache = serde_json::from_slice(&std::fs::read(&cache).unwrap()).unwrap();
		c.catalog.entries[0][1] = "From the cache".into();
		std::fs::write(&cache, serde_json::to_vec(&c).unwrap()).unwrap();
		assert_eq!(of_db_cached(&db, None, &cache).0.entries[0][1], "From the cache");
		// A changed config (another size): the files are read again.
		std::fs::write(d.join("mod").join("config.cpp"), text("Large shed")).unwrap();
		assert_eq!(of_db_cached(&db, None, &cache).0.entries[0][1], "Large shed");
		// Another `skip` is another catalog.
		assert!(of_db_cached(&db, Some("\\mod\\"), &cache).0.entries.is_empty());
		assert_eq!(of_db_cached(&db, None, &cache).0.entries.len(), 1);
		std::fs::remove_dir_all(&d).unwrap();
	}
	#[test]
	fn classes_with_names_categories_and_inheritance() {
		let mut s = HashMap::new();
		strings(
			r#"<?xml version="1.0"?><Project><Package><Key ID="str_shed"><Original>Shed (old)</Original><English>Shed &amp; Yard</English></Key>
			<Key ID="STR_Cat"><Original>Structures</Original></Key></Package></Project>"#,
			&mut s,
		);
		assert_eq!(s.get("str_shed").map(String::as_str), Some("Shed & Yard"));
		let a = br#"class CfgEditorCategories { class EdCat_Structures { displayName = "$STR_Cat"; }; };
class CfgEditorSubcategories { class EdSubcat_Industrial { displayName = "Industrial"; }; };
class CfgVehicles {
	class House;
	class House_F: House { scope = 0; editorCategory = "EdCat_Structures"; };
	class House_F;
	class Land_Shed: House_F { scope = 2; model = "\A3\x\Shed"; displayName = "$STR_Shed"; editorSubcategory = "EdSubcat_Industrial"; };
	class Land_Shed_dam: Land_Shed { scope = 1; };
	class Land_NoModel: House_F { scope = 2; };
	class B_Soldier: House { scope = 2; model = "\A3\man.p3d"; };
	class Land_Lost: House_F { scope = 2; model = "\A3\x\lost.p3d"; displayName = "$STR_Missing"; };
};"#;
		// The second file declares a class, adds a value to a class, and has a class with its base class in no file.
		let b = br#"class CfgVehicles { class Land_Shed; class House_F; class Land_Shed2: Land_Shed { displayName = "Shed 2"; };
	class Land_Lost: House_F { mapSize = 5; }; class Land_Mod_Red: Land_Mod_F { scope = 2; }; };"#;
		let (c, w) = catalog(&[("a".into(), a.to_vec()), ("b".into(), b.to_vec())], &s);
		assert!(w.is_empty(), "{w:?}");
		assert_eq!(c.cats.get("edcat_structures").map(String::as_str), Some("Structures"));
		assert_eq!(c.subs.get("edsubcat_industrial").map(String::as_str), Some("Industrial"));
		let row = |x: &[&str; 5]| x.map(String::from);
		// No category (a unit): left out. A display name that is not in the string tables: the class name.
		assert_eq!(
			c.entries,
			vec![
				row(&["Land_Lost", "Land_Lost", "edcat_structures", "", "a3\\x\\lost.p3d"]),
				row(&["Land_Shed", "Shed & Yard", "edcat_structures", "edsubcat_industrial", "a3\\x\\shed.p3d"]),
				row(&["Land_Shed2", "Shed 2", "edcat_structures", "edsubcat_industrial", "a3\\x\\shed.p3d"]),
			]
		);
		// The other classes: hidden, without a category, and with a base class that these files do not have.
		let other = |x: &[&str; 3]| x.map(String::from);
		assert_eq!(
			c.classes,
			vec![
				other(&["B_Soldier", "a3\\man.p3d", ""]),
				other(&["House_F", "", "house"]),
				other(&["Land_Mod_Red", "", "land_mod_f"]),
				other(&["Land_NoModel", "", "house"]),
				other(&["Land_Shed_dam", "a3\\x\\shed.p3d", ""]),
			]
		);
		assert_eq!(readable("$STR_DN_STRUCTURES"), "Structures");
	}
	#[test]
	fn configs_go_in_the_load_order_of_the_game() {
		// The first file needs the second one, so its value is the last.
		let a = br#"class CfgPatches { class Late { requiredAddons[] = {"Early", "Not_There"}; }; }; class CfgVehicles { class House; class Land_X: House { scope = 1; }; };"#;
		let b = br#"class CfgPatches { class early { requiredAddons[] = {"Late"}; }; };
class CfgVehicles { class House; class Land_X: House { scope = 2; model = "x"; editorCategory = "EdCat_A"; }; };"#;
		let (c, _) = catalog(&[("a".into(), a.to_vec()), ("b".into(), b.to_vec())], &HashMap::new());
		assert!(c.entries.is_empty());
		assert_eq!(c.classes, vec![["Land_X".to_string(), "x.p3d".into(), String::new()]]);
	}
}
