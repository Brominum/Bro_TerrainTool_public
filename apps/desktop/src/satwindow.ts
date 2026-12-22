// The full resolution satellite window around the camera (Viewer.satWindow): the drape of the whole map has less pixels than the image.
// See nearUniforms in terrainmat.ts for the ring buffer, and satnear.ts for the moves of the window.
import * as THREE from "three";
import { greyLayer, nearUniforms } from "./terrainmat";

export class SatWindow {
	constructor(private renderer: THREE.WebGLRenderer, private redraw: () => void) {}

	// Full resolution satellite pixels around the camera: rect is x, y, w, h in pixels of the image (rgba has w x h pixels), size is the
	// image size. Null removes them.
	set(p: { rect: [number, number, number, number]; size: [number, number]; rgba: Uint8Array } | null) {
		let tex = nearUniforms.uSatNear.value as THREE.DataTexture;
		if (!p) {
			nearUniforms.uNearOn.value = 0;
			this.rect = undefined;
			this.redraw();
			return;
		}
		const [x, y, w, h] = p.rect;
		if (tex === greyLayer || tex.image.width !== w || tex.image.height !== h) {
			if (tex !== greyLayer) tex.dispose();
			tex = new THREE.DataTexture(new Uint8Array(w * h * 4), w, h, THREE.RGBAFormat);
			tex.colorSpace = THREE.SRGBColorSpace;
			tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
			tex.magFilter = THREE.LinearFilter;
			tex.minFilter = THREE.LinearMipmapLinearFilter;
			tex.generateMipmaps = true;
			tex.anisotropy = this.renderer.capabilities.getMaxAnisotropy();
			nearUniforms.uSatNear.value = tex;
		}
		// All pixels change: one full upload.
		this.copy(tex, x, y, w, h, p.rgba);
		tex.needsUpdate = true;
		this.place(p.rect, p.size);
	}

	// Move the full resolution window to rect (image pixels) and load only the new parts (image pixels x, y, w, h and their RGBA rows).
	// The parts must cover all pixels of rect that are not in the old window.
	move(rect: [number, number, number, number], size: [number, number], parts: { x: number; y: number; w: number; h: number; rgba: Uint8Array }[]) {
		const tex = nearUniforms.uSatNear.value as THREE.DataTexture;
		if (tex === greyLayer || tex.image.width !== rect[2] || tex.image.height !== rect[3]) return;
		for (const q of parts) this.upload(tex, q.x, q.y, q.w, q.h, q.rgba);
		this.place(rect, size);
	}

	// The window of set in image pixels (x, y, w, h), or undefined.
	rect?: [number, number, number, number];

	private place(rect: [number, number, number, number], size: [number, number]) {
		const [x, y, w, h] = rect;
		this.rect = [...rect];
		(nearUniforms.uNearRect.value as THREE.Vector4).set(x / size[0], y / size[1], (x + w) / size[0], (y + h) / size[1]);
		(nearUniforms.uNearScale.value as THREE.Vector2).set(size[0] / w, size[1] / h);
		nearUniforms.uNearOn.value = 1;
		this.redraw();
	}

	// The parts of the image rectangle (x, y, w, h) in the ring buffer: the texture position (tx, ty) and the rectangle in the source rows
	// (sx, sy, pw, ph). A rectangle that crosses the wrap gives up to four parts.
	private parts(W: number, H: number, x: number, y: number, w: number, h: number): { tx: number; ty: number; sx: number; sy: number; pw: number; ph: number }[] {
		const out: { tx: number; ty: number; sx: number; sy: number; pw: number; ph: number }[] = [];
		for (let y0 = y; y0 < y + h; ) {
			const ty = ((y0 % H) + H) % H;
			const ph = Math.min(y + h - y0, H - ty);
			for (let x0 = x; x0 < x + w; ) {
				const tx = ((x0 % W) + W) % W;
				const pw = Math.min(x + w - x0, W - tx);
				out.push({ tx, ty, sx: x0 - x, sy: y0 - y, pw, ph });
				x0 += pw;
			}
			y0 += ph;
		}
		return out;
	}

	// Copy image pixels into the CPU data of the ring buffer (for a full upload, for example after a new texture).
	private copy(tex: THREE.DataTexture, x: number, y: number, w: number, h: number, rgba: Uint8Array) {
		const W = tex.image.width;
		const data = tex.image.data as Uint8Array;
		for (const q of this.parts(W, tex.image.height, x, y, w, h)) {
			for (let r = 0; r < q.ph; r++) {
				const o = ((q.sy + r) * w + q.sx) * 4;
				data.set(rgba.subarray(o, o + q.pw * 4), ((q.ty + r) * W + q.tx) * 4);
			}
		}
	}

	// Copy image pixels into the ring buffer and send them to the GPU: one upload for each part, not one for each row.
	private upload(tex: THREE.DataTexture, x: number, y: number, w: number, h: number, rgba: Uint8Array) {
		this.copy(tex, x, y, w, h, rgba);
		// A texture with a full upload that waits gets the CPU data then.
		if (!this.uploaded(tex)) return;
		const src = new THREE.DataTexture(rgba, w, h, THREE.RGBAFormat);
		for (const q of this.parts(tex.image.width, tex.image.height, x, y, w, h)) {
			this.renderer.copyTextureToTexture(src, tex, new THREE.Box2(new THREE.Vector2(q.sx, q.sy), new THREE.Vector2(q.sx + q.pw, q.sy + q.ph)), new THREE.Vector2(q.tx, q.ty));
		}
	}

	// True when the texture is on the GPU and no full upload waits. Then a part of it can go to the GPU alone (copyTextureToTexture).
	uploaded(tex: THREE.Texture): boolean {
		const p = this.renderer.properties;
		return p.has(tex) && (p.get(tex) as { __version?: number }).__version === tex.version;
	}

	// Change a part of the full resolution window (x, y, w, h in pixels of the image, the part outside `rect` is not used).
	patch(x: number, y: number, w: number, h: number, rgba: Uint8Array) {
		const tex = nearUniforms.uSatNear.value as THREE.DataTexture;
		const n = this.rect;
		if (!n || tex === greyLayer) return;
		// The window can have moved since the request: use only the pixels that are in it now.
		const [x0, y0] = [Math.max(x, n[0]), Math.max(y, n[1])];
		const [x1, y1] = [Math.min(x + w, n[0] + n[2]), Math.min(y + h, n[1] + n[3])];
		if (x1 <= x0 || y1 <= y0) return;
		const [cw, ch] = [x1 - x0, y1 - y0];
		const part = cw === w && ch === h ? rgba : new Uint8Array(cw * ch * 4);
		if (part !== rgba) for (let r = 0; r < ch; r++) part.set(rgba.subarray(((y0 - y + r) * w + (x0 - x)) * 4, ((y0 - y + r) * w + (x0 - x) + cw) * 4), r * cw * 4);
		this.upload(tex, x0, y0, cw, ch, part);
		this.redraw();
	}
}
