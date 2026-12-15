//! Objects and Hide Terrain Objects modules of an Eden mission (mission.sqm, text or binarized), for the import of a mission into the
//! object layers. Verified with a mission of 2654 objects in 27 layers, 7 modules, version 54:
//! - `PositionInfo >> position[]` is x, up, y of the model center (as getPosWorld, the frame of the WRP and the object store):
//!   a wire fence is 1.8 m above the module (on the ground) next to it.
//! - `angles[]` is the Eden rotation X, Z, Y in radians. The Eden export to TB of BI (fn_3DENExportTerrainBuilder.sqf) writes
//!   yaw = Z, pitch = -X, roll = -Y. The values here are these TB angles in degrees.
//! - Eden does not write an attribute that has its default value. The defaults are from the config of the module (A3\Modules_F).
use crate::cfg::{self, Class};

/// Class name of the Hide Terrain Objects module.
pub const HIDE_MODULE: &str = "ModuleHideTerrainObjects_F";

#[derive(Debug, Clone, PartialEq, serde::Serialize)]
pub struct Object {
	/// Class name (`type`).
	pub cls: String,
	/// Path of the Eden layer, for example "Base/Fences". Empty when the object is not in a layer.
	pub layer: String,
	/// x, up, y (Arma order) of the model center, meters.
	pub pos: [f64; 3],
	/// TB angles, degrees (-180 to 180).
	pub yaw: f64,
	pub pitch: f64,
	pub roll: f64,
	/// Scale of 3den Enhanced (attribute `ENH_objectScaling`), else 1.
	pub scale: f64,
}

/// One Hide Terrain Objects module.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
pub struct Hide {
	pub x: f64,
	pub y: f64,
	/// Half sizes of the area (meters) along its side axis and its front axis.
	pub a: f64,
	pub b: f64,
	/// Direction of the area, degrees clockwise from north.
	pub yaw: f64,
	/// A rectangle, else an ellipse.
	pub rect: bool,
	/// Categories to hide (attribute `#filter`): 1 buildings, 2 walls, 4 vegetation, 8 other (A3\Modules_F\Environment\HideTerrainObjects\init.sqf).
	pub filter: u32,
}

#[derive(Debug, Clone, PartialEq, serde::Serialize)]
pub struct Mission {
	pub objects: Vec<Object>,
	pub hides: Vec<Hide>,
	/// The mission has Deformer data (see deformer.rs).
	pub deformer: bool,
}

/// Read the objects and the Hide Terrain Objects modules of a mission.sqm. Units (in groups), markers, triggers, and other modules are not read.
pub fn read(b: &[u8]) -> Result<Mission, String> {
	let root = cfg::parse_bytes(b)?;
	let ents = root.class("Mission").and_then(|m| m.class("Entities")).ok_or("no class Mission >> Entities (this is not an Eden mission.sqm)")?;
	let mut m = Mission {
		objects: Vec::new(),
		hides: Vec::new(),
		deformer: crate::deformer::has_data(&root),
	};
	walk(ents, "", &mut m);
	Ok(m)
}

fn walk(ents: &Class, layer: &str, m: &mut Mission) {
	for e in ents.classes() {
		let kind = e.str("dataType").unwrap_or("");
		if kind.eq_ignore_ascii_case("Layer") {
			let name = e.str("name").unwrap_or("Layer");
			let path = if layer.is_empty() { name.to_string() } else { format!("{layer}/{name}") };
			if let Some(sub) = e.class("Entities") {
				walk(sub, &path, m);
			}
			continue;
		}
		let Some(cls) = e.str("type") else { continue };
		let p = e.class("PositionInfo");
		let pos = p.and_then(|p| p.nums("position")).unwrap_or_default();
		if pos.len() < 3 || pos.iter().any(|v| !v.is_finite()) {
			continue;
		}
		let ang = p.and_then(|p| p.nums("angles")).filter(|a| a.len() >= 3).unwrap_or(vec![0.0; 3]);
		let deg = |r: f64| (r.to_degrees() + 180.0).rem_euclid(360.0) - 180.0;
		if kind.eq_ignore_ascii_case("Object") {
			let scale = attr(e, "ENH_objectScaling").filter(|s| *s > 0.0).unwrap_or(1.0);
			m.objects.push(Object {
				cls: cls.to_string(),
				layer: layer.to_string(),
				pos: [pos[0], pos[1], pos[2]],
				yaw: deg(ang[1]),
				pitch: deg(-ang[0]),
				roll: deg(-ang[2]),
				scale,
			});
		} else if kind.eq_ignore_ascii_case("Logic") && cls.eq_ignore_ascii_case(HIDE_MODULE) {
			// The default area of the module config: size3[] = {5,5,-1}, isRectangle = 0. The default filter is 15.
			let size = e.nums("areaSize").filter(|s| s.len() >= 3).unwrap_or(vec![5.0, 0.0, 5.0]);
			let rect = e.nums("areaIsRectangle").is_some_and(|r| r.first() == Some(&1.0));
			let filter = attr(e, "#filter").map_or(15, |f| f as u32);
			m.hides.push(Hide {
				x: pos[0],
				y: pos[2],
				a: size[0],
				b: size[2],
				yaw: deg(ang[1]),
				rect,
				filter,
			});
		}
	}
}

/// The number value of an Eden attribute (`CustomAttributes >> Attribute* (property) >> Value >> data >> value`).
fn attr(e: &Class, property: &str) -> Option<f64> {
	let a = e.class("CustomAttributes")?.classes().find(|a| a.str("property").is_some_and(|p| p.eq_ignore_ascii_case(property)))?;
	a.class("Value")?.class("data")?.nums("value")?.first().copied().filter(|v| v.is_finite())
}

#[cfg(test)]
mod tests {
	use super::*;
	const SQM: &str = r##"version=54;
class Mission
{
	class Entities
	{
		items=4;
		class Item0
		{
			dataType="Object";
			class PositionInfo { position[]={100.5,12,200.25}; angles[]={0,1.5707964,0}; };
			type="Land_Mil_WiredFence_F";
		};
		class Item1
		{
			dataType="Layer";
			name="Base";
			class Entities
			{
				class Item0
				{
					dataType="Layer";
					name="Env";
					class Entities
					{
						class Item0
						{
							dataType="Logic";
							class PositionInfo { position[]={10,43.07,20}; angles[]={0,4.712389,0}; };
							areaSize[]={8,0,4};
							areaIsRectangle=1;
							type="ModuleHideTerrainObjects_F";
							class CustomAttributes
							{
								class Attribute0 { property="#filter"; class Value { class data { singleType="SCALAR"; value=2; }; }; };
							};
						};
						class Item1
						{
							dataType="Logic";
							class PositionInfo { position[]={30,1,40}; };
							type="ModuleHideTerrainObjects_F";
						};
					};
				};
				class Item1
				{
					dataType="Object";
					class PositionInfo { position[]={1,2,3}; angles[]={4.712389,3.1416,5.9168}; };
					type="575_COF_deco1";
					class CustomAttributes
					{
						class Attribute0 { property="ENH_objectScaling"; class Value { class data { singleType="SCALAR"; value=1.7; }; }; };
					};
				};
			};
		};
		class Item2 { dataType="Group"; side="West"; class Entities { class Item0 { dataType="Object"; class PositionInfo { position[]={0,0,0}; }; type="B_Soldier_F"; }; }; };
		class Item3 { dataType="Marker"; position[]={0,0,0}; type="mil_dot"; };
	};
};
"##;
	#[test]
	fn reads_objects_layers_and_hide_modules() {
		let m = read(SQM.as_bytes()).unwrap();
		assert!(!m.deformer);
		assert_eq!(m.objects.len(), 2, "no units of groups");
		let o = &m.objects[0];
		assert_eq!((o.cls.as_str(), o.layer.as_str(), o.pos, o.scale), ("Land_Mil_WiredFence_F", "", [100.5, 12.0, 200.25], 1.0));
		assert!((o.yaw - 90.0).abs() < 1e-4 && o.pitch == 0.0 && o.roll == 0.0);
		let o = &m.objects[1];
		assert_eq!((o.layer.as_str(), o.scale), ("Base", 1.7));
		// X 270 degrees is pitch 90 (-270), Y 339 degrees is roll 21.
		assert!((o.pitch - 90.0).abs() < 1e-3 && (o.yaw + 180.0).abs() < 1e-2 && (o.roll - 20.99).abs() < 0.01, "{o:?}");
		assert_eq!(m.hides.len(), 2);
		let h = &m.hides[0];
		assert_eq!((h.x, h.y, h.a, h.b, h.rect, h.filter), (10.0, 20.0, 8.0, 4.0, true, 2));
		assert!((h.yaw + 90.0).abs() < 1e-4);
		let h = &m.hides[1];
		assert_eq!((h.a, h.b, h.rect, h.filter, h.yaw), (5.0, 5.0, false, 15, 0.0));
		assert!(read(b"version=54;").is_err());
	}
}
