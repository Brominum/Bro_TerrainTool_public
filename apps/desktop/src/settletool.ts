// Settlement tool in the 3D view (Objects tab): a click on the terrain makes a settlement plan around that point (see settlement.ts),
// and the outlines show it. "Generate again" uses a new seed, "Commit" changes the map as one undo step: the objects that are there go
// (within the clear distance), the ground under the buildings is flat, the buildings, fences and props go into a new layer as one
// settlement (a fill entry: the Layers panel can edit or delete it), the connector road becomes a road shape with cut and fill, and the
// mask is painted under the yards and the road. Edit of a settlement loads its settings; its commit replaces the settlement (an undo of
// it when it was the last change, else a delete of its objects: then the terrain and mask changes of the old one stay).
// The footprint mode (Shapes tab, Buildings) uses the same preview and commit: a building in each polygon of a shape group (see
// footprints.ts), with its own settings and building list.
import * as THREE from "three";
import { grow, toWorld } from "./buildings";
import { heightFlattenPolygons, heightRoad, maskBand, maskPolygons } from "./data";
import type { Editor, Step } from "./editor";
import { nameLength } from "./fencetool";
import type { HeightBrush } from "./heightbrush";
import type { MaskView } from "./maskview";
import { footPlan, outlineOf } from "./footprints";
import { DEFAULT_SETTLE, plan, type FenceModel, type SettlePlan, type SettleRoad, type SettleSettings, type Tier } from "./settlement";
import { curve, inside, roadId } from "./shapes";
import type { ShapeEditor } from "./shapeview";
import { NEW, type Change, type Fill } from "./store";
import { fromText } from "./transform";
import type { Viewer } from "./viewer";
import { keyText } from "./keys";
import type { Say } from "./messages";

export interface SettleModel {
	model: string;
	weight: number;
}

// What a settlement keeps in its fill entry, so that it can be edited and generated again.
export interface SettleSaved {
	point: number[];
	settings: SettleSettings;
	houses: SettleModel[];
	props: SettleModel[];
}

export class SettleTool {
	enabled = false;
	settings: SettleSettings = { ...DEFAULT_SETTLE, seed: newSeed() };
	houses: SettleModel[] = [];
	// The settings and the building list of the other mode (settlement or footprints).
	other: { settings: SettleSettings; houses: SettleModel[] } = { settings: { ...DEFAULT_SETTLE, source: "footprints", seed: newSeed() }, houses: [] };
	props: SettleModel[] = [];
	// The tier of each road ID (RoadsLib.cfg). The project file keeps it. Without an entry: from the road width (see tierOf).
	tiers: Record<number, Tier> = {};
	// All model names with "fence" in the name (the model scan), for the compound fences.
	fenceNames: string[] = [];
	point?: number[];
	result?: SettlePlan;
	// The settlement (fill index) that the next commit replaces, and the undo step of each committed settlement (this session).
	editing?: number;
	private steps = new Map<number, Step>();
	onChange?: () => void;
	onError?: Say;
	private outline = new THREE.Group();
	private busy = false;

	constructor(private viewer: Viewer, readonly ed: Editor, private hb: HeightBrush, private mv: MaskView, private se: ShapeEditor, canvas: HTMLCanvasElement) {
		viewer.scene.add(this.outline);
		canvas.addEventListener("pointerdown", (e) => {
			// Footprints: the plan is for all the footprints of the group, a click does not make a plan.
			if (!this.enabled || e.button !== 0 || this.foot) return;
			const p = this.viewer.groundAt(e);
			if (p) this.generate(p).catch((x) => this.onError?.(String(x), "error"));
		});
	}

	// True in the footprint mode (buildings in the polygons of a shape group, see startFootprints).
	get foot(): boolean {
		return this.settings.source === "footprints";
	}

	// Change between the settlement mode and the footprint mode. Each mode keeps its settings and its building list.
	private setFoot(on: boolean) {
		if (on === this.foot) return;
		[this.settings, this.other.settings] = [this.other.settings, this.settings];
		[this.houses, this.other.houses] = [this.other.houses, this.houses];
		this.settings.source = on ? "footprints" : "roads";
		this.point = this.result = this.editing = undefined;
	}

	// Start the footprint mode for a shape group (Shapes tab): the plan for all its polygons shows at once.
	startFootprints(group: string) {
		if (this.enabled) this.setEnabled(false);
		this.setFoot(true);
		this.settings.footGroup = group;
		this.enabled = true;
		this.onChange?.();
		const pts = this.groupPolygons().flat();
		const c = pts.length ? [pts.reduce((a, q) => a + q[0], 0) / pts.length, pts.reduce((a, q) => a + q[1], 0) / pts.length] : [0, 0];
		this.generate(c).catch((e) => this.onError?.(String(e), "error"));
	}

	// The polygons of the footprint group.
	groupPolygons(): number[][][] {
		return this.se.shapes.filter((x) => !x.deleted && x.kind === "polygon" && x.group === this.settings.footGroup && x.points.length >= 3).map((x) => x.points);
	}

	setEnabled(on: boolean) {
		const foot = this.foot;
		this.enabled = on;
		if (!foot || on) this.ed.enabled = !on;
		// The Settlement button of the Objects tab starts the settlement mode.
		if (on && foot) this.setFoot(false);
		if (on) {
			this.ed.startPlace(null);
		} else {
			this.point = this.result = this.editing = undefined;
			this.draw();
		}
		this.onChange?.();
	}

	// The road IDs of RoadsLib.cfg, and the width of a road type.
	roadIds(): number[] {
		return [...this.se.roads.keys()];
	}

	roadWidth(id: number): number {
		return this.se.roads.get(id)?.width ?? 6;
	}

	// The shape groups with polygons (for the footprints), and the number of polygons in each.
	polygonGroups(): [string, number][] {
		const n = new Map<string, number>();
		for (const x of this.se.shapes) if (!x.deleted && x.kind === "polygon") n.set(x.group, (n.get(x.group) ?? 0) + 1);
		return [...n].sort((a, b) => a[0].localeCompare(b[0]));
	}

	// The tier of a road ID: the saved choice, else from the width (8 m or more: main, 5 m or more: side, else track).
	tierOf(id: number): Tier {
		const w = this.se.roads.get(id)?.width ?? 6;
		return this.tiers[id] ?? (w >= 8 ? "main" : w >= 5 ? "side" : "track");
	}

	// A new plan at the point (or at the last point with a new seed).
	async generate(p = this.point, seed = this.settings.seed) {
		if (!p || this.busy) return;
		this.point = p;
		this.settings.seed = seed;
		const ed = this.ed;
		await ed.loadInfos([...this.houses, ...this.props].map((m) => m.model).concat(this.fenceNames));
		const info = (m: string) => ed.infos.get(m) ?? null;
		const houses = this.houses.flatMap((h) => (info(h.model) ? [{ ...h, info: info(h.model)! }] : []));
		if (!houses.length) throw "add building models to the list first (pick them in the model list, then Add)";
		const props = this.props.map((h) => ({ ...h, info: info(h.model) }));
		const fences: FenceModel[] = this.fenceNames.flatMap((m) => {
			const f = info(m)?.footprint;
			if (!f) return [];
			const [sx, sz] = [f[2] - f[0], f[3] - f[1]];
			const length = nameLength(m) ?? Math.max(sx, sz);
			return length >= 0.5 ? [{ model: m, length, xLong: sx >= sz }] : [];
		});
		const s = this.settings;
		const foot = this.foot;
		const reach = foot ? Infinity : s.radius + 200;
		const roads: SettleRoad[] = this.se.roadLines().flatMap((l) => {
			const box = l.points.reduce((b, q) => [Math.min(b[0], q[0]), Math.min(b[1], q[1]), Math.max(b[2], q[0]), Math.max(b[3], q[1])], [Infinity, Infinity, -Infinity, -Infinity]);
			if (box[0] > p[0] + reach || box[2] < p[0] - reach || box[1] > p[1] + reach || box[3] < p[1] - reach) return [];
			const id = roadId(l) ?? -1;
			return [{ line: curve(l, 2), width: this.se.roads.get(id)?.width ?? 6, tier: this.tierOf(id) }];
		});
		if (foot) {
			const f = footPlan(this.groupPolygons(), houses, roads.map((r) => r.line), { seed: s.seed, tolerance: s.footTol, split: s.footSplit, reach: 60, fallback: s.footFallback, byWeight: s.footByWeight, faceRoad: s.footRoad, turn: s.footTurn, gap: s.footGap }, this.existing(p, reach));
			this.result = { houses: f.houses, yards: [], fences: [], props: [], missed: f.missed, poor: f.poor, skipped: f.skipped };
		} else this.result = plan(p, s, roads, houses, props, fences, (x, y) => this.viewer.heightAt(x, y), this.existing(p, reach), (id) => this.se.roads.get(id)?.width ?? 6);
		this.draw();
		this.onChange?.();
		if (!this.result.houses.length) this.onError?.(foot ? `No building: the group "${s.footGroup}" has no polygons, or no polygon gets a model in the size tolerance (turn on the random model, or add more building models).` : "No building fits: no road of the selected tiers in the radius (or turn on the connector road), or the ground is too steep or under water.", "warning");
	}

	// The footprints of the buildings that are there (objects whose model has building data) near p, except the edited settlement.
	private existing(p: number[], reach: number): number[][][] {
		const st = this.ed.store;
		const out: number[][][] = [];
		for (const id of st.ids()) {
			const o = id * 12;
			const [x, y] = [st.t[o + 9], st.t[o + 11]];
			if (Math.abs(x - p[0]) > reach || Math.abs(y - p[1]) > reach || (this.editing !== undefined && st.fill[id] === this.editing)) continue;
			const info = this.ed.infos.get(st.models[st.model[id]]);
			if (!info || /fence/i.test(st.models[st.model[id]])) continue;
			const w = (mx: number, mz: number) => [st.t[o] * mx + st.t[o + 6] * mz + x, st.t[o + 2] * mx + st.t[o + 8] * mz + y];
			out.push(outlineOf(info).map((q) => w(q[0], q[1])));
		}
		return out;
	}

	// Outlines: buildings yellow with the front red, yards cyan, fences white, props magenta points, the connector road orange, the
	// footprints with a random model orange, the footprints without a building red.
	private draw() {
		for (const c of [...this.outline.children]) {
			this.outline.remove(c);
			(c as THREE.LineSegments).geometry.dispose();
		}
		const r = this.enabled ? this.result : undefined;
		const lift = (q: number[]) => [q[0], (this.viewer.heightAt(q[0], q[1]) ?? 0) + 0.5, -q[1]];
		const add = (segs: number[][][], color: number) => {
			if (!segs.length) return;
			const g = new THREE.BufferGeometry();
			g.setAttribute("position", new THREE.Float32BufferAttribute(segs.flatMap(([a, b]) => [...lift(a), ...lift(b)]), 3));
			const m = new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color, depthTest: false, transparent: true }));
			m.renderOrder = 900;
			m.frustumCulled = false;
			this.outline.add(m);
		};
		const ring = (q: number[][]) => q.map((c, i) => [c, q[(i + 1) % q.length]]);
		if (r) {
			add(r.houses.flatMap((h) => ring(h.ring)), 0xffd040);
			add(r.houses.map((h) => h.tip), 0xff5030);
			add(r.yards.flatMap(ring), 0x40d0ff);
			add(r.fences.map((f) => [[f.x - 0.3, f.y], [f.x + 0.3, f.y]]), 0xffffff);
			add(r.props.flatMap((q) => [[[q.x - 0.5, q.y - 0.5], [q.x + 0.5, q.y + 0.5]], [[q.x - 0.5, q.y + 0.5], [q.x + 0.5, q.y - 0.5]]]), 0xff60ff);
			if (r.connector) add(r.connector.slice(1).map((q, i) => [r.connector![i], q]), 0xff9020);
			if (r.poor) add(r.poor.flatMap(ring), 0xff8000);
			if (r.missed) add(r.missed.flatMap(ring), 0xff2020);
		}
		this.viewer.redraw();
	}

	// Load a settlement of the store into the tool (its point, settings, and lists), with a new plan.
	edit(k: number) {
		const saved = this.ed.store.fills[k]?.settle as SettleSaved | undefined;
		if (!saved) return;
		this.setFoot(saved.settings.source === "footprints");
		this.enabled = true;
		this.editing = k;
		this.settings = { ...DEFAULT_SETTLE, ...saved.settings };
		this.houses = saved.houses.map((x) => ({ ...x }));
		this.props = saved.props.map((x) => ({ ...x }));
		this.generate(saved.point).catch((e) => this.onError?.(String(e), "error"));
	}

	// Change the map for the plan (one undo step). Returns a note when an edited settlement left its old terrain and mask changes.
	async commit(): Promise<string> {
		const r = this.result;
		const p = this.point;
		if (!r || !p || !r.houses.length || this.busy) return "";
		this.busy = true;
		const ed = this.ed;
		const st = ed.store;
		let note = "";
		// An edited settlement keeps its layer.
		const old = this.editing !== undefined ? st.fills[this.editing] : undefined;
		try {
			if (this.editing !== undefined && st.fills[this.editing] && !st.fills[this.editing].deleted) {
				const last = this.steps.get(this.editing);
				if (last && ed.topStep() === last) {
					ed.undo();
					// The core undo of the heights and the mask runs after the jobs before it. The new pads must come after it.
					await this.hb.idle();
					await this.mv.idle();
				} else {
					ed.deleteFill(this.editing);
					note = ` The old buildings are gone; its terrain and mask changes stay (use ${keyText("edit.undo")} on them if you do not want them).`;
				}
			}
			const depth = ed.depth;
			const s = this.settings;
			const rings = r.houses.map((h) => h.ring);
			const points = [...r.fences, ...r.props];
			if (s.clear >= 0) this.clearNear(rings.map((q) => grow(q, s.clear)), points, s.clear + 0.5);
			if (s.flatten) {
				const done = await heightFlattenPolygons(rings.map((q) => grow(q, s.margin)), s.feather);
				if (done) await this.hb.finish(done);
			}
			if (r.connector) {
				const id = st.shapes.reduce((m, x) => Math.max(m, x.id), 0) + 1;
				await this.se.edit((all) => {
					all.push({ id, kind: "line", name: `settlement road ${id}`, group: "roads", points: r.connector!, props: [["ID", String(s.connectId)]], smooth: true, closed: false });
					return [];
				});
				const width = this.se.roads.get(s.connectId)?.width ?? 6;
				const done = await heightRoad([curve({ points: r.connector, smooth: true, closed: false, kind: "line" }, 2)], width, s.feather, 15, 0.3, 0.05);
				if (done) await this.hb.finish(done);
			}
			// The objects: one fill entry in a new layer.
			const added = old && st.layers[old.layer] && !st.layers[old.layer].deleted ? undefined : ed.newLayer(this.foot ? `Buildings ${s.footGroup}` : `Settlement ${st.fills.filter((f) => f.settle).length + 1}`);
			const layer = added?.layer ?? old!.layer;
			if (!added) ed.activeLayer = layer;
			const saved: SettleSaved = { point: p, settings: { ...s }, houses: this.houses.map((x) => ({ ...x })), props: this.props.map((x) => ({ ...x })) };
			const fill: Fill = { name: st.layers[layer].name, layer, models: [...new Set([...this.houses, ...this.props].map((m) => m.model))], avoid: false, settle: saved, deleted: true };
			const k = st.fills.push(fill) - 1;
			const g = (x: number, y: number) => ed.ground(x, y);
			const changes: Change[] = [];
			const put = async (model: string, v: { x: number; y: number; yaw: number; pitch?: number; roll?: number }) => {
				const m = st.modelId(model);
				const off = await ed.offset(m);
				changes.push({ id: NEW, before: null, after: { model: m, t: fromText({ x: v.x, y: v.y, yaw: v.yaw, pitch: v.pitch ?? 0, roll: v.roll ?? 0, scale: 1, z: 0 }, off, 0, 0, true, g), layer, fill: k } });
			};
			for (const h of r.houses) await put(h.model, h);
			for (const f of r.fences) await put(f.model, f);
			for (const q of r.props) await put(q.model, q);
			ed.commit(changes, () => ((fill.deleted = !fill.deleted), added?.flip()));
			await this.paint(r, s);
			ed.merge(depth);
			const top = ed.topStep();
			if (top) this.steps.set(k, top);
			this.editing = k;
			this.settings.seed = newSeed();
			return `${r.houses.length} buildings, ${r.fences.length} fence pieces, ${r.props.length} props.${note}`;
		} finally {
			this.busy = false;
			this.onChange?.();
		}
	}

	// The mask under the yards (and under the pads of the buildings without a yard), and along the connector road.
	private async paint(r: SettlePlan, s: SettleSettings) {
		const mask = this.mv.info;
		const t = this.viewer.terrain;
		if (!mask || !t) return;
		const [sx, sy] = [t.ncols * t.cell, t.nrows * t.cell];
		const px = (q: number[]) => [q[0] / (sx / mask.width), (sy - q[1]) / (sy / mask.height)];
		if (s.yardColor >= 0) {
			const pads = r.houses.filter((h) => !r.yards.some((y) => inside(y, h.tip[0][0], h.tip[0][1]))).map((h) => {
				const road = this.ed.infos.get(h.model)?.roadway ?? [];
				return road.length ? road.map((tri) => tri.map((c) => toWorld(c, [h.x, h.y], h.yaw))) : [grow(h.ring, s.margin)];
			});
			const done = await maskPolygons([...r.yards, ...pads.flat()].map((q) => q.map(px)), s.yardColor);
			if (done) this.mv.maskChanged(done);
		}
		if (s.roadColor >= 0 && r.connector) {
			const k = mask.width / sx;
			const width = this.se.roads.get(s.connectId)?.width ?? 6;
			const done = await maskBand(curve({ points: r.connector, smooth: true, closed: false, kind: "line" }, 2).map(px), (width / 2) * k, 1 * k, s.roadColor, (Math.random() * 2 ** 32) >>> 0);
			if (done) this.mv.maskChanged(done);
		}
		await this.mv.idle();
	}

	// Delete the editable objects inside the rings, or within `dist` of the points (one undo step).
	private clearNear(rings: number[][][], points: { x: number; y: number }[], dist: number) {
		const st = this.ed.store;
		const G = Math.max(8, dist * 2);
		const grid = new Map<number, { x: number; y: number }[]>();
		const key = (x: number, y: number) => Math.floor(x / G) * 65536 + Math.floor(y / G);
		for (const q of points) (grid.get(key(q.x, q.y)) ?? grid.set(key(q.x, q.y), []).get(key(q.x, q.y))!).push(q);
		const all = [...rings.flat(), ...points.map((q) => [q.x, q.y])];
		const [x0, x1, y0, y1] = all.reduce((b, q) => [Math.min(b[0], q[0]), Math.max(b[1], q[0]), Math.min(b[2], q[1]), Math.max(b[3], q[1])], [Infinity, -Infinity, Infinity, -Infinity]);
		const changes: Change[] = [];
		for (const id of st.ids()) {
			const [x, y] = [st.t[id * 12 + 9], st.t[id * 12 + 11]];
			if (x < x0 - dist || x > x1 + dist || y < y0 - dist || y > y1 + dist || !st.editable(id)) continue;
			let hit = rings.some((q) => inside(q, x, y));
			for (let i = -1; !hit && i <= 1; i++) for (let j = -1; !hit && j <= 1; j++) hit = !!grid.get(key(x + i * G, y + j * G))?.some((q) => Math.hypot(q.x - x, q.y - y) <= dist);
			if (hit) changes.push({ id, before: st.snapshot(id), after: null });
		}
		const gone = new Set(changes.map((c) => c.id));
		this.ed.select([...this.ed.selection].filter((id) => !gone.has(id)));
		this.ed.commit(changes);
	}
}

function newSeed(): number {
	return (Math.random() * 2 ** 31) >>> 0;
}
