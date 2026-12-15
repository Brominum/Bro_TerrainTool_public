//! Reader for layers.cfg: the layer list and the palette colors of the source mask.
use crate::cfg;

#[derive(Debug, Clone)]
pub struct Layer {
	pub name: String,
	pub material: String,
}

#[derive(Debug, Clone)]
pub struct LayersCfg {
	/// The layers in the order of `class Layers`. The index is the layer number (L00, L01, ...).
	pub layers: Vec<Layer>,
	/// Palette color and layer number for each color in `class Legend`, `class Colors`.
	pub palette: Vec<([u8; 3], u8)>,
	pub warnings: Vec<String>,
}

pub fn parse(text: &str) -> Result<LayersCfg, String> {
	let root = cfg::parse(text)?;
	let layers: Vec<Layer> = root
		.class("Layers")
		.ok_or("layers.cfg: class Layers is missing")?
		.classes()
		.map(|c| Layer {
			name: c.name.clone(),
			material: c.str("material").unwrap_or("").to_string(),
		})
		.collect();
	if layers.len() > 255 {
		return Err("layers.cfg: more than 255 layers".into());
	}
	let colors = root.class("Legend").and_then(|l| l.class("Colors")).ok_or("layers.cfg: class Legend, class Colors is missing")?;
	let mut palette = Vec::new();
	let mut warnings = Vec::new();
	for (name, e) in &colors.entries {
		let cfg::Entry::Value(cfg::Value::Array(list)) = e else { continue };
		let Some(idx) = layers.iter().position(|l| l.name.eq_ignore_ascii_case(name)) else {
			warnings.push(format!("color entry '{name}' has no layer in class Layers"));
			continue;
		};
		for c in list {
			match c {
				cfg::Value::Array(v) if v.len() >= 3 => {
					let n: Vec<u8> = v.iter().take(3).map(|x| if let cfg::Value::Num(n) = x { *n as u8 } else { 0 }).collect();
					palette.push(([n[0], n[1], n[2]], idx as u8));
				}
				_ => warnings.push(format!("color entry '{name}' has a bad color value")),
			}
		}
	}
	for (i, l) in layers.iter().enumerate() {
		if !palette.iter().any(|p| p.1 as usize == i) {
			warnings.push(format!("layer '{}' has no color in class Legend", l.name));
		}
	}
	if palette.is_empty() {
		return Err("layers.cfg: no usable palette colors".into());
	}
	Ok(LayersCfg { layers, palette, warnings })
}

/// One layer of a new layers.cfg: the class name, the material (RVMAT game path), and the legend colors.
#[derive(Debug, Clone, serde::Deserialize)]
pub struct NewLayer {
	pub name: String,
	pub material: String,
	pub colors: Vec<[u8; 3]>,
}

/// Make the text of a new layers.cfg in the format of the user's maps: `material` only, and the legend picture `maplegend.png`.
pub fn write(layers: &[NewLayer]) -> Result<String, String> {
	if layers.is_empty() || layers.len() > 255 {
		return Err(format!("a layers.cfg must have 1 to 255 layers, not {}", layers.len()));
	}
	let mut names = std::collections::HashSet::new();
	let mut colors = std::collections::HashSet::new();
	for l in layers {
		let ok = l.name.chars().next().is_some_and(|c| c.is_ascii_alphabetic() || c == '_') && l.name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_');
		if !ok {
			return Err(format!("layer name '{}': use only letters, digits, and _, and do not start with a digit", l.name));
		}
		if !names.insert(l.name.to_ascii_lowercase()) {
			return Err(format!("layer name '{}' is used two times", l.name));
		}
		if l.material.trim().is_empty() || l.material.contains(['"', '\n']) {
			return Err(format!("layer '{}': the material path is empty or not correct", l.name));
		}
		if l.colors.is_empty() || !l.colors.iter().all(|c| colors.insert(*c)) {
			return Err(format!("layer '{}': each layer must have colors, and each color must be in one layer only", l.name));
		}
	}
	let mut t = String::from("class Layers\n{\n");
	for l in layers {
		t += &format!("\tclass {}\n\t{{\n\t\tmaterial = \"{}\";\n\t}};\n", l.name, l.material.trim());
	}
	t += "};\nclass Legend\n{\n\tpicture = \"maplegend.png\";\n\tclass Colors\n\t{\n";
	for l in layers {
		let c: Vec<String> = l.colors.iter().map(|c| format!("{{{},{},{}}}", c[0], c[1], c[2])).collect();
		t += &format!("\t\t{}[] = {{{}}};\n", l.name, c.join(","));
	}
	t += "\t};\n};\n";
	Ok(t)
}

impl LayersCfg {
	/// Return the layer of the nearest palette color (squared RGB distance).
	pub fn nearest(&self, c: [u8; 3]) -> u8 {
		self.palette[self.nearest_entry(c)].1
	}
	/// Return the index in `palette` of the nearest color (squared RGB distance). The first entry wins when two are equal.
	pub fn nearest_entry(&self, c: [u8; 3]) -> usize {
		let d = |p: &[u8; 3]| (0..3).map(|i| (p[i] as i32 - c[i] as i32).pow(2)).sum::<i32>();
		(0..self.palette.len()).min_by_key(|&i| d(&self.palette[i].0)).unwrap()
	}
}

#[cfg(test)]
mod tests {
	#[test]
	fn reads_layers_and_warns_on_unknown_names() {
		let t = "class Layers {\n\tclass GdtGrass { texture = \"\"; material = \"a\\grass.rvmat\"; };\n\tclass GdtEnsoil { texture = \"\"; material = \"a\\soil.rvmat\"; };\n};\nclass Legend {\n\tpicture = \"x.png\";\n\tclass Colors {\n\t\tGdtGrass[] = {{55, 51, 38}};\n\t\tGdtSoil[] = {{1, 2, 3}};\n\t};\n};\n";
		let l = super::parse(t).unwrap();
		assert_eq!(l.layers.len(), 2);
		assert_eq!(l.layers[1].material, "a\\soil.rvmat");
		assert_eq!(l.palette, vec![([55, 51, 38], 0)]);
		assert_eq!(l.warnings.len(), 2);
		assert_eq!(l.nearest([50, 50, 40]), 0);
	}

	#[test]
	fn writes_a_layers_cfg_that_reads_back() {
		let l = |name: &str, colors: Vec<[u8; 3]>| super::NewLayer {
			name: name.into(),
			material: format!("bromine\\bro_x\\data\\{name}.rvmat"),
			colors,
		};
		let t = super::write(&[l("bro_grass", vec![[1, 2, 3]]), l("bro_dirt", vec![[4, 5, 6], [7, 8, 9]])]).unwrap();
		assert!(t.contains("\t\tbro_dirt[] = {{4,5,6},{7,8,9}};\n"));
		let c = super::parse(&t).unwrap();
		assert_eq!(c.layers[1].material, "bromine\\bro_x\\data\\bro_dirt.rvmat");
		assert_eq!(c.palette, vec![([1, 2, 3], 0), ([4, 5, 6], 1), ([7, 8, 9], 1)]);
		assert!(c.warnings.is_empty());
		assert!(super::write(&[l("1st", vec![[1, 2, 3]])]).is_err());
		assert!(super::write(&[l("a", vec![[1, 2, 3]]), l("A", vec![[4, 5, 6]])]).is_err());
		assert!(super::write(&[l("a", vec![[1, 2, 3]]), l("b", vec![[1, 2, 3]])]).is_err());
	}
}
