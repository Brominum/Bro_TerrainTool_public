// Fence tool in the 3D view (Populate tab): drag a rectangle on the terrain. At the mouse up, the four sides fill with the model
// picked in the model list (or the vanilla wire fence). The sides snap to whole pieces while the mouse moves, so each side is
// exactly a number of pieces long (no gap, no overlap). A drag along a line (one side under half a piece) gives one fence line.
// The piece length: from the file name (`_4m`), else the long side of the geometry LOD, else the visual LOD; the user can type it.
// Line mode: a drag gives one fence line. Its direction snaps to steps of `snap` degrees from the angle, its length to whole pieces.
// A drag that starts near the end of the last line, or near the end of a placed piece of a fence of the same kind (the same name without
// the length, see fenceBase), starts exactly at that end. In line mode, a line that ends near such an end stops exactly there.
// The pieces follow the slope, unless `upright` is on (default): then they have no pitch and no roll. R turns the rectangle (or the angle of the line snap) by 15 degrees. Escape cancels the drag.
// One rectangle or line is one undo step.
import * as THREE from "three";
import { buildingInfo } from "./data";
import type { Editor } from "./editor";
import type { Change } from "./store";
import { fromText } from "./transform";
import type { Viewer } from "./viewer";
import { is } from "./keys";

export const DEFAULT_FENCE = "new_wiredfence_10m_f";
// A line that starts nearer than this (meters, or half a piece) to the end of the last line starts at that end.
const JOIN = 3;

// The kind of a fence model: the file name without the folder, ".p3d", and the length (`_10m`), in lower case. Fences of one kind
// with other lengths have the same kind.
export function fenceBase(name: string): string {
	return name.split(/[\\/]/).pop()!.replace(/\.p3d$/i, "").toLowerCase().replace(/_\d+(?:[._]\d+)?m(?=_|$)/, "");
}

// The two ends (local meters) of a placed piece: its center plus and minus half its length along its long axis (the axis includes
// the scale; a tilted piece is shorter from above).
export function pieceEnds(t: ArrayLike<number>, i: number, length: number, xLong: boolean): number[][] {
	const [ax, ay] = xLong ? [t[i], t[i + 2]] : [t[i + 6], t[i + 8]];
	const [x, y, h] = [t[i + 9], t[i + 11], length / 2];
	return [[x - ax * h, y - ay * h], [x + ax * h, y + ay * h]];
}

// The nearest point of `ends` to p, when it is nearer than `max` meters.
export function nearest(ends: number[][], p: number[], max: number): number[] | undefined {
	let best: number[] | undefined;
	let d = max;
	for (const e of ends) {
		const k = Math.hypot(e[0] - p[0], e[1] - p[1]);
		if (k < d) [best, d] = [e, k];
	}
	return best;
}

export interface FencePiece {
	x: number;
	y: number;
	yaw: number;
	pitch: number;
	roll: number;
}

// The piece length in the file name: `_4m`, `_10m`, `_2_5m` (2.5 m). Null when the name has none.
export function nameLength(name: string): number | null {
	const m = /_(\d+(?:[._]\d+)?)m(?:_|$)/i.exec(name.split(/[\\/]/).pop()!.replace(/\.p3d$/i, ""));
	return m ? Number(m[1].replace("_", ".")) : null;
}

// The corners of a rectangle from the drag start a to the end b, with its sides turned by `angle` degrees (clockwise from north).
// With `piece`, each side is a whole number of pieces long; a side under half a piece is 0, and then the result is one line (2 points).
export function rectangle(a: number[], b: number[], angle: number, piece = 0): number[][] {
	const t = (angle * Math.PI) / 180;
	const ex = [Math.cos(t), -Math.sin(t)];
	const ey = [Math.sin(t), Math.cos(t)];
	const d = [b[0] - a[0], b[1] - a[1]];
	let [lx, ly] = [d[0] * ex[0] + d[1] * ex[1], d[0] * ey[0] + d[1] * ey[1]];
	if (piece > 0) [lx, ly] = [lx, ly].map((v) => Math.sign(v) * Math.round(Math.abs(v) / piece) * piece);
	if (!lx || !ly) return [a, [a[0] + ex[0] * lx + ey[0] * ly, a[1] + ex[1] * lx + ey[1] * ly]];
	return [a, [a[0] + ex[0] * lx, a[1] + ex[1] * lx], [a[0] + ex[0] * lx + ey[0] * ly, a[1] + ex[1] * lx + ey[1] * ly], [a[0] + ey[0] * ly, a[1] + ey[1] * ly]];
}

// A line from a toward b. Its direction (clockwise from north) snaps to steps of `snap` degrees from `angle` (snap 0: no snap).
// With `piece`, its length is a whole number of pieces, at least one.
export function snapLine(a: number[], b: number[], angle: number, snap: number, piece = 0): number[][] {
	const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
	let bearing = (Math.atan2(b[0] - a[0], b[1] - a[1]) * 180) / Math.PI;
	if (snap > 0) bearing = angle + Math.round((bearing - angle) / snap) * snap;
	const L = piece > 0 ? Math.max(1, Math.round(len / piece)) * piece : len;
	const r = (bearing * Math.PI) / 180;
	return [a, [a[0] + Math.sin(r) * L, a[1] + Math.cos(r) * L]];
}

// The pieces along the sides of a closed ring (2 points: one line). `length`: the model length along its long axis, and true when that is the model
// x axis. `height` gives the terrain for the pitch (or the roll).
export function fencePlaces(ring: number[][], length: number, xLong: boolean, height: (x: number, y: number) => number): FencePiece[] {
	const out: FencePiece[] = [];
	const L = Math.max(0.1, length);
	ring.forEach((a, i) => {
		if (ring.length === 2 && i === 1) return;
		const b = ring[(i + 1) % ring.length];
		const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
		if (len < 0.1) return;
		const [dx, dy] = [(b[0] - a[0]) / len, (b[1] - a[1]) / len];
		// A side 5 % longer than whole pieces does not get one more piece.
		const n = Math.max(1, Math.ceil(len / L - 0.05));
		const step = len / n;
		const yaw = ((((Math.atan2(dx, dy) * 180) / Math.PI - (xLong ? 90 : 0)) % 360) + 360) % 360;
		for (let k = 0; k < n; k++) {
			const [x, y] = [a[0] + dx * step * (k + 0.5), a[1] + dy * step * (k + 0.5)];
			const h = Math.max(0.5, Math.min(step / 2, 4));
			const rise = (height(x + dx * h, y + dy * h) - height(x - dx * h, y - dy * h)) / (2 * h);
			const s = (Math.atan(rise) * 180) / Math.PI;
			// Positive pitch lifts the front (z axis), positive roll lowers the right side (x axis). See axes() in transform.ts.
			out.push({ x, y, yaw, pitch: xLong ? 0 : s, roll: xLong ? -s : 0 });
		}
	});
	return out;
}

export class FenceTool {
	enabled = false;
	angle = 0;
	// Rectangle: four sides. Line: one side, with the direction snap in degrees (0: no snap).
	mode: "rect" | "line" = "rect";
	snap = 15;
	// The pieces stand straight up (pitch and roll 0). Off: the pieces turn to the slope.
	upright = true;
	// The end of the last line, where the next line can start (line mode).
	private lastEnd?: number[];
	// The model (store model name), or the default fence.
	model = "";
	// The piece length of the model, its long axis, and where the length came from (null while it loads).
	piece: { length: number; xLong: boolean; from: string } | null = null;
	private pieceOf = "";
	onChange?: () => void;
	onError?: (e: string) => void;
	private start?: number[];
	private end?: number[];
	// The models of the same kind in the store (model ID: piece length and long axis), and the piece ends for the snap of one drag.
	private kin = new Map<number, { length: number; xLong: boolean }>();
	private ends: number[][] = [];
	private outline: THREE.LineLoop;

	constructor(private viewer: Viewer, private ed: Editor, canvas: HTMLCanvasElement) {
		const g = new THREE.BufferGeometry();
		g.setAttribute("position", new THREE.BufferAttribute(new Float32Array(4 * 3 * 16), 3));
		this.outline = new THREE.LineLoop(g, new THREE.LineBasicMaterial({ color: 0xffd040, depthTest: false, transparent: true }));
		this.outline.frustumCulled = false;
		this.outline.renderOrder = 900;
		this.outline.visible = false;
		viewer.scene.add(this.outline);
		canvas.addEventListener("pointerdown", (e) => {
			if (!this.enabled || e.button !== 0) return;
			let p = this.viewer.groundAt(e);
			if (!p) return;
			this.ends = this.pieceEndsNow();
			if (this.mode === "line" && this.lastEnd) this.ends.push(this.lastEnd);
			p = nearest(this.ends, p, this.joinDist()) ?? p;
			[this.start, this.end] = [p, p];
		});
		canvas.addEventListener("pointermove", (e) => {
			if (!this.enabled || !this.start) return;
			if (!(e.buttons & 1)) return this.cancel();
			const p = this.viewer.groundAt(e);
			if (p) this.end = p;
			this.draw();
		});
		window.addEventListener("pointerup", () => {
			if (!this.enabled || !this.start || !this.end || !this.piece) return this.cancel();
			const ring = this.ring(this.start, this.end, this.piece.length);
			this.cancel();
			if (this.mode === "line") this.lastEnd = ring[1];
			if (ring.some((c) => Math.hypot(c[0] - ring[0][0], c[1] - ring[0][1]) > 0.1)) this.place(ring, this.piece).catch((e) => this.onError?.(String(e)));
		});
		canvas.addEventListener("keydown", (e) => {
			if (!this.enabled) return;
			if (is(e, "tool.cancel")) this.cancel();
			else if (is(e, "tool.turn")) {
				this.angle = (this.angle + 15) % 180;
				this.draw();
				this.onChange?.();
			}
		});
	}

	private ring(a: number[], b: number[], piece: number) {
		const e = this.mode === "line" ? nearest(this.ends, b, this.joinDist()) : undefined;
		if (e && Math.hypot(e[0] - a[0], e[1] - a[1]) > 0.1) return [a, e];
		return this.mode === "line" ? snapLine(a, b, this.angle, this.snap, piece) : rectangle(a, b, this.angle, piece);
	}

	private joinDist(): number {
		return Math.max(JOIN, (this.piece?.length ?? 0) / 2);
	}

	// The ends of the placed pieces of the same kind in the visible layers.
	private pieceEndsNow(): number[][] {
		const st = this.ed.store;
		const out: number[][] = [];
		if (!this.kin.size) return out;
		for (const id of st.ids()) {
			const k = this.kin.get(st.model[id]);
			if (k && st.inShownLayer(id)) out.push(...pieceEnds(st.t, id * 12, k.length, k.xLong));
		}
		return out;
	}

	// Find the models of the same kind as the fence model in the store, with their piece length (file name, else visual LOD).
	private async findKin() {
		const st = this.ed.store;
		const base = fenceBase(this.name);
		const kin = new Map<number, { length: number; xLong: boolean }>();
		for (let m = 0; m < st.models.length; m++) {
			if (fenceBase(st.models[m]) !== base) continue;
			const size = await this.ed.modelSize(st.models[m]);
			kin.set(m, { length: nameLength(st.models[m]) ?? size.length, xLong: size.xLong });
		}
		this.kin = kin;
	}

	get name(): string {
		return this.model || DEFAULT_FENCE;
	}

	setModel(m: string) {
		this.model = m;
		if (this.enabled) this.measure();
		if (this.enabled) this.findKin();
	}

	// The piece length of the model (see the top of this file).
	private async measure() {
		const name = this.name;
		if (this.pieceOf === name) return;
		this.pieceOf = name;
		this.piece = null;
		const size = await this.ed.modelSize(name);
		let xLong = size.xLong;
		let geo: number | null = null;
		try {
			const f = (await buildingInfo(name)).footprint;
			const [sx, sz] = [f[2] - f[0], f[3] - f[1]];
			if (sx > 0.1 || sz > 0.1) [geo, xLong] = [Math.max(sx, sz), sx >= sz];
		} catch {
			// No geometry LOD data (no Tauri, or the model does not read): the visual LOD gives the length.
		}
		const named = nameLength(name);
		if (this.pieceOf !== name) return;
		this.piece = named ? { length: named, xLong, from: "file name" } : geo ? { length: Math.round(geo * 100) / 100, xLong, from: "geometry LOD" } : { length: Math.round(size.length * 100) / 100, xLong, from: "visual LOD" };
		this.onChange?.();
	}

	setEnabled(on: boolean) {
		this.enabled = on;
		this.ed.enabled = !on;
		if (on) {
			this.ed.startPlace(null);
			this.ed.select([]);
			this.measure();
			this.findKin();
		} else this.cancel();
		this.onChange?.();
	}

	private cancel() {
		this.start = this.end = undefined;
		this.outline.visible = false;
		this.viewer.redraw();
	}

	// The snapped rectangle on the terrain, with points 1/4 of a side apart so that it follows the ground.
	private draw() {
		if (!this.start || !this.end || !this.piece) return;
		const ring = this.ring(this.start, this.end, this.piece.length);
		const pos = this.outline.geometry.getAttribute("position") as THREE.BufferAttribute;
		ring.forEach((a, i) => {
			const b = ring[(i + 1) % ring.length];
			for (let k = 0; k < 4; k++) {
				const [x, y] = [a[0] + ((b[0] - a[0]) * k) / 4, a[1] + ((b[1] - a[1]) * k) / 4];
				pos.setXYZ(i * 4 + k, x, (this.viewer.heightAt(x, y) ?? 0) + 0.5, -y);
			}
		});
		pos.needsUpdate = true;
		this.outline.geometry.setDrawRange(0, ring.length * 4);
		this.outline.visible = true;
		this.viewer.redraw();
	}

	private async place(ring: number[][], piece: { length: number; xLong: boolean }) {
		const ed = this.ed;
		const st = ed.store;
		const name = this.name;
		if (ed.lib && (await ed.lib.model(name)).error) throw `The model ${name} is not in the asset folders. Pick a fence model in the model list.`;
		const { length, xLong } = piece;
		const model = st.modelId(name);
		const off = await ed.offset(model);
		const ground = (x: number, y: number) => ed.ground(x, y);
		const changes: Change[] = [];
		let id = st.newId();
		for (const p of fencePlaces(ring, length, xLong, ground)) {
			if (this.upright) p.pitch = p.roll = 0;
			while (st.alive(id)) id++;
			changes.push({ id: id++, before: null, after: { model, t: fromText({ ...p, scale: 1, z: 0 }, off, 0, 0, true, ground), layer: ed.activeLayer } });
		}
		ed.commit(changes);
		await this.findKin();
		this.onError?.(`${changes.length} pieces of ${name}.`);
		this.onChange?.();
	}
}
