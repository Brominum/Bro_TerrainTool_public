// Replace buildings (Objects tab, property panel): the plan for the selected buildings (see replace.ts), its outlines in the view, and
// the commit (one undo step). A change of the selection or of a setting makes the plan again with the same seed. After a commit, the
// new buildings are selected, and "Generate again" undoes the commit first when it is the last change.
import * as THREE from "three";
import type { BuildingInfo } from "./data";
import type { Editor, Step } from "./editor";
import { padOf } from "./footprints";
import { stem } from "./modeltree";
import { areaOf, placeNew, replacePlan, type Candidate, type NewHouse, type Old } from "./replace";
import type { Change, ObjectStore } from "./store";
import type { Viewer } from "./viewer";

// The objects within this distance (meters) of a building can block a new building.
const REACH = 48;
// Objects lower than this (meters) do not block a new building: decals, sidewalks, and trash on the ground.
const LOW = 0.5;

const newSeed = () => (Math.random() * 2 ** 31) >>> 0;

export class ReplaceTool {
	enabled = false;
	// `amount` in percent, `over` in meters (see ReplaceSettings).
	settings = { models: [] as string[], amount: 60, over: 1.5 };
	private seed = newSeed();
	// The plan: the new buildings with their object IDs, the number of selected buildings, the ones without a model that fits, and the
	// copies of each model.
	result?: { list: Candidate[]; houses: (NewHouse & { id: number })[]; total: number; none: number; used: Map<string, number> };
	// The models of the list that did not load.
	failed: string[] = [];
	// The last commit: its undo step, the selection before it, and the new buildings with the old model of the first one.
	private last?: { store: ObjectStore; step: Step; ids: number[]; made: number[]; model: number };
	onChange?: () => void;
	private outline = new THREE.Group();
	// Goes up with each plan, so that an old plan that is still in work stops.
	private run = 0;

	constructor(private viewer: Viewer, readonly ed: Editor) {
		viewer.scene.add(this.outline);
	}

	setEnabled(on: boolean) {
		this.enabled = on;
		if (!on) this.clear();
	}

	// The last commit is still the last change of the map.
	get committed(): boolean {
		return !!this.last && this.last.store === this.ed.store && this.ed.topStep() === this.last.step;
	}

	private clear() {
		this.run++;
		this.result = undefined;
		this.draw([], []);
	}

	// Make the plan for the selection. `again`: a new seed, and the last commit goes away first (when it is the last change).
	async plan(again = false) {
		const ed = this.ed;
		const st = ed.store;
		const last = this.last;
		if (again) this.seed = newSeed();
		if (last && last.store === st) {
			const same = ed.selection.size === last.made.length && last.made.every((id) => ed.selection.has(id));
			if (this.committed) {
				if (again) ed.undo();
				// The new buildings of the commit are selected: they do not get a plan.
				else if (same) return this.clear();
			}
			// After an undo of the commit: the selection before it.
			if ((again || same) && !this.committed && st.model[last.made[0]] === last.model) {
				this.last = undefined;
				ed.select(last.ids);
			}
		}
		this.clear();
		const run = this.run;
		if (!this.enabled || !this.settings.models.length || !ed.selection.size) return this.onChange?.();
		const ids = [...ed.selection].filter((id) => st.editable(id));
		const names = [...this.settings.models];
		await ed.loadInfos([...names, ...new Set(ids.map((id) => st.models[st.model[id]]))]);
		if (run !== this.run) return;
		const info = (n: string): BuildingInfo | undefined => ed.infos.get(n) ?? undefined;
		const olds: (Old & { id: number })[] = ids.flatMap((id) => {
			const i = info(st.models[st.model[id]]);
			return i ? [{ id, t: st.t.slice(id * 12, id * 12 + 12), info: i }] : [];
		});
		const list = names.flatMap((model) => (info(model) ? [{ model, info: info(model)! }] : []));
		this.failed = names.filter((n) => !info(n));
		const others = await this.others(olds);
		if (run !== this.run) return;
		const index = new Map(list.map((c, i) => [stem(c.model), i]));
		const of = st.models.map((n) => index.get(stem(n)));
		const there: { model: number; x: number; y: number }[] = [];
		for (const id of st.ids()) {
			const model = of[st.model[id]];
			if (model !== undefined && !ed.selection.has(id)) there.push({ model, x: st.t[id * 12 + 9], y: st.t[id * 12 + 11] });
		}
		const p = replacePlan(olds, list, others, there, { seed: this.seed, amount: this.settings.amount / 100, over: this.settings.over });
		const used = new Map<string, number>();
		for (const h of p.houses) used.set(list[h.model].model, (used.get(list[h.model].model) ?? 0) + 1);
		this.result = { list, houses: p.houses.map((h) => ({ ...h, id: olds[h.old].id })), total: olds.length, none: p.none.length, used };
		const offs = new Map(await Promise.all([...new Set(olds.map((o) => st.model[o.id]))].map(async (m) => [m, await ed.offset(m)] as const)));
		if (run !== this.run) return;
		const pad = (o: (typeof olds)[number]) => padOf(o.info, offs.get(st.model[o.id])!, o.t, 0);
		this.draw(p.houses.map((h) => ({ ring: h.ring, level: pad(olds[h.old]).level, front: this.front(h, olds[h.old], list[h.model]) })), p.none.map((i) => pad(olds[i])));
		this.onChange?.();
	}

	// The line from the center of the new building to its front side.
	private front(h: NewHouse, old: Old, to: Candidate): number[][] {
		const t = placeNew(old.t, old.info, [0, 0, 0], to.info, [0, 0, 0], h.turn);
		const f = to.info.footprint;
		const c = [(f[0] + f[2]) / 2, (f[1] + f[3]) / 2];
		const a = (to.info.front * Math.PI) / 180;
		const half = to.info.front % 180 === 0 ? (f[3] - f[1]) / 2 : (f[2] - f[0]) / 2;
		const at = (x: number, z: number) => [t[0] * x + t[6] * z + t[9], t[2] * x + t[8] * z + t[11]];
		return [at(c[0], c[1]), at(c[0] + Math.sin(a) * half, c[1] + Math.cos(a) * half)];
	}

	// The outlines of the objects near the buildings that are not in the selection (visible layers). Trees, bushes, and flat objects do
	// not count.
	private async others(olds: Old[]): Promise<number[][][]> {
		const { ed } = this;
		const st = ed.store;
		const cells = new Set<string>();
		const cell = (v: number) => Math.floor(v / REACH);
		for (const { t } of olds) for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) cells.add(`${cell(t[9]) + i}|${cell(t[11]) + j}`);
		const plant = st.models.map((_, m) => ["tree", "bush"].includes(ed.kindOf(m) ?? ""));
		const ids: number[] = [];
		for (const id of st.ids()) if (!plant[st.model[id]] && !ed.selection.has(id) && st.inShownLayer(id) && cells.has(`${cell(st.t[id * 12 + 9])}|${cell(st.t[id * 12 + 11])}`)) ids.push(id);
		const models = [...new Set(ids.map((id) => st.model[id]))];
		await ed.loadInfos(models.map((m) => st.models[m]));
		const boxes = await ed.modelBoxes(models.filter((m) => ed.infos.get(st.models[m])));
		return ids.flatMap((id) => {
			const i = ed.infos.get(st.models[st.model[id]]);
			const b = boxes.get(st.model[id]);
			if (!i || !b || (b.max.y - b.min.y) * Math.hypot(st.t[id * 12 + 3], st.t[id * 12 + 4], st.t[id * 12 + 5]) < LOW) return [];
			const { ring } = padOf(i, [0, 0, 0], st.t, id * 12);
			return areaOf(ring) > 0 ? [ring] : [];
		});
	}

	// Outlines at the height of the old buildings: new buildings yellow with the front red, buildings without a model that fits red.
	private draw(made: { ring: number[][]; level: number; front: number[][] }[], none: { ring: number[][]; level: number }[]) {
		for (const c of [...this.outline.children]) {
			this.outline.remove(c);
			(c as THREE.LineSegments).geometry.dispose();
		}
		const add = (points: number[][], color: number) => {
			if (!points.length) return;
			const g = new THREE.BufferGeometry();
			g.setAttribute("position", new THREE.Float32BufferAttribute(points.flatMap(([x, y, h]) => [x, h + 0.5, -y]), 3));
			const m = new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color, depthTest: false, transparent: true }));
			m.renderOrder = 900;
			m.frustumCulled = false;
			this.outline.add(m);
		};
		const ring = (o: { ring: number[][]; level: number }) => o.ring.flatMap((p, i) => [[...p, o.level], [...o.ring[(i + 1) % o.ring.length], o.level]]);
		add(made.flatMap(ring), 0xffd040);
		add(made.flatMap((h) => h.front.map((p) => [...p, h.level])), 0xff5030);
		add(none.flatMap(ring), 0xff2020);
		this.viewer.redraw();
	}

	// Replace the buildings of the plan (one undo step) and select the new ones. Gives the message.
	async commit(): Promise<string> {
		const r = this.result;
		if (!r?.houses.length) return "";
		const ed = this.ed;
		const st = ed.store;
		const run = this.run;
		const off = await Promise.all(r.list.map((c) => ed.offset(st.modelId(c.model))));
		const changes: Change[] = [];
		for (const h of r.houses) {
			const before = st.snapshot(h.id);
			if (!before) return "";
			const from = ed.infos.get(st.models[before.model])!;
			const t = placeNew(before.t, from, await ed.offset(before.model), r.list[h.model].info, off[h.model], h.turn);
			changes.push({ id: h.id, before, after: { ...before, model: st.modelId(r.list[h.model].model), t, raw: undefined } });
		}
		// The selection or the map changed while the models loaded: the plan is not correct now.
		if (run !== this.run) return "";
		const ids = [...ed.selection];
		const made = changes.map((c) => c.id);
		const model = changes[0].before!.model;
		this.clear();
		ed.commit(changes);
		const step = ed.topStep()!;
		step.label = `Replace ${made.length.toLocaleString()} building${made.length === 1 ? "" : "s"}`;
		this.last = { store: st, step, ids, made, model };
		ed.select(made);
		return `${made.length.toLocaleString()} of ${r.total.toLocaleString()} buildings replaced with ${r.used.size.toLocaleString()} different models. The new buildings are selected.${r.none ? ` No model fits ${r.none.toLocaleString()} buildings: they stay.` : ""}`;
	}
}
