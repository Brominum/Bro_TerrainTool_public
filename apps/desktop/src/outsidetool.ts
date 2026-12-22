// The Outside page of the Config tab (see outside.ts): the outside ground from the OutsideTerrain values of config.cpp, the satout
// image and its tint, the match of the satout color to the map in the view, and the save of the satout (PNG, PAA with Pal2PacE, and
// the satellite path in config.cpp). Only enableTerrainSynth and analysisLength change the heights; the noise shape is fixed (DEFAULT_SHAPE).
// The tint is a preview until the save. The save writes the tinted image, then the tinted image is the new source and the tint resets.
import * as THREE from "three";
import { fmtStr } from "./cfgtext";
import type { ConfigDoc } from "./configdoc";
import { loadDds, pathsExist, pngToPaa, readBytes, writeBytes } from "./data";
import { setOutsideValue, type OutsideConfig } from "./mapconfig";
import type { ModelLibrary } from "./models";
import { decodeDxt, DEFAULT_SHAPE, matchGain, meanLinear, NO_TINT, tintPixels, toSrgb, type OutsideShape, type Tint } from "./outside";
import { gamePath, onP, workDrive } from "./mapfiles";
import type { OffMapLook } from "./offmap";
import type { Viewer } from "./viewer";
import type { Say } from "./messages";

export interface Satout {
	// The game path of the image (empty for an image from a file).
	path: string;
	w: number;
	h: number;
	// RGBA, sRGB, row 0 at the top.
	px: Uint8Array;
}

// RGBA pixels to PNG bytes (with a canvas of the web view).
export async function pngBytes(px: Uint8Array, w: number, h: number): Promise<Uint8Array> {
	const c = document.createElement("canvas");
	c.width = w;
	c.height = h;
	const g = c.getContext("2d")!;
	g.putImageData(new ImageData(new Uint8ClampedArray(px), w, h), 0, 0);
	const blob = await new Promise<Blob | null>((ok) => c.toBlob(ok, "image/png"));
	if (!blob) throw "The PNG encode failed";
	return new Uint8Array(await blob.arrayBuffer());
}

// PNG or JPG bytes to RGBA pixels.
async function imagePixels(b: Uint8Array): Promise<{ w: number; h: number; px: Uint8Array }> {
	const bmp = await createImageBitmap(new Blob([b as BlobPart]));
	const c = document.createElement("canvas");
	c.width = bmp.width;
	c.height = bmp.height;
	const g = c.getContext("2d")!;
	g.drawImage(bmp, 0, 0);
	return { w: bmp.width, h: bmp.height, px: new Uint8Array(g.getImageData(0, 0, bmp.width, bmp.height).data.buffer) };
}

// Only ground points nearer than this to the map border count for the match (meters).
const MATCH_BAND = 3000;

export class OutsideTool {
	tint: Tint = { ...NO_TINT, gain: [...NO_TINT.gain] };
	src: Satout | null = null;
	cfg?: OutsideConfig;
	busy = "";
	// The mean color of the satout after the tint (sRGB bytes), for the swatch of the page.
	mean: [number, number, number] | null = null;
	// Increments with each new texture or config (the 3D ring is then made again).
	rev = 0;
	private tex: THREE.DataTexture | null = null;
	private layer0: THREE.Texture | null = null;
	private layer0Path = "";
	// The satellite path of the config at the last read (an image from a file stays until the config path changes).
	private satPath = "";
	onChange?: () => void;
	onError?: Say;

	constructor(private viewer: () => Viewer | null) {}

	// Read the OutsideTerrain values and the textures. Only a new path reads its texture again, or a texture that did not load (a new
	// model library after a scan can have it).
	async load(c: OutsideConfig | undefined, lib: ModelLibrary | undefined) {
		this.cfg = c;
		const notes: string[] = [];
		if (c && lib && c.layer0 !== this.layer0Path) {
			this.layer0Path = c.layer0;
			const t = c.layer0 ? await lib.texture(c.layer0) : null;
			if (typeof t === "string") {
				notes.push(`Layer0 ${c.layer0}: ${t}`);
				this.layer0Path = "";
			}
			this.layer0 = t && typeof t !== "string" ? t : null;
		}
		if (c?.satellite && lib && c.satellite !== this.satPath) {
			this.satPath = c.satellite;
			if (c.satellite !== this.src?.path) {
				try {
					const d = await loadDds(c.satellite);
					const m = d.mips[0];
					this.setSource({ path: c.satellite, w: m.width, h: m.height, px: decodeDxt(m.data, m.width, m.height, d.dxt5) });
				} catch (e) {
					notes.push(`Satout ${c.satellite}: ${e}`);
				}
			}
		}
		if (notes.length) this.onError?.(notes.join(" "), "warning");
		this.rev++;
		this.changed();
	}

	// The look of the ring for OffMapGround.set, or null when the config has no OutsideTerrain.
	look(): OffMapLook | null {
		if (!this.cfg) return null;
		return { texture: this.layer0, scale: 1, diffuse: 1, satout: this.tex, tile: DEFAULT_SHAPE.tile };
	}

	setSource(s: Satout) {
		this.src = s;
		this.tex?.dispose();
		const t = new THREE.DataTexture(s.px, s.w, s.h, THREE.RGBAFormat);
		t.colorSpace = THREE.SRGBColorSpace;
		t.wrapS = t.wrapT = THREE.RepeatWrapping;
		t.magFilter = THREE.LinearFilter;
		t.minFilter = THREE.LinearMipmapLinearFilter;
		t.generateMipmaps = true;
		t.needsUpdate = true;
		this.tex = t;
		this.rev++;
	}

	// Use a PNG or JPG file as the satout source (for example a vanilla satout that was saved as PNG).
	async openImage(path: string) {
		const im = await imagePixels(await readBytes(path));
		this.setSource({ path: "", ...im });
		this.changed();
	}

	setTint(p: Partial<Tint>) {
		this.tint = { ...this.tint, ...p };
		this.changed();
	}

	resetTint() {
		this.tint = { ...NO_TINT, gain: [...NO_TINT.gain] };
		this.changed();
	}

	// The heights: synthesized hills when the config has enableTerrainSynth = 1 (no OutsideTerrain: on).
	shape(): OutsideShape {
		return { ...DEFAULT_SHAPE, synth: this.cfg?.synth ?? true };
	}

	// Send the shape and the tint to the 3D view, and make the mean color again.
	changed() {
		const v = this.viewer();
		v?.offMap.setShape(this.shape(), this.cfg?.analysisLength ?? 300);
		v?.offMap.setTint(this.tint);
		if (this.src) {
			// The mean of the tinted image: the tint is linear, so the tint of the mean color is the mean of the tinted colors.
			const m = meanLinear(this.src.px);
			const one = tintPixels(Uint8Array.from([...m.map((x) => Math.round(toSrgb(x) * 255)), 255]), this.tint);
			this.mean = [one[0], one[1], one[2]];
		} else this.mean = null;
		this.onChange?.();
	}

	// Change the color gain until the outside ground in the view has the color of the map ground near the border. The view must look
	// along the map border, so that the map and the outside are at the same distances. Each step reads one frame.
	async match(): Promise<string> {
		const v = this.viewer();
		if (!v || !this.src) throw "No satout image";
		this.busy = "Matching";
		this.onChange?.();
		try {
			let last = "";
			for (let step = 0; step < 8; step++) {
				const r = matchGain(await v.offMap.sampleBorder(MATCH_BAND));
				if (!r) throw "The view does not show the map and the outside ground at the same distances. Look along the map border (the border goes from the bottom of the view to the horizon, the map at one side, the outside at the other side), then try again.";
				const g = r.gain;
				this.tint = { ...this.tint, gain: [0, 1, 2].map((i) => Math.min(8, Math.max(0.05, this.tint.gain[i] * g[i]))) as [number, number, number] };
				this.changed();
				last = `${r.inside} map samples, ${r.outside} outside samples`;
				if (g.every((x) => Math.abs(x - 1) < 0.01)) break;
			}
			return `Matched the satout to the map (${last}). Save the satout to keep it.`;
		} finally {
			this.busy = "";
			this.onChange?.();
		}
	}

	// Write the tinted satout as PNG next to its PAA (the satout path of the map files), convert it with Pal2PacE, and set the
	// satellite path of OutsideTerrain. The first save keeps the old PAA as .paa.bak.
	async save(paa: string, exe: string, doc: ConfigDoc): Promise<string> {
		const s = this.src;
		if (!s) throw "No satout image";
		if (!exe) throw "Set the PAA converter (Pal2PacE.exe) on the Export page first.";
		if (!/\.paa$/i.test(paa)) throw `The satout path must be a PAA file: ${paa}. Change it on the Map tab (Map files).`;
		if (/^p:[\\/]a3[\\/]/i.test(paa)) throw `The satout path is a vanilla file: ${paa}. Set the satout of your map on the Map tab (Map files).`;
		if (!onP(paa)) throw `The satout path must be on the work drive ${workDrive()} (the game root): ${paa}. Change it on the Map tab (Map files).`;
		this.busy = "Saving the satout";
		this.onChange?.();
		try {
			const png = paa.replace(/\.paa$/i, ".png");
			const px = tintPixels(s.px, this.tint);
			const [paaThere, bakThere] = await pathsExist([paa, `${paa}.bak`]);
			if (paaThere && !bakThere) await writeBytes(`${paa}.bak`, await readBytes(paa));
			await writeBytes(png, await pngBytes(px, s.w, s.h));
			await pngToPaa(exe, png);
			// The same form as the old value (with or without the first backslash).
			const want = `${this.cfg?.satellite.startsWith("\\") ? "\\" : ""}${gamePath(paa)}`;
			if (this.cfg && this.cfg.satellite !== want) doc.edit("OutsideTerrain satellite", (t) => setOutsideValue(t, "satellite", fmtStr(want)));
			this.satPath = want;
			this.setSource({ path: want, w: s.w, h: s.h, px });
			this.resetTint();
			return `Saved ${paa} (and the PNG next to it).${paaThere && !bakThere ? ` The old PAA is ${paa}.bak.` : ""}${this.cfg && this.cfg.satellite !== want ? " config.cpp has the new satellite path: save config.cpp." : ""}`;
		} finally {
			this.busy = "";
			this.onChange?.();
		}
	}
}
