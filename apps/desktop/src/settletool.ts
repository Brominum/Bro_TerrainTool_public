// Settlement tool in the 3D view (Objects tab): a click on the terrain makes a settlement plan around that point (see settlement.ts),
// and the outlines show it. The models come from a style (see settlestyles.ts). "Generate again" uses a new seed, "Commit" changes the
// map as one undo step: the objects that are there go (within the clear distance), the ground under the buildings is flat, the buildings,
// fences, props, plants and decals go into a new layer as one settlement (a fill entry: the Layers panel can edit or delete it), the new
// roads become road shapes with cut and fill, and the mask is painted under the yards, the drives and the roads. Edit of a settlement
// loads its settings; its commit replaces the settlement (an undo of it when it was the last change, else a delete of its objects and
// its roads: then the terrain and mask changes of the old one stay). After a commit, a change of a setting or "Generate again" makes a
// new version of the same settlement, and a click on the terrain starts the next settlement with a new seed.
// The footprint mode (Shapes tab, Buildings) uses the same preview and commit: a building in each polygon of a shape group (see
// footprints.ts), with its own settings and building list.
import * as THREE from "three";
import { grow, toWorld } from "./buildings";
import { heightFlattenBuildings, heightRoad, maskBand, maskPolygons } from "./data";
import type { Editor, Step } from "./editor";
import type { HeightBrush } from "./heightbrush";
import type { MaskView } from "./maskview";
import { boxOf, footPlan, Grid, outlineOf } from "./footprints";
import { hideBit } from "./mission";
import type { Item } from "./plot";
import { slope } from "./roaddecals";
import { autoLayer, DEFAULT_SETTLE, emptyPlan, openSettings, plan, rough, type SettlePlan, type SettleRoad, type SettleSettings, type Tier } from "./settlement";
import { finder, wallInfo, resolveStyle, STYLES, styleNames, type Style } from "./settlestyles";
import { curve, inside, random, roadBeds, roadId } from "./shapes";
import type { ShapeEditor } from "./shapeview";
import { NEW, type Change, type Fill, type ObjectStore } from "./store";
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
	// The house list of the user (empty: the houses of the style) and the extra props.
	houses: SettleModel[];
	props: SettleModel[];
	// The road shapes that it made (Shape.id).
	roads?: number[];
}

export class SettleTool {
	enabled = false;
	settings: SettleSettings = { ...DEFAULT_SETTLE, seed: newSeed() };
	houses: SettleModel[] = [];
	// The settings and the building list of the other mode (settlement or footprints).
	other: { settings: SettleSettings; houses: SettleModel[] } = { settings: { ...DEFAULT_SETTLE, source: "footprints", yardColor: -1, seed: newSeed() }, houses: [] };
	props: SettleModel[] = [];
	// The tier of each road ID (RoadsLib.cfg). The project file keeps it. Without an entry: from the road width (see tierOf).
	tiers: Record<number, Tier> = {};
	// The model names of the model folders (the model scan), as the search of the vanilla styles and of the styles of the mods.
	private find = { vanilla: finder([], true), mod: finder([], false) };
	point?: number[];
	// The plan of the preview, with the values that made it: a commit uses these, also when a setting changed after it.
	result?: SettlePlan & { from: Omit<SettleSaved, "roads"> };
	// The settlement (fill index) that the next commit replaces, and the undo step of each committed settlement (this session).
	editing?: number;
	private steps = new Map<number, Step>();
	// True after a commit: the next click starts a new settlement.
	done = false;
	// The store of the plan, `editing`, and `steps`: another map does not have them.
	private store?: ObjectStore;
	// The number of the last plan and its job. A plan that is not the last one stops.
	private run = 0;
	private job: Promise<unknown> = Promise.resolve();
	// A setting changed while a commit was busy: the plan is made again after it.
	private again = false;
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
			if (!p || this.busy) return;
			if (this.done) [this.editing, this.settings.seed, this.done] = [undefined, newSeed(), false];
			this.generate(p).catch((x) => this.onError?.(String(x), "error"));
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
		this.reset();
	}

	// Forget the plan. A plan that is being made stops.
	private reset() {
		this.run++;
		this.point = this.result = this.editing = undefined;
		this.done = false;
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
			this.reset();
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

	// The road type of the new roads: the selected one, else the narrowest one that is not a footpath. The ID is -1 without road types.
	private newRoad(c: number): { id: number; width: number } {
		const cars = this.roadIds().filter((x) => this.roadWidth(x) >= 4);
		const id = this.se.roads.has(c) ? c : (cars.length ? cars : this.roadIds()).reduce((a, b) => (a < 0 || this.roadWidth(b) < this.roadWidth(a) ? b : a), -1);
		return { id, width: this.roadWidth(id) };
	}

	setModels(keys: string[]) {
		this.find = { vanilla: finder(keys, true), mod: finder(keys, false) };
	}

	private finderOf(s: Style) {
		return s.needs ? this.find.mod : this.find.vanilla;
	}

	// True when the model folders have houses of a style.
	hasStyle(s: Style): boolean {
		return (s.roles.house ?? []).some(([n]) => this.finderOf(s)(n) !== undefined);
	}

	// The palette index of a mask layer setting: -2 is the layer with a fitting name.
	layerOf(k: "yardColor" | "wornColor" | "roadColor" | "fieldColor", s = this.settings): number {
		const v = s[k];
		return v === -2 ? autoLayer(this.mv.info?.names ?? [], k === "yardColor" ? "yard" : k === "wornColor" ? "worn" : k === "fieldColor" ? "field" : "road") : v;
	}

	// The shape groups with polygons (for the footprints), and the number of polygons in each.
	polygonGroups(): [string, number][] {
		const n = new Map<string, number>();
		for (const x of this.se.shapes) if (!x.deleted && x.kind === "polygon") n.set(x.group, (n.get(x.group) ?? 0) + 1);
		return [...n].sort((a, b) => a[0].localeCompare(b[0]));
	}

	// The tier of a road ID: the saved choice, else from the width (8 m or more: main, 5 m or more: side, 3 m or more: track, else a footpath
	// that is not used).
	tierOf(id: number): Tier {
		const w = this.se.roads.get(id)?.width ?? 6;
		return this.tiers[id] ?? (w >= 8 ? "main" : w >= 5 ? "side" : w >= 3 ? "track" : "none");
	}

	// A new plan at the point (or at the last point with a new seed).
	async generate(p = this.point, seed = this.settings.seed) {
		if (!p) return;
		if (this.busy) return void (this.again = true);
		this.useStore();
		this.point = p;
		this.settings.seed = seed;
		const job = this.make(++this.run, p);
		this.job = job.catch(() => {});
		await job;
	}

	// Another map: forget the settlements of the last one.
	private useStore() {
		if (this.store === this.ed.store) return;
		this.editing = undefined;
		this.done = false;
		this.steps.clear();
		this.store = this.ed.store;
	}

	private async make(run: number, p: number[]) {
		const ed = this.ed;
		const s = { ...this.settings };
		const foot = this.foot;
		const from = { point: p, settings: s, houses: this.houses.map((x) => ({ ...x })), props: this.props.map((x) => ({ ...x })) };
		const fail = (text: string) => {
			this.result = undefined;
			this.draw();
			this.onChange?.();
			throw text;
		};
		const style = STYLES.find((x) => x.id === s.style) ?? STYLES[0];
		const find = this.finderOf(style);
		const own = [...from.houses, ...from.props].map((m) => m.model);
		await ed.loadInfos(foot ? own : own.concat(styleNames(style).flatMap((n) => find(n) ?? [])));
		if (run !== this.run) return;
		const info = (m: string) => ed.infos.get(m) ?? null;
		const reach = foot ? Infinity : s.radius + 200;
		// The roads that an edited settlement made go with it.
		const gone = new Set(this.saved()?.roads);
		const lines = this.se.roadLines().filter((l) => {
			const box = boxOf(l.points);
			return l.points.length > 1 && !gone.has(l.id) && box[0] <= p[0] + reach && box[2] >= p[0] - reach && box[1] <= p[1] + reach && box[3] >= p[1] - reach;
		});
		const roads: SettleRoad[] = lines.map((l) => ({ line: curve(l, 2), width: this.roadWidth(roadId(l) ?? -1), tier: this.tierOf(roadId(l) ?? -1) }));
		let made: SettlePlan;
		if (foot) {
			const houses = from.houses.flatMap((h) => (info(h.model) ? [{ ...h, info: info(h.model)! }] : []));
			if (!houses.length) return fail("add building models to the list first (pick them in the model list, then Add)");
			const f = footPlan(this.groupPolygons(), houses, roads.map((r) => r.line), { seed: s.seed, tolerance: s.footTol, split: s.footSplit, reach: 60, fallback: s.footFallback, byWeight: s.footByWeight, faceRoad: s.footRoad, turn: s.footTurn, gap: s.footGap }, this.existing(p, reach));
			made = { ...emptyPlan(), houses: f.houses, missed: f.missed, poor: f.poor, skipped: f.skipped };
		} else {
			// The houses of the user take the place of the houses of the style (and of the halls in an industrial area).
			const kit = resolveStyle(style, find, info, from.houses, s.kind === "industrial" ? ["house", "block", "hall"] : ["house", "block"]);
			if (!kit.roles.house.length) return fail(`the model folders have no houses of the style ${style.label}${style.needs ? ` (it needs ${style.needs})` : ""}: select a different style, or add houses to the list`);
			await ed.loadInfos([...ed.store.ids()].filter((id) => this.isNear(id, p, reach)).map((id) => ed.store.models[ed.store.model[id]]));
			if (run !== this.run) return;
			const road = this.newRoad(s.connectId);
			// Without a road type, a new road has no width, no texture, and no place in the export.
			const typed = road.id >= 0;
			if (!typed && (s.lanes || s.connect)) this.onError?.("No new roads: the map has no road types. Set the roads folder on the Map tab (Map files).", "warning");
			made = plan(p, { ...s, lanes: s.lanes && typed, connect: s.connect && typed }, roads, kit, from.props.flatMap((h) => (info(h.model) ? [{ ...h, info: info(h.model) }] : [])), (x, y) => this.viewer.heightAt(x, y), this.existing(p, reach), road.width);
		}
		this.result = { ...made, from };
		this.draw();
		this.onChange?.();
		if (!made.houses.length) this.onError?.(foot ? `No building: the group "${s.footGroup}" has no polygons, or no polygon gets a model in the size tolerance (turn on the random model, or add more building models).` : "No building fits: no road of the selected tiers in the radius (or turn on the connector road), or the ground is too steep or under water.", "warning");
	}

	// The saved data of the settlement that is edited.
	private saved(): SettleSaved | undefined {
		return this.editing === undefined ? undefined : (this.ed.store.fills[this.editing]?.settle as SettleSaved | undefined);
	}

	// True when an object is near p and not in the edited settlement.
	private isNear(id: number, p: number[], reach: number): boolean {
		const st = this.ed.store;
		return Math.abs(st.t[id * 12 + 9] - p[0]) <= reach && Math.abs(st.t[id * 12 + 11] - p[1]) <= reach && (this.editing === undefined || st.fill[id] !== this.editing);
	}

	// The footprints near p that a plan must keep free, except the edited settlement. Settlement: the buildings, and all the objects of the
	// other settlements (a plant: 1 m). Footprints: all the objects whose model has building data.
	private existing(p: number[], reach: number): number[][][] {
		const st = this.ed.store;
		const out: number[][][] = [];
		for (const id of st.ids()) {
			if (!this.isNear(id, p, reach)) continue;
			const model = st.models[st.model[id]];
			const info = this.ed.infos.get(model);
			const o = id * 12;
			const [x, y] = [st.t[o + 9], st.t[o + 11]];
			// The outline of a decal is not a number that can be used.
			const ring = info && Math.abs(info.footprint[0]) < 1e4 ? outlineOf(info) : null;
			if (this.foot ? !ring || /fence/i.test(model) : !this.ofOther(id) && (!ring || hideBit(info!.map ?? null) !== 1)) continue;
			if (ring) out.push(ring.map((q) => [st.t[o] * q[0] + st.t[o + 6] * q[1] + x, st.t[o + 2] * q[0] + st.t[o + 8] * q[1] + y]));
			else if (!info) out.push([[x - 0.5, y - 0.5], [x + 0.5, y - 0.5], [x + 0.5, y + 0.5], [x - 0.5, y + 0.5]]);
		}
		return out;
	}

	// True for an object of a settlement that is not the edited one.
	private ofOther(id: number): boolean {
		const f = this.ed.store.fill[id];
		const saved = this.ed.store.fills[f]?.settle as SettleSaved | undefined;
		return f !== this.editing && !!saved && saved.settings.source !== "footprints";
	}

	// Outlines: buildings yellow with the front red, outbuildings light brown, yards cyan, fields and gardens dark green, fences white, drives and paths brown, props
	// magenta points, plants green points, the new roads orange, the footprints with a random model orange, the footprints without a
	// building red.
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
			const cross = (q: Item, d: number) => [[[q.x - d, q.y - d], [q.x + d, q.y + d]], [[q.x - d, q.y + d], [q.x + d, q.y - d]]];
			add(r.worn.flatMap(ring), 0xa07040);
			add(r.beds.flatMap(ring), 0x60a030);
			add(r.yards.flatMap(ring), 0x40d0ff);
			// A fence piece: a line along its long side.
			add(r.fences.flatMap((f) => {
				const info = this.ed.infos.get(f.model);
				if (!info) return [];
				const i = wallInfo(info).footprint;
				// A corner piece: its outline.
				if (Math.min(i[2] - i[0], i[3] - i[1]) > 1.5) return ring(outlineOf(info).map((e) => toWorld(e, [f.x, f.y], f.yaw)));
				const xLong = i[2] - i[0] >= i[3] - i[1];
				const ends = xLong ? [[i[0], 0], [i[2], 0]] : [[0, i[1]], [0, i[3]]];
				return [ends.map((e) => toWorld(e, [f.x, f.y], f.yaw))];
			}), 0xffffff);
			add(r.sheds.flatMap((h) => ring(h.ring)), 0xd0a070);
			add(r.houses.flatMap((h) => ring(h.ring)), 0xffd040);
			add([...r.houses, ...r.sheds].map((h) => h.tip), 0xff5030);
			add(r.props.flatMap((q) => cross(q, 0.4)), 0xff60ff);
			add(r.plants.flatMap((q) => cross(q, 0.6)), 0x40c050);
			add(r.roads.flatMap((l) => l.slice(1).map((q, i) => [l[i], q])), 0xff9020);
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
		this.reset();
		this.useStore();
		this.enabled = true;
		this.editing = k;
		this.settings = openSettings(saved.settings);
		this.houses = saved.houses.map((x) => ({ ...x }));
		this.props = saved.props.map((x) => ({ ...x }));
		this.generate(saved.point).catch((e) => this.onError?.(String(e), "error"));
	}

	// Change the map for the plan (one undo step). Returns a note when an edited settlement left its old terrain and mask changes.
	async commit(): Promise<string> {
		// A change of a setting just before the click: wait for its plan.
		await this.job;
		const r = this.result;
		if (!r || !r.houses.length || this.busy || this.store !== this.ed.store) return "";
		this.busy = true;
		const run = this.run;
		const ed = this.ed;
		const st = ed.store;
		let note = "";
		// An edited settlement keeps its layer.
		const k0 = this.editing;
		const old = k0 !== undefined ? st.fills[k0] : undefined;
		let depth = ed.depth;
		try {
			if (k0 !== undefined && old && !old.deleted) {
				const last = this.steps.get(k0);
				if (last && ed.topStep() === last) {
					ed.undo();
					if (!old.deleted) throw "the editor is busy (a drag or a brush stroke): click Commit again";
					// The core undo of the heights and the mask runs after the jobs before it. The new pads must come after it.
					await this.hb.idle();
					await this.mv.idle();
					depth = ed.depth;
				} else {
					const gone = new Set((old.settle as SettleSaved).roads);
					ed.deleteFill(k0);
					if (gone.size) await this.se.edit((all) => (all.filter((x) => gone.has(x.id)).forEach((x) => (x.deleted = true)), []));
					note = ` The old buildings are gone; its terrain and mask changes stay (use ${keyText("edit.undo")} on them if you do not want them).`;
				}
			}
			const s = r.from.settings;
			const rings = [...r.houses, ...r.sheds].map((h) => h.ring);
			const points = [...r.fences, ...r.props, ...r.plants];
			const lines = r.roads.map((l) => curve({ points: l, smooth: true, closed: false, kind: "line" }, 2));
			const road = this.newRoad(s.connectId);
			// The ground along the new roads: a point each 2 m, with a larger distance.
			if (s.clear >= 0) this.clearNear([...rings.map((q) => grow(q, s.clear)), ...r.worn, ...r.beds], points, s.clear + 0.5, lines.flat(), road.width / 2 + s.clear, s.source === "footprints");
			if (s.flatten) {
				const done = await heightFlattenBuildings(rings, s.margin, s.feather, s.keepRoads ? roadBeds(this.se.roadLines(), this.se.roads) : []);
				if (done) await this.hb.finish(done);
			}
			const first = st.shapes.reduce((m, x) => Math.max(m, x.id), 0) + 1;
			const made = r.roads.map((_, i) => first + i);
			if (made.length) {
				await this.se.edit((all) => {
					r.roads.forEach((points, i) => all.push({ id: made[i], kind: "line", name: `settlement road ${made[i]}`, group: "roads", points, props: [["ID", String(road.id)]], smooth: true, closed: false }));
					return [];
				});
				const done = await heightRoad(lines, road.width, s.feather, 15, 0.3, 0.05, [...rings, ...await ed.buildingsNear(lines, road.width + s.feather * 1.4 + 20)]);
				if (done) await this.hb.finish(done);
			}
			// The objects: one fill entry in a new layer.
			const added = old && st.layers[old.layer] && !st.layers[old.layer].deleted ? undefined : ed.newLayer(this.foot ? `Buildings ${s.footGroup}` : `Settlement ${st.fills.filter((f) => f.settle).length + 1}`);
			const layer = added?.layer ?? old!.layer;
			if (!added) ed.activeLayer = layer;
			const saved: SettleSaved = { ...r.from, roads: made };
			const items = [...r.fences, ...r.props, ...r.plants, ...r.decals];
			const fill: Fill = { name: st.layers[layer].name, layer, models: [...new Set([...r.houses, ...r.sheds, ...items].map((m) => m.model))], avoid: false, settle: saved, deleted: true };
			const k = st.fills.push(fill) - 1;
			const g = (x: number, y: number) => ed.ground(x, y);
			const changes: Change[] = [];
			const all: Item[] = [...r.houses, ...r.sheds, ...items];
			const offs = new Map(await Promise.all([...new Set(all.map((v) => st.modelId(v.model)))].map(async (m) => [m, await ed.offset(m)] as const)));
			// The game skews these models to the terrain (LandContact, slope). They stay upright: a pitch or roll tilts them a second time.
			const skewed = new Set((await Promise.all([...offs.keys()].map(async (m) => ((await ed.skewOf(m)) ? [m] : [])))).flat());
			for (const v of all) {
				const m = st.modelId(v.model);
				// The ground has its new heights here: a decal is flat on it, and a fence piece can follow it along its length.
				let [pitch, roll] = !skewed.has(m) && (v.fit === "flat" || (v.fit && !s.fenceUpright)) ? slope(v.x, v.y, v.yaw, g, v.reach) : [0, 0];
				if (v.fit === "along") {
					const f = wallInfo(ed.infos.get(v.model)!).footprint;
					if (f[2] - f[0] >= f[3] - f[1]) pitch = 0;
					else roll = 0;
				}
				changes.push({ id: NEW, before: null, after: { model: m, t: fromText({ x: v.x, y: v.y, yaw: v.yaw, pitch, roll, scale: v.scale ?? 1, z: 0 }, offs.get(m)!, 0, 0, true, g), layer, fill: k } });
			}
			ed.commit(changes, () => ((fill.deleted = !fill.deleted), added?.flip()));
			if (s.paint) await this.paint(r, s, lines, road.width);
			ed.merge(depth);
			const top = ed.topStep();
			if (top) this.steps.set(k, top);
			// The tool can be off now, or have a different plan.
			if (run === this.run) [this.editing, this.done] = [k, true];
			return `${r.houses.length + r.sheds.length} buildings${this.foot ? "" : `, ${r.fences.length} fence pieces, ${r.props.length} props, ${r.plants.length} plants`}.${note}`;
		} catch (e) {
			// The changes up to the error are one undo step.
			ed.merge(depth);
			throw ed.depth > depth ? `${e}. The settlement is not complete: ${keyText("edit.undo")} removes its parts.` : e;
		} finally {
			this.busy = false;
			if (this.again && this.enabled) this.generate().catch((x) => this.onError?.(String(x), "error"));
			this.again = false;
			this.onChange?.();
		}
	}

	// The mask under the yards (and under the pads of the buildings without a yard), the worn ground, and the new roads. The yard of an
	// industrial plot is worn ground.
	private async paint(r: SettlePlan, s: SettleSettings, lines: number[][][], width: number) {
		const mask = this.mv.info;
		const t = this.viewer.terrain;
		if (!mask || !t) return;
		const [sx, sy] = [t.ncols * t.cell, t.nrows * t.cell];
		const px = (q: number[]) => [q[0] / (sx / mask.width), (sy - q[1]) / (sy / mask.height)];
		const rnd = random(s.seed);
		const fill = async (rings: number[][][], color: number) => {
			const done = rings.length && color >= 0 && (await maskPolygons(rings.map((q) => q.map(px)), color));
			if (done) this.mv.maskChanged(done);
		};
		const pads = r.houses.filter((h) => !r.yards.some((y) => inside(y, h.tip[0][0], h.tip[0][1]))).flatMap((h) => {
			const road = this.ed.infos.get(h.model)?.roadway ?? [];
			return road.length ? road.map((tri) => tri.map((c) => toWorld(c, [h.x, h.y], h.yaw))) : [grow(h.ring, s.margin)];
		});
		const edge = (q: number[][]) => rough(q, 0.5, rnd);
		await fill([...r.yards.filter((_, i) => r.uses[i] !== "hall").map(edge), ...pads], this.layerOf("yardColor", s));
		await fill([...r.yards.filter((_, i) => r.uses[i] === "hall"), ...r.worn].map(edge), this.layerOf("wornColor", s));
		await fill(r.beds.map(edge), this.layerOf("fieldColor", s));
		const color = this.layerOf("roadColor", s);
		const k = mask.width / sx;
		if (color >= 0) for (const l of lines) {
			const done = await maskBand(l.map(px), (width / 2) * k, 1 * k, color, Math.floor(rnd() * 2 ** 32));
			if (done) this.mv.maskChanged(done);
		}
		await this.mv.idle();
	}

	// Delete the editable objects inside the rings, within `dist` of the points, or within `far` of the road points (one undo step).
	// `all`: also the objects of other settlements.
	private clearNear(rings: number[][][], points: { x: number; y: number }[], dist: number, road: number[][], far: number, all: boolean) {
		const st = this.ed.store;
		const grid = new Grid<{ x: number; y: number; r: number }>(16);
		for (const { x, y } of points) grid.add([x - dist, y - dist, x + dist, y + dist], { x, y, r: dist });
		for (const [x, y] of road) grid.add([x - far, y - far, x + far, y + far], { x, y, r: far });
		const areas = new Grid<number[][]>(32);
		for (const q of rings) areas.add(boxOf(q), q);
		const changes: Change[] = [];
		for (const id of st.ids()) {
			const [x, y] = [st.t[id * 12 + 9], st.t[id * 12 + 11]];
			const at: [number, number, number, number] = [x, y, x, y];
			let hit = false;
			for (const q of grid.near(at)) if ((hit = Math.hypot(q.x - x, q.y - y) <= q.r)) break;
			if (!hit) for (const q of areas.near(at)) if ((hit = inside(q, x, y))) break;
			// The other settlements stay.
			if (hit && st.editable(id) && (all || !this.ofOther(id))) changes.push({ id, before: st.snapshot(id), after: null });
		}
		const gone = new Set(changes.map((c) => c.id));
		this.ed.select([...this.ed.selection].filter((id) => !gone.has(id)));
		this.ed.commit(changes);
	}
}

export function newSeed(): number {
	return (Math.random() * 2 ** 31) >>> 0;
}
