// Least-cost path tool (Shapes tab): click two or more points on the terrain. The path goes from point 1 to point 2, then to point 3, and
// so on, each part with the lowest cost of grade, mask layers, water, and turns (lcp.rs). The path shows in orange while you add points.
// Backspace removes the last point, Enter or Commit makes a new line in the active layer, Escape stops. "Route line" puts the selected
// line on the path through its own points (one undo step). Each part is calculated one time for the same points and settings.
import * as THREE from "three";
import { pathSegment, type PathResult, type PathSettings, type Terrain } from "./data";
import { simplifyAngle, type Shape } from "./shapes";
import type { ShapeEditor } from "./shapeview";
import type { Viewer } from "./viewer";
import { is, keyText } from "./keys";
import type { Say } from "./messages";

// The settings of the panel. Layer costs by layer name (the mask palette changes with layers.cfg). Bridges: water costs `water` times
// its length; else water blocks the path. Simplify: the smallest turn (degrees) that a corner of the result needs to stay; 0 keeps all.
export interface PathToolSettings extends Omit<PathSettings, "layers" | "water"> {
	bridges: boolean;
	water: number;
	layerCosts: Record<string, number>;
	smooth: boolean;
	simplify: number;
}

export const DEFAULT_PATH: PathToolSettings = { step: 10, maxGrade: 12, slope: 4, turn: 20, maxTurn: 90, bridges: false, water: 3, sea: 0, margin: 500, layerCosts: {}, smooth: true, simplify: 5 };

export class PathTool {
	enabled = false;
	settings: PathToolSettings = { ...DEFAULT_PATH, layerCosts: {} };
	// The points to go through (local meters), in the order of the clicks.
	points: number[][] = [];
	// The result of each part (from point i to point i + 1), or the reason why no path is possible. Null: not calculated yet.
	parts: (PathResult | string | null)[] = [];
	busy = false;
	// The layer name of each mask palette color (set by the app).
	maskNames: string[] = [];
	onChange?: () => void;
	onError?: Say;
	onBusy?: (label: string) => void;
	// Goes up with each change of the heights or the mask (set by the app): the parts from before it are not correct any more.
	version: () => string = () => "";
	private cache = new Map<string, PathResult | string>();
	private cacheOf?: Terrain;
	// A new calculation (a change of the points or the settings) stops the old one after its current part.
	private run = 0;
	private group = new THREE.Group();
	private lineMat = new THREE.LineBasicMaterial({ color: 0xff8020, depthTest: false, transparent: true });

	constructor(private viewer: Viewer, private se: ShapeEditor, canvas: HTMLCanvasElement) {
		this.group.renderOrder = 950;
		viewer.scene.add(this.group);
		canvas.addEventListener("pointerdown", (e) => {
			if (!this.enabled || e.button !== 0 || e.altKey) return;
			const g = this.viewer.groundAt(e);
			if (!g) return;
			this.points.push(g);
			this.route();
		});
		canvas.addEventListener("keydown", (e) => {
			if (!this.enabled) return;
			if (is(e, "tool.cancel")) this.setEnabled(false);
			else if (is(e, "tool.backPoint") && this.points.length) (this.points.pop(), this.route());
			else if (is(e, "tool.finish")) this.commit().catch((x) => this.onError?.(String(x), "error"));
			else return;
			e.preventDefault();
			e.stopPropagation();
		});
	}

	setEnabled(on: boolean) {
		this.enabled = on;
		// The shape editor does not take the clicks while the tool is on.
		this.se.paused = on;
		if (!on) {
			this.points = [];
			this.parts = [];
			this.run++;
		}
		this.draw();
		this.onChange?.();
	}

	// The settings for the core: the layer costs by palette index.
	core(): PathSettings {
		const s = this.settings;
		return { step: s.step, maxGrade: s.maxGrade, slope: s.slope, turn: s.turn, maxTurn: s.maxTurn, water: s.bridges ? s.water : 0, sea: s.sea, margin: s.margin, layers: this.maskNames.map((n) => s.layerCosts[n] ?? 1) };
	}

	// Calculate the parts that are not calculated yet (after a change of the points or the settings), then draw.
	route() {
		this.parts = this.points.slice(1).map(() => null);
		this.draw();
		this.onChange?.();
		this.solve(this.points, this.core(), (i, r) => {
			this.parts[i] = r;
			this.draw();
			this.onChange?.();
		});
	}

	// The parts from each point to the next. `done` gets each part as it is ready. Returns the parts, or null when a newer run started.
	private async solve(points: number[][], cs: PathSettings, done?: (i: number, r: PathResult | string) => void): Promise<(PathResult | string)[] | null> {
		const run = ++this.run;
		const out: (PathResult | string)[] = [];
		// A change of the map (heights, mask) can give a different path.
		if (this.cacheOf !== this.viewer.terrain) this.cache.clear();
		this.cacheOf = this.viewer.terrain;
		const key0 = JSON.stringify([cs, this.version()]);
		this.busy = true;
		try {
			for (let i = 0; i + 1 < points.length; i++) {
				const key = JSON.stringify([key0, points[i], points[i + 1]]);
				let r = this.cache.get(key);
				if (!r) {
					this.onBusy?.(`Least-cost path: part ${i + 1} of ${points.length - 1}`);
					r = await pathSegment(points[i], points[i + 1], cs).catch((e) => String(e));
					this.onBusy?.("");
					if (r !== "cancelled") this.cache.set(key, r);
					// A large cache is not necessary: the last few hundred parts.
					if (this.cache.size > 500) this.cache.delete(this.cache.keys().next().value!);
				}
				if (run !== this.run) return null;
				out.push(r);
				done?.(i, r);
			}
		} finally {
			if (run === this.run) this.busy = false;
		}
		return out;
	}

	// The full path: the parts one after the other (a part starts at the end of the part before). Null when a part is not ready.
	static join(parts: (PathResult | string | null)[]): { points: number[][]; length: number; maxGrade: number } | string | null {
		const points: number[][] = [];
		let [length, maxGrade] = [0, 0];
		for (const [i, p] of parts.entries()) {
			if (p === null) return null;
			if (typeof p === "string") return `Part ${i + 1}: ${p}`;
			points.push(...(points.length ? p.points.slice(1) : p.points));
			length += p.length;
			maxGrade = Math.max(maxGrade, p.maxGrade);
		}
		return points.length >= 2 ? { points, length, maxGrade } : null;
	}

	// The points of the line from a full path: fewer points by the turn angle (see simplifyAngle).
	private finalPoints(points: number[][]): number[][] {
		const a = this.settings.simplify;
		return a > 0 ? simplifyAngle(points, false, a).map((i) => points[i]) : points;
	}

	// Make a new line of the path in the active layer (one undo step), and start again with no points.
	async commit() {
		const j = PathTool.join(this.parts);
		if (!j) throw this.points.length < 2 ? "Click two points at least." : "Wait for the path (it is not ready).";
		if (typeof j === "string") throw j;
		const all = this.se.shapes;
		const id = all.reduce((m, s) => Math.max(m, s.id), 0) + 1;
		const n = all.filter((s) => s.name.startsWith("Path ")).length + 1;
		const points = this.finalPoints(j.points);
		await this.se.edit((list) => {
			list.push({ id, kind: "line", name: `Path ${n}`, group: this.se.activeGroup ?? "lines", points, props: [], smooth: this.settings.smooth, closed: false });
			return [id];
		});
		this.points = [];
		this.parts = [];
		this.draw();
		this.se.pick([id]);
		this.onError?.(`Path ${n}: ${points.length} points, ${(j.length / 1000).toFixed(2)} km, largest grade ${j.maxGrade.toFixed(1)}% (${keyText("edit.undo")} removes it).`);
	}

	// Put the selected line on the least-cost path through its points, in order (one undo step). The line keeps its properties.
	async routeLine(s: Shape) {
		if (s.kind !== "line" || s.points.length < 2) throw "Select a line with two points at least.";
		const pts = s.closed ? [...s.points, s.points[0]] : s.points;
		const parts = await this.solve(pts, this.core());
		if (!parts) return;
		const j = PathTool.join(parts);
		if (!j || typeof j === "string") throw j ?? "No path.";
		const points = this.finalPoints(j.points);
		await this.se.edit((list) => {
			const t = list.find((x) => x.id === s.id)!;
			t.points = s.closed ? points.slice(0, -1) : points;
			t.smooth = this.settings.smooth;
			return [s.id];
		});
		this.onError?.(`${s.name}: ${points.length} points, ${(j.length / 1000).toFixed(2)} km, largest grade ${j.maxGrade.toFixed(1)}% (${keyText("edit.undo")} gives back the line).`);
	}

	// The preview: the clicked points (white) and the parts that are ready (orange).
	private draw() {
		for (const c of [...this.group.children]) {
			this.group.remove(c);
			(c as THREE.Line).geometry.dispose();
			if (c instanceof THREE.Points) (c.material as THREE.Material).dispose();
		}
		const lift = (p: number[]) => [p[0], (this.viewer.heightAt(p[0], p[1]) ?? 0) + 0.8, -p[1]];
		if (this.enabled && this.points.length) {
			const g = new THREE.BufferGeometry().setAttribute("position", new THREE.Float32BufferAttribute(this.points.flatMap(lift), 3));
			const m = new THREE.Points(g, new THREE.PointsMaterial({ color: 0xffffff, size: 13 * this.viewer.renderer.getPixelRatio(), sizeAttenuation: false, depthTest: false, transparent: true }));
			m.renderOrder = 1003;
			m.frustumCulled = false;
			this.group.add(m);
		}
		const cell = this.viewer.terrain?.cell ?? 5;
		for (const p of this.enabled ? this.parts : []) {
			if (!p || typeof p === "string") continue;
			// Points on the terrain about one cell apart, so that the line follows the ground.
			const v: number[] = [];
			for (let i = 0; i + 1 < p.points.length; i++) {
				const [a, b] = [p.points[i], p.points[i + 1]];
				const n = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / cell));
				for (let k = 0; k <= n; k++) v.push(...lift([a[0] + ((b[0] - a[0]) * k) / n, a[1] + ((b[1] - a[1]) * k) / n]));
			}
			const g = new THREE.BufferGeometry().setAttribute("position", new THREE.Float32BufferAttribute(v, 3));
			const l = new THREE.Line(g, this.lineMat);
			l.renderOrder = 1002;
			l.frustumCulled = false;
			this.group.add(l);
		}
		this.viewer.redraw();
	}
}
