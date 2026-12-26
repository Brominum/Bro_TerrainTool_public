// The ground of the map: one chain for each mask layer. A mask color gives a layer of layers.cfg, the layer gives an RVMAT, the RVMAT gives
// the ground texture, and the file name of the texture gives the surface of config.cpp (sounds, clutter).
// This file reads and edits the text of layers.cfg (all other text stays, see cfgtext.ts), and gives a layer a new texture.
// CfgSurfaces is one list for all maps, and the game finds the surface by the file name of the texture. So a new texture is usually a copy
// with a name of this map (oregon_dirt_co.paa), and not the vanilla file.
import { allman, child, classAt, classes, classText, eolAt, fmtStr, insert, numsOf, parse, rename, replaceValue, setValue, strOf, type CfgNode } from "./cfgtext";
import type { RGB } from "./data";
import { filesMatch, layerClutter, makeSurface, readConfig, uniqueClass, type Vanilla } from "./mapconfig";

export interface CfgLayer {
	name: string;
	material: string;
	colors: RGB[];
}

export interface LayersCfg {
	// The layers in the order of class Layers.
	layers: CfgLayer[];
	// The palette of the mask: the layer name and the color of each color, in the order of class Colors (as layers_cfg.rs).
	palette: Palette;
	errors: string[];
}
export interface Palette {
	names: string[];
	colors: RGB[];
}

// A ground texture of the asset folders (game paths). See Db::ground_textures.
export interface GroundTexture {
	co: string;
	nopx: string;
	rvmat: string | null;
}

// The files of a layer that the next save makes: copies of the two textures, and an RVMAT. `material`: the game path of the RVMAT.
export interface GroundCopy {
	material: string;
	co: string;
	nopx: string;
	rvmat: string;
}

// What one undo step of the Config tab can change.
export interface DocState {
	// config.cpp (with its #include files), and layers.cfg.
	text: string;
	layers: string;
	copies: GroundCopy[];
}

const game = (p: string) => p.trim().replace(/\//g, "\\").replace(/^\\+/, "");
export const sameGame = (a: string, b: string) => game(a).toLowerCase() === game(b).toLowerCase();
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const isColor = (v: number[] | undefined): v is number[] => !!v && v.length >= 3 && v.slice(0, 3).every((x) => x >= 0 && x <= 255);

export function readLayers(text: string): LayersCfg {
	const doc = parse(text);
	const layers: CfgLayer[] = classes(classAt(doc, ["Layers"])).map((c) => ({ name: c.name, material: strOf(child(c, "material", "value")?.value) ?? "", colors: [] }));
	const palette: Palette = { names: [], colors: [] };
	for (const e of classAt(doc, ["Legend", "Colors"])?.children ?? []) {
		const l = layers.find((x) => same(x.name, e.name));
		if (!l || !Array.isArray(e.value)) continue;
		for (const v of e.value) {
			const n = numsOf(v);
			if (!isColor(n)) continue;
			const c = n.slice(0, 3) as RGB;
			l.colors.push(c);
			palette.names.push(l.name);
			palette.colors.push(c);
		}
	}
	return { layers, palette, errors: doc.errors };
}

const layerOf = (text: string, name: string) => {
	const doc = parse(text);
	const c = child(classAt(doc, ["Layers"]), name, "class");
	if (!c) throw `layers.cfg has no layer ${name}`;
	return { doc, c, color: child(classAt(doc, ["Legend", "Colors"]), name, "value") };
};
const hex = (c: RGB) => `#${c.map((v) => v.toString(16).padStart(2, "0")).join("").toUpperCase()}`;
// A comment with the hex color after a color entry (the format of some maps: `x[] = {{55, 80, 0}}; // #375000`).
const HEX = /^([ \t]*\/\/[ \t]*)#[0-9a-f]{6}/i;

export const setMaterial = (text: string, name: string, material: string) => setValue(text, layerOf(text, name).c, "material", fmtStr(material));

export function renameLayer(text: string, name: string, to: string): string {
	if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(to)) throw `Layer name "${to}": use only letters, digits, and _, and do not start with a digit.`;
	if (!same(name, to) && readLayers(text).layers.some((l) => same(l.name, to))) throw `layers.cfg has a layer ${to} already.`;
	const { c, color } = layerOf(text, name);
	// The later position first, so that the other position stays correct.
	for (const n of [c, color].filter((x): x is CfgNode => !!x).sort((a, b) => b.nameStart - a.nameStart)) text = rename(text, n, to);
	return text;
}

// Set color k of a layer. The other colors, the spaces after the commas, and a comment with the hex color stay correct.
export function setColor(text: string, name: string, k: number, color: RGB): string {
	const cfg = readLayers(text);
	if (cfg.palette.colors.some((c, i) => c.join() === color.join() && !same(cfg.palette.names[i], name))) throw `The color ${color.join(", ")} is the color of a different layer.`;
	const colors = [...(cfg.layers.find((l) => same(l.name, name))?.colors ?? [])];
	colors[k] = color;
	const { color: e } = layerOf(text, name);
	if (!e) return addColor(text, name, color);
	const sep = text.slice(e.vStart!, e.vEnd!).includes(", ") ? ", " : ",";
	const next = replaceValue(text, e, `{${colors.map((c) => `{${c.join(sep)}}`).join(sep)}}`);
	const end = next.length - (text.length - e.end);
	return next.slice(0, end) + next.slice(end).replace(HEX, (_, head: string) => head + hex(colors[0]));
}

function addColor(text: string, name: string, color: RGB): string {
	const doc = parse(text);
	const colors = classAt(doc, ["Legend", "Colors"]);
	if (!colors) throw "layers.cfg has no class Legend with a class Colors.";
	return insert(text, colors, `${name}[] = {{${color.join(", ")}}};`);
}

export function addLayer(text: string, name: string, material: string, color: RGB): string {
	const doc = parse(text);
	const layers = classAt(doc, ["Layers"]);
	if (!layers) throw "layers.cfg has no class Layers.";
	return addColor(insert(text, layers, classText(name, "", [`material = ${fmtStr(material)};`], allman(doc))), name, color);
}

export function removeLayer(text: string, name: string): string {
	const { c, color } = layerOf(text, name);
	for (const n of [c, color].filter((x): x is CfgNode => !!x).sort((a, b) => b.start - a.start)) {
		// The line of a color can have a comment with its hex color: it goes too.
		const tail = HEX.exec(text.slice(n.end))?.[0].length ?? 0;
		const [a, b] = [text.lastIndexOf("\n", n.start - 1) + 1, text.indexOf("\n", n.end + tail)];
		const own = !text.slice(a, n.start).trim() && !text.slice(n.end + tail, b < 0 ? undefined : b).trim();
		text = own ? text.slice(0, a) + (b < 0 ? "" : text.slice(b + 1)) : text.slice(0, n.start) + text.slice(n.end + tail);
	}
	return text;
}

// The new palette index of each index of the old palette. First by the layer name (and the place of the color in the layer), so that a
// layer keeps its pixels when its color changes. Then by the color, so that a layer keeps its pixels when its name changes.
// Null: the new palette has no such layer and no such color.
export function paletteMap(old: Palette, now: Palette): (number | null)[] {
	const keys = (p: Palette) => p.names.map((n, i) => `${n.toLowerCase()} ${p.names.slice(0, i).filter((x) => same(x, n)).length}`);
	const [a, b] = [keys(old), keys(now)];
	const map = a.map((k) => b.indexOf(k));
	const used = new Set(map);
	return map.map((m, i) => {
		if (m >= 0) return m;
		const c = now.colors.findIndex((x, k) => !used.has(k) && x.join() === old.colors[i].join());
		return c >= 0 ? c : null;
	});
}

// The name of a new layer: "layer" with the start that all layer names have (Oregon_Dirt, Oregon_Mud: Oregon_layer), else with the map name.
export function newLayerName(names: string[], world: string): string {
	const head = /^.*?_/.exec(names[0] ?? "")?.[0] ?? "";
	return names.length > 1 && head && names.every((n) => n.startsWith(head)) ? `${head}layer` : defaultStem("layer", world);
}

// A mask color that is far from the colors in use.
export function freshColor(used: RGB[]): RGB {
	let best: RGB = [255, 0, 0];
	let far = -1;
	for (const r of [0, 64, 128, 192, 255])
		for (const g of [0, 64, 128, 192, 255])
			for (const b of [0, 64, 128, 192, 255]) {
				const d = Math.min(...used.map((c) => (c[0] - r) ** 2 + (c[1] - g) ** 2 + (c[2] - b) ** 2), Infinity);
				if (d > far) [best, far] = [[r, g, b], d];
			}
	return best;
}

// ---- A new texture for a layer ----

// The file name (without _co.paa) of the texture copy of a layer: the layer name with the name of the map before it, in lower case. A layer
// name that starts with the map name, or with a part of it, stays (Bro_Oregon, Oregon_Dirt: oregon_dirt).
export function defaultStem(layer: string, world: string): string {
	const clean = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
	const [l, w] = [clean(layer).replace(/^gdt_/, ""), clean(world)];
	return [w, ...w.split("_")].some((p) => p && l.startsWith(`${p}_`)) || !w ? l : `${w}_${l}`;
}

// The name of the map for the file names: the world class, else the map folder (bromine\\bro_x\\data: bro_x). `dir`: the folder of layers.cfg.
export const mapNameOf = (world: string | undefined, dir: string) => world || (dir.split("\\").filter((p) => p.toLowerCase() !== "data").pop() ?? "");

// The file name for the new texture of a layer. An RVMAT in the folder of layers.cfg keeps its name when the name has the map name in it
// (layer_01 does not).
export function stemOf(layer: string, material: string, dir: string, map: string): string {
	const m = game(material).toLowerCase();
	const own = m.startsWith(`${dir.toLowerCase()}\\`) ? m.slice(dir.length + 1).replace(/\.rvmat$/, "") : "";
	return /^[a-z0-9_]+$/.test(own) && defaultStem(own, map) === own ? own : defaultStem(layer, map);
}

// The problem of a file name for a texture copy, or "".
export function stemProblem(stem: string, dir: string, layer: string, cfg: LayersCfg, v?: Vanilla): string {
	if (!/^[a-z0-9_]+$/.test(stem)) return "Use only small letters, digits, and _.";
	const other = cfg.layers.find((l) => !same(l.name, layer) && sameGame(l.material, `${dir}\\${stem}.rvmat`));
	if (other) return `The layer ${other.name} uses this name.`;
	const s = v?.surfaces.find((x) => filesMatch(x.files, `${stem}_co.paa`));
	return s ? `The vanilla surface ${s.cls} matches this name. Put the map name before it.` : "";
}

// The RVMAT of a layer (the format of the maps of the user). The game export takes the diffuse and the repeat of the first layer.
export function layerRvmat(nopx: string, co: string, repeat: number, diffuse: number, eol = "\r\n"): string {
	const stage = (n: number, tex: string) => `class Stage${n}\n{\n\ttexture = ${fmtStr(tex)};\n\tuvSource = "tex";\n\tclass uvTransform\n\t{\n\t\taside[] = {${repeat},0,0};\n\t\tup[] = {0,${repeat},0};\n\t\tdir[] = {0,0,${repeat}};\n\t\tpos[] = {0,0,0};\n\t};\n};\n`;
	const d = `{${diffuse},${diffuse},${diffuse},1}`;
	return `ambient[] = {1,1,1,1};\ndiffuse[] = ${d};\nforcedDiffuse[] = {0,0,0,0};\nemmisive[] = {0,0,0,0};\nspecular[] = {0,0,0,0};\nspecularPower = 1;\nPixelShaderID = "NormalMapDiffuse";\nVertexShaderID = "NormalMapDiffuseAlpha";\n${stage(1, nopx)}${stage(2, co)}`.replace(/\n/g, eol);
}

export interface TexturePick {
	layer: string;
	texture: GroundTexture;
	// The file name of the copy, or null to use the RVMAT of the texture as it is.
	stem: string | null;
	// The game path of the folder for the copy (the folder of layers.cfg).
	dir: string;
	repeat: number;
	diffuse: number;
}

// Give a layer a texture. A copy gets an RVMAT, and a surface of this map when no surface of config.cpp matches it: the values and the
// clutter of the surface of the source texture. `missing`: clutter classes that the vanilla configs do not have.
export function pickTexture(s: DocState, p: TexturePick, v?: Vanilla): { state: DocState; missing: string[] } {
	const old = readLayers(s.layers).layers.find((l) => same(l.name, p.layer))?.material ?? "";
	// The copy of the texture before goes when no save made it yet.
	const copies = s.copies.filter((c) => !sameGame(c.material, old));
	const material = p.stem === null ? p.texture.rvmat : `${p.dir}\\${p.stem}.rvmat`;
	if (!material) throw `${p.texture.co} has no RVMAT. Make a copy for this map.`;
	const layers = setMaterial(s.layers, p.layer, material);
	const co = `${p.dir}\\${p.stem}_co.paa`;
	// The texture of the layer itself: there is nothing to copy.
	if (p.stem === null || (sameGame(co, p.texture.co) && p.texture.rvmat)) return { state: { ...s, layers, copies }, missing: [] };
	copies.push({ material, co: p.texture.co, nopx: p.texture.nopx, rvmat: layerRvmat(`${p.dir}\\${p.stem}_nopx.paa`, co, p.repeat, p.diffuse, eolAt(s.layers)) });
	const cfg = readConfig(s.text);
	if (!cfg.world || cfg.surfaces.some((x) => filesMatch(x.files, co))) return { state: { ...s, layers, copies }, missing: [] };
	const from = layerClutter(cfg, [{ name: "", files: [p.texture.co] }], v)[0].surface;
	const cls = uniqueClass(p.layer, [...cfg.surfaces, ...(v?.surfaces ?? [])].map((x) => x.cls));
	const r = makeSurface(s.text, cls, `${p.stem}_*`, from?.cls, v);
	return { state: { text: r.text, layers, copies }, missing: r.missing };
}

// The files that a copy makes: the source and the new file (game paths).
export const copyFiles = (c: GroundCopy): { from: string; to: string }[] => {
	const base = game(c.material).replace(/\.rvmat$/i, "");
	return [
		{ from: c.co, to: `${base}_co.paa` },
		{ from: c.nopx, to: `${base}_nopx.paa` },
	].filter((f) => !sameGame(f.from, f.to));
};
