// The files of a new map mod folder: config.cpp, layers.cfg with the first ground layers, and RoadsLib.cfg. The format and the values are those of
// bro_oregon ("{" on the line of the class). The tool writes only new files: an existing file stops the job (see NewFolder.tsx).
// The export makes the other files of the map (the WRP, the tiles, roads.shp). The user makes the pictures.
import { classAt, dedent, fmtNum, fmtStr, restyle, type CfgDoc } from "./cfgtext";
import { pickTexture, sameGame, type DocState, type GroundTexture } from "./ground";
import type { Vanilla } from "./mapconfig";
import type { RGB } from "./data";

export interface NewMapSpec {
	// The folder of the new map folder (disk path, for example P:\bromine), and the name of the map (the folder and the world class).
	parent: string;
	name: string;
	title: string;
	author: string;
	// The parent world class.
	world: string;
	// The map size in meters.
	size: number;
	// Degrees, positive for the north and the east.
	latitude: number;
	longitude: number;
	// The first ground layers (a key of SETS), or "" for no layers.cfg.
	set: string;
	// The vanilla world that gives the class AmbientA3 (animals and insects), or "" for none.
	ambient: string;
}

export const PARENTS = ["CAWorld", "Stratis", "Altis", "Malden", "Tanoa", "Enoch"];
export const AMBIENT = ["Stratis", "Altis", "Malden", "Tanoa", "Enoch"];

interface LayerSet {
	label: string;
	// The texture outside the map: the satout and the ground texture near the camera (without _co.paa).
	satout: string;
	near: string;
	// The layer name, the texture (without _co.paa), and the mask color.
	layers: [string, string, RGB][];
}
const [DATA, EXP, ENOCH] = ["a3\\map_data", "a3\\map_data_exp", "a3\\map_enoch\\data"];
export const SETS: Record<string, LayerSet> = {
	altis: {
		label: "Altis (dry, Mediterranean)",
		satout: "a3\\map_altis\\data\\s_satout_co.paa",
		near: `${DATA}\\gdt_dry_grass`,
		layers: [["GrassDry", `${DATA}\\gdt_dry_grass`, [180, 160, 90]], ["GrassGreen", `${DATA}\\gdt_grass_green`, [55, 121, 63]], ["Dirt", `${DATA}\\gdt_dirt`, [113, 83, 49]], ["Forest", `${DATA}\\gdt_forest_pine`, [20, 60, 30]], ["Stony", `${DATA}\\gdt_stony`, [130, 130, 130]], ["Concrete", `${DATA}\\gdt_concrete`, [210, 210, 210]]],
	},
	stratis: {
		label: "Stratis (pine, Mediterranean)",
		satout: "a3\\map_stratis\\data\\s_satout_co.paa",
		near: `${DATA}\\gdt_strdrygrass`,
		layers: [["GrassDry", `${DATA}\\gdt_strdrygrass`, [180, 160, 90]], ["GrassGreen", `${DATA}\\gdt_strgreengrass`, [55, 121, 63]], ["Dirt", `${DATA}\\gdt_strdirt`, [113, 83, 49]], ["Forest", `${DATA}\\gdt_strforest_pine`, [20, 60, 30]], ["Rocky", `${DATA}\\gdt_strrocky`, [130, 130, 130]], ["Concrete", `${DATA}\\gdt_strconcrete`, [210, 210, 210]]],
	},
	enoch: {
		label: "Livonia (temperate)",
		satout: "a3\\map_enoch\\data\\s_satout_co.paa",
		near: `${ENOCH}\\gdt_engrass1`,
		layers: [["Grass", `${ENOCH}\\gdt_engrass1`, [55, 121, 63]], ["GrassTall", `${ENOCH}\\gdt_engrass2`, [120, 170, 60]], ["ForestCon", `${ENOCH}\\gdt_enforestcon`, [20, 60, 30]], ["ForestDec", `${ENOCH}\\gdt_enforestdec`, [90, 60, 110]], ["Field", `${ENOCH}\\gdt_enfield`, [220, 190, 60]], ["Soil", `${ENOCH}\\gdt_ensoil`, [113, 83, 49]], ["Tarmac", `${ENOCH}\\gdt_entarmac`, [140, 140, 140]]],
	},
	tanoa: {
		label: "Tanoa (tropical)",
		satout: "a3\\map_tanoabuka\\data\\s_satout_co.paa",
		near: `${EXP}\\gdt_grass_short`,
		layers: [["GrassShort", `${EXP}\\gdt_grass_short`, [55, 121, 63]], ["GrassTall", `${EXP}\\gdt_grass_tall`, [120, 170, 60]], ["Forest", `${EXP}\\gdt_forest`, [20, 60, 30]], ["RedDirt", `${EXP}\\gdt_reddirt`, [170, 70, 40]], ["Rock", `${EXP}\\gdt_rock`, [130, 130, 130]], ["Beach", `${EXP}\\gdt_beach`, [225, 210, 160]], ["Asphalt", `${EXP}\\gdt_asphalt`, [60, 60, 75]]],
	},
};

// The problem of the settings, or "".
export function specProblem(s: NewMapSpec): string {
	if (!s.parent.trim()) return "Select the folder for the new map folder.";
	if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(s.name)) return "Map name: use only letters, digits, and _, and start with a letter.";
	if (!s.name.includes("_")) return "Map name: put your tag before the name (for example bro_oregon), so that it is different from all other maps.";
	if (!(s.size > 0)) return "The map size must be more than 0.";
	if (Math.abs(s.latitude) > 90 || Math.abs(s.longitude) > 180) return "Latitude is -90 to 90, longitude is -180 to 180.";
	return "";
}

// The start of the layer names: the map name without the tag (bro_oregon: Oregon_).
export const layerPrefix = (name: string) => `${name.split("_").slice(1).map((p) => p.slice(0, 1).toUpperCase() + p.slice(1)).join("_") || name}_`;

// class Grid for a map size (the map grid numbers start in the north-west corner), one line for each entry.
export function gridLines(size: number): string[] {
	const zoom = (n: number, max: string, digits: string, step: number) => [`	class Zoom${n} {`, `		zoomMax=${max};`, `		format="XY";`, `		formatX="${digits}";`, `		formatY="${digits}";`, `		stepX=${step};`, `		stepY=-${step};`, "	};"];
	return ["class Grid {", "	offsetX=0;", `	offsetY=${fmtNum(size)};`, ...zoom(1, "0.1", "000", 100), ...zoom(2, "0.5", "00", 1000), ...zoom(3, "1e+30", "0", 10000), "};"];
}

// The text of class AmbientA3 of a vanilla world, or "" when the vanilla configs are not there.
export function ambientText(world: string, docs: CfgDoc[]): string {
	for (const d of docs) {
		const c = classAt(d, ["CfgWorlds", world, "AmbientA3"]);
		if (c?.children?.length) return restyle(dedent(d.text.slice(c.start, c.end)), false);
	}
	return "";
}

// config.cpp of the new map. `dir`: the game path of the map folder.
export function newConfig(s: NewMapSpec, dir: string, docs: CfgDoc[]): string {
	const wrp = `\\${dir}\\${s.name.toLowerCase()}.wrp`;
	const set = SETS[s.set] ?? SETS.altis;
	const world = [
		`author=${fmtStr(s.author)};`,
		`description=${fmtStr(s.title || s.name)};`,
		`worldName=${fmtStr(wrp)};`,
		`icon=${fmtStr(`\\${dir}\\icon_ca.paa`)};`,
		"terrainBlendMaxDarkenCoef=1;",
		"terrainBlendMaxBrightenCoef=0;",
		"clutterRoadwayCheckRadiusCoef=0.2;",
		"clutterGrid=0.8;",
		"clutterDist=175;",
		"noDetailDist=100;",
		'midDetailTexture="a3\\map_data\\middle_mco.paa";',
		"cutscenes[]={};",
		// The game uses negative values for the north.
		`latitude=${fmtNum(-s.latitude, 3)};`,
		`longitude=${fmtNum(s.longitude, 3)};`,
		`mapZone=${Math.min(60, Math.floor((s.longitude + 180) / 6) + 1)};`,
		`mapSize=${fmtNum(s.size)};`,
		`centerPosition[]={${fmtNum(s.size / 2)},${fmtNum(s.size / 2)},0};`,
		"elevationOffset=0;",
		"minTreesInForestSquare=13;",
		"minRocksInRockSquare=9;",
		`newRoadsShape=${fmtStr(`\\${dir}\\data\\roads\\roads.shp`)};`,
		`pictureMap=${fmtStr(`\\${dir}\\picturemap_ca.paa`)};`,
		`pictureShot=${fmtStr(`\\${dir}\\ui_${s.name.toLowerCase()}_ca.paa`)};`,
		'startDate="6/6/2035";',
		'startTime="9:00";',
		`loadingTexts[]={${fmtStr(s.title || s.name)}};`,
		// The parent of the clutter classes. The Ground page adds class Clutter when the map needs classes of its own.
		"class DefaultClutter;",
		"class Names {",
		"};",
		"class OutsideTerrain {",
		"	enableTerrainSynth=1;",
		`	satellite=${fmtStr(set.satout)};`,
		"	class Layers {",
		"		class Layer0 {",
		`			nopx=${fmtStr(`${set.near}_nopx.paa`)};`,
		`			texture=${fmtStr(`${set.near}_co.paa`)};`,
		"		};",
		"	};",
		"	analysisLength=128;",
		"	colorOutside[]={1,1,1,1};",
		"};",
		...(s.ambient ? ambientText(s.ambient, docs).split("\n").filter(Boolean) : []),
		...gridLines(s.size),
	];
	return [
		"class CfgPatches {",
		`	class ${s.name} {`,
		"		units[]={};",
		"		weapons[]={};",
		"		requiredVersion=1;",
		'		requiredAddons[]={"A3_Data_F_Decade_Loadorder"};',
		"	};",
		"};",
		"class CfgWorldList {",
		`	class ${s.name} {};`,
		"};",
		"class CfgWorlds {",
		`	class ${s.world};`,
		`	class ${s.name}: ${s.world} {`,
		...world.map((l) => `\t\t${l}`),
		"	};",
		"};",
		"",
	].join("\n");
}

const layersText = (layers: { name: string; color: RGB }[], dir: string) =>
	["class Layers {", ...layers.flatMap((l) => [`	class ${l.name} {`, `		material = ${fmtStr(`${dir}\\data\\${l.name.toLowerCase()}.rvmat`)};`, "	};"]), "};", "class Legend {", '	picture = "maplegend.png";', "	class Colors {", ...layers.map((l) => `		${l.name}[] = {{${l.color.join(", ")}}};`), "	};", "};", ""].join("\n");

// config.cpp, layers.cfg, and the texture copies of the first layers. `missing`: the textures of the set that the asset folders do not have.
export function newMapState(s: NewMapSpec, dir: string, textures: GroundTexture[], v: Vanilla | undefined, docs: CfgDoc[]): { state: DocState; missing: string[] } {
	const text = newConfig(s, dir, docs);
	const missing: string[] = [];
	const layers = (SETS[s.set]?.layers ?? []).flatMap(([name, co, color]) => {
		const texture = textures.find((t) => sameGame(t.co, `${co}_co.paa`));
		if (!texture) missing.push(`${co}_co.paa`);
		return texture ? [{ name: `${layerPrefix(s.name)}${name}`, texture, color }] : [];
	});
	let state: DocState = { text, layers: layers.length ? layersText(layers, dir) : "", copies: [] };
	for (const l of layers) state = pickTexture(state, { layer: l.name, texture: l.texture, stem: l.name.toLowerCase(), dir: `${dir}\\data`, repeat: 10, diffuse: 1 }, v).state;
	return { state, missing };
}

// RoadsLib.cfg with vanilla roads: the road type of a line is its ID in roads.shp.
const ROADS: [string, number, string, string, number, string[]][] = [
	["Main road", 10, "a3\\roads_f\\roads_ae\\data\\surf_roadtarmac_main_road", "main road", 3, []],
	["Road", 10, "a3\\structures_f_enoch\\data\\roads\\asf3_clear", "road", 2.5, []],
	["Gravel track", 7, "a3\\structures_f_enoch\\data\\roads\\mud_gravel", "track", 2, []],
	["Dirt road", 10, "a3\\roads_f\\roads_ae\\data\\surf_roaddirt_road", "track", 2, []],
	["Path", 4, "a3\\roads_f\\roads_ae\\data\\surf_roaddirt_path", "trail", 0, ["pedestriansOnly = true;"]],
];
export const roadsLib = () =>
	["class RoadTypesLibrary {", ...ROADS.flatMap(([label, width, base, map, ai, more], i) => [`	// ${label}`, `	class Road${String(i + 1).padStart(4, "0")} {`, `		width = ${width};`, `		mainStrTex = "${base}_ca.paa";`, `		mainTerTex = "${base}_end_ca.paa";`, `		mainMat = "${base}.rvmat";`, `		map = "${map}";`, `		AIpathOffset = ${ai};`, ...more.map((m) => `		${m}`), "	};"]), "};", ""].join("\n");
