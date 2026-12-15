//! Terrain edits of the Deformer mod (Greenfist, Steam Workshop 2822758266) in a mission.sqm (text or binarized).
//! The mod keeps its edits in the mission attribute `GF_deformString` (CustomAttributes, category `GF_deformMission`).
//! The mod has no documentation of the format. This is the format of a sample mission (Nov 2026, Deformer of Oct 2022):
//! `x`, then an array of grid columns: `[[i, [j, h, h, ...], [j, h, ...]], ...]`.
//! i is the grid column (x = i * cell). Each run starts at grid row j (y = j * cell, from the south edge) and goes north, one height
//! for each grid point. h is the height above sea level, as the game gives it. Only the points with a change are in the data.
//! The heights do not include the elevationOffset of the map: the object text of the same map (game export) has the same heights,
//! and both match the heightmap (shark_1, elevationOffset 938).
//! The column and the row are not swapped: the edits of the sample are under the objects of the same mission (4 m cells).
use crate::cfg::{self, Class};
use crate::height::Heights;
use crate::tilestore::Rect;

/// One height of the Deformer data. `row` counts from the south edge.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Point {
	pub col: u32,
	pub row: u32,
	pub h: f32,
}

/// Read the Deformer points of a mission.sqm (text or binarized).
pub fn read_mission(b: &[u8]) -> Result<Vec<Point>, String> {
	let root = cfg::parse_bytes(b)?;
	let s = find_string(&root).ok_or("the mission has no Deformer data (attribute GF_deformString)")?;
	parse(s)
}

/// True when the mission has Deformer data (the attribute GF_deformString is not empty).
pub fn has_data(root: &Class) -> bool {
	find_string(root).is_some_and(|s| !s.trim().is_empty())
}

/// The value of the attribute with `property = "GF_deformString"`, in any class of the mission.
fn find_string(c: &Class) -> Option<&str> {
	if c.str("property").is_some_and(|p| p.eq_ignore_ascii_case("GF_deformString")) {
		return c.class("Value").and_then(|v| v.class("data")).and_then(|d| d.str("value"));
	}
	c.classes().find_map(find_string)
}

enum V {
	N(f64),
	A(Vec<V>),
}

struct P<'a> {
	s: &'a [u8],
	i: usize,
}

impl P<'_> {
	fn skip(&mut self) {
		while self.i < self.s.len() && self.s[self.i].is_ascii_whitespace() {
			self.i += 1;
		}
	}
	fn value(&mut self) -> Result<V, String> {
		self.skip();
		if self.s.get(self.i) == Some(&b'[') {
			self.i += 1;
			let mut out = Vec::new();
			self.skip();
			if self.s.get(self.i) == Some(&b']') {
				self.i += 1;
				return Ok(V::A(out));
			}
			loop {
				out.push(self.value()?);
				self.skip();
				match self.s.get(self.i) {
					Some(b',') => self.i += 1,
					Some(b']') => {
						self.i += 1;
						return Ok(V::A(out));
					}
					_ => return Err(format!("Deformer data: ',' or ']' expected at character {}", self.i)),
				}
			}
		}
		let start = self.i;
		while self.i < self.s.len() && matches!(self.s[self.i], b'0'..=b'9' | b'-' | b'+' | b'.' | b'e' | b'E') {
			self.i += 1;
		}
		std::str::from_utf8(&self.s[start..self.i])
			.ok()
			.and_then(|t| t.parse::<f64>().ok())
			.map(V::N)
			.ok_or_else(|| format!("Deformer data: number expected at character {start}"))
	}
}

/// Read the text of GF_deformString.
pub fn parse(s: &str) -> Result<Vec<Point>, String> {
	let t = s.trim();
	// The mod writes "x" first (the compressed format of Oct 2022). Assumed: data without it has the same array.
	let t = t.strip_prefix('x').unwrap_or(t);
	if t.is_empty() {
		return Ok(Vec::new());
	}
	let mut p = P { s: t.as_bytes(), i: 0 };
	let top = p.value()?;
	p.skip();
	if p.i != p.s.len() {
		return Err(format!("Deformer data: unknown text at character {}", p.i));
	}
	let bad = || "Deformer data: unknown format (the mod can have a new format)".to_string();
	let V::A(cols) = top else { return Err(bad()) };
	let idx = |v: &V| match v {
		V::N(n) if *n >= 0.0 && n.fract() == 0.0 => Some(*n as u32),
		_ => None,
	};
	let mut out = Vec::new();
	for c in &cols {
		let V::A(items) = c else { return Err(bad()) };
		let col = items.first().and_then(idx).ok_or_else(bad)?;
		for run in &items[1..] {
			let V::A(vals) = run else { return Err(bad()) };
			let row = vals.first().and_then(idx).ok_or_else(bad)?;
			for (k, v) in vals[1..].iter().enumerate() {
				let V::N(h) = v else { return Err(bad()) };
				out.push(Point { col, row: row + k as u32, h: *h as f32 });
			}
		}
	}
	Ok(out)
}

/// The result of `apply`. The changes are in meters (new height minus old height) of the points on the map.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
pub struct Applied {
	pub rect: Option<Rect>,
	pub points: usize,
	/// Points outside the heightmap (the mission is for a different grid).
	pub outside: usize,
	pub min: f64,
	pub max: f64,
	pub mean: f64,
}

/// Set the heights of the points, as one undo step.
pub fn apply(h: &mut Heights, pts: &[Point]) -> Applied {
	let mut cells = Vec::with_capacity(pts.len());
	let (mut min, mut max, mut sum) = (f64::INFINITY, f64::NEG_INFINITY, 0.0);
	for p in pts {
		let (c, r) = (p.col as usize, p.row as usize);
		if c >= h.ncols || r >= h.nrows {
			continue;
		}
		let r = h.nrows - 1 - r;
		let v = p.h;
		let d = (v - h.get(c, r)) as f64;
		min = min.min(d);
		max = max.max(d);
		sum += d;
		cells.push((c, r, v));
	}
	let n = cells.len();
	let rect = h.set_cells(cells);
	Applied {
		rect,
		points: n,
		outside: pts.len() - n,
		min: if n > 0 { min } else { 0.0 },
		max: if n > 0 { max } else { 0.0 },
		mean: if n > 0 { sum / n as f64 } else { 0.0 },
	}
}

#[cfg(test)]
mod tests {
	use super::*;
	use crate::asc::Asc;
	const SQM: &str = r#"version=54;
class CustomAttributes
{
	class Category0
	{
		name="GF_deformMission";
		class Attribute0
		{
			property="GF_deformObjects";
			expression="false";
			class Value { class data { singleType="STRING"; value=""; }; };
		};
		class Attribute1
		{
			property="GF_deformString";
			expression="false";
			class Value { class data { singleType="STRING"; value="x[[1,[0,5.5,6]],[3,[2,7.25],[0,1]]]"; }; };
		};
		nAttributes=2;
	};
};
"#;
	#[test]
	fn reads_the_runs_of_each_column() {
		let p = read_mission(SQM.as_bytes()).unwrap();
		let q = |col, row, h| Point { col, row, h };
		assert_eq!(p, vec![q(1, 0, 5.5), q(1, 1, 6.0), q(3, 2, 7.25), q(3, 0, 1.0)]);
		assert_eq!(parse("x[]").unwrap(), vec![]);
		assert!(parse("x[[1,[0,5],").is_err());
		assert!(read_mission(b"version=54;").is_err());
	}
	#[test]
	fn sets_the_points_as_one_undo_step() {
		// 4 x 4 grid of 2 m cells at 10 m. Row 0 of the data is the south row (row 3 of the heightmap).
		let mut h = Heights::from_asc(&Asc::from_south_rows(4, 4, &[10.0; 16], 0.0, 0.0, 2.0));
		let p = read_mission(SQM.as_bytes()).unwrap();
		let pts: Vec<Point> = p.into_iter().chain([Point { col: 9, row: 0, h: 1.0 }]).collect();
		let a = apply(&mut h, &pts);
		assert_eq!((a.points, a.outside), (4, 1));
		assert_eq!((h.get(1, 3), h.get(1, 2), h.get(3, 1), h.get(3, 3)), (5.5, 6.0, 7.25, 1.0));
		assert!((h.at(2.0, 2.0) - 6.0).abs() < 1e-6);
		assert_eq!((a.min, a.max), (-9.0, -2.75));
		assert_eq!(a.rect, Some([1, 1, 4, 4]));
		h.undo();
		assert_eq!(h.values(), vec![10.0; 16]);
	}
}
