// TB object text: one object on each line, `"name";x;y;yaw;pitch;roll;scale;z`, CRLF after each line (also the last).
// Some TB exports put a `;` at the end of each line and no CRLF after the last line. The reader accepts both forms.
// Verified with Trees2_3_2.txt (1342 lines). The number of decimals in the sample is not constant, so an imported line
// is kept and written again while its object is not changed.
import type { TextValues } from "./transform";

export interface TextObject extends TextValues {
	name: string;
	// The line as it was in the file, without the line end.
	raw: string;
}

// Read object text. Lines that are not correct are reported with their line number.
export function parseObjectText(text: string): { objects: TextObject[]; errors: string[] } {
	const objects: TextObject[] = [];
	const errors: string[] = [];
	text.split(/\r?\n/).forEach((line, n) => {
		if (!line.trim()) return;
		const f = line.split(";");
		if (f.length === 9 && !f[8].trim()) f.pop();
		const m = /^\s*"([^"]*)"\s*$/.exec(f[0] ?? "");
		const v = f.slice(1).map(Number);
		if (!m || f.length !== 8 || v.some((x) => !Number.isFinite(x))) {
			errors.push(`line ${n + 1}: ${line.slice(0, 80)}`);
			return;
		}
		objects.push({ name: m[1], x: v[0], y: v[1], yaw: v[2], pitch: v[3], roll: v[4], scale: v[5], z: v[6], raw: line });
	});
	return { objects, errors };
}

// TB corner (false easting and northing) of a map without a corner of its own, for example a map from a WRP.
export const TB_CORNER: [number, number] = [200000, 0];

// The corner of the text coordinates: the corner of the heightmap, or TB_CORNER. A WRP has no corner (0, 0), but an object text
// from TB or from the game export has TB coordinates. The corner that puts more objects on the map is the result (the heightmap
// corner when it is a tie).
export function textCorner(objects: { x: number; y: number }[], map: { ncols: number; nrows: number; cell: number; xll: number; yll: number }): [number, number] {
	const [w, h] = [map.ncols * map.cell, map.nrows * map.cell];
	const on = ([cx, cy]: number[]) => objects.filter((o) => o.x - cx >= 0 && o.x - cx <= w && o.y - cy >= 0 && o.y - cy <= h).length;
	const own: [number, number] = [map.xll, map.yll];
	return on(TB_CORNER) > on(own) ? TB_CORNER : own;
}

// Find if the z values of an object text are above the terrain (relative) or above sea level (absolute). `ground` has the terrain
// height below each object (null off the map). The z of an absolute text follows the terrain, thus its distance to the terrain is
// small. The z of a relative text is small. The result is null when the text does not show it clearly (for example on flat terrain
// near sea level): the median of the smaller distance must be less than half of the other median, and 0.5 m or more below it.
export function textZMode(z: number[], ground: (number | null)[]): "relative" | "absolute" | null {
	const on = z.flatMap((v, i) => (ground[i] === null ? [] : [[Math.abs(v), Math.abs(v - ground[i]!)]]));
	if (on.length < 3) return null;
	const median = (k: number) => on.map((p) => p[k]).sort((a, b) => a - b)[on.length >> 1];
	const [rel, abs] = [median(0), median(1)];
	if (Math.abs(rel - abs) < 0.5 || Math.min(rel, abs) * 2 > Math.max(rel, abs)) return null;
	return abs < rel ? "absolute" : "relative";
}

// A number with at most `d` decimals, without zeros at the end.
function num(v: number, d: number): string {
	const s = v.toFixed(d).replace(/\.?0+$/, "");
	return s === "-0" ? "0" : s;
}

// One line for a new or changed object: x and y with 3 decimals, angles with 2, scale with 3, z with 3.
export function formatLine(name: string, v: TextValues): string {
	return `"${name}";${v.x.toFixed(3)};${v.y.toFixed(3)};${num(v.yaw, 2)};${num(v.pitch, 2)};${num(v.roll, 2)};${num(v.scale, 3)};${num(v.z, 3)}`;
}

export function joinLines(lines: string[]): string {
	return lines.map((l) => l + "\r\n").join("");
}

// A file name from a layer name (no characters that Windows does not allow).
export const fileName = (name: string) => name.replace(/[\\/:*?"<>|]+/g, "_").trim() || "layer";

// One file name for each layer, different from the others (a second "trees" becomes "trees_2").
export function layerFiles(names: string[]): string[] {
	const used = new Set<string>();
	return names.map((n) => {
		const base = fileName(n);
		let f = base;
		for (let k = 2; used.has(f.toLowerCase()); k++) f = `${base}_${k}`;
		used.add(f.toLowerCase());
		return `${f}.txt`;
	});
}
