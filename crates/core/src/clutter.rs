//! Clutter of the ground layers, from the config.cpp of a map: CfgSurfaces (the surface of a ground texture by its file name),
//! CfgSurfaceCharacters (the clutter names and their probabilities), and the class Clutter of the world in CfgWorlds (model, scale).
use crate::cfg::{self, Class, Value};

#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Item {
	pub model: String,
	/// Probability in each clutter grid cell (the sum of a layer is 1 or less; the rest of the cells stay empty).
	pub probability: f64,
	pub scale_min: f64,
	pub scale_max: f64,
}

#[derive(Debug, Clone, Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LayerClutter {
	/// The clutter of each layer (in the order of `co`), empty when the layer has no surface or no character.
	pub layers: Vec<Vec<Item>>,
	/// clutterGrid of the world (meters between clutter cells), when the config has it.
	pub grid: Option<f64>,
}

/// A surface `files` pattern: `*` at the end is any text, and `?` is any character. `gdt_strdirt*` matches every file name that starts
/// with `gdt_strdirt`. Case does not matter.
fn matches(pattern: &str, file: &str) -> bool {
	let (p, f) = (pattern.to_ascii_lowercase(), file.to_ascii_lowercase());
	let (head, any) = p.strip_suffix('*').map_or((p.as_str(), false), |h| (h, true));
	let at = |t: &str| (t.len() == head.len() || any && t.len() > head.len()) && head.bytes().zip(t.bytes()).all(|(a, b)| a == b'?' || a == b);
	!p.is_empty() && (at(&f) || !any && f.split('.').next().is_some_and(at))
}

fn strings(c: &Class, name: &str) -> Vec<String> {
	match c.value(name) {
		Some(Value::Array(a)) => a.iter().map(|v| if let Value::Str(s) = v { s.clone() } else { String::new() }).collect(),
		_ => Vec::new(),
	}
}

/// The last world in CfgWorlds that has a Clutter class with items (the map class).
fn world_of(root: &Class) -> Option<&Class> {
	root.class("CfgWorlds").and_then(|w| w.classes().filter(|c| c.class("Clutter").is_some_and(|k| k.classes().next().is_some())).last())
}

/// The surface of CfgSurfaces that matches one of the file paths (a `_co` texture or an RVMAT, empty paths are ignored).
fn surface<'a>(root: &'a Class, paths: &[String]) -> Option<&'a Class> {
	let names: Vec<&str> = paths.iter().filter_map(|p| p.rsplit(['\\', '/']).next()).filter(|f| !f.is_empty()).collect();
	root.class("CfgSurfaces")?.classes().find(|s| s.str("files").is_some_and(|p| names.iter().any(|f| matches(p, f))))
}

/// The clutter items of a surface character. `clutter` finds a clutter class by its name.
fn items<'a>(ch: &Class, clutter: impl Fn(&str) -> Option<&'a Class>) -> Vec<Item> {
	let num = |c: &Class, k: &str, d: f64| c.nums(k).and_then(|v| v.first().copied()).filter(|v| v.is_finite()).unwrap_or(d);
	let probs = ch.nums("probability").unwrap_or_default();
	strings(ch, "names")
		.iter()
		.zip(probs)
		.filter_map(|(name, p)| {
			let c = clutter(name)?;
			Some(Item {
				model: c.str("model")?.to_string(),
				probability: if p.is_finite() { p } else { 0.0 },
				scale_min: num(c, "scaleMin", 1.0),
				scale_max: num(c, "scaleMax", 1.0),
			})
		})
		.collect()
}

/// The clutter of each layer from a map config. `files` holds the file paths of each layer that a surface can match: the `_co` texture
/// and the RVMAT. None: no surface of the config matches the layer. Also the clutterGrid of the world.
/// `vanilla`: a character that the config does not have comes from the vanilla configs, and also the clutter classes when the world has
/// no class Clutter (it gets the clutter of its parent world).
/// shortcut: the clutter classes come from any vanilla world, not only from the parents of the world. A class name is the same class in
/// each vanilla world. The Config tab uses the correct parent (worldClutter in mapconfig.ts), and shows the classes that are missing.
pub fn layer_surfaces(root: &Class, files: &[Vec<String>], vanilla: &[Vanilla]) -> (Vec<Option<Vec<Item>>>, Option<f64>) {
	let own = world_of(root).and_then(|w| w.class("Clutter"));
	let character = |n: &str| std::iter::once(root).chain(vanilla.iter().map(|v| &v.root)).find_map(|r| r.class("CfgSurfaceCharacters")?.class(n));
	let clutter = |n: &str| match own {
		Some(c) => c.class(n),
		None => vanilla.iter().find_map(|v| v.root.class("CfgWorlds")?.classes().find_map(|w| w.class("Clutter")?.class(n))),
	};
	let layers = files
		.iter()
		.map(|paths| {
			let s = surface(root, paths)?;
			Some(s.str("character").and_then(character).map(|ch| items(ch, clutter)).unwrap_or_default())
		})
		.collect();
	// The last world with a value: a map without a class Clutter has its own grid too.
	let grid = root.class("CfgWorlds").and_then(|w| w.classes().filter_map(|w| w.nums("clutterGrid")?.first().copied()).last());
	(layers, grid)
}

/// The clutter of each layer from the text of a map config. A layer without a surface has no clutter.
pub fn layer_clutter(config_text: &str, files: &[Vec<String>]) -> Result<LayerClutter, String> {
	let (layers, grid) = layer_surfaces(&cfg::parse(config_text)?, files, &[]);
	Ok(LayerClutter { layers: layers.into_iter().map(Option::unwrap_or_default).collect(), grid })
}

/// A config of a vanilla map: the map folder name (for example `map_altis`) and the config.
pub struct Vanilla {
	pub folder: String,
	pub root: Class,
}

/// The vanilla map folder of a game path or a file path (`a3\map_enoch\data\x.paa` gives `map_enoch`), in lower case.
pub fn vanilla_folder(path: &str) -> Option<String> {
	let parts: Vec<String> = path.split(['\\', '/']).map(str::to_ascii_lowercase).collect();
	let i = parts.iter().position(|p| p == "a3")?;
	parts.get(i + 1).filter(|f| f.starts_with("map_")).cloned()
}

/// The vanilla map configs (config.cpp or config.bin below a3\map_*). Configs that do not read are skipped.
pub fn load_vanilla(configs: &[std::path::PathBuf]) -> Vec<Vanilla> {
	configs
		.iter()
		.filter_map(|p| {
			let folder = vanilla_folder(&p.to_string_lossy())?;
			let root = cfg::parse_bytes(&std::fs::read(p).ok()?).ok()?;
			// Only configs with ground surfaces or clutter.
			(root.class("CfgSurfaces").is_some() || root.class("CfgSurfaceCharacters").is_some() || world_of(&root).is_some()).then_some(Vanilla { folder, root })
		})
		.collect()
}

/// The clutter of a layer with a vanilla ground texture, from the vanilla map configs. The configs of the maps that use the texture
/// folder are tried first: map_data is the folder of Altis and Stratis, map_data_exp the folder of Tanoa, and the other folders (for
/// example map_enoch or map_malden) have their own config. The surface character and the clutter classes are found in the config of the
/// surface first, then in all configs. None: no vanilla surface matches the layer.
pub fn vanilla_clutter(vanilla: &[Vanilla], paths: &[String]) -> Option<Vec<Item>> {
	let folder = paths.iter().find_map(|p| vanilla_folder(p))?;
	let prefer: Vec<&str> = match folder.as_str() {
		"map_data" => vec!["map_altis", "map_stratis", "map_data"],
		"map_data_exp" => vec!["map_tanoabuka", "map_data_exp"],
		f => vec![f],
	};
	let rank = |v: &Vanilla| prefer.iter().position(|f| *f == v.folder).unwrap_or(prefer.len());
	let mut order: Vec<&Vanilla> = vanilla.iter().collect();
	order.sort_by_key(|v| rank(v));
	let mut found = None;
	for v in &order {
		let Some(s) = surface(&v.root, paths) else { continue };
		let Some(name) = s.str("character") else {
			found.get_or_insert_with(Vec::new);
			continue;
		};
		let ch = std::iter::once(*v).chain(order.iter().copied()).find_map(|o| o.root.class("CfgSurfaceCharacters").and_then(|c| c.class(name)));
		let Some(ch) = ch else {
			found.get_or_insert_with(Vec::new);
			continue;
		};
		let it = items(ch, |n| {
			std::iter::once(*v).chain(order.iter().copied()).find_map(|o| {
				let w = o.root.class("CfgWorlds")?;
				world_of(&o.root).and_then(|k| k.class("Clutter")).and_then(|k| k.class(n)).or_else(|| w.classes().find_map(|k| k.class("Clutter").and_then(|k| k.class(n))))
			})
		});
		if !it.is_empty() {
			return Some(it);
		}
		found.get_or_insert_with(Vec::new);
	}
	found
}

#[cfg(test)]
mod tests {
	use super::*;
	// The parts of the bro_laguna config.cpp that the clutter needs.
	const TEXT: &str = r#"
class CfgWorlds {
	class CAWorld { class DefaultClutter; };
	class Stratis: CAWorld { class Clutter; };
	class Bro_Laguna: Stratis {
		clutterGrid = 1.1;
		class Clutter {
			class StrGrassDry: DefaultClutter { model="A3\plants_f\Clutter\c_StrGrassDry.p3d"; scaleMin=0.8; scaleMax=1.2; };
			class ftpolk_lilrocks { model = "A3\vegetation_f_exp\clutter\cliff\c_rock_stones.p3d"; scaleMin = 0.7; scaleMax = 1.0; };
		};
	};
};
class CfgSurfaces {
	class Default {};
	class bro_dirt_Surface: Default { files="gdt_strdirt*"; character="bro_dirt_Character"; };
	class bro_asphalt_Surface: Default { files="gdt_enweatheredtarmac*"; character="bro_asphalt_Character"; };
};
class CfgSurfaceCharacters {
	class bro_dirt_Character { probability[] = {0.1, 0.05}; names[] = {"StrGrassDry", "Missing"}; };
	class bro_asphalt_Character { probability[] = {0.025}; names[] = {"ftpolk_lilrocks"}; };
};
"#;
	#[test]
	fn clutter_of_each_layer() {
		let files: Vec<Vec<String>> = [["a3\\map_data\\gdt_strdirt_co.paa", "x.rvmat"], ["x\\y_co.paa", "x\\gdt_EnWeatheredTarmac.rvmat"], ["x\\other_co.paa", ""], ["", ""]]
			.iter()
			.map(|l| l.iter().map(|s| s.to_string()).collect())
			.collect();
		let c = layer_clutter(TEXT, &files).unwrap();
		assert_eq!(c.grid, Some(1.1));
		assert_eq!(c.layers[0], vec![Item { model: "A3\\plants_f\\Clutter\\c_StrGrassDry.p3d".into(), probability: 0.1, scale_min: 0.8, scale_max: 1.2 }]);
		assert_eq!((c.layers[1].len(), c.layers[1][0].probability), (1, 0.025));
		assert!(c.layers[2].is_empty() && c.layers[3].is_empty());
	}

	#[test]
	fn a_pattern_has_a_star_at_the_end_and_question_marks() {
		assert!(matches("gdt_?irt_*", "GDT_Dirt_co.paa") && matches("gdt_dirt_co", "gdt_dirt_co.paa") && matches("gdt_dirt_*", "gdt_dirt_co.paa"));
		assert!(!matches("gdt_dirt_*", "gdt_dirt2_co.paa") && !matches("", "gdt_dirt_co.paa") && !matches("gdt_dirt", "gdt_dirt_co.paa"));
	}

	#[test]
	fn a_world_without_a_class_clutter_gets_the_clutter_of_its_parent() {
		let v = Vanilla { folder: "map_data".into(), root: cfg::parse(r#"class CfgWorlds { class CAWorld { class Clutter { class GrassA { model="a.p3d"; }; }; }; }; class CfgSurfaceCharacters { class CharA { probability[]={0.2}; names[]={"GrassA"}; }; };"#).unwrap() };
		let map = |clutter: &str| cfg::parse(&format!(r#"class CfgWorlds {{ class CAWorld; class M: CAWorld {{ {clutter} }}; }}; class CfgSurfaces {{ class S {{ files="m_dirt_*"; character="CharA"; }}; }};"#)).unwrap();
		let files = [vec!["m\\m_dirt_co.paa".to_string()]];
		let n = |clutter: &str| layer_surfaces(&map(clutter), &files, std::slice::from_ref(&v)).0[0].as_ref().unwrap().len();
		assert_eq!((n(""), n(r#"class Clutter { class GrassB { model="b.p3d"; }; };"#)), (1, 0));
		// The grid of a world without a class Clutter.
		assert_eq!(layer_surfaces(&map("clutterGrid=1.3;"), &files, &[]).1, Some(1.3));
	}

	#[test]
	fn a_map_data_texture_has_the_surface_of_map_data() {
		// The surface of Tanoa matches the texture too, and it can be first in the list.
		let v = |f: &str, name: &str, files: &str| Vanilla {
			folder: f.into(),
			root: cfg::parse(&format!(r#"class CfgWorlds {{ class W {{ class Clutter {{ class {name} {{ model="{name}.p3d"; }}; }}; }}; }}; class CfgSurfaces {{ class S {{ files="{files}"; character="{name}Char"; }}; }}; class CfgSurfaceCharacters {{ class {name}Char {{ probability[]={{0.2}}; names[]={{"{name}"}}; }}; }};"#)).unwrap(),
		};
		let vanilla = [v("map_tanoabuka", "Fern", "gdt_forest_*"), v("map_data", "Pine", "gdt_forest_pine_*")];
		let one = |p: &str| vanilla_clutter(&vanilla, &[p.to_string()]).unwrap()[0].model.clone();
		assert_eq!((one("a3\\map_data\\gdt_forest_pine_co.paa"), one("a3\\map_data_exp\\gdt_forest_co.paa")), ("Pine.p3d".into(), "Fern.p3d".into()));
	}

	#[test]
	fn vanilla_clutter_by_texture_folder() {
		let altis = r#"
class CfgWorlds { class CAWorld; class Altis: CAWorld { class Clutter { class GrassA { model="a3\plants_f\a.p3d"; scaleMin=0.5; scaleMax=1; }; }; }; };
class CfgSurfaces { class Default; class GdtDirt: Default { files="gdt_dirt_*"; character="DirtChar"; }; };
class CfgSurfaceCharacters { class DirtChar { probability[]={0.2}; names[]={"GrassA"}; }; };
"#;
		let enoch = r#"
class CfgWorlds { class CAWorld; class Enoch: CAWorld { class Clutter { class GrassE { model="a3\plants_f\e.p3d"; }; }; }; };
class CfgSurfaces { class Default; class EnDirt: Default { files="gdt_dirt_*"; character="EnDirtChar"; }; class EnSoil: Default { files="gdt_ensoil_*"; character="EnSoilChar"; }; };
class CfgSurfaceCharacters { class EnDirtChar { probability[]={0.1}; names[]={"GrassE"}; }; class EnSoilChar { probability[]={0.3}; names[]={"GrassA"}; }; };
"#;
		let v = |f: &str, t: &str| Vanilla { folder: f.into(), root: cfg::parse(t).unwrap() };
		let vanilla = [v("map_enoch", enoch), v("map_altis", altis)];
		let one = |p: &str| vanilla_clutter(&vanilla, &[p.to_string(), String::new()]);
		assert_eq!(one("a3\\map_data\\gdt_dirt_co.paa").unwrap()[0].model, "a3\\plants_f\\a.p3d");
		assert_eq!(one("A3\\Map_Enoch\\data\\gdt_dirt_co.paa").unwrap()[0].model, "a3\\plants_f\\e.p3d");
		// The clutter class is in an other config.
		assert_eq!(one("a3\\map_enoch\\data\\gdt_ensoil_co.paa").unwrap()[0].probability, 0.3);
		assert!(one("a3\\map_data\\gdt_other_co.paa").is_none());
		assert!(one("bro\\data\\gdt_dirt_co.paa").is_none());
	}
}
