// Project file: `<name>.ttproj` (JSON) and the folder `<name>_data` with mask.png, satellite.png, heights.bin, source.asc,
// objects.bin, and objects_raw.txt. See README.md.
// objects.bin: magic "TTO1", object count u32, then for each object: model u32, layer u16, flags u16 (bit 0: the object has a raw line, bit 1: locked),
// fill i32, the transform (12 f32). objects_raw.txt: the raw lines of the objects with bit 0, in the same order, each ends with LF.
// The raw lines are Latin-1 (one byte for each character), as the object text files.
import { ObjectStore, type Fill, type Layer } from "./store";
import type { GameSettings } from "./GameExport";
import type { MapFiles } from "./mapfiles";
import { upgradeShape, type Shape } from "./shapes";

export interface ProjectFile {
	format: "terrain-tool-project";
	version: 1;
	// The images in the data folder.
	files: { mask: boolean; satellite: boolean; heights: boolean };
	// Older project files: the layers.cfg path (now in mapFiles).
	layersCfg?: string;
	// The asset folders of this project only (not the folders for all projects). Older files have all folders.
	modelRoots: string[];
	models: string[];
	// The model offset that the transforms of each model use (model ID: offset). See Editor.used.
	offsets?: Record<number, number[]>;
	layers: Layer[];
	order: number[];
	fills: Fill[];
	// The mission classes without a model (see ObjectStore.missionClasses).
	missionClasses?: string[];
	shapes?: Shape[];
	// The shape layers (shape groups) that are hidden or locked, and the active layer (null: by kind).
	shapeGroups?: { hidden: string[]; locked: string[]; active: string | null };
	// The paths of the map files that the user set (see mapfiles.ts). The other paths are automatic.
	mapFiles?: Partial<MapFiles>;
	// Older project files: the RoadsLib.cfg path and the map folder (now in mapFiles).
	roadsLib?: string;
	mapRoot?: string;
	// Older project files have the WRP, layers, and roads paths in the game export settings too (now in mapFiles).
	gameExport?: GameSettings & { wrp?: string; layersDir?: string; prefix?: string; roadsDir?: string };
	activeLayer: number;
	// UI settings (z mode of the object text, mask overlay, and so on).
	settings: Record<string, unknown>;
}

// The data folder of a project file.
export const dataDir = (path: string) => path.replace(/\.ttproj$/i, "") + "_data";
// The autosave of a project file.
export const autosaveOf = (path: string) => path.replace(/\.ttproj$/i, "") + ".autosave.ttproj";
export const join = (dir: string, name: string) => `${dir}${/[\\/]$/.test(dir) ? "" : "\\"}${name}`;

// The 60 bytes of an object are 15 values of 4 bytes, so typed arrays on the file bytes read and write them directly (much
// faster than a DataView for 10 million objects). The file is little endian, as the typed arrays of each PC that runs the tool.
export function storeToBytes(st: ObjectStore): { bin: Uint8Array; raw: Uint8Array } {
	let count = 0;
	for (let id = 0; id < st.size; id++) if (st.model[id] >= 0) count++;
	const bin = new Uint8Array(8 + count * 60);
	bin.set([84, 84, 79, 49]);
	new DataView(bin.buffer).setUint32(4, count, true);
	const [u32, i32, u16, f32] = [new Uint32Array(bin.buffer, 8), new Int32Array(bin.buffer, 8), new Uint16Array(bin.buffer, 8), new Float32Array(bin.buffer, 8)];
	const raw: string[] = [];
	const locked = st.locked.size > 0;
	let i = 0;
	for (let id = 0; id < st.size; id++) {
		if (st.model[id] < 0) continue;
		const o = i++ * 15;
		const r = st.raw[id];
		u32[o] = st.model[id];
		u16[o * 2 + 2] = st.layer[id];
		u16[o * 2 + 3] = (r === undefined ? 0 : 1) | (locked && st.locked.has(id) ? 2 : 0);
		i32[o + 2] = st.fill[id];
		for (let k = 0; k < 12; k++) f32[o + 3 + k] = st.t[id * 12 + k];
		if (r !== undefined) raw.push(r);
	}
	const text = raw.map((l) => l + "\n").join("");
	const rawBytes = new Uint8Array(text.length);
	for (let i = 0; i < text.length; i++) rawBytes[i] = text.charCodeAt(i);
	return { bin, raw: rawBytes };
}

// A store from the project file and the object bytes.
export function storeFromBytes(p: ProjectFile, bin: Uint8Array, raw: Uint8Array): ObjectStore {
	const st = new ObjectStore();
	for (const m of p.models) st.modelId(m);
	st.layers = p.layers;
	st.order = p.order;
	st.fills = p.fills;
	st.shapes = (p.shapes ?? []).map(upgradeShape);
	st.missionClasses = new Set(p.missionClasses);
	const d = new DataView(bin.buffer, bin.byteOffset, bin.byteLength);
	if (bin.length < 8 || String.fromCharCode(...bin.subarray(0, 4)) !== "TTO1") throw "objects.bin: not an object file";
	const n = d.getUint32(4, true);
	if (bin.length !== 8 + n * 60) throw "objects.bin: the file size does not agree with the object count";
	let text = "";
	for (let i = 0; i < raw.length; i += 65536) text += String.fromCharCode(...raw.subarray(i, i + 65536));
	const lines = text.split("\n");
	// Typed arrays need the objects at a multiple of 4 bytes in their buffer (see storeToBytes). Else use a copy.
	if ((bin.byteOffset + 8) % 4) bin = bin.slice();
	const at = bin.byteOffset + 8;
	const [u32, i32, u16, f32] = [new Uint32Array(bin.buffer, at, n * 15), new Int32Array(bin.buffer, at, n * 15), new Uint16Array(bin.buffer, at, n * 30), new Float32Array(bin.buffer, at, n * 15)];
	st.resize(n);
	let k = 0;
	for (let i = 0; i < n; i++) {
		const o = i * 15;
		st.model[i] = u32[o];
		st.layer[i] = u16[o * 2 + 2];
		const flags = u16[o * 2 + 3];
		const fill = i32[o + 2];
		st.fill[i] = fill < 0 ? -1 : fill;
		for (let j = 0; j < 12; j++) st.t[i * 12 + j] = f32[o + 3 + j];
		if (flags & 1) st.raw[i] = lines[k++];
		if (flags & 2) st.locked.add(i);
	}
	// A save that stopped between objects.bin and objects_raw.txt gives files that do not agree. Do not give raw lines to the wrong objects.
	if (k !== lines.length - 1) throw "objects_raw.txt does not agree with objects.bin";
	return st;
}
