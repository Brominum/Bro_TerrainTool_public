// Arma 3 lighting of a world: the table CfgWorlds >> world >> Weather >> LightingNew (one class for each sun angle and overcast), the
// haze of the world (hazeBaseBeta0, hazeDensityDecay, hazeBaseHeight), and the sun position from the latitude and the date.
// The tool uses the clear weather only: the classes with the lowest overcast. Colors are linear RGB times 2^EV (the EV of the config).
import { child, classAt, classes, numsOf, type CfgDoc, type CfgNode, type CfgValue } from "./cfgtext";

export interface LightKey {
	// Sun angle in degrees above the horizon (below 0: the sun is under the horizon, the light is the moon).
	angle: number;
	diffuse: number[];
	// Sky light on a face that points up, to the side, and down.
	ambient: number[];
	mid: number[];
	ground: number[];
	// Color of the haze and the fog.
	fog: number[];
	// Color of the sky at the zenith (see skyColors).
	sky: number[];
	// Rayleigh scattering in 1/km for red, green, blue (as the air of the earth at sea level).
	rayleigh: number[];
	// apertureStandard: the aperture of the eye adaptation of the game (see exposure).
	apStd: number;
}

export interface WorldLight {
	keys: LightKey[];
	// Haze extinction in 1/m at the base height, its decay in 1/m above it, and the base height in meters.
	hazeBeta: number;
	hazeDecay: number;
	hazeBase: number;
	// Name of the world class that gave the table (for the tooltip).
	source: string;
	// Latitude of the world in degrees (negative is north, as the config), null when no class has one.
	latitude: number | null;
	// The haze values that the tool did not use, because they are not correct (as "world: name=value").
	bad: string[];
}

// CAWorld of a3\map_data (the same table as Altis and Stratis), overcast 0.25. Order: angle, diffuse, ambient, ambientMid,
// groundReflection, fogColor, rayleigh, apertureStandard, sky.
const CAWORLD: (number | number[])[][] = [
	[-24, [2.24, 3.04, 4.8], [0.346, 0.478, 0.746], [0.2547, 0.3519, 0.5492], [0.3107, 0.4292, 0.6699], [0.0916, 0.1394, 0.2238], [0.007, 0.01388, 0.035], 4, [0.231, 0.314, 0.467]],
	[-12, [0.1, 0.18, 0.3], [0.346, 0.478, 0.746], [0.3184, 0.4398, 0.6865], [0.3107, 0.4292, 0.6699], [0.0956, 0.1435, 0.235], [0.007, 0.01388, 0.035], 4, [0.424, 0.604, 1.02]],
	[-10, [0.1, 0.18, 0.3], [0.346, 0.478, 0.746], [0.3184, 0.4398, 0.6865], [0.3107, 0.4292, 0.6699], [0.0956, 0.1435, 0.235], [0.007, 0.01388, 0.035], 5, [0.424, 0.604, 1.02]],
	[-5, [1.28, 1.44, 2.24], [4.1955, 5.7961, 9.0458], [2.8616, 3.9534, 6.1699], [2.5578, 3.5337, 5.5149], [2.784, 4.2285, 7.0124], [0.007, 0.01388, 0.035], 6, [4.8503, 7.2269, 13.12]],
	[-2, [8, 6.72, 6.4], [23.4079, 32.8428, 50.1599], [13.1859, 18.5006, 28.2555], [11.1428, 15.6341, 23.8775], [14.8056, 22.7469, 38.4947], [0.007, 0.038, 0.0675], 8, [22.4525, 34.6342, 68.7907]],
	[0, [48, 24.32, 14.08], [55.6484, 69.0869, 104.0761], [29.5988, 36.5763, 54.3985], [22.6301, 30.6229, 44.9714], [30.1035, 45.9206, 79.0854], [0.007, 0.038, 0.0675], 9, [38.5549, 62.8468, 136.391]],
	[2, [320.9043, 141.8735, 74.3147], [103.365, 120.5925, 156.3986], [61.3065, 60.6347, 66.5134], [56.9244, 51.9983, 53.093], [48.8403, 75.0187, 128.5477], [0.007, 0.038, 0.0675], 10, [53.0337, 92.8934, 219.904]],
	[6, [1117.4538, 646.9469, 411.6935], [261.5278, 313.5229, 407.4246], [143.8794, 142.4825, 154.7053], [131.2414, 120.1895, 119.0843], [121.8953, 186.9672, 327.1925], [0.007, 0.027, 0.045], 16, [112.527, 204.1, 532.368]],
	[12, [5042.7675, 3277.7989, 2269.2454], [741.4104, 900.0111, 1169.4412], [432.6645, 426.381, 454.208], [380.9213, 348.7789, 337.8369], [334.6768, 517.018, 914.0139], [0.007, 0.018, 0.04], 25, [246.5, 494.911, 1379.63]],
	[24, [57052.4017, 42789.3013, 35372.4891], [6204.4487, 7602.2325, 9955.6441], [3616.3739, 3589.8317, 3775.6271], [2963.299, 2706.6353, 2599.3032], [2717.4437, 4547.189, 8840.75], [0.007, 0.01388, 0.035], 60, [1683.05, 3580.04, 10740.1]],
	[45, [150562.1908, 130989.106, 127977.8622], [14206.048, 17172.7729, 21965.1747], [14754.102, 14754.102, 15404.6766], [14157.0429, 12750.84, 12218.7632], [9830.4, 14417.92, 24248.32], [0.007, 0.01388, 0.035], 120, [285.262, 1711.57, 11410.5]],
	[90, [150562.1908, 130989.106, 127977.8622], [14206.048, 17172.7729, 21965.1747], [14754.102, 14754.102, 15404.6766], [14157.0429, 12750.84, 12218.7632], [9830.4, 14417.92, 24248.32], [0.007, 0.01388, 0.035], 120, [285.262, 1711.57, 11410.5]],
];

export const DEFAULT_LIGHT: WorldLight = {
	keys: CAWORLD.map((k) => ({ angle: k[0] as number, diffuse: k[1] as number[], ambient: k[2] as number[], mid: k[3] as number[], ground: k[4] as number[], fog: k[5] as number[], rayleigh: k[6] as number[], apStd: k[7] as number, sky: k[8] as number[] })),
	hazeBeta: 8e-5,
	hazeDecay: 3.6e-4,
	hazeBase: 0,
	source: "CAWorld",
	latitude: null,
	bad: [],
};

// A config color: {r, g, b} or {{r, g, b}, EV}. An EV as a text (old rainy tables) is not read.
function color(v: CfgValue | undefined): number[] | undefined {
	if (!Array.isArray(v)) return undefined;
	if (Array.isArray(v[0])) {
		const c = numsOf(v[0]);
		const ev = typeof v[1] === "number" ? v[1] : 0;
		return c && c.length >= 3 && c.every(Number.isFinite) ? c.slice(0, 3).map((x) => x * 2 ** ev) : undefined;
	}
	const c = numsOf(v);
	return c && c.length >= 3 && c.slice(0, 3).every(Number.isFinite) ? c.slice(0, 3) : undefined;
}
const value = (c: CfgNode, k: string) => child(c, k, "value")?.value;
const number = (c: CfgNode, k: string) => {
	const v = value(c, k);
	return typeof v === "number" ? v : undefined;
};

// The clear weather classes of a LightingNew class, sorted by the sun angle. Null when a class misses a value.
// Classes with a negative height are the light under the water. Some lighting configs (for example sb_lighting_replacement) give
// them the same overcast as the clear weather, so the tool removes them first.
export function readKeys(ln: CfgNode | undefined): LightKey[] | null {
	const all = classes(ln).filter((c) => !((number(c, "height") ?? 0) < 0)).map((c) => ({ c, overcast: number(c, "overcast") ?? 0 }));
	if (!all.length) return null;
	const low = Math.min(...all.map((x) => x.overcast));
	const keys: LightKey[] = [];
	for (const { c, overcast } of all) {
		if (overcast !== low) continue;
		const angle = number(c, "sunAngle");
		const [diffuse, ambient, mid, ground, fog, sky] = ["diffuse", "ambient", "ambientMid", "groundReflection", "fogColor", "sky"].map((k) => color(value(c, k)));
		const rayleigh = numsOf(value(c, "rayleigh"));
		if (angle === undefined || !diffuse || !ambient || !fog) return null;
		keys.push({ angle, diffuse, ambient, mid: mid ?? ambient, ground: ground ?? ambient, fog, sky: sky ?? fog, rayleigh: rayleigh?.length === 3 ? rayleigh : [0.007, 0.01388, 0.035], apStd: number(c, "apertureStandard") ?? number(c, "apertureMin") ?? 4 });
	}
	keys.sort((a, b) => a.angle - b.angle);
	return keys.length >= 2 ? keys : null;
}

// The lighting of the world class `name`: from the class or its parents in the given configs (the map config first, then the vanilla
// configs). The parts that no class has come from CAWorld.
export function worldLight(name: string | undefined, docs: CfgDoc[]): WorldLight {
	const out: WorldLight = { ...DEFAULT_LIGHT, bad: [] };
	let keys: LightKey[] | null = null;
	const haze: Partial<Record<"hazeBeta" | "hazeDecay" | "hazeBase" | "latitude", number>> = {};
	const seen = new Set<string>();
	let source = "";
	while (name && !seen.has(name.toLowerCase())) {
		seen.add(name.toLowerCase());
		let parent: string | undefined;
		for (const doc of docs) {
			const w = child(classAt(doc, ["CfgWorlds"]), name, "class");
			if (!w) continue;
			if (!keys) {
				keys = readKeys(child(child(w, "Weather", "class"), "LightingNew", "class"));
				if (keys) source = w.name;
			}
			for (const [k, cfg] of [["hazeBeta", "hazeBaseBeta0"], ["hazeDecay", "hazeDensityDecay"], ["hazeBase", "hazeBaseHeight"], ["latitude", "latitude"]] as const) {
				const v = number(w, cfg);
				if (haze[k] !== undefined || v === undefined) continue;
				// A haze extinction of 0 or less, or a negative decay, makes the haze grow with the distance (a black 3D view). The value
				// of the parent world is used.
				if ((k === "hazeBeta" && !(v > 0)) || (k === "hazeDecay" && !(v >= 0))) out.bad.push(`${w.name}: ${cfg}=${v}`);
				else haze[k] = v;
			}
			// The first class with a body and a parent gives the parent (other files have only a stub of the class).
			if (!parent && w.parent && w.children?.length) parent = w.parent;
		}
		name = parent;
	}
	if (keys) [out.keys, out.source] = [keys, source];
	Object.assign(out, haze);
	return out;
}

const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
// The game mixes the table values linearly between two sun angles. A captured frame of the game (CAWorld table, sun at 20 degrees) gives
// the five light colors of the linear mix to 0.01 %; a mix in EV (log) space does not.
const lerp3 = (a: number[], b: number[], t: number) => a.map((x, i) => lerp(x, b[i], t));

// The light at a sun angle (degrees).
export function lightAt(w: WorldLight, angle: number): LightKey {
	const k = w.keys;
	if (angle <= k[0].angle) return k[0];
	if (angle >= k[k.length - 1].angle) return k[k.length - 1];
	let i = 0;
	while (k[i + 1].angle < angle) i++;
	const [a, b] = [k[i], k[i + 1]];
	const t = (angle - a.angle) / (b.angle - a.angle);
	if (t >= 1) return b;
	return {
		angle,
		diffuse: lerp3(a.diffuse, b.diffuse, t),
		ambient: lerp3(a.ambient, b.ambient, t),
		mid: lerp3(a.mid, b.mid, t),
		ground: lerp3(a.ground, b.ground, t),
		fog: lerp3(a.fog, b.fog, t),
		sky: lerp3(a.sky, b.sky, t),
		rayleigh: lerp3(a.rayleigh, b.rayleigh, t),
		apStd: lerp(a.apStd, b.apStd, t),
	};
}

export const luminance = (c: number[]) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];

// Exposure of the view (a multiplier of the table values) for a light key: the scene value before the tone curve is the light x
// EXPOSURE_K / aperture^2, with the apertureStandard of the table. In 7 captured day frames of the game (CAWorld, sun at 20 degrees), the
// value was 0.53 to 0.68: the eye adaptation of the game moves it a little with the picture. The tool uses one value for all pictures.
const EXPOSURE_K = 0.6;
export const exposure = (k: LightKey) => EXPOSURE_K / k.apStd ** 2;

// The sky light of the game (ambient on a face that points up, ambientMid to the side, groundReflection down) is this many times the
// table values, relative to the sun. Read from the shader constants of the captured day frames (see EXPOSURE_K).
// shortcut: one table (CAWorld) at one sun height (20 degrees), in the weather of the captures. Check it at noon and at dawn.
export const SKY_LIGHT = { up: 1.55, side: 1.49, down: 1.37 };

// The strength of the shadows (0 to 1) at a sun height in degrees. In the game screenshots the shadows start at a sun of 12 degrees,
// are soft at 15, clear at 19, and full at 24.
export const shadowStrength = (deg: number) => Math.max(0, Math.min(1, (deg - 12) / 12));

// The sky of the game, before the exposure. The colors come from the table: fogColor at the horizon, sky at the zenith. The brightness
// comes from the sky light, because the maps scale fogColor and sky in other ways (fogColor of CAWorld is about 5 x brighter for its
// ambient than the one of Livonia, which made a white sky): up to 20 degrees up the sky is SKY_HORIZON x the sky light on flat ground
// (the fog color of the captured day frames), from 20 to 45 degrees up it goes to half of that in the sky color.
// shortcut: the zenith comes from screenshots of Livonia to 32 degrees up.
export const SKY_FROM = 20;
export const SKY_TO = 45;
const SKY_HORIZON = 1.26;
// The far haze goes to this part of the horizon color. With fogColor x 0.5 (the first value) the far hills of Oregon matched (Nov 2026).
export const HAZE = 0.166;
export function skyColors(k: LightKey): { horizon: number[]; zenith: number[] } {
	const y = SKY_HORIZON * SKY_LIGHT.up * luminance(k.ambient);
	const hue = (c: number[], v: number) => c.map((x) => (x * v) / Math.max(luminance(c), 1e-9));
	return { horizon: hue(k.fog, y), zenith: hue(k.sky, y / 2) };
}

// The tone curve of Arma 3: the filmic curve with the values of HDRNewPars (CfgWorlds >> world >> Weather), the same in all vanilla
// maps but VR. The post process shader of the game uses this formula for each color, then the power 1 / GAMMA for the screen (not the
// sRGB curve). Read from a captured frame; its horizon color agrees with this to 2 %. Input: the light on the screen (linear), output 0 to 1.
// shortcut: not read from the map config. Read it when a map has its own HDRNewPars.
export const TONE = { a: 0.22, b: 0.12, c: 0.1, d: 0.2, e: 0.022, f: 0.2, w: 11.2 };
export const GAMMA = 2.2;
const hable = (x: number) => {
	const { a, b, c, d, e, f } = TONE;
	return (x * (a * x + c * b) + d * e) / (x * (a * x + b) + d * f) - e / f;
};
// The curve is a little below 0 for very dark values: they are black.
export const tone = (x: number) => Math.max(0, Math.min(1, hable(Math.max(0, x)) / hable(TONE.w)));
// The input of the tone curve that gives the output y (for example a screen value as the bloom threshold).
export function untone(y: number): number {
	const { a, b, c, d, e, f } = TONE;
	const h = Math.max(0, Math.min(1, y)) * hable(TONE.w) + e / f;
	const [qa, qb, qc] = [a * (1 - h), c * b - h * b, d * e - h * d * f];
	return (-qb + Math.sqrt(Math.max(0, qb * qb - 4 * qa * qc))) / (2 * qa);
}

// Day of the year (1 to 365) of a month (1 to 12) and a day.
export function dayOfYear(month: number, day: number): number {
	const start = [0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334];
	return start[Math.min(11, Math.max(0, Math.round(month) - 1))] + Math.max(1, Math.round(day));
}

// Direction to the sun in the east, north, up axes, from the latitude in degrees (as the config: negative is north), the day of the
// year, and the hour (local solar time, 12 is noon).
export function sunVector(latitude: number, doy: number, hour: number): [number, number, number] {
	const rad = Math.PI / 180;
	const lat = -latitude * rad;
	const dec = 23.44 * rad * Math.sin((2 * Math.PI * (284 + doy)) / 365);
	const h = (hour - 12) * 15 * rad;
	const east = -Math.cos(dec) * Math.sin(h);
	const north = Math.cos(lat) * Math.sin(dec) - Math.sin(lat) * Math.cos(dec) * Math.cos(h);
	const up = Math.sin(lat) * Math.sin(dec) + Math.cos(lat) * Math.cos(dec) * Math.cos(h);
	return [east, north, up];
}
