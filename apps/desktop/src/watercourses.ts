// Water courses (Shapes tab): lines along which the water runs on the terrain (flow.rs), in a shape layer of their own. They are usual
// lines: paint along them, change the terrain with them, or use them in the paint rules.
import type { WaterCourse } from "./data";
import { prop, type Shape } from "./shapes";

export const WATER_LAYER = "Water courses";
// The property with the ground that drains to the end of the course (hectares). A line with it comes from this tool.
export const WATER_PROP = "HA";
export const DEFAULT_WATER = { hectares: 20, length: 300 };

// Put the courses into the list, in place of the lines of the last run. Returns the ids of the new lines.
export function putCourses(list: Shape[], courses: WaterCourse[]): number[] {
	for (const s of list) if (s.group === WATER_LAYER && prop(s, WATER_PROP) !== undefined) s.deleted = true;
	let id = list.reduce((m, s) => Math.max(m, s.id), 0);
	return courses.map((c, i) => {
		list.push({ id: ++id, kind: "line", name: `Water course ${i + 1}`, group: WATER_LAYER, points: c.points, props: [[WATER_PROP, c.hectares.toFixed(1)]], smooth: true, closed: false });
		return id;
	});
}
