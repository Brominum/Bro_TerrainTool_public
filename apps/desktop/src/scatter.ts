// Scatter brush in the 3D view: paint objects of the fill panel recipe. Each dab adds objects until the circle has the density
// of the recipe; the spacing, slope, height, and water rules apply. Shift+paint removes the objects of the recipe models under the brush.
// One stroke is one undo step. The objects go into the active layer.
// Avoid objects and Avoid shapes: see obstacles.ts. The trees and bushes are obstacles at their trunk, so that new objects can go
// under their crowns. The objects of the recipe models use the spacing.
import * as THREE from "three";
import type { Editor } from "./editor";
import type { Recipe } from "./FillPanel";
import { Obstacles } from "./obstacles";
import { random } from "./shapes";
import type { ShapeEditor } from "./shapeview";
import { NEW, type Change, type ObjectStore } from "./store";
import { fromText } from "./transform";
import type { Viewer } from "./viewer";
import type { Say } from "./messages";

// The objects of the recipe models in a grid of cells as large as the spacing (at least 1 m), the model offsets, and the obstacles.
interface Scene {
	grid: Map<string, number[][]>;
	offs: number[][];
	obs?: Obstacles;
}
interface Stroke extends Partial<Scene> {
	erase: boolean;
	changes: Change[];
	models: number[];
	rnd: () => number;
	recipe: Recipe;
	last?: number[];
	// The mouse button is up.
	done?: boolean;
}

export class ScatterBrush {
	enabled = false;
	radius = 20;
	onChange?: () => void;
	onError?: Say;
	private ring: THREE.LineLoop;
	private stroke?: Stroke;
	// Strokes without an undo step yet (see Editor.hold).
	private open = 0;
	// The grid and the obstacles of the last stroke. They are correct until the objects, the shapes, or the recipe change.
	private cache?: { key: string; version: number; store: ObjectStore; lib: unknown; ready: Promise<Scene> };

	constructor(private viewer: Viewer, private ed: Editor, canvas: HTMLCanvasElement, private recipe: { current: () => Recipe }, private se?: ShapeEditor) {
		const g = new THREE.BufferGeometry();
		g.setAttribute("position", new THREE.BufferAttribute(new Float32Array(64 * 3), 3));
		this.ring = new THREE.LineLoop(g, new THREE.LineBasicMaterial({ color: 0x60ff60, depthTest: false }));
		this.ring.frustumCulled = false;
		this.ring.renderOrder = 10;
		this.ring.visible = false;
		viewer.scene.add(this.ring);
		const prev = viewer.onFrame;
		viewer.onFrame = () => {
			prev?.();
			this.updateRing();
		};
		canvas.addEventListener("pointerdown", (e) => this.down(e));
		canvas.addEventListener("pointermove", (e) => this.move(e));
		window.addEventListener("pointerup", () => this.up());
	}

	setEnabled(on: boolean) {
		this.enabled = on;
		this.ed.enabled = !on;
		if (on) {
			this.ed.startPlace(null);
			this.ed.select([]);
		}
		this.onChange?.();
	}

	private updateRing() {
		const c = this.viewer.lastCursor;
		this.ring.visible = this.enabled && !!c;
		if (!this.ring.visible || !c) return;
		const p = this.ring.geometry.getAttribute("position") as THREE.BufferAttribute;
		for (let i = 0; i < 64; i++) {
			const a = (i / 64) * Math.PI * 2;
			const [x, y] = [c.x + Math.cos(a) * this.radius, c.y + Math.sin(a) * this.radius];
			p.setXYZ(i, x, (this.viewer.heightAt(x, y) ?? c.h) + 0.5, -y);
		}
		p.needsUpdate = true;
	}

	painting(): boolean {
		return this.open > 0;
	}

	// The grid and the obstacles for a stroke. A new one only after a change: on a large map it takes seconds.
	private scene(recipe: Recipe, models: number[]): Promise<Scene> {
		const st = this.ed.store;
		const { spacing, gap, shapeGap } = recipe.settings;
		const key = JSON.stringify([models, spacing, gap, shapeGap, recipe.avoid, recipe.avoidShapes, recipe.avoidShapes && this.se ? [...this.se.hidden] : []]);
		const c = this.cache;
		if (c && c.key === key && c.version === this.ed.version && c.store === st && c.lib === this.ed.lib) return c.ready;
		const make = async (): Promise<Scene> => {
			const cell = Math.max(1, spacing);
			const grid = new Map<string, number[][]>();
			const set = new Set(models);
			for (const id of st.ids()) {
				if (!set.has(st.model[id])) continue;
				const [x, y] = [st.t[id * 12 + 9], st.t[id * 12 + 11]];
				const k = `${Math.floor(x / cell)},${Math.floor(y / cell)}`;
				(grid.get(k) ?? grid.set(k, []).get(k)!).push([x, y, id]);
			}
			const shapes = recipe.avoidShapes && this.se ? this.se.avoidShapes() : { lines: [], rings: [] };
			const obs = recipe.avoid || shapes.lines.length || shapes.rings.length
				? Obstacles.make(this.ed, { objects: recipe.avoid, plants: true, skip: set, gap: Math.max(0, gap), ...shapes, shapeGap: Math.max(0, shapeGap) })
				: undefined;
			return { grid, offs: await Promise.all(models.map((m) => this.ed.offset(m))), obs: await obs };
		};
		const ready = make();
		this.cache = { key, version: this.ed.version, store: st, lib: this.ed.lib, ready };
		return ready;
	}

	private async down(e: PointerEvent) {
		if (!this.enabled || e.button !== 0 || !this.viewer.terrain) return;
		const recipe = this.recipe.current();
		const weights = recipe.settings.weights;
		if (!recipe.models.length || !weights.some((w) => w > 0)) {
			this.onError?.("Add models to the recipe in the Object fill panel first.", "warning");
			return;
		}
		const st = this.ed.store;
		const models = recipe.models.map((m) => st.modelId(m));
		const p = this.viewer.groundAt(e);
		const s: Stroke = { erase: e.shiftKey, changes: [], models, rnd: random((Math.random() * 2 ** 32) >>> 0), recipe };
		this.stroke = s;
		this.open++;
		// The first dab waits for the scene, also when the mouse button is up before.
		try {
			Object.assign(s, await this.scene(recipe, models));
			if (p) this.dab(s, p);
		} catch (err) {
			this.cache = undefined;
			this.onError?.(String(err), "error");
		}
		if (s.done) this.end(s);
	}

	private move(e: PointerEvent) {
		const s = this.stroke;
		if (!s) return;
		if (!(e.buttons & 1)) return this.up();
		if (!s.grid) return;
		const p = this.viewer.groundAt(e);
		// A new dab each quarter of the radius.
		if (p && (!s.last || Math.hypot(p[0] - s.last[0], p[1] - s.last[1]) > this.radius / 4)) this.dab(s, p);
	}

	private up() {
		const s = this.stroke;
		this.stroke = undefined;
		if (!s) return;
		s.done = true;
		if (s.grid) this.end(s);
	}

	// One undo step for the stroke.
	private end(s: Stroke) {
		this.open--;
		if (!s.changes.length) return;
		this.ed.pushStep({ label: "Scatter brush", changes: s.changes });
		// The grid has the objects of the stroke, and the obstacles do not use them.
		if (this.cache) this.cache.version = this.ed.version;
		this.onChange?.();
	}

	private near(s: Stroke, x: number, y: number, r: number): number[][] {
		const cell = Math.max(1, s.recipe.settings.spacing);
		const out: number[][] = [];
		for (let i = Math.floor((x - r) / cell); i <= Math.floor((x + r) / cell); i++) {
			for (let j = Math.floor((y - r) / cell); j <= Math.floor((y + r) / cell); j++) {
				for (const p of s.grid!.get(`${i},${j}`) ?? []) if (Math.hypot(p[0] - x, p[1] - y) < r) out.push(p);
			}
		}
		return out;
	}

	private dab(s: Stroke, c: number[]) {
		const grid = s.grid!;
		s.last = c;
		const st = this.ed.store;
		const r = this.radius;
		const changes: Change[] = [];
		// The new points of the grid. They get their ids after the change of the store.
		const added: number[][] = [];
		const inCircle = this.near(s, c[0], c[1], r);
		if (s.erase) {
			for (const p of inCircle) {
				if (!st.alive(p[2]) || !st.editable(p[2])) continue;
				changes.push({ id: p[2], before: st.snapshot(p[2]), after: null });
				const k = `${Math.floor(p[0] / Math.max(1, s.recipe.settings.spacing))},${Math.floor(p[1] / Math.max(1, s.recipe.settings.spacing))}`;
				grid.set(k, (grid.get(k) ?? []).filter((q) => q[2] !== p[2]));
			}
		} else {
			const set = s.recipe.settings;
			const target = (set.density / 10000) * Math.PI * r * r;
			let need = Math.round(target - inCircle.length);
			const total = set.weights.reduce((a, w) => a + Math.max(0, w), 0);
			const maxSlope = Math.tan((Math.min(90, Math.max(0, set.maxSlope)) * Math.PI) / 180);
			const h = (x: number, y: number) => this.ed.ground(x, y);
			for (let tries = 0; need > 0 && tries < need * 30 + 30; tries++) {
				const a = s.rnd() * Math.PI * 2;
				const d = Math.sqrt(s.rnd()) * r;
				const [x, y] = [c[0] + Math.cos(a) * d, c[1] + Math.sin(a) * d];
				if (set.spacing > 0 && this.near(s, x, y, set.spacing).length) continue;
				const z = h(x, y);
				const [gx, gy] = [(h(x + 1, y) - h(x - 1, y)) / 2, (h(x, y + 1) - h(x, y - 1)) / 2];
				if (z < set.minHeight || z > set.maxHeight || (set.noWater && z < 0) || Math.hypot(gx, gy) > maxSlope) continue;
				if (s.obs?.blocked(x, y, z)) continue;
				let pick = s.rnd() * total;
				const k = Math.max(0, set.weights.findIndex((w) => (pick -= Math.max(0, w)) < 0));
				const yaw = set.randomYaw ? s.rnd() * 360 : 0;
				const scale = set.scale[0] + s.rnd() * (set.scale[1] - set.scale[0]);
				let [pitch, roll] = [0, 0];
				if (set.tilt) {
					const ya = (yaw * Math.PI) / 180;
					pitch = (Math.atan(gx * Math.sin(ya) + gy * Math.cos(ya)) * 180) / Math.PI;
					roll = (-Math.atan(gx * Math.cos(ya) - gy * Math.sin(ya)) * 180) / Math.PI;
				}
				if (set.lean > 0) {
					const [k, d] = [s.rnd() * set.lean, s.rnd() * Math.PI * 2];
					pitch += k * Math.cos(d);
					roll += k * Math.sin(d);
				}
				const t = fromText({ x, y, yaw, pitch, roll, scale, z: 0 }, s.offs![k], 0, 0, true, h);
				changes.push({ id: NEW, before: null, after: { model: s.models[k], t, layer: this.ed.activeLayer } });
				const gk = `${Math.floor(x / Math.max(1, set.spacing))},${Math.floor(y / Math.max(1, set.spacing))}`;
				const q = [x, y, NEW];
				(grid.get(gk) ?? grid.set(gk, []).get(gk)!).push(q);
				added.push(q);
				need--;
			}
		}
		if (!changes.length) return;
		st.apply(changes, true);
		added.forEach((q, i) => (q[2] = changes[i].id));
		for (const c of changes) s.changes.push(c);
	}
}
