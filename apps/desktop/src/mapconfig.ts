// The map config (config.cpp of the map folder) for the Config tab: the world class in CfgWorlds, the location names (class Names),
// the airports (ILS values and class SecondaryAirports), and the clutter (class Clutter of the world, CfgSurfaces, CfgSurfaceCharacters).
// Each edit function gets the config text and gives the new text. It changes only the values that the edit sets (see cfgtext.ts).
// Coordinates are the game coordinates: x east, y north, from 0 to mapSize (the local meters of the tool).
import { allman, child, classAt, classes, classText, fmtNum, fmtStr, insert, numsOf, parse, remove, rename, replaceValue, strOf, type CfgDoc, type CfgNode, type CfgValue } from "./cfgtext";

// Location types of CfgLocationTypes (ui_f and the DLCs) that the vanilla maps use, and some more. The user can type a different type.
export const LOCATION_TYPES: [string, string][] = [
	["NameCityCapital", "Capital city: the largest name"],
	["NameCity", "City"],
	["NameVillage", "Village"],
	["NameLocal", "Local name (for example a bay, a field, a quarry)"],
	["NameMarine", "Name on the sea (blue)"],
	["Hill", "Hill: the hill icon and the name"],
	["Mount", "Mount: a height point"],
	["ViewPoint", "View point icon"],
	["RockArea", "Rock area icon"],
	["BorderCrossing", "Border crossing icon"],
	["VegetationBroadleaf", "Broadleaf trees icon"],
	["VegetationFir", "Fir trees icon"],
	["VegetationPalm", "Palm trees icon"],
	["VegetationVineyard", "Vineyard icon"],
	["Airport", "Airport (the name shows on the map)"],
	["CityCenter", "Center of a village, a town, or a city (no text on the map; the AI and the modules use it)"],
	["Strategic", "Strategic point"],
	["StrongpointArea", "Strongpoint area"],
	["FlatArea", "Flat area"],
	["FlatAreaCity", "Flat area in a city"],
	["FlatAreaCitySmall", "Small flat area in a city"],
	["CivilDefense", "Civil defense (Contact)"],
	["CulturalProperty", "Cultural property (Contact)"],
	["SafetyZone", "Safety zone (Contact)"],
	["HistoricalSite", "Historical site (Contact)"],
	["Name", "Plain name"],
];

export interface Loc {
	// The class name in class Names.
	cls: string;
	// The display name (a text or a $STR_ key).
	name: string;
	type: string;
	pos: number[];
	radiusA: number;
	radiusB: number;
	// Degrees.
	angle: number;
}

export interface Airport {
	// "" for the main airport (the values of the world class), else the class name in SecondaryAirports.
	key: string;
	// The touchdown point (x, y). The landing starts here and the take-off starts here.
	pos?: number[];
	// The ILS vector {x, glide slope, y}: it points from the touchdown point to the side from which the aircraft come in.
	dir?: number[];
	// The taxi path from the parking area to the start of the runway (its last point is near pos).
	taxiIn: number[][];
	// The taxi path from the runway (after the landing, ahead of pos) to the parking area.
	taxiOff: number[][];
	// drawTaxiway: the map draws the taxiway.
	draw?: number;
	// True when the world class does not set the main airport (it comes from the parent world).
	inherited?: boolean;
}

export interface ClutterClass {
	name: string;
	model: string;
	wind: number;
	sw: number;
	scaleMin: number;
	scaleMax: number;
}

export interface Character {
	name: string;
	items: { name: string; p: number }[];
}

export interface Surface {
	cls: string;
	parent: string;
	files: string;
	character: string;
}

export interface MapConfig {
	doc: CfgDoc;
	world?: CfgNode;
	// The class names in CfgWorlds and CfgWorldList.
	worlds: string[];
	names: Loc[];
	airports: Airport[];
	clutter: ClutterClass[];
	surfaces: Surface[];
	characters: Character[];
}

// The world class of the map: the class of CfgWorldList that CfgWorlds has, else the last class of CfgWorlds with a body.
export function worldOf(doc: CfgDoc): CfgNode | undefined {
	const worlds = classAt(doc, ["CfgWorlds"]);
	for (const c of classes(classAt(doc, ["CfgWorldList"]))) {
		const w = child(worlds, c.name, "class");
		if (w) return w;
	}
	const all = classes(worlds);
	return all[all.length - 1];
}

const val = (c: CfgNode | undefined, k: string): CfgValue | undefined => child(c, k, "value")?.value;
const num = (c: CfgNode | undefined, k: string, d = 0) => {
	const v = numsOf(val(c, k))?.[0];
	return v !== undefined && Number.isFinite(v) ? v : d;
};
const pairs = (v: CfgValue | undefined): number[][] => {
	const n = numsOf(v) ?? [];
	const out: number[][] = [];
	for (let i = 0; i + 1 < n.length; i += 2) out.push([n[i], n[i + 1]]);
	return out;
};
const strings = (v: CfgValue | undefined): string[] => (Array.isArray(v) ? v.map((x) => (typeof x === "string" ? x : "")) : []);

function airportOf(c: CfgNode, key: string): Airport {
	const p = numsOf(val(c, "ilsPosition"));
	const d = numsOf(val(c, "ilsDirection"));
	const draw = numsOf(val(c, "drawTaxiway"))?.[0];
	return { key, pos: p && p.length >= 2 ? p.slice(0, 2) : undefined, dir: d && d.length >= 3 ? d.slice(0, 3) : undefined, taxiIn: pairs(val(c, "ilsTaxiIn")), taxiOff: pairs(val(c, "ilsTaxiOff")), draw };
}

export function readConfig(text: string): MapConfig {
	const doc = parse(text);
	const world = worldOf(doc);
	const worlds = [...new Set([...classes(classAt(doc, ["CfgWorldList"])), ...classes(classAt(doc, ["CfgWorlds"]))].map((c) => c.name))];
	const names: Loc[] = classes(child(world, "Names", "class")).map((c) => {
		const p = numsOf(val(c, "position")) ?? [0, 0];
		return { cls: c.name, name: strOf(val(c, "name")) ?? "", type: strOf(val(c, "type")) ?? "", pos: [p[0] || 0, p[1] || 0], radiusA: num(c, "radiusA"), radiusB: num(c, "radiusB"), angle: num(c, "angle") };
	});
	const airports: Airport[] = [];
	if (world) {
		const main = airportOf(world, "");
		if (!main.pos) main.inherited = true;
		airports.push(main);
		for (const c of classes(child(world, "SecondaryAirports", "class"))) airports.push(airportOf(c, c.name));
	}
	const clutter = classes(child(world, "Clutter", "class")).map(clutterOf);
	const surfaces = classes(classAt(doc, ["CfgSurfaces"])).map(surfaceOf);
	const characters = classes(classAt(doc, ["CfgSurfaceCharacters"])).map(characterOf);
	return { doc, world, worlds, names, airports, clutter, surfaces, characters };
}

const clutterOf = (c: CfgNode): ClutterClass => ({ name: c.name, model: strOf(val(c, "model")) ?? "", wind: num(c, "affectedByWind"), sw: num(c, "swLighting"), scaleMin: num(c, "scaleMin", 1), scaleMax: num(c, "scaleMax", 1) });
const surfaceOf = (c: CfgNode): Surface => ({ cls: c.name, parent: c.parent ?? "", files: strOf(val(c, "files")) ?? "", character: strOf(val(c, "character")) ?? "" });
function characterOf(c: CfgNode): Character {
	const p = numsOf(val(c, "probability")) ?? [];
	return { name: c.name, items: strings(val(c, "names")).map((name, i) => ({ name, p: Number.isFinite(p[i]) ? p[i] : 0 })) };
}

// The text between the name of an array value and its value ("[] = " or "[]="): as the first array in the class `near`, else in the
// world class, else in the text.
function arrayEq(doc: CfgDoc, near?: CfgNode): string {
	let out = "[] = ";
	const walk = (c: CfgNode): boolean => {
		for (const x of c.children ?? []) {
			if (x.kind === "value" && x.array && !x.append) {
				out = /\s/.test(doc.text.slice(x.nameEnd, x.vStart)) ? "[] = " : "[]=";
				return true;
			}
			if (x.kind === "class" && walk(x)) return true;
		}
		return false;
	};
	for (const c of [near, worldOf(doc), doc.root]) if (c && walk(c)) break;
	return out;
}

// Set a value of a class (replace its value text, or add the statement at the end of the class).
function put(text: string, doc: CfgDoc, c: CfgNode, name: string, value: string): string {
	const v = child(c, name, "value");
	if (v) return replaceValue(text, v, value);
	const isArray = value.startsWith("{");
	return insert(text, c, isArray ? `${name}${arrayEq(doc, c)}${value};` : `${name} = ${value};`);
}

// Edit the text with a parsed copy of it. f gets the document and the world class.
function withWorld(text: string, f: (doc: CfgDoc, world: CfgNode) => string): string {
	const doc = parse(text);
	const w = worldOf(doc);
	if (!w) throw "The config has no world class in CfgWorlds. Add the class of the map to CfgWorlds first.";
	return f(doc, w);
}

// The class with the name in the parent class. When it is not there, add it (empty) as the last entry of the parent.
function ensureClass(text: string, parentPath: () => CfgNode | undefined, name: string, base = ""): string {
	const p = parentPath();
	if (!p) throw `No class for ${name}`;
	if (child(p, name, "class")) return text;
	return insert(text, p, classText(name, base, [], allman(parse(text))));
}

const pt = (p: number[]) => `{${fmtNum(p[0])},${fmtNum(p[1])}}`;

// A list of points: one pair on each line (as the user writes the taxi paths), or on one line when the old value was on one line.
function pointList(points: number[][], multi: boolean): string {
	if (!points.length) return "{}";
	const items = points.map((p) => `${fmtNum(p[0])},${fmtNum(p[1])}`);
	return multi ? `{\n\t${items.join(",\n\t")}\n}` : `{${items.join(",")}}`;
}

// ---- World values ----

// The world values of the World page: key, kind, and help.
export const WORLD_KEYS: [string, "str" | "num" | "raw", string][] = [
	["description", "str", "The name of the map in the game (a text or a $STR_ key)"],
	["author", "str", "The author of the map"],
	["worldName", "str", "The path of the WRP file (for example \\bromine\\bro_laguna\\bro_laguna.wrp)"],
	["mapSize", "num", "The size of the map in meters. It must be the terrain size (grid size x cell size)."],
	["mapZone", "num", "The UTM zone of the map"],
	["latitude", "num", "Latitude in degrees. Arma uses negative values for the north (Altis: -35.152)."],
	["longitude", "num", "Longitude in degrees, positive for the east"],
	["elevationOffset", "num", "The height of sea level above the real sea level (meters, for the altimeter)"],
	["centerPosition", "raw", "The center of the map: {x, y, z} (x east, y north, z height). For example {8192,8192,0} on a 16384 m map."],
	["startDate", "str", "The start date of a new mission (MM/DD/YYYY)"],
	["startTime", "str", "The start time of a new mission (HH:MM)"],
	["newRoadsShape", "str", "The path of roads.shp"],
	["pictureMap", "str", "The map picture of the map selection (picturemap_ca.paa)"],
	["pictureShot", "str", "The picture of the map in the list of maps"],
	["icon", "str", "The icon of the map"],
	["midDetailTexture", "str", "The texture between the near ground detail and the satellite image"],
];

export function setWorldValue(text: string, key: string, value: string | undefined): string {
	return withWorld(text, (doc, w) => {
		const v = child(w, key, "value");
		if (value === undefined) return v ? remove(text, v) : text;
		return put(text, doc, w, key, value);
	});
}

// The value text of a world value, or undefined when the world class does not set it.
export function worldValueText(cfg: MapConfig, key: string): string | undefined {
	const v = child(cfg.world, key, "value");
	return v && cfg.doc.text.slice(v.vStart, v.vEnd);
}

// ---- Names ----

const namesClass = (doc: CfgDoc) => child(worldOf(doc), "Names", "class");

// A new class name from a display name (letters, digits, and "_"), different from the names in use.
export function uniqueClass(base: string, used: Iterable<string>): string {
	const set = new Set([...used].map((u) => u.toLowerCase()));
	let b = base.replace(/\$STR_[A-Za-z0-9_]*/g, "").replace(/[^A-Za-z0-9_]+/g, "_").replace(/^_+|_+$/g, "") || "name";
	if (/^\d/.test(b)) b = `n_${b}`;
	if (!set.has(b.toLowerCase())) return b;
	for (let i = 2; ; i++) if (!set.has(`${b}_${i}`.toLowerCase())) return `${b}_${i}`;
}

function locLines(l: Loc, eq: string): string[] {
	return [`name = ${fmtStr(l.name)};`, `position${eq}${pt(l.pos)};`, `type = ${fmtStr(l.type)};`, `radiusA = ${fmtNum(l.radiusA)};`, `radiusB = ${fmtNum(l.radiusB)};`, `angle = ${fmtNum(l.angle)};`];
}

export function addLocs(text: string, locs: Loc[]): string {
	text = withWorld(text, (_, w) => ensureClass(text, () => w, "Names"));
	for (const l of locs) {
		const doc = parse(text);
		text = insert(text, namesClass(doc)!, classText(l.cls, "", locLines(l, arrayEq(doc, namesClass(doc))), allman(doc)));
	}
	return text;
}

// Change the values of a name that are in the patch. A new cls renames the class.
export function editLoc(text: string, cls: string, patch: Partial<Loc>): string {
	const keys: [keyof Loc, string, (v: never) => string][] = [
		["name", "name", (v: string) => fmtStr(v)],
		["type", "type", (v: string) => fmtStr(v)],
		["pos", "position", (v: number[]) => pt(v)],
		["radiusA", "radiusA", (v: number) => fmtNum(v)],
		["radiusB", "radiusB", (v: number) => fmtNum(v)],
		["angle", "angle", (v: number) => fmtNum(v)],
	];
	for (const [k, key, f] of keys) {
		if (patch[k] === undefined) continue;
		const doc = parse(text);
		const c = child(namesClass(doc), cls, "class");
		if (!c) throw `No name ${cls} in class Names`;
		text = put(text, doc, c, key, f(patch[k] as never));
	}
	if (patch.cls !== undefined && patch.cls !== cls) {
		const c = child(namesClass(parse(text)), cls, "class");
		if (c) text = rename(text, c, patch.cls);
	}
	return text;
}

export function removeLocs(text: string, cls: string[]): string {
	for (const n of cls) {
		const c = child(namesClass(parse(text)), n, "class");
		if (c) text = remove(text, c);
	}
	return text;
}

// ---- Airports ----

// The class of an airport: the world class for the main airport, else the class in SecondaryAirports.
function airportClass(doc: CfgDoc, key: string): CfgNode | undefined {
	const w = worldOf(doc);
	return key ? child(child(w, "SecondaryAirports", "class"), key, "class") : w;
}

export function editAirport(text: string, key: string, patch: Partial<Airport>): string {
	const keys: [keyof Airport, string][] = [
		["draw", "drawTaxiway"],
		["pos", "ilsPosition"],
		["dir", "ilsDirection"],
		["taxiIn", "ilsTaxiIn"],
		["taxiOff", "ilsTaxiOff"],
	];
	for (const [k, name] of keys) {
		const v = patch[k];
		if (v === undefined) continue;
		const doc = parse(text);
		const c = airportClass(doc, key);
		if (!c) throw `No airport ${key || "(main)"}`;
		let value: string;
		if (k === "draw") value = fmtNum(v as number);
		else if (k === "pos") value = pt(v as number[]);
		else if (k === "dir") value = `{${(v as number[]).map((x) => fmtNum(x, 4)).join(",")}}`;
		else {
			// One pair on each line, unless the old value has points on one line.
			const old = child(c, name, "value");
			const oldText = old ? doc.text.slice(old.vStart, old.vEnd) : "";
			value = pointList(v as number[][], !old || oldText.includes("\n") || !/\d/.test(oldText));
		}
		text = put(text, doc, c, name, value);
	}
	if (patch.key !== undefined && key && patch.key !== key) {
		const c = airportClass(parse(text), key);
		if (c) text = rename(text, c, patch.key);
	}
	return text;
}

// A new airport. Key "": the main airport (the values go into the world class), else a class in SecondaryAirports.
export function addAirport(text: string, a: Airport): string {
	if (a.key) {
		text = withWorld(text, (_, w) => ensureClass(text, () => w, "SecondaryAirports"));
		const doc = parse(text);
		const eq = arrayEq(doc, child(worldOf(doc), "SecondaryAirports", "class"));
		const lines = [`drawTaxiway = ${fmtNum(a.draw ?? 1)};`, `ilsPosition${eq}${pt(a.pos ?? [0, 0])};`, `ilsDirection${eq}{${(a.dir ?? [1, 0.08, 0]).map((x) => fmtNum(x, 4)).join(",")}};`, `ilsTaxiIn${eq}${pointList(a.taxiIn, true)};`, `ilsTaxiOff${eq}${pointList(a.taxiOff, true)};`];
		return insert(text, child(worldOf(doc), "SecondaryAirports", "class")!, classText(a.key, "", lines, allman(doc)));
	}
	return editAirport(text, "", { draw: a.draw ?? 1, pos: a.pos ?? [0, 0], dir: a.dir ?? [1, 0.08, 0], taxiIn: a.taxiIn, taxiOff: a.taxiOff });
}

export function removeAirport(text: string, key: string): string {
	if (key) {
		const c = airportClass(parse(text), key);
		return c ? remove(text, c) : text;
	}
	for (const n of ["drawTaxiway", "ilsPosition", "ilsDirection", "ilsTaxiIn", "ilsTaxiOff"]) {
		const v = child(worldOf(parse(text)), n, "value");
		if (v) text = remove(text, v);
	}
	return text;
}

// The ILS vector for a landing to the heading (degrees, 0 is north, 90 is east) with the glide slope (the sine, 0.08 is about 4.6°).
export function ilsDirection(heading: number, slope: number): number[] {
	const r = (heading * Math.PI) / 180;
	return [-Math.sin(r), slope, -Math.cos(r)];
}

// The landing heading (degrees, 0 to 360) of an ILS vector.
export function landingHeading(dir: number[]): number {
	const h = (Math.atan2(-dir[0], -dir[2]) * 180) / Math.PI;
	return (h + 360) % 360;
}

// ---- Clutter ----

// One layer of layers.cfg: its name and the file names that a surface can match (the _co texture and the RVMAT).
export interface LayerFiles {
	name: string;
	files: string[];
}

// Vanilla classes (from P:\a3\map_*\config.cpp): the source text of each class, for a copy into the map config.
export interface Vanilla {
	surfaces: (Surface & { text: string; file: string })[];
	characters: (Character & { text: string })[];
	clutter: (ClutterClass & { text: string; world: string })[];
}

// The vanilla configs that have CfgSurfaces, CfgSurfaceCharacters, or the clutter of a world.
export const VANILLA_CONFIGS = ["map_data", "map_data_exp", "map_stratis", "map_altis", "map_malden", "map_tanoabuka", "map_enoch"];

export function readVanilla(files: { name: string; text: string }[]): Vanilla {
	const out: Vanilla = { surfaces: [], characters: [], clutter: [] };
	const seen = new Set<string>();
	const once = (k: string) => !seen.has(k.toLowerCase()) && !!seen.add(k.toLowerCase());
	for (const f of files) {
		const doc = parse(f.text);
		const src = (c: CfgNode) => f.text.slice(c.start, c.end);
		for (const c of classes(classAt(doc, ["CfgSurfaces"]))) if (child(c, "files", "value") && once(`s:${c.name}`)) out.surfaces.push({ ...surfaceOf(c), text: src(c), file: f.name });
		for (const c of classes(classAt(doc, ["CfgSurfaceCharacters"]))) if (once(`c:${c.name}`)) out.characters.push({ ...characterOf(c), text: src(c) });
		for (const w of classes(classAt(doc, ["CfgWorlds"]))) for (const c of classes(child(w, "Clutter", "class"))) if (child(c, "model", "value") && once(`k:${c.name}`)) out.clutter.push({ ...clutterOf(c), text: src(c), world: w.name });
	}
	return out;
}

// A surface `files` pattern: "gdt_strdirt*" matches each file name that starts with "gdt_strdirt". Case does not matter. (As clutter.rs.)
export function filesMatch(pattern: string, file: string): boolean {
	const p = pattern.toLowerCase();
	const f = (file.split(/[\\/]/).pop() ?? "").toLowerCase();
	if (!f) return false;
	return p.endsWith("*") ? f.startsWith(p.slice(0, -1)) : f === p || f.split(".")[0] === p;
}

// The files pattern for a layer: the name of its _co texture without "_co.paa", and "*".
export function layerPattern(l: LayerFiles): string {
	const co = l.files.find((f) => /_co\.paa$/i.test(f)) ?? l.files[0] ?? l.name;
	return `${(co.split(/[\\/]/).pop() ?? co).replace(/(_co)?\.[a-z0-9]+$/i, "")}*`;
}

export interface LayerClutter {
	layer: LayerFiles;
	surface?: Surface;
	// "own": the surface is in this config. "vanilla": a vanilla surface matches (CfgSurfaces is the same for all maps).
	from?: "own" | "vanilla";
	character?: Character;
	characterFrom?: "own" | "vanilla";
	// The clutter class of each item in the world class of this config (undefined: the world has no class with this name).
	classes: (ClutterClass | undefined)[];
}

// The surface, the character, and the clutter classes of each layer.
export function layerClutter(cfg: MapConfig, layers: LayerFiles[], v?: Vanilla): LayerClutter[] {
	const find = <T>(own: T[], van: T[] | undefined, f: (x: T) => boolean): [T | undefined, "own" | "vanilla" | undefined] => {
		const a = own.find(f);
		if (a) return [a, "own"];
		const b = van?.find(f);
		return b ? [b, "vanilla"] : [undefined, undefined];
	};
	return layers.map((layer) => {
		const [surface, from] = find(cfg.surfaces, v?.surfaces, (s) => !!s.files && layer.files.some((f) => filesMatch(s.files, f)));
		const cn = surface?.character.toLowerCase();
		const [character, characterFrom] = cn && cn !== "empty" ? find(cfg.characters, v?.characters, (c) => c.name.toLowerCase() === cn) : [undefined, undefined];
		const classes = (character?.items ?? []).map((i) => cfg.clutter.find((c) => c.name.toLowerCase() === i.name.toLowerCase()));
		return { layer, surface, from, character, characterFrom, classes };
	});
}

// The surface values of the property panel (key, help). Other values stay in the text.
export const SURFACE_KEYS: [string, string][] = [
	["soundEnviron", "Sound of the steps (for example dirt, grass, gravel, concrete, sand, forest, rock)"],
	["soundHit", "Sound of a hit (for example soft_ground, hard_ground, concrete)"],
	["impact", "Effect of a bullet hit (for example hitGroundSoft, hitGroundHard, hitConcrete)"],
	["rough", "How rough the ground is for vehicles (0 to 0.2)"],
	["maxSpeedCoef", "Speed of vehicles (1: full speed)"],
	["dust", "Dust of vehicles (0 to 1)"],
	["lucidity", "How easy it is to see a prone unit (grass: higher)"],
	["grassCover", "How much the grass covers a prone unit (0 to 1)"],
	["surfaceFriction", "Friction for the vehicle physics"],
	["maxClutterColoringCoef", "How much the clutter takes the color of the satellite image"],
	["AIAvoidStance", "The AI does not go prone (1) or prone and crouch (2) here"],
];

// The text of a value of a class in a section (CfgSurfaces, or the world clutter), or undefined.
export function classValueText(cfg: MapConfig, path: string[], cls: string, key: string): string | undefined {
	const v = child(child(path[0] === "world" ? cfg.world : classAt(cfg.doc, path), cls, "class"), key, "value");
	return v && cfg.doc.text.slice(v.vStart, v.vEnd);
}

const rootClass = (doc: CfgDoc, name: string) => child(doc.root, name, "class");

function ensureRoot(text: string, name: string): string {
	const doc = parse(text);
	return rootClass(doc, name) ? text : insert(text, doc.root, classText(name, "", [], allman(doc)));
}

// Add an extern class (`class Default;`) at the start of a class when the class does not have it.
function ensureExtern(text: string, c: () => CfgNode | undefined, name: string): string {
	const p = c();
	if (!p || child(p, name)) return text;
	const first = p.children?.[0];
	if (!first) return insert(text, p, `class ${name};`);
	const ind = /^[ \t]*/.exec(text.slice(text.lastIndexOf("\n", first.start - 1) + 1))![0];
	const eol = text.includes("\r\n") ? "\r\n" : "\n";
	return text.slice(0, first.start) + `class ${name};${eol}${ind}` + text.slice(first.start);
}

export function setSurfaceValue(text: string, cls: string, key: string, value: string | undefined): string {
	const doc = parse(text);
	const c = child(rootClass(doc, "CfgSurfaces"), cls, "class");
	if (!c) throw `No surface ${cls} in this config`;
	const v = child(c, key, "value");
	if (value === undefined) return v ? remove(text, v) : text;
	return put(text, doc, c, key, value);
}

// Set the items of a character of this config.
export function setCharacter(text: string, name: string, items: { name: string; p: number }[]): string {
	for (const [key, value] of [
		["probability", `{${items.map((i) => fmtNum(i.p, 4)).join(",")}}`],
		["names", `{${items.map((i) => fmtStr(i.name)).join(",")}}`],
	]) {
		const doc = parse(text);
		const c = child(rootClass(doc, "CfgSurfaceCharacters"), name, "class");
		if (!c) throw `No surface character ${name} in this config`;
		text = put(text, doc, c, key, value);
	}
	return text;
}

// Copy the clutter classes that the names need from the vanilla configs into the clutter class of the world (with the extern
// DefaultClutter). Names that the world has, or that the vanilla configs do not have, are skipped. Returns the text and the copied names.
export function copyVanillaClutter(text: string, names: string[], v: Vanilla): { text: string; copied: string[]; missing: string[] } {
	const copied: string[] = [];
	const missing: string[] = [];
	for (const n of names) {
		const doc = parse(text);
		const w = worldOf(doc);
		if (!w) throw "The config has no world class in CfgWorlds";
		if (child(child(w, "Clutter", "class"), n, "class")) continue;
		const src = v.clutter.find((c) => c.name.toLowerCase() === n.toLowerCase());
		if (!src) {
			missing.push(n);
			continue;
		}
		text = ensureClutter(text);
		text = insert(text, child(worldOf(parse(text)), "Clutter", "class")!, dedent(src.text));
		copied.push(src.name);
	}
	return { text, copied, missing };
}

// The world has a class Clutter, and an extern DefaultClutter before it (the parent of the clutter classes).
function ensureClutter(text: string): string {
	text = withWorld(text, (_, w) => ensureClass(text, () => w, "Clutter"));
	return ensureExtern(text, () => worldOf(parse(text)), "DefaultClutter");
}

// Remove the indent of the first line from all lines (a class copied from another file).
function dedent(src: string): string {
	const lines = src.split(/\r?\n/);
	const ind = lines.slice(1).reduce((m, l) => {
		if (!l.trim()) return m;
		const n = /^[ \t]*/.exec(l)![0];
		return m === null || n.length < m.length ? n : m;
	}, null as string | null);
	return lines.map((l, i) => (i && ind && l.startsWith(ind) ? l.slice(ind.length) : l)).join("\n");
}

export function clutterLines(c: ClutterClass): string[] {
	return [`model = ${fmtStr(c.model)};`, `affectedByWind = ${fmtNum(c.wind, 3)};`, `swLighting = ${fmtNum(c.sw)};`, `scaleMin = ${fmtNum(c.scaleMin, 3)};`, `scaleMax = ${fmtNum(c.scaleMax, 3)};`];
}

export function addClutter(text: string, c: ClutterClass): string {
	text = ensureClutter(text);
	const doc = parse(text);
	return insert(text, child(worldOf(doc), "Clutter", "class")!, classText(c.name, "DefaultClutter", clutterLines(c), allman(doc)));
}

export function editClutter(text: string, name: string, patch: Partial<ClutterClass>): string {
	const keys: [keyof ClutterClass, string, (v: never) => string][] = [
		["model", "model", (v: string) => fmtStr(v)],
		["wind", "affectedByWind", (v: number) => fmtNum(v, 3)],
		["sw", "swLighting", (v: number) => fmtNum(v)],
		["scaleMin", "scaleMin", (v: number) => fmtNum(v, 3)],
		["scaleMax", "scaleMax", (v: number) => fmtNum(v, 3)],
	];
	for (const [k, key, f] of keys) {
		if (patch[k] === undefined) continue;
		const doc = parse(text);
		const c = child(child(worldOf(doc), "Clutter", "class"), name, "class");
		if (!c) throw `No clutter class ${name}`;
		text = put(text, doc, c, key, f(patch[k] as never));
	}
	if (patch.name !== undefined && patch.name !== name) {
		const c = child(child(worldOf(parse(text)), "Clutter", "class"), name, "class");
		if (c) text = rename(text, c, patch.name);
	}
	return text;
}

export function removeClutter(text: string, name: string): string {
	const c = child(child(worldOf(parse(text)), "Clutter", "class"), name, "class");
	return c ? remove(text, c) : text;
}

// The default surface values for a new surface without a template (a dirt surface as GdtStratisDirt).
const DEFAULT_SURFACE = ["access = 2;", 'soundEnviron = "dirt";', 'soundHit = "soft_ground";', "rough = 0.09;", "maxSpeedCoef = 0.9;", "dust = 0.5;", "lucidity = 1;", "grassCover = 0.05;", 'impact = "hitGroundSoft";', "surfaceFriction = 1.7;", "maxClutterColoringCoef = 1.35;"];

// A surface of this config for a layer: CfgSurfaces gets the class `cls` (files: the pattern of the layer) with the values of the
// template surface (vanilla or of this config), and CfgSurfaceCharacters gets a copy of its character (`cls`Clutter), so that a change
// does not change the vanilla character of all maps. The clutter classes of the character come from the vanilla configs.
// The surface and character classes are for all maps (CfgSurfaces is one class for all maps), so the names must be unique: use the map tag.
export function makeSurface(text: string, cls: string, pattern: string, template: string | undefined, v: Vanilla | undefined): { text: string; missing: string[] } {
	const cfg = readConfig(text);
	const own = classes(classAt(cfg.doc, ["CfgSurfaces"])).find((c) => c.name.toLowerCase() === template?.toLowerCase());
	const van = v?.surfaces.find((s) => s.cls.toLowerCase() === template?.toLowerCase());
	let lines = DEFAULT_SURFACE;
	let parent = "Default";
	let character: Character | undefined;
	let charText: string | undefined;
	const charName = `${cls}Clutter`;
	if (own || van) {
		const doc = own ? cfg.doc : parse(van!.text);
		const node = own ?? classes(doc.root)[0];
		parent = node.parent ?? "";
		lines = (node.children ?? []).filter((x) => !/^(files|character)$/i.test(x.name)).map((x) => dedent(doc.text.slice(x.start, x.end)));
		const cn = (strOf(child(node, "character", "value")?.value) ?? "").toLowerCase();
		const c = cfg.characters.find((x) => x.name.toLowerCase() === cn) ?? v?.characters.find((x) => x.name.toLowerCase() === cn);
		if (c && cn !== "empty") {
			character = c;
			const ownNode = child(classAt(cfg.doc, ["CfgSurfaceCharacters"]), c.name, "class");
			const t = ownNode ? cfg.doc.text.slice(ownNode.start, ownNode.end) : (v?.characters.find((x) => x === c)?.text ?? "");
			const n = parse(t).root.children?.[0];
			charText = n ? dedent(t.slice(n.start, n.end)) : undefined;
		}
	}
	text = ensureRoot(text, "CfgSurfaces");
	if (parent) text = ensureExtern(text, () => rootClass(parse(text), "CfgSurfaces"), parent);
	let doc = parse(text);
	text = insert(text, rootClass(doc, "CfgSurfaces")!, classText(cls, parent, [`files = ${fmtStr(pattern)};`, `character = ${fmtStr(charName)};`, ...lines], allman(doc)));
	text = ensureRoot(text, "CfgSurfaceCharacters");
	doc = parse(text);
	const charClass = charText ? charText.replace(/^class\s+[A-Za-z0-9_]+/, `class ${charName}`) : classText(charName, "", ["probability[] = {};", "names[] = {};"], allman(doc));
	text = insert(text, rootClass(doc, "CfgSurfaceCharacters")!, charClass);
	let missing: string[] = [];
	if (character && v) {
		const r = copyVanillaClutter(text, character.items.map((i) => i.name), v);
		text = r.text;
		missing = r.missing;
	}
	return { text, missing };
}

// The surface of this config uses a vanilla character: copy the character as `cls`Clutter and use the copy (before an edit).
export function ownCharacter(text: string, surface: string, v: Vanilla): { text: string; name: string } {
	const cfg = readConfig(text);
	const s = cfg.surfaces.find((x) => x.cls.toLowerCase() === surface.toLowerCase());
	if (!s) throw `No surface ${surface} in this config`;
	const c = v.characters.find((x) => x.name.toLowerCase() === s.character.toLowerCase());
	const name = uniqueClass(`${s.cls}Clutter`, cfg.characters.map((x) => x.name));
	text = ensureRoot(text, "CfgSurfaceCharacters");
	const doc = parse(text);
	const body = c ? dedent(c.text).replace(/^class\s+[A-Za-z0-9_]+/, `class ${name}`) : classText(name, "", ["probability[] = {};", "names[] = {};"], allman(doc));
	text = insert(text, rootClass(doc, "CfgSurfaceCharacters")!, body);
	return { text: setSurfaceValue(text, s.cls, "character", fmtStr(name)), name };
}

// ---- Checks ----

export interface Issue {
	level: "error" | "warn";
	text: string;
	// A point to go to (x, y).
	at?: number[];
}

// Checks of the config against the terrain: sizes, names and airports outside the map, airport paths, and clutter.
export function checkConfig(cfg: MapConfig, size: number | undefined, lc: LayerClutter[]): Issue[] {
	const out: Issue[] = [];
	const w = cfg.world;
	for (const e of cfg.doc.errors) out.push({ level: "error", text: `config.cpp: ${e}` });
	if (!w) return [...out, { level: "error", text: "The config has no world class in CfgWorlds." }];
	const ms = numsOf(val(w, "mapSize"))?.[0];
	if (size && ms !== undefined && Math.abs(ms - size) > 0.01) out.push({ level: "error", text: `mapSize is ${ms}, but the terrain is ${size} m.` });
	if (size && ms === undefined) out.push({ level: "warn", text: `The world class does not set mapSize (the terrain is ${size} m).` });
	const grid = child(w, "Grid", "class");
	const oy = numsOf(val(grid, "offsetY"))?.[0];
	if (size && oy !== undefined && Math.abs(oy - size) > 0.01) out.push({ level: "error", text: `Grid offsetY is ${oy}. It must be the map size (${size}), or the map grid numbers are wrong.` });
	const inside = (p: number[]) => !size || (p[0] >= 0 && p[1] >= 0 && p[0] <= size && p[1] <= size);
	const cp = numsOf(val(w, "centerPosition"));
	if (cp && cp.length !== 3) out.push({ level: "warn", text: `centerPosition has ${cp.length} values. It must have 3: {x, y, z}.` });
	if (cp && cp.length >= 2 && !inside(cp)) out.push({ level: "warn", text: "centerPosition is outside the map.", at: cp });
	const seen = new Set<string>();
	for (const l of cfg.names) {
		const k = l.cls.toLowerCase();
		if (seen.has(k)) out.push({ level: "error", text: `Name class ${l.cls} is in class Names two times.`, at: l.pos });
		seen.add(k);
		if (!inside(l.pos)) out.push({ level: "warn", text: `Name ${l.cls} is outside the map.`, at: l.pos });
		if (!l.type) out.push({ level: "error", text: `Name ${l.cls} has no type.`, at: l.pos });
	}
	for (const a of cfg.airports) {
		const label = a.key ? `Airport ${a.key}` : "The main airport";
		if (!a.key && a.inherited) {
			if (w.parent) out.push({ level: "warn", text: `The world class does not set ilsPosition: the map gets the main airport of the parent class ${w.parent}. Add an airport, or set it on purpose.` });
			continue;
		}
		if (!a.pos || !a.dir) {
			out.push({ level: "error", text: `${label} has no ilsPosition or no ilsDirection.`, at: a.pos });
			continue;
		}
		if (Math.hypot(a.dir[0], a.dir[2]) < 1e-6) out.push({ level: "error", text: `${label}: ilsDirection has no horizontal direction.`, at: a.pos });
		if (a.dir[1] < 0.02 || a.dir[1] > 0.2) out.push({ level: "warn", text: `${label}: the glide slope ${a.dir[1]} is not usual (the vanilla airports use 0.05 to 0.08).`, at: a.pos });
		if (!inside(a.pos)) out.push({ level: "error", text: `${label} is outside the map.`, at: a.pos });
		if (!a.taxiIn.length || !a.taxiOff.length) out.push({ level: "warn", text: `${label} has no ${a.taxiIn.length ? "ilsTaxiOff" : "ilsTaxiIn"} path. The AI cannot taxi.`, at: a.pos });
		const land = [-a.dir[0], -a.dir[2]];
		const len = Math.hypot(land[0], land[1]) || 1;
		const along = (p: number[]) => ((p[0] - a.pos![0]) * land[0] + (p[1] - a.pos![1]) * land[1]) / len;
		if (a.taxiOff.length && along(a.taxiOff[0]) < 0) out.push({ level: "warn", text: `${label}: the first ilsTaxiOff point is behind the touchdown point. It must be on the runway, ahead in the landing direction.`, at: a.taxiOff[0] });
		const last = a.taxiIn[a.taxiIn.length - 1];
		if (last && Math.hypot(last[0] - a.pos[0], last[1] - a.pos[1]) > 150) out.push({ level: "warn", text: `${label}: the last ilsTaxiIn point is ${Math.round(Math.hypot(last[0] - a.pos[0], last[1] - a.pos[1]))} m from the touchdown point. The path must end at the start of the runway.`, at: last });
		for (const p of [...a.taxiIn, ...a.taxiOff]) if (!inside(p)) out.push({ level: "error", text: `${label}: a taxi point is outside the map.`, at: p });
	}
	for (const l of lc) {
		if (!l.surface) {
			out.push({ level: "warn", text: `Layer ${l.layer.name}: no surface (CfgSurfaces) matches its texture. The layer has the default surface and no clutter.` });
			continue;
		}
		const ch = l.surface.character;
		if (ch && ch.toLowerCase() !== "empty" && !l.character) out.push({ level: "error", text: `Layer ${l.layer.name}: surface ${l.surface.cls} uses the character ${ch}, but no config has it.` });
		const sum = l.character?.items.reduce((s, i) => s + i.p, 0) ?? 0;
		if (sum > 1.0001) out.push({ level: "warn", text: `Layer ${l.layer.name}: the clutter probabilities add up to ${fmtNum(sum, 3)} (more than 1).` });
		const miss = l.character?.items.filter((_, i) => !l.classes[i]).map((i) => i.name) ?? [];
		if (miss.length) out.push({ level: "error", text: `Layer ${l.layer.name}: the world has no clutter class ${miss.join(", ")}.` });
	}
	return out;
}

// ---- Hills ----

// Find the hill tops: points that are the highest point in `radius` meters and `prominence` meters above the lowest point in that
// circle, and `min` meters or more above sea level. The heights are row by row, row 0 is the north row. Returns x, y, and height.
export function findHills(t: { ncols: number; nrows: number; cell: number; heights: Float32Array }, radius: number, prominence: number, min: number): number[][] {
	// Blocks of about 25 m with the highest point of each block.
	const bs = Math.max(1, Math.round(25 / t.cell));
	const bw = Math.ceil(t.ncols / bs);
	const bh = Math.ceil(t.nrows / bs);
	const top = new Float32Array(bw * bh).fill(-Infinity);
	const low = new Float32Array(bw * bh).fill(Infinity);
	const at = new Int32Array(bw * bh);
	for (let r = 0; r < t.nrows; r++) {
		for (let c = 0; c < t.ncols; c++) {
			const h = t.heights[r * t.ncols + c];
			const b = Math.floor(r / bs) * bw + Math.floor(c / bs);
			if (h > top[b]) {
				top[b] = h;
				at[b] = r * t.ncols + c;
			}
			if (h < low[b]) low[b] = h;
		}
	}
	const k = Math.max(1, Math.round(radius / (bs * t.cell)));
	const out: number[][] = [];
	for (let by = 0; by < bh; by++) {
		for (let bx = 0; bx < bw; bx++) {
			const h = top[by * bw + bx];
			if (h < min) continue;
			let best = true;
			let lo = Infinity;
			for (let y = Math.max(0, by - k); best && y <= Math.min(bh - 1, by + k); y++) {
				for (let x = Math.max(0, bx - k); x <= Math.min(bw - 1, bx + k); x++) {
					if ((x - bx) ** 2 + (y - by) ** 2 > k * k) continue;
					const o = top[y * bw + x];
					// The first block of a flat top wins.
					if (o > h || (o === h && y * bw + x < by * bw + bx)) {
						best = false;
						break;
					}
					lo = Math.min(lo, low[y * bw + x]);
				}
			}
			if (!best || h - lo < prominence) continue;
			const i = at[by * bw + bx];
			const [c, r] = [i % t.ncols, Math.floor(i / t.ncols)];
			out.push([c * t.cell, (t.nrows - 1 - r) * t.cell, h]);
		}
	}
	return out.sort((a, b) => b[2] - a[2]);
}

// ---- Outside terrain ----

// The values of class OutsideTerrain of the world class (see outside.ts). Undefined when the world class has no OutsideTerrain.
export interface OutsideConfig {
	satellite: string;
	synth: boolean;
	analysisLength: number;
	// The texture of Layers >> Layer0 (the ground detail of the outside).
	layer0: string;
}

export function outsideOf(cfg: MapConfig): OutsideConfig | undefined {
	const o = child(cfg.world, "OutsideTerrain", "class");
	if (!o) return undefined;
	const l0 = child(child(o, "Layers", "class"), "Layer0", "class");
	return { satellite: strOf(val(o, "satellite")) ?? "", synth: num(o, "enableTerrainSynth") !== 0, analysisLength: num(o, "analysisLength", 300), layer0: strOf(val(l0, "texture")) ?? "" };
}

// Set a value of class OutsideTerrain of the world class (the class must be there).
export function setOutsideValue(text: string, key: string, value: string): string {
	return withWorld(text, (doc, w) => {
		const o = child(w, "OutsideTerrain", "class");
		if (!o) throw "The world class has no class OutsideTerrain.";
		return put(text, doc, o, key, value);
	});
}
