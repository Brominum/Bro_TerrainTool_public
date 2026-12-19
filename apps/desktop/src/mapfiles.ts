// The map files: the files and folders that the tool reads and writes for the map (config.cpp, the WRP, layers.cfg, and so on).
// The user can put them in different folders, for example one PBO for the config, one for the WRP, and one for the layers.
// The project file keeps only the paths that the user set. Each empty path is automatic: it comes from the map config.cpp (for
// example worldName gives the WRP, and newRoadsShape gives the roads folder and layers.cfg), else from the standard map folder (config.cpp, <map>.wrp, data\layers.cfg, data\layers,
// data\roads, data\satout_co.paa).
// The work drive (P: by default, Settings tab) is the game root. A game path is a disk path without the drive (P:\bromine\x.wrp is bromine\x.wrp in
// the game).
import { child, strOf } from "./cfgtext";
import { setting } from "./settings";
import { outsideOf, type MapConfig } from "./mapconfig";

export interface MapFiles {
	// The map config.cpp (CfgWorlds). The Config tab edits it. The other config.cpp files of the map PBOs are not necessary here.
	config: string;
	wrp: string;
	layersCfg: string;
	// The folder of the layer tiles and the tile RVMAT files.
	layersDir: string;
	// The folder of roads.shp and RoadsLib.cfg.
	roadsDir: string;
	// The texture outside the map (OutsideTerrain satellite).
	satout: string;
}

export type MapKey = keyof MapFiles;
export const MAP_KEYS: MapKey[] = ["config", "wrp", "layersCfg", "layersDir", "roadsDir", "satout"];

// Where a path comes from: the user set it, the map config.cpp gives it, or the standard map folder gives it.
export type MapSource = "set" | "config" | "folder" | "none";

export interface Resolved {
	files: MapFiles;
	from: Record<MapKey, MapSource>;
	// The game path of the layers folder with "\" at the end, for the RVMAT files and the WRP.
	prefix: string;
	// The picture files that config.cpp names (only to check that they exist).
	pictures: { key: string; path: string }[];
}

export const EMPTY: MapFiles = { config: "", wrp: "", layersCfg: "", layersDir: "", roadsDir: "", satout: "" };

const trim = (p: string) => p.trim().replace(/[\\/]+$/, "");
export const dirOf = (p: string) => trim(p).replace(/[\\/][^\\/]*$/, "");
export const nameOf = (p: string) => trim(p).split(/[\\/]/).pop() ?? "";
export const joinPath = (dir: string, name: string) => `${trim(dir)}\\${name}`;
// The game path of a disk path: no drive, "\" between the parts, no "\" at the start or at the end.
export const gamePath = (p: string) => trim(p).replace(/^[a-z]:/i, "").replace(/\//g, "\\").replace(/^\\+/, "");
// The work drive: its root (for example "P:\\") and its name (for example "P:"). See the Settings tab.
export const workRoot = () => setting("workDrive");
export const workDrive = () => workRoot().slice(0, 2);
// The glTF folder (Settings tab, Paths). Empty: bro_terraintool on the work drive.
export const gltfFolderOf = (f: string) => f.trim() || `${workRoot()}bro_terraintool`;
// The disk path of a game path (on the work drive).
export const diskPath = (g: string) => `${workRoot()}${g.trim().replace(/\//g, "\\").replace(/^\\+/, "")}`;
// The path is on the work drive (else the game paths that the tool makes from it are wrong).
export const onP = (p: string) => p.trim().replace(/\//g, "\\").toLowerCase().startsWith(workRoot().toLowerCase());
export const samePath = (a: string, b: string) => trim(a).replace(/\//g, "\\").toLowerCase() === trim(b).replace(/\//g, "\\").toLowerCase();

// A string value of the world class, or "".
export function worldString(cfg: MapConfig | undefined, key: string): string {
	return strOf(child(cfg?.world, key, "value")?.value)?.trim() ?? "";
}

// The paths of the map. `set`: the paths that the user set. `cfg`: the parsed map config.cpp (undefined when it is not read yet).
export function resolveMapFiles(set: Partial<MapFiles>, cfg?: MapConfig): Resolved {
	const files = { ...EMPTY };
	const from = {} as Record<MapKey, MapSource>;
	const base = set.config ? dirOf(set.config) : "";
	const pick = (key: MapKey, fromCfg: string, fromFolder: string) => {
		const own = set[key]?.trim() ?? "";
		[files[key], from[key]] = own ? [own, "set"] : fromCfg ? [fromCfg, "config"] : fromFolder ? [fromFolder, "folder"] : ["", "none"];
	};
	const game = (key: string) => {
		const v = worldString(cfg, key);
		return v ? diskPath(v) : "";
	};
	const shp = game("newRoadsShape");
	pick("config", "", "");
	pick("wrp", game("worldName"), base && joinPath(base, `${nameOf(base).toLowerCase()}.wrp`));
	// The roads folder of config.cpp is usually data\roads, next to data\layers.cfg.
	pick("layersCfg", shp && joinPath(dirOf(dirOf(shp)), "layers.cfg"), base && joinPath(base, "data\\layers.cfg"));
	pick("layersDir", "", files.layersCfg && joinPath(dirOf(files.layersCfg), "layers"));
	pick("roadsDir", shp && dirOf(shp), base && joinPath(base, "data\\roads"));
	const sat = cfg && outsideOf(cfg)?.satellite;
	pick("satout", sat ? diskPath(sat) : "", base && joinPath(base, "data\\satout_co.paa"));
	const prefix = files.layersDir ? `${gamePath(files.layersDir)}\\` : "";
	const pictures = ["pictureMap", "pictureShot", "icon"].map((key) => ({ key, path: game(key) })).filter((p) => p.path);
	return { files, from, prefix, pictures };
}

// The map files of an older project file (before the map files): the map folder, the layers.cfg and RoadsLib.cfg paths, and the
// paths of the game export. A path stays only when it is not the path of the standard map folder (that path is automatic).
export function migrateMapFiles(p: { mapFiles?: Partial<MapFiles>; mapRoot?: string; layersCfg?: string; roadsLib?: string; gameExport?: { wrp?: string; layersDir?: string; roadsDir?: string } }): Partial<MapFiles> {
	if (p.mapFiles) return { ...p.mapFiles };
	const root = p.mapRoot?.trim() ?? "";
	const out: Partial<MapFiles> = {};
	if (root) out.config = joinPath(root, "config.cpp");
	const std = resolveMapFiles(out).files;
	const keep = (key: MapKey, v: string | undefined) => {
		if (v?.trim() && !(root && samePath(v, std[key]))) out[key] = v.trim();
	};
	keep("layersCfg", p.layersCfg);
	keep("wrp", p.gameExport?.wrp);
	keep("layersDir", p.gameExport?.layersDir);
	keep("roadsDir", p.gameExport?.roadsDir || (p.roadsLib ? dirOf(p.roadsLib) : undefined));
	return out;
}

// The project keeps only the paths that the user set.
export const setPaths = (set: Partial<MapFiles>): Partial<MapFiles> => Object.fromEntries(MAP_KEYS.filter((k) => set[k]?.trim()).map((k) => [k, set[k]!.trim()]));

// Problems of the map files: a path that is not on the work drive, a value of config.cpp that the user's path does not agree with, and tile
// RVMAT files with a different game path than the layers folder. `tiles`: the game folder in the tile RVMAT files of the layers
// folder (undefined: no tile RVMAT, or not read yet).
export function checkMapFiles(r: Resolved, cfg: MapConfig | undefined, tiles?: string | null): string[] {
	const notes: string[] = [];
	for (const p of new Set(Object.values(r.files).filter(Boolean))) if (!onP(p)) notes.push(`${p} is not on the work drive ${workDrive()}. The game paths from it are wrong.`);
	if (cfg && r.files.config && !cfg.world) notes.push("The map config.cpp has no world class (CfgWorlds and CfgWorldList). The automatic paths use the standard map folder.");
	const differ = (key: MapKey, value: string, game: string, what: string) => {
		if (r.from[key] === "set" && value && game && !samePath(value, diskPath(game))) notes.push(what);
	};
	const shp = worldString(cfg, "newRoadsShape");
	const sat = (cfg && outsideOf(cfg)?.satellite) || "";
	differ("wrp", r.files.wrp, worldString(cfg, "worldName"), `worldName of config.cpp is ${worldString(cfg, "worldName")}, but the WRP is ${r.files.wrp}. The game loads the WRP of worldName.`);
	differ("roadsDir", r.files.roadsDir && joinPath(r.files.roadsDir, "roads.shp"), shp, `newRoadsShape of config.cpp is ${shp}, but the roads folder is ${r.files.roadsDir}. The game reads the roads of newRoadsShape.`);
	differ("satout", r.files.satout, sat, `The OutsideTerrain satellite of config.cpp is ${sat}, but the satout is ${r.files.satout}. Save satout (Config tab) sets config.cpp to the satout.`);
	const prefix = r.prefix.replace(/\\$/, "");
	if (tiles && prefix && tiles.toLowerCase() !== prefix.toLowerCase()) notes.push(`The tile RVMAT files of the layers folder use the game path ${tiles}, but the layers folder is ${prefix}. Export the layers again, or select the correct layers folder.`);
	return notes;
}

// The folders to look for the mod folders of the map (the folders with a config.cpp, for example the PBO folders bro_map,
// bro_map_wrp, and bro_map_layers): for each map path, its folder and the folders above it, nearest first. Not the drive
// root, and not the vanilla data in P:\a3 (the model folders usually have it).
export function folderChains(r: Resolved): string[][] {
	return chains([dirOf(r.files.config), dirOf(r.files.wrp), dirOf(r.files.layersCfg), r.files.layersDir, r.files.roadsDir, dirOf(r.files.satout)]);
}

// For each folder (not empty, not in P:\a3): the folder and the folders above it, nearest first, without the drive root.
function chains(dirs: string[]): string[][] {
	const out: string[][] = [];
	for (const d of dirs) {
		if (!d || isVanilla(d)) continue;
		const chain: string[] = [];
		for (let p = trim(d); /^[a-z]:[\\/]+[^\\/]/i.test(p); p = dirOf(p)) {
			chain.push(p);
			if (dirOf(p) === p) break;
		}
		out.push(chain);
	}
	return out;
}

const isVanilla = (p: string) => /^[a-z]:[\\/]+a3([\\/]|$)/i.test(trim(p));

// The folders to look for the mod folders of models (disk paths): one chain for each model folder (see folderChains). `vanilla`:
// a model is in P:\a3 (the vanilla data has no config.cpp at its root, so the caller adds P:\a3 itself).
export function modelChains(files: string[]): { chains: string[][]; vanilla: boolean } {
	const dirs = new Map<string, string>();
	for (const f of files) dirs.set(dirOf(f).toLowerCase(), dirOf(f));
	return { chains: chains([...dirs.values()]), vanilla: files.some(isVanilla) };
}

// The config.cpp files that can be the map config.cpp, nearest first: for each folder and the folders above it, its config.cpp, the
// folder with the name of the map frame (`frame`), and the folder without _layers, _wrp, or _data at the end (a split map:
// bro_map_layers gives bro_map).
export function configCandidates(dirs: string[], frame: string): string[] {
	const out = new Map<string, string>();
	const add = (d: string) => {
		const c = joinPath(d, "config.cpp");
		if (!out.has(c.toLowerCase())) out.set(c.toLowerCase(), c);
	};
	for (const c of chains(dirs)) {
		for (const d of c) {
			add(d);
			if (frame) add(joinPath(d, frame));
			const m = /^(.+)_(layers|wrp|data)$/i.exec(nameOf(d));
			if (m) add(joinPath(dirOf(d), m[1]));
		}
	}
	return [...out.values()];
}

// The mod folders of the map: in each chain, the nearest folder with a config.cpp. `hasConfig`: the folders with a config.cpp.
export function modFolders(chains: string[][], hasConfig: (dir: string) => boolean): string[] {
	const out: string[] = [];
	for (const c of chains) {
		const f = c.find(hasConfig);
		if (f && !out.some((o) => samePath(o, f))) out.push(f);
	}
	return out;
}

// The folders of `extra` that the folders of `roots` do not have already (the same folder, or a folder inside a root).
export function newFolders(extra: string[], roots: string[]): string[] {
	const low = roots.map((r) => `${trim(r).replace(/\//g, "\\").toLowerCase()}\\`);
	return extra.filter((e) => {
		const x = `${trim(e).replace(/\//g, "\\").toLowerCase()}\\`;
		return !low.some((r) => x.startsWith(r));
	});
}
