// The rules of the mask paint (Paint tab): where the terrain takes the paint. The core tests them for each pixel (limits.rs).
import type { LimitLine, LimitRules } from "./data";
import { curve, roadId, type Shape } from "./shapes";

// From, to. Null: no limit.
export type Range = (number | null)[];
export interface PaintRules {
	// The paint tools use the rules too (not only the button for the whole mask).
	tools: boolean;
	height: Range;
	slope: Range;
	relief: Range;
	reliefRadius: number;
	catchment: Range;
	sea: Range;
	lines: Range;
	// The shape layer of the distance to lines. "": the roads.
	lineLayer: string;
	ragged: number;
}
export const NO_RULES: PaintRules = { tools: false, height: [null, null], slope: [null, null], relief: [null, null], reliefRadius: 50, catchment: [null, null], sea: [null, null], lines: [null, null], lineLayer: "", ragged: 0 };

type RangeKey = "height" | "slope" | "relief" | "catchment" | "sea" | "lines";
export const RULES: { key: RangeKey; label: string; step: number; min?: number; help: string }[] = [
	{ key: "height", label: "Height m", step: 1, help: "The height of the terrain above sea level." },
	{ key: "slope", label: "Slope °", step: 1, min: 0, help: "The slope of the terrain in degrees. For example, rock from 35." },
	{ key: "relief", label: "Hollow or ridge m", step: 0.5, help: "The height above the mean of the ground around the point. Below 0: a hollow or a valley. Above 0: a ridge or a top. For example, mud to -1." },
	{ key: "catchment", label: "Catchment ha", step: 0.5, min: 0, help: "The ground whose water runs over the point, in hectares. A dry crest has almost 0, a wet valley floor has 1 or more, and a stream has 10 or more." },
	{ key: "sea", label: "Distance to sea m", step: 5, min: 0, help: "The distance to the ground below 0 m. The sea itself has the distance 0. For example, a beach to 20." },
	{ key: "lines", label: "Distance to lines m", step: 1, min: 0, help: "The distance to the lines of the layer below: from the road edge for a road, else from the line. For example, a road verge to 3." },
];

const isRange = (r: Range) => r[0] !== null || r[1] !== null;
export const rulesActive = (r: PaintRules) => RULES.some((x) => isRange(r[x.key]));

// The rules with a "from" that is larger than the "to": no point can agree with them.
export const badRules = (r: PaintRules) => RULES.filter(({ key }) => r[key][0] !== null && r[key][1] !== null && r[key][0]! > r[key][1]!).map((x) => x.label);

// The rules for the core.
export const coreRules = ({ height, slope, relief, reliefRadius, catchment, sea, lines, ragged }: PaintRules): LimitRules => ({ height, slope, relief, reliefRadius, catchment, sea, lines, ragged });

// The shapes of the distance rule: the lines and polygons of a layer, or all road lines (a line with an ID in a layer that shows).
export function ruleShapes(r: PaintRules, shapes: Shape[], roads: Shape[]): Shape[] {
	if (!isRange(r.lines)) return [];
	return r.lineLayer ? shapes.filter((s) => !s.deleted && s.group === r.lineLayer && s.kind !== "point" && s.points.length > 1) : roads.filter((s) => s.points.length > 1);
}

// The lines for the core: the curve of each shape, and the half of the road width.
export const limitLines = (shapes: Shape[], types: Map<number, { width: number }>): LimitLine[] =>
	shapes.map((s) => {
		const id = roadId(s);
		const points = curve(s, 4).map((p) => [p[0], p[1]]);
		if (s.kind === "polygon") points.push(points[0]);
		return { points, half: id === undefined ? 0 : (types.get(id)?.width ?? 6) / 2 };
	});

// A number that changes when a shape of the list changes. The lines go to the core only then: a large map has many road points.
export function shapesKey(shapes: Shape[], types: Map<number, { width: number }>): string {
	let h = 0;
	let n = 0;
	for (const s of shapes) {
		h = (h * 31 + s.id + (s.smooth ? 7 : 0) + (s.closed ? 13 : 0) + (types.get(roadId(s) ?? -1)?.width ?? 0) * 100) | 0;
		for (const p of s.points) (h = (h * 31 + Math.round(p[0] * 100)) | 0), (h = (h * 31 + Math.round(p[1] * 100)) | 0), n++;
	}
	return `${shapes.length} ${n} ${h}`;
}
