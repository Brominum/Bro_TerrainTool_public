// Read the binary results of the Tauri commands. See src-tauri/src/main.rs for the layouts.
import { invoke } from "@tauri-apps/api/core";
import type { ClutterItem } from "./clutter";
import type { GroundTexture } from "./ground";

export interface Terrain {
	ncols: number;
	nrows: number;
	cell: number;
	xll: number;
	yll: number;
	// Heights row by row. Row 0 is the north row (the ASC order).
	heights: Float32Array;
}

export interface Picture {
	width: number;
	height: number;
	rgba: Uint8Array;
}

export interface Objects {
	count: number;
	// 12 values for each object: aside, up, dir, position. Arma order (x east, z up, y north) is (x, z, y) here.
	transforms: Float32Array;
	model: Uint32Array;
	models: string[];
}

export function parseAsc(b: ArrayBuffer): Terrain {
	const d = new DataView(b);
	const ncols = d.getUint32(0, true);
	const nrows = d.getUint32(4, true);
	return { ncols, nrows, cell: d.getFloat64(8, true), xll: d.getFloat64(16, true), yll: d.getFloat64(24, true), heights: new Float32Array(b, 32, ncols * nrows) };
}

export function parsePicture(b: ArrayBuffer): Picture {
	const d = new DataView(b);
	return { width: d.getUint32(0, true), height: d.getUint32(4, true), rgba: new Uint8Array(b, 8) };
}

export function parseObjects(b: ArrayBuffer): Objects {
	const d = new DataView(b);
	const count = d.getUint32(0, true);
	const transforms = new Float32Array(b, 8, count * 12);
	const model = new Uint32Array(b, 8 + count * 48, count);
	const text = new TextDecoder().decode(new Uint8Array(b, 8 + count * 52));
	return { count, transforms, model, models: text ? text.split("\n") : [] };
}

export const loadAsc = async (path: string) => parseAsc(await invoke<ArrayBuffer>("open_asc", { path }));
// A new flat terrain in the core.
export const newTerrain = async (ncols: number, nrows: number, cell: number, xll: number, yll: number, height: number) => parseAsc(await invoke<ArrayBuffer>("new_terrain", { ncols, nrows, cell, xll, yll, height }));
// Scale the open heightmap to size x size points. The shape stays (see Heights::resized in the core). The undo steps of the heights go.
export const heightResize = async (size: number) => parseAsc(await invoke<ArrayBuffer>("height_resize", { size }));
// A WRP gives the terrain and the objects. The WRP has no TB offset, so xllcorner and yllcorner are 0.
// The result stays in the core. The terrain and the objects come in parts (see resultRange), each into its own buffer.
export const loadWrp = async (path: string) => {
	const [n, total] = await invoke<[number, number]>("open_wrp", { path });
	const terrain = parseAsc(await resultRange(4, n));
	return { terrain, objects: parseObjects(await resultRange(4 + n, total - 4 - n)) };
};
// Bytes of the large result of the last command that keeps one in the core (open_wrp, open_tb_layers), in parts of PART bytes.
async function resultRange(offset: number, len: number): Promise<ArrayBuffer> {
	const out = new Uint8Array(len);
	for (let i = 0; i < len; i += PART) out.set(new Uint8Array(await invoke<ArrayBuffer>("result_part", { offset: offset + i, len: Math.min(PART, len - i) })), i);
	return out.buffer;
}

// binarize_x64.exe and the glTF folder for the glTF export of ODOL models (see gltf.rs).
export const setGltf = (binarize: string, folder: string) => invoke<void>("set_gltf", { binarize, folder });
// Fails when this binarize cannot export models (for example an old version of the Arma 3 Tools).
export const checkGltf = () => invoke<void>("check_gltf");
// binarize_x64.exe of the Arma 3 Tools in Steam, for an empty binarize setting. Empty when it is not there.
export const defaultBinarize = () => invoke<string>("default_binarize");
// The work drive root: textures and materials that no model folder has come from their game path on it (see objdb.rs).
export const setWorkRoot = (root: string) => invoke<void>("set_work_root", { root });
// The game folder of the satellite tiles in the tile RVMAT files of a layers folder. null: no tile RVMAT in the folder.
export const layersGameFolder = (dir: string) => invoke<string | null>("layers_game_folder", { dir });

// Synthetic terrain for the speed test without a file: hills and valleys on an n x n grid.
export function demoTerrain(n: number, cell: number): Terrain {
	const heights = new Float32Array(n * n);
	for (let r = 0; r < n; r++) {
		for (let c = 0; c < n; c++) {
			const x = c / n;
			const y = r / n;
			heights[r * n + c] = 120 * Math.sin(x * 9) * Math.cos(y * 7) + 40 * Math.sin(x * 41 + y * 23) + 8 * Math.sin(x * 211) * Math.sin(y * 197) + 150;
		}
	}
	return { ncols: n, nrows: n, cell, xll: 200000, yll: 0, heights };
}

export interface Mesh {
	min: Float32Array;
	max: Float32Array;
	// Shift of the binarizer: original model origin = centered position + offset (Arma model space).
	offset: Float32Array;
	// Arma model space: x right, y up, z forward.
	positions: Float32Array;
	normals: Float32Array;
	uvs: Float32Array;
	// Second UV set. All zero when the model has no second set.
	uv1: Float32Array;
	groups: { texture: string; material: string; indices: Uint32Array }[];
	land: Float32Array;
	contact: Float32Array;
	// placement = slope: the game skews the model with the slope of the terrain.
	slope: boolean;
}

// A model material (RVMAT). Stage n is stages[n]. See rvmat::Material in the core library.
export interface Material {
	pixelShader: string;
	// renderFlags[] of the RVMAT, for example NoZWrite (glass, decals: blended).
	renderFlags: string[];
	// ambient[], diffuse[], forcedDiffuse[], emmisive[] (4 values each).
	ambient: number[];
	diffuse: number[];
	forced: number[];
	emissive: number[];
	stages: { texture: string; uvSource: string; aside: number[]; up: number[]; pos: number[] }[];
}

export interface Dds {
	dxt5: boolean;
	// The PAA flag tells that the texture has alpha (see paa.rs).
	alpha: boolean;
	mips: { width: number; height: number; data: Uint8Array }[];
}

export function parseMesh(b: ArrayBuffer): Mesh {
	const d = new DataView(b);
	const n = d.getUint32(0, true);
	const g = d.getUint32(4, true);
	let o = 8;
	const f = (count: number) => {
		const a = new Float32Array(b, o, count);
		o += count * 4;
		return a;
	};
	const min = f(3);
	const max = f(3);
	const offset = f(3);
	const positions = f(n * 3);
	const normals = f(n * 3);
	const uvs = f(n * 2);
	const uv1 = f(n * 2);
	// 1 for a vertex on the terrain surface (decals), else 0.
	const land = f(n);
	const groups = [];
	const text = () => {
		const len = d.getUint32(o, true);
		const t = new TextDecoder().decode(new Uint8Array(b, o + 4, len));
		o += 4 + Math.ceil(len / 4) * 4;
		return t;
	};
	for (let i = 0; i < g; i++) {
		const count = d.getUint32(o, true);
		o += 4;
		const texture = text();
		const material = text();
		groups.push({ texture, material, indices: new Uint32Array(b, o, count) });
		o += count * 4;
	}
	// LandContact points (model space) of a model that the game skews with the terrain under them (a placement other than slope).
	const k = d.getUint32(o, true);
	o += 4;
	const contact = f(k * 3);
	const slope = d.getUint32(o, true) === 1;
	return { min, max, offset, positions, normals, uvs, uv1, groups, land, contact, slope };
}

export function parseDds(b: ArrayBuffer): Dds {
	const d = new DataView(b);
	const count = d.getUint32(4, true);
	const mips = [];
	let o = 8;
	for (let i = 0; i < count; i++) {
		const size = d.getUint32(o + 4, true);
		mips.push({ width: d.getUint16(o, true), height: d.getUint16(o + 2, true), data: new Uint8Array(b, o + 8, size) });
		o += 8 + size;
	}
	const format = d.getUint32(0, true);
	return { dxt5: (format & 0xff) === 5, alpha: (format & 0x100) !== 0, mips };
}

// The models of the folders: key, game path of each key, textures, duplicates, and the object catalog of the mod configs (see modeltree.ts).
// The core lists only the folders that changed after the last scan (scan cache). `full` lists all folders again (the Rescan button).
export const scanModels = (roots: string[], full = false) => invoke<{ keys: string[]; paths: string[]; textures: number; duplicates: [string, string[]][]; catalog: { cats: Record<string, string>; subs: Record<string, string>; entries: string[][] }; notes: string[] }>("scan_models", { roots, full });
export const loadMesh = async (name: string, low: boolean) => parseMesh(await invoke<ArrayBuffer>("model_mesh", { name, low }));
export const loadDds = async (path: string) => parseDds(await invoke<ArrayBuffer>("texture", { path }));
// The loaded textures whose file changed since the load (see ModelLibrary).
export const texturesChanged = () => invoke<string[]>("textures_changed");
export const loadMaterial = (path: string) => invoke<Material>("material", { path });

// A Terrain Builder project: settings and the paths of the imported files. See alb::Tv4p in the core library.
export interface Project {
	name: string;
	// Name of the map frame (often the world class of the map).
	frameName: string;
	mapFrame: number[];
	wrpFolder: string;
	layersCfg: string;
	textureLayer: number;
	tilePx: number;
	overlapPx: number;
	metersPerPx: number;
	heightmap: string;
	satellite: string;
	mask: string;
	// Template libraries (.tml), relative to the project folder.
	libs: string[];
	// The exported WRP, when the file exists.
	wrp: string | null;
}

export const loadProject = (path: string) => invoke<Project>("open_tv4p", { path });
// The object layers and the shape layers of a TB project (see open_tb_layers in main.rs). `values`: 7 for each object (x and y in map
// meters, yaw, pitch, roll, scale, and z of TB), `model`: the index in `models` of each object. The objects are in the order of `layers`.
// The position is the model origin. `centers` has the center (x, z) that TB keeps for each model.
export interface TbLayers {
	layers: { name: string; visible: boolean; locked: boolean; count: number }[];
	models: string[];
	centers: [number, number][];
	// Objects with a template that no library has (not in `values`).
	unknown: number;
	libs: string[];
	shapes: { name: string; shapes: [ShpKind, ShpShape][] }[];
	errors: string[];
	values: Float32Array;
	model: Uint32Array;
}
// The model paths of the templates in TB template libraries (.tml), each path one time.
export const tmlModels = (paths: string[]) => invoke<string[]>("tml_models", { paths });
export const loadTbLayers = async (path: string, templates: string, xll: number, yll: number): Promise<TbLayers> => {
	const r = await invoke<Omit<TbLayers, "values" | "model">>("open_tb_layers", { path, templates, xll, yll });
	const n = r.layers.reduce((a, l) => a + l.count, 0);
	if (!n) return { ...r, values: new Float32Array(), model: new Uint32Array() };
	const b = await resultRange(0, n * 32);
	return { ...r, values: new Float32Array(b, 0, n * 7), model: new Uint32Array(b, n * 28, n) };
};
export const readText = (path: string) => invoke<string>("read_text", { path });
export const writeText = (path: string, text: string) => invoke<void>("write_text", { path, text });
// Layer mask of the mask painter. A pixel value is an index in `colors`. 255 is outside the image.
export interface MaskInfo {
	width: number;
	height: number;
	colors: [number, number, number][];
	// Layer name of each palette color.
	names: string[];
	// Pixels that were not an exact palette color. They got the nearest color.
	inexact: number;
	warnings: string[];
}

// Changed area: x0, y0, x1, y1 in mask pixels (x1 and y1 not included). Row 0 is the north row.
export type Rect = [number, number, number, number];

export const maskOpen = (path: string, layersCfg: string) => invoke<MaskInfo>("mask_open", { path, layersCfg });
// Separate import of layers.cfg and of the source mask image (see mask_src.rs in the core library). The mask of the painter stays the same
// until maskBuild.
export type RGB = [number, number, number];
export interface CfgInfo {
	colors: RGB[];
	names: string[];
	warnings: string[];
}
export interface MaskCheck {
	total: number;
	// Image colors that are palette colors. `entry`: index in the palette.
	matched: { color: RGB; count: number; entry: number }[];
	// Image colors that are not palette colors, the most frequent first. `nearest`: palette index (CIELAB), `dist`: delta E.
	unknown: { color: RGB; count: number; nearest: number; dist: number }[];
	// Palette indices that the image does not use.
	unused: number[];
}
export interface ColorMove {
	from: RGB;
	to: RGB;
	count: number;
}
export interface CleanPlan {
	main: [RGB, number][];
	moves: ColorMove[];
	kept: number;
	kept_px: number;
}
export const maskLoadCfg = (path: string) => invoke<CfgInfo>("mask_load_cfg", { path });
export const maskLoadImage = (path: string) => invoke<{ width: number; height: number; colors: number }>("mask_load_image", { path });
// Take the image of maskLoadImage away again. The source image is then the open mask.
export const maskDropImage = () => invoke<void>("mask_drop_image");
export const maskCheck = () => invoke<MaskCheck>("mask_check");
export const maskRemap = (moves: ColorMove[]) => invoke<number>("mask_remap", { moves });
export const maskCleanPlan = (tolerance: number, minShare: number) => invoke<CleanPlan>("mask_clean_plan", { tolerance, minShare });
// Group the image colors into a number of groups at most (see Source::group_plan). `kept` and `kept_px` are 0.
export const maskGroupPlan = (groups: number) => invoke<CleanPlan>("mask_group_plan", { groups });
// Change the layers of the open mask, as one undo step: `map` is the new palette index of each palette index. Null: no change.
export const maskRemapLayers = (map: number[]) => invoke<Rect | null>("mask_remap_layers", { map });
// The number of pixels of each palette index of the open mask.
export const maskCounts = () => invoke<number[]>("mask_counts");
// Write a new layers.cfg (see layers_cfg::write): the class name, the material (RVMAT game path), and the legend colors of each layer.
export const layersCfgWrite = (path: string, layers: { name: string; material: string; colors: RGB[] }[]) => invoke<void>("layers_cfg_write", { path, layers });
// The ground textures in the model folders, for the mask layers (see ground.ts).
export const groundTextures = () => invoke<GroundTexture[]>("ground_textures");
// Give the open mask the palette of the open layers.cfg. `map`: the new index of each old index, or null.
export const maskSetPalette = (map: (number | null)[]) => invoke<MaskInfo>("mask_set_palette", { map });
// A small picture of a texture (game path), with `size` pixels or more on the longer edge.
export const textureThumb = async (path: string, size: number) => {
	const b = await invoke<ArrayBuffer>("texture_thumb", { path, size });
	const [w, h] = new Uint32Array(b, 0, 2);
	return new ImageData(new Uint8ClampedArray(b, 8, w * h * 4), w, h);
};
export const maskBuild = () => invoke<MaskInfo>("mask_build");
// Ground detail textures of layers.cfg (see layer_detail in main.rs): the _co texture of each layer, the layer of each palette color.
// Close the open map in the core (see reset_state in main.rs).
export const pathsExist = (paths: string[]) => invoke<boolean[]>("paths_exist", { paths });
// Make a folder (and the folders above it). No error when it is there already.
export const makeFolder = (path: string) => invoke<void>("make_folder", { path });
export const dirExists = async (path: string) => (await pathsExist([path]))[0];
// The count of the undo steps that the core removed from each image (memory limit). See Editor.trimImages.
// The undo memory limits in MB of the satellite image, the mask, and the heights (Settings tab).
export const setUndoLimits = (satMb: number, maskMb: number, heightsMb: number) => invoke<void>("set_undo_limits", { satMb, maskMb, heightsMb });
export const undoDropped = () => invoke<{ mask: number | null; sat: number | null; heights: number | null }>("undo_dropped");
export const resetState = () => invoke<void>("reset_state");
// config: the text of the map config.cpp (the Config tab before a save). Without it, the core reads config.cpp from the disk.
// ground: the text of layers.cfg, and the new ground textures that are not saved yet (Config tab, Ground page).
// `noRvmat`: the layers whose RVMAT is not on the disk, but the texture with the same name is (the view uses it).
// `target`: the _co texture of each layer after the save. `co`: the file that has the picture now.
export const layerDetail = (layersCfg: string, config?: string, ground?: { text: string; copies: Record<string, string> }) => invoke<{ co: string[]; target: string[]; names: string[]; materials: string[]; palette: number[]; diffuse: number; repeat: number; missing: string[]; noRvmat: string[]; mid: string; blend: [number, number]; water: number[] | null; clutter: { layers: ClutterItem[][]; grid: number | null } | null }>("layer_detail", { layersCfg, config, text: ground?.text, copies: ground?.copies });
export const maskRegion = async (level: number, x: number, y: number, w: number, h: number) => new Uint8Array(await invoke<ArrayBuffer>("mask_region", { level, x, y, w, h }));
// Color -1 is erase (back to the imported mask).
// Lines through the points. One point paints one dab.
export const maskPaint = (points: number[][], radius: number, hardness: number, opacity: number, color: number, seed: number) =>
	invoke<Rect | null>("mask_paint", { points, radius, hardness, opacity, color, seed });
export const maskEndStroke = () => invoke<void>("mask_end_stroke");
export const maskFill = (x: number, y: number, color: number) => invoke<Rect | null>("mask_fill", { x, y, color });
export const maskPolygon = (points: number[][], color: number) => invoke<Rect | null>("mask_polygon", { points, color });
export const maskUndo = (redo: boolean) => invoke<Rect | null>("mask_undo", { redo });
export const maskExport = (path: string) => invoke<void>("mask_export", { path });

// Settings of one object fill. See fill::Settings in the core library. Distances in meters, angles in degrees.
export interface FillSettings {
	weights: number[];
	density: number;
	spacing: number;
	randomYaw: boolean;
	scale: [number, number];
	// The scale of each recipe model: it multiplies the random scale (the core gets `sizes` and `crowns` with it).
	scales: number[];
	tilt: boolean;
	// Largest random lean in degrees. 0 is off.
	lean: number;
	seed: number;
	colors: number[];
	inset: number;
	feather: number;
	noiseScale: number;
	noise: number;
	maxSlope: number;
	minHeight: number;
	maxHeight: number;
	noWater: boolean;
	// Existing objects: turned rectangles on the ground. Center x, y (local meters), unit vector of the first side, half sizes along and across it.
	avoid: number[][];
	gap: number;
	// Shape lines: start x, y, end x, y, and an extra distance (half the road width). Polygons to keep out of. See Editor.avoidShapes.
	lines: number[][];
	rings: number[][][];
	shapeGap: number;
	// Add the size of the new object to the distances (crown radius and the tilt of its top). Sizes: crown radius and height of each recipe model.
	ownSize: boolean;
	sizes: number[][];
	// The distance between two objects comes from their crowns (not from `spacing`): how much the crowns can overlap (0 to 1), and the
	// mean crown radius and the tier (0 large tree, 1 small tree, 2 bush) of each recipe model. See fillrules.ts.
	crownSpacing: boolean;
	overlap: number;
	crowns: number[];
	tiers: number[];
	// For each recipe model, the index of the first model of the same species: they share their patches (see speciesList).
	species: number[];
	// Patches: how much each species grows in areas of its own (0 to 1), and the size of the patches. Edge bushes: 2 is three times the
	// density of the bushes at the edge of the area, across the edge width. Only with crown spacing.
	patches: number;
	patchSize: number;
	edgeBushes: number;
	edgeWidth: number;
	// Only the objects in this rectangle (west, south, east, north in local meters), for the live preview.
	window?: number[];
}

// Placed objects: 7 values for each object: x, y, yaw, pitch, roll, scale, and the recipe entry.
export interface FillResult {
	count: number;
	truncated: boolean;
	// Objects of the density that found no free place.
	missed: number;
	values: Float32Array;
	entries: Uint32Array;
}

// polygon: the fill area in local meters instead of the mask colors.
export const fillEstimate = (settings: FillSettings, polygon?: number[][]) => invoke<number>("fill_estimate", { settings, polygon });
// The patches of the recipe models for the scatter brush: see patchShare in fillrules.ts.
export interface PatchMix {
	offsets: number[];
	parts: number[];
}
export const fillPatches = (settings: FillSettings) => invoke<PatchMix>("fill_patches", { settings });
export async function fillRun(settings: FillSettings, limit: number, polygon?: number[][]): Promise<FillResult> {
	const b = await invoke<ArrayBuffer>("fill_run", { settings, limit, polygon });
	const d = new DataView(b);
	const count = d.getUint32(0, true);
	return { count, truncated: d.getUint32(4, true) === 1, missed: d.getUint32(8, true), values: new Float32Array(b, 12, count * 7), entries: new Uint32Array(b, 12, count * 7) };
}

// Satellite painter. The image stays in the Rust core. Region pixels are RGBA, alpha 0 is outside the image.
export type SatTool = "color" | "clone" | "smooth" | "texture";
export const satOpen = async (path: string) => {
	const [width, height] = await invoke<[number, number]>("sat_open", { path });
	return { width, height };
};
// Scale the open image to size x size pixels: the satellite image bilinear (larger) or with the mean of the pixels (smaller), the mask
// with the nearest neighbor. The undo steps of the image go.
export const satResize = (size: number) => invoke<void>("sat_resize", { size });
export const maskResize = (size: number) => invoke<void>("mask_resize", { size });
// The preview of the satout border at the south-east map corner: size x size RGBA pixels (see satout_preview in main.rs).
export const satoutPreview = async (path: string, fadePx: number, size: number) => new Uint8Array(await invoke<ArrayBuffer>("satout_preview", { path, fadePx, size }));
export const satRegion = async (level: number, x: number, y: number, w: number, h: number) => new Uint8Array(await invoke<ArrayBuffer>("sat_region", { level, x, y, w, h }));
// Offset: source minus destination, for the clone tool.
export const satPaint = (points: number[][], radius: number, hardness: number, opacity: number, tool: SatTool, color: number[], offset: number[]) =>
	invoke<Rect | null>("sat_paint", { points, radius, hardness, opacity, tool, color, offset });
export const satEndStroke = () => invoke<void>("sat_end_stroke");
// The mean color (r, g, b, 0 to 255) of a texture (game path).
export const textureMean = (path: string) => invoke<[number, number, number]>("texture_mean", { path });
// Color change of the satellite image (see sat::Adjust): hue in degrees, the others -1 to 1.
export interface SatAdjust {
	hue: number;
	saturation: number;
	lightness: number;
	brightness: number;
	contrast: number;
}
// `all` changes the whole image, then `layers` (one value for each palette index) the pixels of each mask layer. soft:
// the change of a layer fades out over this number of image pixels on the two sides of its border. Set: the preview in the views. Apply: one undo step, and the preview ends.
export const satColorsSet = (all: SatAdjust, layers: SatAdjust[], soft: number) => invoke<Rect | null>("sat_colors_set", { all, layers, soft });
export const satColorsApply = (all: SatAdjust, layers: SatAdjust[], soft: number) => invoke<Rect | null>("sat_colors_apply", { all, layers, soft });
export const satUndo = (redo: boolean) => invoke<Rect | null>("sat_undo", { redo });
export const satPick = (x: number, y: number) => invoke<[number, number, number]>("sat_pick", { x, y });
// One repeat of the texture covers size x size pixels of the satellite image.
export const satTexture = (path: string, size: number) => invoke<[number, number]>("sat_texture", { path, size });
export const satExport = (path: string) => invoke<void>("sat_export", { path });

// Height editor. The heights stay in the Rust core. Positions are local meters, areas are cells (row 0 is the north row).
export type HeightTool = "raise" | "lower" | "smooth" | "flatten" | "plane" | "noise";
// value: the height of flatten, or the noise size in meters. plane: x, y, height of two points.
export const heightPaint = (points: number[][], radius: number, hardness: number, strength: number, tool: HeightTool, value: number, plane: number[], seed: number) =>
	invoke<Rect | null>("height_paint", { points, radius, hardness, strength, tool, value, plane, seed });
export const heightEndStroke = () => invoke<void>("height_end_stroke");
export const heightUndo = (redo: boolean) => invoke<Rect | null>("height_undo", { redo });
// `before`: the heights before the last undo step.
export const heightRegion = async (r: Rect, before = false) => new Float32Array(await invoke<ArrayBuffer>("height_region", { c0: r[0], r0: r[1], w: r[2] - r[0], h: r[3] - r[1], before }));
export const heightPick = (x: number, y: number) => invoke<number>("height_pick", { x, y });
export const heightStampLoad = (path: string) => invoke<[number, number]>("height_stamp_load", { path });
// The stamp covers size x size meters. Each cell gets height meters times the stamp value: added, or (max) raised to it.
export const heightStamp = (x: number, y: number, size: number, height: number, max: boolean) => invoke<Rect | null>("height_stamp", { x, y, size, height, max });
// decimals null: as in the source ASC.
// Blend brush. The reference heightmap (ASC or TER): its size, its corner, and a smaller copy for the preview (pw x ph, row 0 is the north row).
export type ReferenceInfo = { ncols: number; nrows: number; cell: number; xll: number; yll: number; pw: number; ph: number; preview: number[] };
// The place of the reference: its middle (local meters), the turn (degrees, counterclockwise), the scale, and the height offset (meters).
export type RefPlace = { x: number; y: number; turn: number; scale: number; offset: number };
export const heightReferenceLoad = (path: string) => invoke<ReferenceInfo>("height_reference_load", { path });
// Paint lines of dabs that blend the terrain to the reference. Strength 0 to 1.
export const heightBlend = (points: number[][], radius: number, hardness: number, strength: number, place: RefPlace) => invoke<Rect | null>("height_blend", { points, radius, hardness, strength, place });
// The offset that puts the reference on the terrain: at a point, or (null) the median difference. Null: the reference is not on the map there.
export const heightReferenceOffset = (place: RefPlace, at: number[] | null) => invoke<number | null>("height_reference_offset", { place, at });
// Write a Terragen file. The result is the height step of the file in meters (its values are 16-bit numbers).
export const heightExportTer = (path: string) => invoke<number>("height_export_ter", { path });
export const heightExport = (path: string, decimals: number | null) => invoke<void>("height_export", { path, decimals });

// False when the IPC of this session is in the slow JSON mode: after one failed IPC request, Tauri sends all commands as JSON until
// the tool starts again. Everything still works, but large transfers are very slow then.
export const ipcFast = () => invoke<boolean>("ipc_fast", new Uint8Array([1]));
// Files of the project. write_bytes writes a temporary file first, then renames it.
// A large file goes in parts of PART bytes. One IPC message of hundreds of MB can stop the WebView2 browser process (out of memory, 0xE0000008).
const PART = 32 << 20;
export async function readBytes(path: string): Promise<Uint8Array> {
	const parts: Uint8Array[] = [];
	for (;;) {
		const b = new Uint8Array(await invoke<ArrayBuffer>("read_bytes", { path, offset: parts.length * PART, len: PART }));
		parts.push(b);
		if (b.length < PART) break;
	}
	if (parts.length === 1) return parts[0];
	const out = new Uint8Array(parts.reduce((n, b) => n + b.length, 0));
	let o = 0;
	for (const b of parts) {
		out.set(b, o);
		o += b.length;
	}
	return out;
}
export async function writeBytes(path: string, bytes: Uint8Array): Promise<void> {
	const headers = { path: encodeURIComponent(path) };
	if (bytes.length <= PART) return invoke<void>("write_bytes", bytes, { headers });
	for (let i = 0; i < bytes.length; i += PART) {
		const part = i === 0 ? "first" : i + PART >= bytes.length ? "last" : "next";
		await invoke<void>("write_bytes", bytes.slice(i, i + PART), { headers: { ...headers, part } });
	}
}
// Start a project save: write the open images that changed. The result is the folder for the other new files. projectCommit moves all
// of them to their places, so a failure during the save does not change the old project. The project file has the name PROJECT_NEW there.
export const PROJECT_NEW = "project.ttproj";
export const projectSave = (dir: string) => invoke<string>("project_save", { dir });
export const projectCommit = (dir: string, from: string, path: string) => invoke<void>("project_commit", { dir, from, path });
// Before a project is opened: complete a save that stopped between its last steps.
export const projectFinish = (dir: string) => invoke<void>("project_finish", { dir });
// The time of the last change of each file in ms (null: no file).
export const fileTimes = (paths: string[]) => invoke<(number | null)[]>("file_times", { paths });
export const projectHeights = async (dir: string) => parseAsc(await invoke<ArrayBuffer>("project_heights", { dir }));
export const projectSaved = (dir: string) => invoke<void>("project_saved", { dir });

// Shape actions. Mask positions are mask pixels, height positions local meters.
export const maskBand = (points: number[][], half: number, feather: number, color: number, seed: number) => invoke<Rect | null>("mask_band", { points, half, feather, color, seed });
export const heightOffset = (dh: number) => invoke<Rect | null>("height_offset", { dh });
// Set the heights of the Deformer edits in a mission.sqm (text or binarized). One undo step.
// The changes (new height minus old height, meters) are of the points on the map. `outside`: points that are not on the heightmap.
export interface DeformerResult {
	rect: Rect | null;
	points: number;
	outside: number;
	min: number;
	max: number;
	mean: number;
}
export const heightDeformer = (path: string) => invoke<DeformerResult>("height_deformer", { path });
// An Eden mission (see mission.rs in the core). Positions: x, up, y (Arma order) of the model center. Angles: TB angles, degrees.
export interface MissionObject {
	cls: string;
	layer: string;
	pos: number[];
	yaw: number;
	pitch: number;
	roll: number;
	scale: number;
}
// A Hide Terrain Objects module: center, half sizes, direction (degrees), rectangle or ellipse, category bits.
export interface MissionHide {
	x: number;
	y: number;
	a: number;
	b: number;
	yaw: number;
	rect: boolean;
	filter: number;
}
export interface Mission {
	objects: MissionObject[];
	hides: MissionHide[];
	deformer: boolean;
}
export const missionRead = (path: string) => invoke<Mission>("mission_read", { path });
// The `map` property of each model (lower case), null when the model is not in the model folders or has none.
// For each model path: the path of the file with the same name that the view shows, when no file is at the path (see objdb.rs).
export const modelsOtherPath = (names: string[]) => invoke<(string | null)[]>("models_other_path", { names });
export const modelMapTypes = (names: string[]) => invoke<(string | null)[]>("model_map_types", { names });
// A road on the map (its curve in local meters, and its width in meters).
export interface RoadBed {
	line: number[][];
	width: number;
}
// The ground goes to the level of objects: a flat pad under each convex outline (local meters), with a feather outside. One undo step.
// The ground on `roads` does not change (see roadBeds; an empty list: the roads are not kept). `free`: the levels can move too, so that the slopes between near objects are
// as small as possible. Gives the changed area and the level of each pad.
export const heightPads = (pads: { ring: number[][]; level: number }[], grow: number, feather: number, free: boolean, roads: RoadBed[]) => invoke<[Rect | null, number[]]>("height_pads", { pads, grow, feather, free, roads });
// Flatten each polygon (local meters) to a height (null: its mean height), with a feather outside. One undo step.
export const heightFlattenPolygons = (rings: number[][][], target: number | null, feather: number) => invoke<Rect | null>("height_flatten_polygons", { rings, target, feather });
// Flatten the ground under new buildings (convex outlines, local meters): nearly flat up to `margin` meters from each one, where
// the next building leaves space for it. The ground on `roads` does not change (see roadBeds; an empty list: the roads are not kept). One undo step.
export const heightFlattenBuildings = (rings: number[][][], margin: number, feather: number, roads: RoadBed[]) => invoke<Rect | null>("height_flatten_buildings", { rings, margin, feather, roads });
// The same for whole plots: the ground in the outline of each plot and under its buildings is one flat area. The ground on `roads` in a
// plot does not change.
export const heightFlattenLots = (lots: { ring: number[][]; buildings: number[][][] }[], margin: number, feather: number, roads: RoadBed[]) => invoke<Rect | null>("height_flatten_lots", { lots, margin, feather, roads });
// Paint the inside of each polygon (mask pixels) with a palette index. One undo step.
// Paint the satellite image under the last mask change: each palette index gets its texture (game path, "" for none), repeated each
// `repeat` image pixels; erased pixels get the imported image. One undo step.
export const satFromMask = (textures: string[], repeat: number) => invoke<Rect | null>("sat_from_mask", { textures, repeat });
// Paint the satellite image with the ground texture of the mask layer of each pixel: inside the polygons (image pixels), or everywhere (null).
// `ragged`: the borders between the layers go in and out by this number of image pixels.
export const satPaintMask = (textures: string[], repeat: number, ragged: number, rings: number[][][] | null) => invoke<Rect | null>("sat_paint_mask", { textures, repeat, ragged, rings });
// The satellite blend staging layer (see maskblend.rs in the core): the blend of each palette index, and the opacity of the layer.
export type BlendMode = "normal" | "multiply" | "overlay" | "softLight" | "detail" | "color";
export interface LayerBlend {
	opacity: number;
	mode: BlendMode;
}
export const maskBlendSet = (textures: string[], repeat: number, layers: LayerBlend[], opacity: number, on: boolean) => invoke<Rect | null>("mask_blend_set", { textures, repeat, layers, opacity, on });
export const maskBlendApply = () => invoke<Rect | null>("mask_blend_apply");
// The limits of the next paint step of the mask (limits.rs). An erase has no limits.
// rules: a range is [from, to], null is no limit. lines: null keeps the lines of the last call. tiles: no more than 6 layers in each game tile.
export interface LimitRules {
	height: (number | null)[];
	slope: (number | null)[];
	relief: (number | null)[];
	reliefRadius: number;
	catchment: (number | null)[];
	sea: (number | null)[];
	lines: (number | null)[];
	ragged: number;
}
export interface LimitLine {
	points: number[][];
	half: number;
}
export const maskLimits = (rules: LimitRules | null, lines: LimitLine[] | null, tiles: { tilePx: number; overlapPx: number; layersCfg: string } | null) => invoke<void>("mask_limits", { rules, lines, tiles });
// The game tiles (column, row) with 6 layers that the paint did not go into, since maskLimits.
export const maskRefused = () => invoke<number[][]>("mask_refused");
// Paint each pixel that the limits allow. One undo step.
export const maskByRules = (color: number) => invoke<Rect | null>("mask_by_rules", { color });
// The outline of the mask region at a pixel: pixel corners (x right, y down), clockwise. See Mask::outline in the core library.
export const maskOutline = (x: number, y: number) => invoke<number[][]>("mask_outline", { x, y });
export const maskPolygons = (rings: number[][][], color: number) => invoke<Rect | null>("mask_polygons", { rings, color });
// The layers of one game tile (see tiles::TileLayers in the core library). A tile can have 6 layers at most.
export interface TileLayers {
	// Column from the west and row from the north, as in the file name M_<tx>_<ty>_lca.png.
	tx: number;
	ty: number;
	// The image pixels of the tile (x0, y0, x1, y1; row 0 is the north row).
	rect: Rect;
	// Layer number and pixel count, the most pixels first.
	layers: [number, number][];
}
export interface TileCheck {
	// Layer names of layers.cfg (index: layer number).
	names: string[];
	tiles: TileLayers[];
}
export const maskTileCheck = (tilePx: number, overlapPx: number, layersCfg: string) => invoke<TileCheck>("mask_tile_check", { tilePx, overlapPx, layersCfg });
// Fix the tiles with more than 6 layers (one undo step). With `tile` and `layers`: replace these layers in one tile. Without them: replace
// the layers with the fewest pixels in each tile with too many layers. `left`: the tiles that still have too many.
export const maskTileFix = (tilePx: number, overlapPx: number, layersCfg: string, tile: [number, number] | null, layers: number[] | null) =>
	invoke<{ rect: Rect | null; left: TileLayers[] }>("mask_tile_fix", { tilePx, overlapPx, layersCfg, tile, layers });
// A building model (see building.rs). Centered model space: x right, z forward. Front: degrees clockwise from +z (0, 90, 180, 270).
export interface BuildingInfo {
	// min x, min z, max x, max z of the geometry LOD.
	footprint: number[];
	// The convex hull [x, z] of the visual LOD (empty without a visual LOD).
	outline: number[][];
	doors: number[][];
	front: number;
	frontFrom: string;
	// Triangles of the roadway LOD ([x, z] corners). Empty without a roadway LOD.
	roadway: number[][][];
	// The height (y) of each corner of `roadway`.
	roadwayH: number[][];
	// Snap points [x, y, z] (snap_N selections) of modular pieces.
	snaps: number[][];
	// The AI positions [x, y, z] (posN selections of the Paths LOD).
	pos: number[][];
	// The convex solid parts of the geometry LOD: the planes [nx, ny, nz, d] of each part (a point p is inside when n * p <= d for all).
	solids?: number[][][];
	// The height (y) of the ground: the origin of the model.
	ground?: number;
	// The named property `map` of the geometry LOD (rock, wall, fence, house, ...).
	map?: string;
}
export const buildingInfo = (name: string) => invoke<BuildingInfo>("building_info", { name });
// Cut or fill along lines (one undo step). maxSlope and maxTilt are fractions (0.12 is 12 %), 0 for no limit and flat across. The ground
// in the outlines `keep` does not change (see Editor.buildingsNear).
export const heightRoad = (lines: number[][][], width: number, feather: number, smooth: number, maxSlope: number, maxTilt: number, keep: number[][][]) => invoke<Rect | null>("height_road", { lines, width, feather, smooth, maxSlope, maxTilt, keep });
// The same for drives: each line goes from a road to a flat plot, and meets their heights. The ground on the roads `beds` and in the
// outlines `keep` does not change.
export const heightDrives = (lines: number[][][], width: number, feather: number, smooth: number, maxSlope: number, maxTilt: number, keep: number[][][], beds: RoadBed[]) => invoke<Rect | null>("height_drives", { lines, width, feather, smooth, maxSlope, maxTilt, keep, beds });
// Shapefiles. The coordinates are TB coordinates (with the map offset).
export type ShpKind = "point" | "line" | "polygon";
export interface ShpShape {
	parts: number[][][];
	props: [string, string][];
}
export const shpWrite = (path: string, kind: ShpKind, shapes: ShpShape[]) => invoke<void>("shp_write", { path, kind, shapes });
export const shpRead = (path: string) => invoke<{ kind: ShpKind; shapes: ShpShape[] }>("shp_read", { path });
// Road types of RoadsLib.cfg. Road type n is the line with the property ID = n.
export interface RoadType {
	id: number;
	width: number;
	texture: string;
	endTexture: string;
	material: string;
	map: string;
	color: [number, number, number, number] | null;
}
export const roadsRead = (path: string) => invoke<{ types: RoadType[]; warnings: string[] }>("roads_read", { path });
// Export for the game (see game_export in main.rs). `objects` is the object data of GameExport.objectBytes.
export interface GameReport {
	pngs: string[];
	lines: string[];
}
// Large object data goes in parts of PART bytes (game_export_part), as in writeBytes.
export async function gameExport(settings: Record<string, unknown>, objects: Uint8Array): Promise<GameReport> {
	const headers = { settings: encodeURIComponent(JSON.stringify(settings)) };
	if (objects.length <= PART) return invoke<GameReport>("game_export", objects, { headers });
	for (let i = 0; i < objects.length; i += PART) await invoke<void>("game_export_part", objects.slice(i, i + PART), { headers: i === 0 ? { first: "1" } : {} });
	return invoke<GameReport>("game_export", new Uint8Array(0), { headers: { ...headers, parts: "1" } });
}
// Imprint the objects on the satellite image or the mask, or their shade into the shade layer (see imprint in main.rs). `objects` is
// the object data of GameExport.objectBytes. The result: the changed area, the models that did not load or show nothing from above,
// and for the shade: the objects lower than the minimum height, and the object count of the layer.
export interface Imprinted {
	rect: Rect | null;
	failed: string[];
	skipped: number;
	objects: number;
}
// The shade layer (staging): blur in pixels, opacity 0 to 1, and true for each mask palette index where the shade does not go.
// The rect is the area of the preview to show again.
export const shadeSet = (blur: number, opacity: number, exclude: boolean[]) => invoke<{ rect: Rect | null; objects: number }>("shade_set", { blur, opacity, exclude });
// Paint the shade layer on the satellite image (one undo step) and clear it. The result is the changed area.
export const shadeApply = () => invoke<Rect | null>("shade_apply");
export const shadeClear = () => invoke<Rect | null>("shade_clear");
export async function imprint(settings: Record<string, unknown>, objects: Uint8Array): Promise<Imprinted> {
	const headers = { settings: encodeURIComponent(JSON.stringify(settings)) };
	if (objects.length <= PART) return invoke<Imprinted>("imprint", objects, { headers });
	for (let i = 0; i < objects.length; i += PART) await invoke<void>("game_export_part", objects.slice(i, i + PART), { headers: i === 0 ? { first: "1" } : {} });
	return invoke<Imprinted>("imprint", new Uint8Array(0), { headers: { ...headers, parts: "1" } });
}
// Convert the tile PNG files of the layers folder to PAA (see paaconv.rs). `force`: also the files with an up-to-date PAA.
export interface PaaReport {
	found: number;
	converted: number;
	skipped: number;
	failed: string[];
	seconds: number;
}
// Convert one PNG file to PAA (Pal2PacE writes the PAA next to the PNG).
// exe: the converter program, or an empty text for the writer of the tool.
export const pngToPaa = (exe: string, png: string) => invoke<void>("png_to_paa", { exe, png });
export const layersPaa = (exe: string, dir: string, force: boolean) => invoke<PaaReport>("layers_paa", { exe, dir, force });
// Cancel the long job that runs (fill, imprint, export for the game, model scan). The job then fails with "cancelled".
export const cancelJob = () => invoke<void>("cancel_job");
export const maskEdited = () => invoke<boolean>("mask_edited");

// Least-cost path (lcp.rs). Layers: a cost factor for each mask palette color (0 blocks the layer, a missing value is 1).
export interface PathSettings {
	step: number;
	maxGrade: number;
	slope: number;
	turn: number;
	maxTurn: number;
	water: number;
	sea: number;
	layers: number[];
	margin: number;
}
export interface PathResult {
	points: number[][];
	length: number;
	maxGrade: number;
	cost: number;
}
// The water courses of the terrain (flow.rs), the longest first: the points (local meters) go down to the sea, to the map edge, or to a
// larger course. hectares: the ground that drains to the end of the course.
export interface WaterCourse {
	points: number[][];
	hectares: number;
	length: number;
}
export const waterCourses = (minHa: number, minLength: number) => invoke<WaterCourse[]>("water_courses", { minHa, minLength });
export const pathSegment = (a: number[], b: number[], settings: PathSettings) => invoke<PathResult>("path_segment", { a, b, settings });
