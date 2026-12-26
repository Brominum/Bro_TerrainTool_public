// Import of an Eden mission (mission.sqm, see mission.rs in the core): the pure parts.
import type { MissionHide, MissionObject } from "./data";
import { keyFinder, stem, type Catalog } from "./modeltree";
import { tbAxes } from "./transform";

// The categories of the Hide Terrain Objects module: the bit of the `#filter` attribute and the `map` types of the models
// (nearestTerrainObjects types, lower case). From A3\Modules_F\Environment\HideTerrainObjects\init.sqf.
const HIDE_TYPES: [number, string[]][] = [
	[1, ["building", "house", "church", "chapel", "fuelstation", "hospital", "ruin", "bunker"]],
	[2, ["wall", "fence"]],
	[4, ["tree", "small tree", "bush"]],
	[8, ["rock", "rocks", "forest border", "forest triangle", "forest square", "cross", "fortress", "fountain", "view-tower", "lighthouse", "quay", "hide", "busstop", "road", "forest", "transmitter", "stack", "tourism", "watertower", "track", "main road", "power lines", "railway", "powersolar", "powerwave", "powerwind", "shipwreck", "trail"]],
];

// The category bit of a model `map` type. 0: no category (the module does not hide the object).
export function hideBit(mapType: string | null): number {
	const t = mapType?.toLowerCase();
	return HIDE_TYPES.find(([, types]) => t !== undefined && types.includes(t))?.[0] ?? 0;
}

// The area test of the game (inAreaArray) for a module: the 2D position (meters, x east, y north) is in the turned rectangle or ellipse.
// The side axis of the area has the half size a, the front axis has b.
export function inHide(h: MissionHide, x: number, y: number): boolean {
	const r = (h.yaw * Math.PI) / 180;
	const [dx, dy] = [x - h.x, y - h.y];
	const u = dx * Math.cos(r) - dy * Math.sin(r);
	const v = dx * Math.sin(r) + dy * Math.cos(r);
	return h.rect ? Math.abs(u) <= h.a && Math.abs(v) <= h.b : (u / h.a) ** 2 + (v / h.b) ** 2 <= 1;
}

// The transform (12 values, see store.ts) of a mission object. The angles are TB angles (the Eden export to TB of BI). The mission
// gives the model center (getPosWorld), the same position as the store, thus no model offset is necessary.
export const missionTransform = (o: MissionObject) => Float32Array.from([...tbAxes(o.yaw, o.pitch, o.roll, o.scale), ...o.pos]);

// The models of the vanilla base classes (House_F and so on) that are not a real object.
const NO_MODEL = new Set(["empty", "placeholder"]);

// The model game path of each class name (lower case), from the catalogs. The first catalog with the class gives the model. A class
// without a model in its catalog (a mod class) gets the model of its base class, which can be in a different catalog.
export function classModels(catalogs: Catalog[]): Map<string, string> {
	const out = new Map<string, string>();
	const bases = new Map<string, string>();
	const add = (cls: string, model: string) => {
		const k = cls.toLowerCase();
		if (model && !out.has(k)) out.set(k, model);
	};
	for (const c of catalogs) {
		for (const [cls, , , , model] of c.entries) add(cls, model);
		for (const [cls, model, base] of c.classes ?? []) {
			add(cls, model);
			if (!model) bases.set(cls.toLowerCase(), base);
		}
	}
	for (const [cls, base] of bases) {
		const model = out.get(base);
		if (model && !NO_MODEL.has(stem(model))) add(cls, model);
	}
	return out;
}

// The model key of a mission class. `byName`: from the class name, not from a config.
export interface ClassHit {
	model: string;
	byName: boolean;
}
export type ClassFinder = (cls: string) => ClassHit | null;

// The function that gives the model of a mission class (null: not known). `keys` are the model keys of the model list.
// 1. The model of the class in a config. It is first: the color variants of an object have one model, thus the names are different.
// 2. The model with the class name (the names of some models start with "land_").
// 3. The class name without "Land_": the game uses "Land_" and the model name for the class of a terrain object. When more than one
//    folder has a file with that name, the result is null: the files can be different models.
export function classFinder(models: Map<string, string>, keys: string[]): ClassFinder {
	const keyOf = keyFinder(keys);
	const byName = new Map<string, string | null>();
	for (const k of keys) byName.set(stem(k), byName.has(stem(k)) ? null : k);
	return (cls) => {
		const k = cls.trim().toLowerCase();
		const path = models.get(k);
		if (path) return { model: keyOf(path) ?? stem(path), byName: false };
		const model = byName.get(byName.has(k) ? k : k.replace(/^land_/, ""));
		return model ? { model, byName: true } : null;
	};
}

// The layer name for the objects of a mission: the mission folder without the map name ("Base.Altis" becomes "Base"), else the file name.
export function missionName(path: string): string {
	const parts = path.split(/[\\/]/);
	const file = parts.pop()!;
	if (!/^mission\.sqm$/i.test(file) || !parts.length) return file.replace(/\.sqm$/i, "");
	const dir = parts.pop()!;
	return dir.includes(".") ? dir.slice(0, dir.lastIndexOf(".")) : dir;
}
