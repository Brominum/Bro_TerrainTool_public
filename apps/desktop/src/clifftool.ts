// Cliff tool in the 3D view (Populate tab): a click on steep ground makes a cliff plan at that point (see cliff.ts) with the rocks of
// the selected rock type, and the outlines show it. The ridge tool (ridgetool.ts) is this tool with a ridge zone. With "Whole map", "Generate" makes the plan for all the steep ground of the map. A change of a setting makes the plan again; "Generate again" uses a new seed.
// "Commit" changes the map as one undo step: the rocks and the scree stones go into a new layer (a fill entry: the Layers panel can
// delete it), and the mask (and the satellite image from the mask) are painted under the zone and under the scree. An undo of the
// step removes the layer too.
import * as THREE from "three";
import vanilla from "./vanilla.json";
import { DEFAULT_CLIFF, nodeEdges, nodeRuns, plan, rockSets, type CliffKind, type CliffPlan, type CliffSettings, type RockModel, type RockSet } from "./cliff";
import type { Terrain } from "./data";
import { maskPolygons } from "./data";
import type { Editor } from "./editor";
import type { MaskView } from "./maskview";
import type { Change, Fill } from "./store";
import { keyFinder } from "./modeltree";
import { fromText } from "./transform";
import { workRoot } from "./mapfiles";
import type { Viewer } from "./viewer";

export class CliffTool {
	enabled = false;
	// The name of the new layers ("Cliffs 1", "Cliffs 2").
	protected label = "Cliffs";
	settings: CliffSettings = { ...DEFAULT_CLIFF, weights: { ...DEFAULT_CLIFF.weights }, seed: newSeed() };
	// The rock sets of the vanilla classes (vanilla.json) and of the classes of the mod folders. Before the first model scan: only
	// the vanilla classes, with game paths as model names.
	sets: Map<string, RockSet> = rockSets(VANILLA);
	point?: number[];
	result?: CliffPlan;
	// The models that did not load in the last plan, with the reason.
	failed: string[] = [];
	onChange?: () => void;
	onError?: (e: string) => void;
	private outline = new THREE.Group();
	private busy = false;
	private boxes = new Map<string, Promise<RockModel>>();

	constructor(private viewer: Viewer, readonly ed: Editor, private mv: MaskView, canvas: HTMLCanvasElement) {
		viewer.scene.add(this.outline);
		canvas.addEventListener("pointerdown", (e) => {
			if (!this.enabled || e.button !== 0 || this.settings.whole) return;
			const p = this.viewer.groundAt(e);
			if (p) this.generate(p).catch((x) => this.onError?.(String(x)));
		});
	}

	setEnabled(on: boolean) {
		this.enabled = on;
		this.ed.enabled = !on;
		if (on) {
			this.ed.startPlace(null);
			this.ed.select([]);
		} else {
			this.point = this.result = undefined;
			this.draw();
		}
		this.onChange?.();
	}

	// A new model scan: the keys of the model list and the catalog of the mod folders. The rock sets use the model list keys, so a
	// rock of this tool and the same rock from the model list are one model in the Layers panel and in the object text.
	setModels(keys: string[], mods?: { entries: string[][] }) {
		this.sets = rockSets([...VANILLA, ...(mods?.entries ?? [])], keyFinder(keys));
		this.boxes.clear();
		// The plan has the model names of the scan before.
		this.point = this.result = undefined;
		this.draw();
		this.onChange?.();
	}

	types(): string[] {
		return [...this.sets.keys()];
	}

	// The rock kinds of the selected type.
	kinds(): CliffKind[] {
		return [...new Set(this.sets.get(this.settings.type)?.cliffs.map((c) => c.kind) ?? [])];
	}

	// The size and the base of a model (from the bounding box of its visual LOD), read one time.
	private info(model: string): Promise<RockModel> {
		let p = this.boxes.get(model);
		if (!p) {
			p = (async () => {
				const lib = this.ed.lib;
				if (!lib) throw `scan the model folders first (the model folders must include ${workRoot()}a3)`;
				const m = await lib.model(model);
				if (m.error || m.empty) throw `${model}: ${m.error ?? "no visual LOD"}`;
				const g = m.geometry;
				if (!g.boundingBox) g.computeBoundingBox();
				const b = g.boundingBox!;
				return { model, weight: 1, size: [b.max.x - b.min.x, b.max.y - b.min.y, b.max.z - b.min.z], base: m.offset[1] + b.min.y };
			})();
			this.boxes.set(model, p);
			p.catch(() => this.boxes.delete(model));
		}
		return p;
	}

	// The models that load, and the names of the models that do not load.
	private async load(names: string[]): Promise<RockModel[]> {
		const all = await Promise.allSettled(names.map((n) => this.info(n)));
		all.forEach((r, i) => r.status === "rejected" && this.failed.push(String(r.reason).startsWith(names[i]) ? String(r.reason) : `${names[i]}: ${r.reason}`));
		return all.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
	}

	// A new plan at the point (or at the last point with the same or a new seed), or for the whole map.
	async generate(p = this.point, seed = this.settings.seed) {
		const t = this.viewer.terrain;
		const whole = this.settings.whole;
		if ((!p && !whole) || !t || this.busy) return;
		this.point = whole ? undefined : p;
		this.settings.seed = seed;
		const set = this.sets.get(this.settings.type);
		if (!set) throw `no rocks of the type "${this.settings.type}"`;
		this.failed = [];
		const loaded = await this.load(set.cliffs.map((c) => c.model));
		const rocks = loaded.map((m) => ({ ...m, kind: set.cliffs.find((c) => c.model === m.model)!.kind }));
		if (!rocks.length) throw `the ${this.settings.type} rocks do not load (${this.failed.join("; ")}). Check that ${workRoot()}a3 is in the model folders.`;
		const stones = this.settings.scree ? await this.load(set.scree) : [];
		this.result = this.makePlan(t, this.point ?? null, rocks, stones, whole ? WHOLE_LIMIT : 5000);
		this.draw();
		this.onChange?.();
		if (!this.result.zone.length) this.onError?.(this.noZone());
		else if (!this.result.rocks.length) this.onError?.("No rock: all the rock kinds of this type have the weight 0.");
	}

	// The plan for the zone of this tool.
	protected makePlan(t: Terrain, p: number[] | null, rocks: (RockModel & { kind: CliffKind })[], stones: RockModel[], limit: number): CliffPlan {
		return plan(t, p, this.settings, rocks, stones, limit);
	}

	// The message when the plan has no zone.
	protected noZone(): string {
		const s = this.settings;
		if (s.whole) return `No steep area of ${s.minArea} m² or more with a slope of ${s.minSlope}° or more on the map.`;
		return `No ground with a slope of ${s.minSlope}° or more within ${s.radius} m of the point. Turn on the slope overlay (Viewport) to see the steep ground.`;
	}

	// Outlines: the zone red, the crest line of a ridge cyan, the scree area orange, the rocks yellow, the scree stones magenta.
	private draw() {
		for (const c of [...this.outline.children]) {
			this.outline.remove(c);
			(c as THREE.LineSegments).geometry.dispose();
		}
		const r = this.enabled ? this.result : undefined;
		const t = this.viewer.terrain;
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
		if (r && t) {
			add(nodeEdges(t, r.zone), 0xff3030);
			if (r.crest) add(nodeEdges(t, r.crest), 0x30e0ff);
			add(nodeEdges(t, r.scree), 0xff9020);
			add(r.rocks.flatMap((q) => ring(q.ring)), 0xffd040);
			add(r.stones.flatMap((q) => [[[q.x - 0.4, q.y - 0.4], [q.x + 0.4, q.y + 0.4]], [[q.x - 0.4, q.y + 0.4], [q.x + 0.4, q.y - 0.4]]]), 0xff60ff);
		}
		this.viewer.redraw();
	}

	// Change the map for the plan (one undo step).
	async commit(): Promise<string> {
		const r = this.result;
		if (!r || (!r.rocks.length && !r.stones.length) || this.busy) return "";
		this.busy = true;
		const ed = this.ed;
		const st = ed.store;
		try {
			const depth = ed.depth;
			const s = this.settings;
			const name = new RegExp(`^${this.label} \\d+$`);
			const n = st.layers.filter((l) => !l.deleted && name.test(l.name)).length + 1;
			// The new layer shows with the commit, and an undo of the commit removes it again (see `flip`).
			const back = ed.activeLayer;
			const layer = st.addLayer(`${this.label} ${n}`);
			st.layers[layer].deleted = true;
			const all = [...r.rocks, ...r.stones];
			const fill: Fill = { name: st.layers[layer].name, layer, models: [...new Set(all.map((q) => q.model))], avoid: false, deleted: true };
			const k = st.fills.push(fill) - 1;
			const g = (x: number, y: number) => ed.ground(x, y);
			const changes: Change[] = [];
			let id = st.newId();
			for (const q of all) {
				const m = st.modelId(q.model);
				const off = await ed.offset(m);
				while (st.alive(id)) id++;
				changes.push({ id: id++, before: null, after: { model: m, t: fromText(q, off, 0, 0, true, g), layer, fill: k } });
			}
			// Undo removes the fill entry and the layer, and the layer that was active before is active again. Redo gives them back.
			const flip = () => {
				fill.deleted = st.layers[layer].deleted = !fill.deleted;
				ed.activeLayer = !fill.deleted ? layer : st.layers[back]?.deleted ? st.shown()[0] : back;
			};
			ed.commit(changes, flip);
			await this.paint(r, s);
			ed.merge(depth);
			this.settings.seed = newSeed();
			this.point = this.result = undefined;
			this.draw();
			return `${r.rocks.length} rocks and ${r.stones.length} scree stones in the layer ${fill.name}.`;
		} finally {
			this.busy = false;
			this.onChange?.();
		}
	}

	// The mask under the scree area, then under the zone, and the satellite image from the mask under them.
	private async paint(r: CliffPlan, s: CliffSettings) {
		const mask = this.mv.info;
		const t = this.viewer.terrain;
		if (!mask || !t) return;
		const [sx, sy] = [t.ncols * t.cell, t.nrows * t.cell];
		const parts: [number[][][], number][] = [];
		if (s.screeColor >= 0 && r.scree.length) parts.push([nodeRuns(t, r.scree, s.margin), s.screeColor]);
		if (s.cliffColor >= 0 && r.zone.length) parts.push([nodeRuns(t, r.zone, s.margin), s.cliffColor]);
		for (const [rings, color] of parts) {
			const done = await maskPolygons(rings.map((q) => q.map((p) => [(p[0] / sx) * mask.width, ((sy - p[1]) / sy) * mask.height])), color);
			if (done) this.mv.maskChanged(done);
		}
		// With "Paint the satellite image too" on (Paint tab), the mask change paints the satellite image already.
		const z = this.mv.sat;
		if (s.sat && z && parts.length && this.mv.fromMask && !this.mv.follow) {
			await this.mv.satFromMask(parts.flatMap(([rings]) => rings).map((q) => q.map((p) => [(p[0] / sx) * z.width, ((sy - p[1]) / sy) * z.height])));
		}
		await this.mv.idle();
	}
}

const VANILLA = (vanilla as { entries: string[][] }).entries;

// The rock limit of a whole map plan (the scree stones: 4 times this).
export const WHOLE_LIMIT = 100000;

function newSeed(): number {
	return (Math.random() * 2 ** 31) >>> 0;
}
