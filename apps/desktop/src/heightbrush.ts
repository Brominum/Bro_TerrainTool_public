// Height brush in the 3D view. The heights stay in the Rust core; the view gets the changed cells after each request.
// Left mouse paints. Shift: smooth, with any brush. Ctrl: raise lowers, and lower raises. Ctrl+click picks the height of flatten, or the two
// points of the plane. A stamp is one click.
// A stroke is one undo step of the editor. With "objects follow", the objects in the changed area keep their height above the terrain.
// Blend: the brush blends the terrain to a reference heightmap. In place mode, the left mouse moves, turns, and scales the reference.
import * as THREE from "three";
import { heightBlend, heightEndStroke, heightPaint, heightPick, heightReferenceLoad, heightReferenceOffset, heightRegion, heightStamp, heightUndo, type HeightTool, type Rect, type RefPlace, type ReferenceInfo, type Terrain } from "./data";
import type { Editor } from "./editor";
import type { ObjectStore } from "./store";
import { RefGhost } from "./refghost";
import type { Change } from "./store";
import type { Cursor, Viewer } from "./viewer";
import type { Say } from "./messages";

export type TerrainTool = HeightTool | "stamp" | "blend";
type Grip = "move" | "turn" | "scale";
const GRIP_CURSOR: Record<Grip, string> = { move: "move", turn: "grab", scale: "nwse-resize" };

type Stroke = { pending: number[][]; last?: number[]; busy: boolean; done: boolean; rect?: Rect; send: (pts: number[][]) => Promise<Rect | null>; close: () => void };

// Bilinear height of an ASC-order array at local meters, the same as Viewer.heightAt.
function sample(h: Float32Array, ncols: number, nrows: number, cell: number, x: number, y: number): number {
	const fx = Math.max(0, Math.min(ncols - 1, x / cell));
	const fy = Math.max(0, Math.min(nrows - 1, y / cell));
	const x0 = Math.min(Math.floor(fx), ncols - 2);
	const y0 = Math.min(Math.floor(fy), nrows - 2);
	const [ax, ay] = [fx - x0, fy - y0];
	const v = (c: number, r: number) => h[(nrows - 1 - r) * ncols + c];
	return (v(x0, y0) * (1 - ax) + v(x0 + 1, y0) * ax) * (1 - ay) + (v(x0, y0 + 1) * (1 - ax) + v(x0 + 1, y0 + 1) * ax) * ay;
}

// Move an object up by `d` meters.
function lift(st: ObjectStore, id: number, d: number, ground = true): Change {
	const before = st.snapshot(id)!;
	const after = { ...before, t: before.t.slice() };
	after.t[10] += d;
	// A raw line of a relative text import stays correct when the object moves with the ground (the height above the terrain does not
	// change). An absolute one does not.
	if (!ground || st.layers[before.layer]?.textMode !== "relative") after.raw = undefined;
	return { id, before, after };
}

// A new heightmap replaces the old one: the changes that keep the height of each object above the ground. An object outside one of the two
// heightmaps has no ground there and stays at its height.
export function groundChanges(st: ObjectStore, old: Terrain, now: Terrain): Change[] {
	const on = (t: Terrain, x: number, y: number) => x >= 0 && y >= 0 && x <= t.ncols * t.cell && y <= t.nrows * t.cell;
	const h = (t: Terrain, x: number, y: number) => sample(t.heights, t.ncols, t.nrows, t.cell, x, y);
	const out: Change[] = [];
	for (const id of st.ids()) {
		const [x, y] = [st.t[id * 12 + 9], st.t[id * 12 + 11]];
		const d = on(old, x, y) && on(now, x, y) ? h(now, x, y) - h(old, x, y) : 0;
		if (Math.abs(d) >= 1e-4) out.push(lift(st, id, d));
	}
	return out;
}

export class HeightBrush {
	tool: TerrainTool | null = null;
	// Radius in meters. Strength: meters for each dab (raise, lower, noise) or 0 to 1 (smooth, flatten, plane).
	radius = 40;
	// Each brush keeps its own strength, because the meters of raise are not the part (0 to 1) of smooth.
	strengths: Partial<Record<TerrainTool, number>> = {};
	// The brush of `strength`: the active brush, else the last one.
	private last: TerrainTool = "raise";
	get strength(): number {
		return this.strengths[this.last] ?? 0.5;
	}
	set strength(v: number) {
		this.strengths[this.last] = v;
	}
	hardness = 0.3;
	// Height of flatten. Size of the noise in meters.
	flatten = 0;
	noiseSize = 30;
	// Two points of the plane: x, y, height. The second point is set after the first.
	plane: number[] = [];
	stamp = { loaded: "", size: 200, height: 20, max: false };
	follow = true;
	// Blend: the reference file and its place. Auto: each new place gets the offset that puts the reference on the terrain.
	blend = { path: "", x: 0, y: 0, turn: 0, scale: 1, offset: 0, auto: true };
	// Blend: on, the left mouse moves the reference (inside), scales it (at a corner), or turns it (outside), as a layer in an image editor.
	placing = false;
	// The reference that the core has.
	ref: { path: string; info: ReferenceInfo } | null = null;
	private ghost: RefGhost;
	private drag?: { grip: Grip; h: number; at: number[]; start: RefPlace };
	onChange?: () => void;
	onError?: Say;
	private ring: THREE.LineLoop;
	private queue: Promise<unknown> = Promise.resolve();
	private stroke?: Stroke;
	// The end of the last brush stroke. The next stroke or stamp starts in the core after it, so that each one is its own undo step there.
	private strokes: Promise<void> = Promise.resolve();
	private open = 0;

	constructor(private viewer: Viewer, private ed: Editor, private canvas: HTMLCanvasElement) {
		const g = new THREE.BufferGeometry();
		g.setAttribute("position", new THREE.BufferAttribute(new Float32Array(64 * 3), 3));
		this.ring = new THREE.LineLoop(g, new THREE.LineBasicMaterial({ color: 0xffe040, depthTest: false }));
		this.ring.frustumCulled = false;
		this.ring.renderOrder = 10;
		this.ring.visible = false;
		viewer.scene.add(this.ring);
		this.ghost = new RefGhost(viewer.scene);
		viewer.onFrame = () => this.updateRing();
		canvas.addEventListener("pointerdown", (e) => this.down(e));
		canvas.addEventListener("pointermove", (e) => this.move(e));
		window.addEventListener("pointerup", () => this.up());
	}

	setTool(t: TerrainTool | null) {
		this.tool = t;
		if (t) this.last = t;
		// The editor keeps its selection and the model that it places, for the way back.
		this.ed.enabled = t === null;
		this.ghost.group.visible = t === "blend" && !!this.ref;
		this.canvas.style.cursor = "";
		// A project keeps the reference path: load it again when the core does not have it.
		if (t === "blend" && this.blend.path && this.ref?.path !== this.blend.path) this.loadReference(this.blend.path, true).catch(() => undefined);
		this.onChange?.();
	}

	place(): RefPlace {
		const { x, y, turn, scale, offset } = this.blend;
		return { x, y, turn, scale, offset };
	}

	// Load the reference heightmap. A new reference goes to its own map position when that is on the map, else to the middle of the map.
	// keep: keep the place (a reference of a project).
	async loadReference(path: string, keep = false) {
		const info = await this.job(() => heightReferenceLoad(path));
		this.ref = { path, info };
		this.ghost.build(info);
		this.ghost.group.visible = this.tool === "blend";
		const t = this.viewer.terrain;
		if (!keep && t) {
			const [w, h, mw, mh] = [(info.ncols - 1) * info.cell, (info.nrows - 1) * info.cell, (t.ncols - 1) * t.cell, (t.nrows - 1) * t.cell];
			const [x, y] = [info.xll - t.xll + w / 2, info.yll - t.yll + h / 2];
			const on = x >= 0 && x <= mw && y >= 0 && y <= mh;
			Object.assign(this.blend, { x: on ? x : mw / 2, y: on ? y : mh / 2, turn: 0, scale: 1, offset: 0, auto: true });
		}
		this.blend.path = path;
		await this.placed();
	}

	// After a change of the place: the preview, and the auto offset.
	async placed() {
		const b = this.blend;
		this.ghost.update(b);
		this.onChange?.();
		if (!b.auto || !this.ref) return;
		const o = await this.job(() => heightReferenceOffset(this.place(), null));
		if (o === null) return;
		b.offset = Math.round(o * 100) / 100;
		this.ghost.update(b);
		this.onChange?.();
	}

	private updateRing() {
		const c = this.viewer.lastCursor;
		this.ring.visible = !!this.tool && !!c && !(this.tool === "blend" && this.placing);
		if (!this.ring.visible || !c) return;
		const r = this.tool === "stamp" ? this.stamp.size / 2 : this.radius;
		const p = this.ring.geometry.getAttribute("position") as THREE.BufferAttribute;
		for (let i = 0; i < 64; i++) {
			const a = (i / 64) * Math.PI * 2;
			const [x, y] = [c.x + Math.cos(a) * r, c.y + Math.sin(a) * r];
			p.setXYZ(i, x, (this.viewer.heightAt(x, y) ?? c.h) + 0.5, -y);
		}
		p.needsUpdate = true;
	}

	private ndc(e: PointerEvent): THREE.Vector2 {
		const r = this.canvas.getBoundingClientRect();
		return new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
	}

	private cursor(e: PointerEvent): Cursor | null {
		return this.viewer.pick(this.ndc(e));
	}

	private ground(e: PointerEvent): number[] | null {
		const c = this.cursor(e);
		return c && [c.x, c.y];
	}

	// The point below the mouse on the level plane at height h (also off the map). A drag uses it, so the reference does not jump on hills.
	private onLevel(e: PointerEvent, h: number): number[] | null {
		const ray = new THREE.Raycaster();
		ray.setFromCamera(this.ndc(e), this.viewer.view);
		const q = ray.ray.intersectPlane(new THREE.Plane(new THREE.Vector3(0, 1, 0), -h), new THREE.Vector3());
		return q && [q.x, -q.z];
	}

	// The part of the reference at a point: inside (move), a corner (scale), or outside (turn).
	private grip(x: number, y: number): Grip {
		const b = this.blend;
		const a = (-b.turn * Math.PI) / 180;
		const [dx, dy] = [x - b.x, y - b.y];
		const [u, v] = [Math.abs(dx * Math.cos(a) - dy * Math.sin(a)), Math.abs(dx * Math.sin(a) + dy * Math.cos(a))];
		const [hw, hh] = [(this.ghost.w / 2) * b.scale, (this.ghost.h / 2) * b.scale];
		const m = Math.min(hw, hh) * 0.15;
		if (u > hw + m || v > hh + m) return "turn";
		return u > hw - m && v > hh - m ? "scale" : "move";
	}

	// Drag of the reference. Shift turns in steps of 15 degrees.
	private dragTo(e: PointerEvent) {
		const d = this.drag!;
		const q = this.onLevel(e, d.h);
		if (!q) return;
		const [s, b] = [d.start, this.blend];
		if (d.grip === "move") Object.assign(b, { x: s.x + q[0] - d.at[0], y: s.y + q[1] - d.at[1] });
		else if (d.grip === "turn") {
			let a = s.turn + ((Math.atan2(q[1] - s.y, q[0] - s.x) - Math.atan2(d.at[1] - s.y, d.at[0] - s.x)) * 180) / Math.PI;
			if (e.shiftKey) a = Math.round(a / 15) * 15;
			b.turn = Math.round(((((a % 360) + 540) % 360) - 180) * 100) / 100;
		} else {
			const r0 = Math.max(Math.hypot(d.at[0] - s.x, d.at[1] - s.y), 1e-6);
			b.scale = Math.round(Math.max(0.01, (s.scale * Math.hypot(q[0] - s.x, q[1] - s.y)) / r0) * 1000) / 1000;
		}
		this.ghost.update(b);
		this.onChange?.();
	}

	// True while a stroke or a stamp has no undo step yet (see Editor.hold).
	painting(): boolean {
		return this.open > 0;
	}

	// Resolves when all strokes and jobs that are queued now are done.
	idle(): Promise<unknown> {
		return this.strokes.then(() => this.queue);
	}

	private job<T>(f: () => Promise<T>): Promise<T> {
		const p = this.queue.then(f);
		this.queue = p.catch((e) => this.onError?.(String(e), "error"));
		return p;
	}

	// Load the cells of a changed area into the 3D view.
	private async show(r: Rect) {
		this.viewer.updateHeights(r, await heightRegion(r));
	}

	private down(e: PointerEvent) {
		if (!this.tool || e.button !== 0 || !this.viewer.terrain) return;
		const c = this.cursor(e);
		if (!c) return;
		const p = [c.x, c.y];
		if (this.tool === "blend") {
			if (!this.ref) return void this.onError?.("Load a reference heightmap first.", "warning");
			if (this.placing) {
				if (e.altKey) return;
				this.drag = { grip: this.grip(c.x, c.y), h: c.h, at: p, start: this.place() };
				if (this.drag.grip === "turn") this.canvas.style.cursor = "grabbing";
				return;
			}
			if (e.ctrlKey) {
				this.job(() => heightReferenceOffset(this.place(), p)).then((o) => {
					if (o === null) return this.onError?.("The reference is not at that point.", "warning");
					Object.assign(this.blend, { offset: Math.round(o * 100) / 100, auto: false });
					this.ghost.update(this.blend);
					this.onChange?.();
				});
				return;
			}
		}
		if (e.ctrlKey && (this.tool === "flatten" || this.tool === "plane")) {
			this.job(() => heightPick(p[0], p[1])).then((h) => {
				if (this.tool === "flatten") this.flatten = Math.round(h * 100) / 100;
				else this.plane = this.plane.length === 3 ? [...this.plane, p[0], p[1], h] : [p[0], p[1], h];
				this.onChange?.();
			});
			return;
		}
		if (this.tool === "plane" && this.plane.length < 6 && !e.shiftKey) {
			this.onError?.("Ctrl+click two points to set the plane first.", "warning");
			return;
		}
		if (this.tool === "stamp") {
			const s = this.stamp;
			if (!s.loaded) {
				this.onError?.("Load a stamp image first.", "warning");
				return;
			}
			const [size, height, max] = [s.size, s.height, s.max];
			this.begin(async () => {
				const r = await this.job(() => heightStamp(p[0], p[1], size, height, max));
				if (r) await this.finish(r);
			});
			return;
		}
		const tool = e.shiftKey ? "smooth" : e.ctrlKey && this.tool === "raise" ? "lower" : e.ctrlKey && this.tool === "lower" ? "raise" : this.tool;
		const [rad, hard, str] = [this.radius, this.hardness, tool === "smooth" ? (this.strengths.smooth ?? 0.5) : this.strength];
		const value = tool === "flatten" ? this.flatten : this.noiseSize;
		const plane = this.plane.length === 6 ? [...this.plane] : [0, 0, 0, 0, 0, 0];
		const seed = (Math.random() * 2 ** 32) >>> 0;
		const place = this.place();
		const send = tool === "blend" ? (pts: number[][]) => heightBlend(pts, rad, hard, str, place) : (pts: number[][]) => heightPaint(pts, rad, hard, str, tool, value, plane, seed);
		const s: Stroke = { pending: [p], busy: true, done: false, send, close: () => {} };
		this.stroke = s;
		this.begin(() => {
			this.viewer.holdHeights(true);
			s.busy = false;
			this.flush(s);
			return new Promise<void>((r) => (s.close = r));
		});
	}

	// Start a stroke or a stamp after the end of the one before it.
	private begin(f: () => Promise<void>) {
		this.open++;
		this.strokes = this.strokes.then(f).catch(() => {}).finally(() => this.open--);
	}

	private move(e: PointerEvent) {
		if (this.drag) return e.buttons & 1 ? this.dragTo(e) : this.up();
		if (this.tool === "blend" && this.placing && this.ref && !e.buttons) {
			const c = this.cursor(e);
			this.canvas.style.cursor = c ? GRIP_CURSOR[this.grip(c.x, c.y)] : "";
		}
		const s = this.stroke;
		if (!s) return;
		if (!(e.buttons & 1)) return this.up();
		const p = this.ground(e);
		if (p) s.pending.push(p);
		this.flush(s);
	}

	private up() {
		if (this.drag) {
			this.drag = undefined;
			this.canvas.style.cursor = "";
			this.placed().catch(() => undefined);
			return;
		}
		const s = this.stroke;
		if (!s) return;
		this.stroke = undefined;
		s.done = true;
		this.flush(s);
	}

	// Send the waiting points (one request at a time, as in maskview.ts). At the end: close the stroke and make the undo step.
	private flush(s: Stroke) {
		if (s.busy) return;
		if (!s.pending.length) {
			if (s.done) {
				s.busy = true;
				this.job(() => heightEndStroke())
					.then(() => s.rect && this.finish(s.rect, true))
					.catch(() => {})
					.finally(() => {
						this.viewer.holdHeights(false);
						s.close();
					});
			}
			return;
		}
		const pts = s.last ? [s.last, ...s.pending] : s.pending;
		s.last = s.pending[s.pending.length - 1];
		s.pending = [];
		s.busy = true;
		this.job(() => s.send(pts))
			.then(async (r) => {
				if (!r) return;
				s.rect = s.rect ? [Math.min(s.rect[0], r[0]), Math.min(s.rect[1], r[1]), Math.max(s.rect[2], r[2]), Math.max(s.rect[3], r[3])] : r;
				await this.show(r);
			})
			.catch(() => {})
			.finally(() => {
				s.busy = false;
				this.flush(s);
			});
	}

	// After a stroke, a stamp, or a shape action (the last undo step of the heights in the core): move the objects in the area with the
	// ground, and put one undo step on the editor.
	// `own`: the objects that do not move with the ground (from their id and position). Gives the meters that the object moves up, 0 for
	// an object that stays, or undefined for an object that moves with the ground.
	async finish(r: Rect, shown = false, own?: (id: number, x: number, y: number) => number | undefined) {
		if (!shown) await this.show(r);
		const t = this.viewer.terrain!;
		const st = this.ed.store;
		const changes: Change[] = [];
		if (this.follow || own) {
			// The heights of the area before the change, with two cells around it for the interpolation at its edge.
			const [c0, r0, c1, r1] = [Math.max(0, r[0] - 2), Math.max(0, r[1] - 2), Math.min(t.ncols, r[2] + 2), Math.min(t.nrows, r[3] + 2)];
			const old = await heightRegion([c0, r0, c1, r1], true);
			const [w, h] = [c1 - c0, r1 - r0];
			// The area in local meters, from the cells (row 0 is the north row).
			const [x0, x1] = [r[0] * t.cell, (r[2] - 1) * t.cell];
			const [y0, y1] = [(t.nrows - r[3]) * t.cell, (t.nrows - 1 - r[1]) * t.cell];
			for (const id of st.ids()) {
				const o = id * 12;
				const [x, y] = [st.t[o + 9], st.t[o + 11]];
				if (x < x0 - t.cell || x > x1 + t.cell || y < y0 - t.cell || y > y1 + t.cell) continue;
				const move = own?.(id, x, y);
				if (move === undefined && !this.follow) continue;
				const d = move ?? sample(t.heights, t.ncols, t.nrows, t.cell, x, y) - sample(old, w, h, t.cell, x - c0 * t.cell, y - (t.nrows - r1) * t.cell);
				if (Math.abs(d) < 1e-4) continue;
				changes.push(lift(st, id, d, move === undefined));
			}
			st.apply(changes, true);
		}
		const redraw = (rect: Rect | null) => rect && this.show(rect);
		this.ed.pushStep({ label: "Terrain change", images: ["heights"], changes, flip: () => this.job(() => heightUndo(false)).then(redraw), redo: () => this.job(() => heightUndo(true)).then(redraw) });
		this.onChange?.();
	}
}
