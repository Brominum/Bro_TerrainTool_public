// The open map config.cpp of the Config tab: the text in the tool, the text on the disk (at the last read or save), and the model of
// the text (see mapconfig.ts). Each edit is one step of the editor undo list. A save writes <file>.bak (the old file) first.
// The text has the text of the #include files (see cfginclude.ts). A save writes only the files that changed.
// Each file stays in its encoding: UTF-8 (with or without BOM), else Latin-1 (one byte for each character).
import { pathsExist, readBytes, writeBytes } from "./data";
import type { Editor } from "./editor";
import { collapseIncludes, expandIncludes, type IncFile } from "./cfginclude";
import { parse, type CfgDoc } from "./cfgtext";
import { readConfig, readVanilla, VANILLA_CONFIGS, type MapConfig, type Vanilla } from "./mapconfig";
import { workRoot } from "./mapfiles";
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

export type ConfigPage = "names" | "airports" | "clutter" | "world" | "outside" | "check";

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
	// The selected layer of the Clutter page (layers.cfg order).
	layer: number | null = null;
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
		return !!this.path && this.text !== this.disk;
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

	// Change the text as one undo step. `after` runs after the change, the undo, and the redo (for example to set the selection).
	edit(label: string, f: (text: string) => string, after?: () => void): boolean {
		if (!this.path) {
			this.onError?.("Set the map config.cpp on the Map tab (Map files) first. The Config tab edits it.", "warning");
			return false;
		}
		let next: string;
		try {
			next = f(this.text);
		} catch (e) {
			this.onError?.(String(e), "error");
			return false;
		}
		if (next === this.text) return false;
		const before = this.text;
		const gen = this.gen;
		this.set(next);
		after?.();
		const ed = this.ed();
		let now = "after";
		ed?.pushStep({
			label: `config.cpp: ${label}`,
			changes: [],
			flip: () => {
				if (gen !== this.gen) return;
				this.set(now === "after" ? before : next);
				now = now === "after" ? "before" : "after";
				after?.();
			},
		});
		return true;
	}

	// The files that a save changes: the main file and the #include files with a different text now.
	async saveFiles(): Promise<SaveFile[]> {
		const path = this.path;
		if (!path) return [];
		const out: SaveFile[] = [];
		for (const [key, text] of collapseIncludes(this.text, this.includes)) {
			const p = key || path;
			const read = this.files.get(p)?.text ?? null;
			if (text !== read) out.push({ path: p, disk: await diskOf(p), read, text });
		}
		return out;
	}

	// Write the changed files. The old file goes to <file>.bak first. Throws when a file changed on the disk after the last read,
	// unless `force`.
	async save(force = false): Promise<string> {
		if (!this.path) throw "No config.cpp is open";
		const list = await this.saveFiles();
		if (!force && list.some((f) => f.disk !== null && f.disk !== f.read)) throw "changed";
		for (const f of list) {
			const enc = this.files.get(f.path) ?? { utf8: true, bom: false };
			if (f.disk !== null) await writeBytes(`${f.path}.bak`, encode(f.disk, enc));
			await writeBytes(f.path, encode(f.text, enc));
			this.files.set(f.path, { ...enc, text: f.text });
		}
		this.disk = this.text;
		this.onChange?.();
		if (!list.length) return "No changes to save.";
		return `Saved ${list.map((f) => f.path).join(", ")}${list.some((f) => f.disk !== null) ? " (the old files are .bak)" : ""}.`;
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
