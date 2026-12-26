// The open map config.cpp of the Config tab: the text in the tool, the text on the disk (at the last read or save), and the model of
// the text (see mapconfig.ts). Each edit is one step of the editor undo list. A save writes <file>.bak (the old file) first.
// The text has the text of the #include files (see cfginclude.ts). A save writes only the files that changed.
// The document also has layers.cfg and the new ground textures of its layers (see ground.ts), so that one edit, one undo step, and one save can
// change all of them.
// Each file stays in its encoding: UTF-8 (with or without BOM), else Latin-1 (one byte for each character).
import { pathsExist, readBytes, writeBytes } from "./data";
import type { Editor } from "./editor";
import { collapseIncludes, expandIncludes, type IncFile } from "./cfginclude";
import { parse, type CfgDoc } from "./cfgtext";
import { readConfig, readVanilla, VANILLA_CONFIGS, type MapConfig, type Vanilla } from "./mapconfig";
import { copyFiles, readLayers, type DocState, type GroundCopy, type LayersCfg } from "./ground";
import { diskPath, samePath, workRoot } from "./mapfiles";
import type { Say } from "./messages";

// The text of a file and its encoding.
interface FileText {
	text: string;
	utf8: boolean;
	bom: boolean;
}

function decode(b: Uint8Array): FileText {
	const bom = b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf;
	const body = bom ? b.subarray(3) : b;
	try {
		return { text: new TextDecoder("utf-8", { fatal: true }).decode(body), utf8: true, bom };
	} catch {
		let s = "";
		for (let i = 0; i < body.length; i += 65536) s += String.fromCharCode(...body.subarray(i, i + 65536));
		return { text: s, utf8: false, bom };
	}
}

function encode(s: string, f: { utf8: boolean; bom: boolean }): Uint8Array {
	if (!f.utf8 && [...s].every((c) => c.charCodeAt(0) < 256)) return Uint8Array.from(s, (c) => c.charCodeAt(0));
	const u = new TextEncoder().encode(s);
	if (!f.bom) return u;
	const out = new Uint8Array(u.length + 3);
	out.set([0xef, 0xbb, 0xbf]);
	out.set(u, 3);
	return out;
}

// The text of a file on the disk now, or null when it does not exist.
async function diskOf(path: string): Promise<string | null> {
	return (await pathsExist([path]))[0] ? decode(await readBytes(path)).text : null;
}

// A file that a save changes: its text on the disk now (null: a new file), its text at the last read, and the new text.
export interface SaveFile {
	path: string;
	disk: string | null;
	read: string | null;
	text: string;
}

// A texture file that a save copies (disk paths). `replaces`: the new file is on the disk already.
export interface SaveCopy {
	from: string;
	to: string;
	replaces: boolean;
}

export type ConfigPage = "names" | "airports" | "ground" | "world" | "outside" | "check";

export class ConfigDoc {
	path: string | null = null;
	text = "";
	// The text of the file at the last read or save.
	disk = "";
	cfg?: MapConfig;
	vanilla?: Vanilla;
	// The parsed vanilla map configs (for the lighting table of the world, see lighting.ts). Empty when P:\a3 has none.
	private vanillaParsed?: CfgDoc[];
	page: ConfigPage = "names";
	// The selected layer of the Ground page (layers.cfg order).
	layer: number | null = null;
	// layers.cfg: its path, the text in the tool, the text on the disk (at the last read or save), and the model of the text.
	layersPath: string | null = null;
	layersText = "";
	private layersDisk = "";
	private layersFile: FileText = { text: "", utf8: true, bom: false };
	layers?: LayersCfg;
	// The ground textures that the next save copies into the map.
	copies: GroundCopy[] = [];
	// Each read of the file is a new generation. An undo step of an older generation does nothing.
	private gen = 0;
	// The #include files (see cfginclude.ts), and the #include lines without a file.
	includes: IncFile[] = [];
	missing: string[] = [];
	// Each file (the main file and the #include files) at the last read or save.
	private files = new Map<string, FileText>();
	onChange?: () => void;
	onError?: Say;

	constructor(private ed: () => Editor | null) {}

	get dirty(): boolean {
		return (!!this.path && this.text !== this.disk) || this.layersDirty;
	}
	get layersDirty(): boolean {
		return !!this.layersPath && (this.layersText !== this.layersDisk || this.copies.length > 0);
	}

	// Read layers.cfg (null: no layers.cfg). The changes of the tool stay when the file on the disk is the same as at the last read, and
	// also without `force` when there are changes.
	async loadLayers(path: string | null, force = false) {
		const f = path && (await pathsExist([path]))[0] ? decode(await readBytes(path)) : null;
		const same = !!f && !!path && !!this.layersPath && samePath(path, this.layersPath);
		if (same && !force && (this.layersDirty || f.text === this.layersDisk)) return;
		this.layersPath = f ? path : null;
		this.layersFile = f ?? { text: "", utf8: true, bom: false };
		this.layersDisk = this.layersFile.text;
		this.gen++;
		this.setState({ text: this.text, layers: this.layersDisk, copies: [] });
	}

	// The text of layers.cfg and the new textures for the 3D view (see layerDetail), when the file on the disk is not the same.
	get ground(): { text: string; copies: Record<string, string> } | undefined {
		return this.layersDirty ? { text: this.layersText, copies: Object.fromEntries(this.copies.map((c) => [c.material.toLowerCase(), c.co])) } : undefined;
	}

	private get state(): DocState {
		return { text: this.text, layers: this.layersText, copies: this.copies };
	}

	private setState(s: DocState) {
		if (s.layers !== this.layersText || !this.layers !== !this.layersPath) this.layers = this.layersPath ? readLayers(s.layers) : undefined;
		this.layersText = s.layers;
		this.copies = s.copies;
		if (s.text !== this.text) this.set(s.text);
		else this.onChange?.();
	}

	// Read the file and its #include files (a missing file gives an empty text: the first save makes it).
	async load(path: string) {
		const files = new Map<string, FileText>();
		const read = async (p: string) => {
			if (!(await pathsExist([p]))[0]) return null;
			const f = decode(await readBytes(p));
			files.set(p, f);
			return f.text;
		};
		const main = (await read(path)) ?? "";
		if (!files.has(path)) files.set(path, { text: "", utf8: true, bom: false });
		const e = await expandIncludes(path, main, read);
		this.path = path;
		this.files = files;
		this.includes = e.files;
		this.missing = e.missing;
		this.disk = e.text;
		this.gen++;
		this.set(e.text);
		if (e.missing.length) this.onError?.(`config.cpp: the tool did not find these #include files: ${e.missing.join(", ")}. Their values are not in the Config tab.`, "warning");
	}

	close() {
		this.path = null;
		this.includes = [];
		this.missing = [];
		this.files.clear();
		this.text = this.disk = "";
		this.cfg = undefined;
		this.gen++;
		this.onChange?.();
	}

	private set(text: string) {
		this.text = text;
		this.cfg = readConfig(text);
		this.onChange?.();
	}

	// Change the text of config.cpp as one undo step. `after` runs after the change, the undo, and the redo (for example to set the selection).
	edit(label: string, f: (text: string) => string, after?: () => void): boolean {
		if (!this.path) {
			this.onError?.("Set the map config.cpp on the Map tab (Map files) first. The Config tab edits it.", "warning");
			return false;
		}
		return this.editAll(label, (s) => ({ ...s, text: f(s.text) }), after);
	}

	// Change config.cpp, layers.cfg, and the new textures as one undo step.
	editAll(label: string, f: (s: DocState) => DocState, after?: () => void): boolean {
		const before = this.state;
		let next: DocState;
		try {
			next = f(before);
		} catch (e) {
			this.onError?.(String(e), "error");
			return false;
		}
		if (next.text === before.text && next.layers === before.layers && next.copies === before.copies) return false;
		const gen = this.gen;
		this.setState(next);
		after?.();
		const ed = this.ed();
		let now = "after";
		ed?.pushStep({
			label: `Config: ${label}`,
			changes: [],
			flip: () => {
				if (gen !== this.gen) return;
				this.setState(now === "after" ? before : next);
				now = now === "after" ? "before" : "after";
				after?.();
			},
		});
		return true;
	}

	// The text files that a save changes: the RVMAT files of the new textures, layers.cfg, config.cpp, and the #include files with a
	// different text now.
	async saveFiles(): Promise<SaveFile[]> {
		const out: SaveFile[] = [];
		for (const c of this.copies) {
			const path = diskPath(c.material);
			const disk = await diskOf(path);
			if (disk !== c.rvmat) out.push({ path, disk, read: disk, text: c.rvmat });
		}
		if (this.layersPath && this.layersText !== this.layersDisk) out.push({ path: this.layersPath, disk: await diskOf(this.layersPath), read: this.layersDisk, text: this.layersText });
		if (!this.path) return out;
		for (const [key, text] of collapseIncludes(this.text, this.includes)) {
			const p = key || this.path;
			const read = this.files.get(p)?.text ?? null;
			if (text !== read) out.push({ path: p, disk: await diskOf(p), read, text });
		}
		return out;
	}

	// The texture files that a save copies.
	async saveCopies(): Promise<SaveCopy[]> {
		const list = this.copies.flatMap(copyFiles).map((f) => ({ from: diskPath(f.from), to: diskPath(f.to) }));
		const ok = await pathsExist(list.map((f) => f.to));
		return list.map((f, i) => ({ ...f, replaces: ok[i] }));
	}

	// Write the changed files. The old file goes to <file>.bak first. Throws when a file changed on the disk after the last read,
	// unless `force`. The textures go first: a missing source texture stops the save before a text file changes.
	async save(force = false): Promise<string> {
		if (!this.path && !this.layersPath) throw "No config.cpp and no layers.cfg is open";
		const [list, copies] = [await this.saveFiles(), await this.saveCopies()];
		if (!force && list.some((f) => f.disk !== null && f.disk !== f.read)) throw "changed";
		const bytes = await Promise.all(copies.map((c) => readBytes(c.from)));
		for (let i = 0; i < copies.length; i++) {
			if (copies[i].replaces) await writeBytes(`${copies[i].to}.bak`, await readBytes(copies[i].to));
			await writeBytes(copies[i].to, bytes[i]);
		}
		for (const f of list) {
			const layers = !!this.layersPath && samePath(f.path, this.layersPath);
			const enc = layers ? this.layersFile : (this.files.get(f.path) ?? { utf8: true, bom: false });
			if (f.disk !== null) await writeBytes(`${f.path}.bak`, encode(f.disk, enc));
			await writeBytes(f.path, encode(f.text, enc));
			if (layers) this.layersFile = { ...this.layersFile, text: f.text };
			else if (this.files.has(f.path)) this.files.set(f.path, { ...enc, text: f.text });
		}
		// The RVMAT files of the tiles have the textures of the layers.
		const tiles = this.layersDirty ? " Export the layers again (Export tab): the tiles have the old layers." : "";
		this.disk = this.text;
		this.layersDisk = this.layersText;
		// A redo of an old step can bring a copy back. The next save then writes the same files again.
		this.copies = [];
		this.onChange?.();
		if (!list.length && !copies.length) return "No changes to save.";
		return `Saved ${[...copies.map((c) => c.to), ...list.map((f) => f.path)].join(", ")}${list.some((f) => f.disk !== null) ? " (the old files are .bak)" : ""}.${tiles}`;
	}

	// The vanilla surfaces, characters, and clutter classes from <work drive>\a3\map_*\config.cpp (read one time).
	async loadVanilla(): Promise<Vanilla> {
		if (this.vanilla) return this.vanilla;
		const paths = VANILLA_CONFIGS.map((n) => `${workRoot()}a3\\${n}\\config.cpp`);
		const ok = await pathsExist(paths);
		const files: { name: string; text: string }[] = [];
		for (let i = 0; i < paths.length; i++) if (ok[i]) files.push({ name: VANILLA_CONFIGS[i], text: decode(await readBytes(paths[i])).text });
		if (!files.length) throw `No vanilla map config in ${workRoot()}a3 (map_data, map_altis, ...). Extract the game data to ${workRoot()}a3 (Arma 3 Tools).`;
		this.vanilla = readVanilla(files);
		this.vanillaParsed = files.map((f) => parse(f.text));
		this.onChange?.();
		return this.vanilla;
	}

	// The parsed vanilla map configs, read one time. An empty list when they are not in P:\a3.
	vanillaDocs(): Promise<CfgDoc[]> {
		this.vanillaLoad ??= this.loadVanilla().then(
			() => this.vanillaParsed ?? [],
			() => (this.vanillaParsed = []),
		);
		return this.vanillaLoad;
	}
	private vanillaLoad?: Promise<CfgDoc[]>;
}
