// Road decal tool in the 3D view (Objects tab): a click near a road line puts decals of the selected sets along the full road (see
// roaddecals.ts). The road under the mouse shows in yellow. The decals go into the layer "Road decals" as one fill entry for each road,
// so the Layers panel can delete them. A click on a road with decals from this tool replaces them with new decals. Each click is one undo step.
import * as THREE from "three";
import vanilla from "./vanilla.json";
import { DECAL_SETS, DEFAULT_DECALS, decalModels, decalPlaces, type DecalModel, type DecalSettings } from "./roaddecals";
import type { Editor } from "./editor";
import type { ModelLibrary } from "./models";
import { curve, roadId, segDist, type Shape } from "./shapes";
import type { ShapeEditor } from "./shapeview";
import { NEW, type Change, type Fill } from "./store";
import { fromText } from "./transform";
import { workRoot } from "./mapfiles";
import type { Viewer } from "./viewer";
import type { Say } from "./messages";

export const DECAL_LAYER = "Road decals";
// A click selects the nearest road when it is not more than this distance (meters) outside the road edge.
const REACH = 3;

const newSeed = () => (Math.random() * 2 ** 32) >>> 0;

interface Picked {
	shape: Shape;
	width: number;
	line: number[][];
}

export class RoadDecalTool {
	enabled = false;
	settings: DecalSettings = { ...DEFAULT_DECALS, sets: { ...DEFAULT_DECALS.sets }, seed: newSeed() };
	// shortcut: only the vanilla decals (vanilla.json). Add the mod catalogs of the model scan if a mod has decals with these names.
	readonly models = decalModels((vanilla as { entries: string[][] }).entries);
	onChange?: () => void;
	onError?: Say;
	private sizes = new Map<string, Promise<DecalModel | null>>();
	private sizesOf?: ModelLibrary;
	private line: THREE.Line;
	private busy = false;

	constructor(private viewer: Viewer, private ed: Editor, private se: ShapeEditor, canvas: HTMLCanvasElement) {
		this.line = new THREE.Line(new THREE.BufferGeometry(), new THREE.LineBasicMaterial({ color: 0xffd040, depthTest: false, transparent: true }));
		this.line.frustumCulled = false;
		this.line.renderOrder = 900;
		this.line.visible = false;
		viewer.scene.add(this.line);
		canvas.addEventListener("pointermove", (e) => this.enabled && !e.buttons && this.draw(this.pick(this.viewer.groundAt(e))));
		canvas.addEventListener("pointerdown", (e) => {
			if (!this.enabled || e.button !== 0) return;
			const r = this.pick(this.viewer.groundAt(e));
			if (!r) return this.onError?.("Click nearer to a road (a line with a RoadsLib.cfg ID).", "warning");
			this.place(r).catch((x) => this.onError?.(String(x), "error"));
		});
	}

	setEnabled(on: boolean) {
		this.enabled = on;
		this.ed.enabled = !on;
		if (on) {
			this.ed.startPlace(null);
		} else this.draw();
		this.onChange?.();
	}

	// The nearest road line to p, when p is on the road or not more than REACH meters from its edge.
	private pick(p: number[] | null): Picked | undefined {
		if (!p) return;
		let best: Picked | undefined;
		let near = Infinity;
		for (const s of this.se.roadLines()) {
			const width = this.se.roads.get(roadId(s) ?? -1)?.width ?? 6;
			const reach = width / 2 + REACH;
			const xs = s.points.map((q) => q[0]);
			const ys = s.points.map((q) => q[1]);
			if (p[0] < Math.min(...xs) - reach - 20 || p[0] > Math.max(...xs) + reach + 20 || p[1] < Math.min(...ys) - reach - 20 || p[1] > Math.max(...ys) + reach + 20) continue;
			const line = curve(s, 2);
			let d = Infinity;
			for (let i = 0; i + 1 < line.length; i++) d = Math.min(d, segDist(p[0], p[1], line[i], line[i + 1]));
			// Compare the distance outside the road edge, so that a wide road wins near its edge.
			if (d <= reach && d - width / 2 < near) [best, near] = [{ shape: s, width, line }, d - width / 2];
		}
		return best;
	}

	// The road under the mouse in yellow, a little above the terrain.
	private draw(r?: Picked) {
		this.line.visible = !!r;
		if (r) {
			const pos = r.line.flatMap((q) => [q[0], (this.viewer.heightAt(q[0], q[1]) ?? 0) + 0.3, -q[1]]);
			this.line.geometry.dispose();
			this.line.geometry = new THREE.BufferGeometry();
			this.line.geometry.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
		}
		this.viewer.redraw();
	}

	// The size of a decal model, or null when it does not load.
	private size(model: string): Promise<DecalModel | null> {
		// A model scan gives a new library: a model that did not load can load now.
		if (this.sizesOf !== this.ed.lib) this.sizes.clear();
		this.sizesOf = this.ed.lib;
		let p = this.sizes.get(model);
		if (!p) {
			p = (async () => {
				if (this.ed.lib && (await this.ed.lib.model(model)).error) return null;
				return { model, ...(await this.ed.modelSize(model)) };
			})().catch(() => null);
			this.sizes.set(model, p);
		}
		return p;
	}

	private async place(r: Picked) {
		if (this.busy) return;
		this.busy = true;
		const ed = this.ed;
		const st = ed.store;
		try {
			const sets = DECAL_SETS.filter((s) => this.settings.sets[s.id]);
			if (!sets.length) return this.onError?.("Select one or more decal sets in the property panel.", "warning");
			const pool = await Promise.all(sets.map(async (s) => (await Promise.all((this.models.get(s.id) ?? []).map((m) => this.size(m)))).filter((m): m is DecalModel => !!m)));
			if (!pool.some((p) => p.length)) return this.onError?.(`The decal models did not load. Make sure that ${workRoot()}a3\\structures_f_enoch is unpacked.`, "warning");
			const ground = (x: number, y: number) => ed.ground(x, y);
			const places = decalPlaces(r.line, r.width, pool, this.settings, ground);
			let layer = st.layers.findIndex((l) => !l.deleted && l.name === DECAL_LAYER);
			const added = layer < 0 ? ed.newLayer(DECAL_LAYER, false) : undefined;
			if (added) layer = added.layer;
			// The decals of an earlier click on this road go.
			const k0 = st.fills.findIndex((f) => !f.deleted && f.decal === r.shape.id);
			const old = k0 >= 0 ? st.fills[k0] : undefined;
			const name = r.shape.name || `road ${r.shape.id}`;
			const fill: Fill = { name: `Road decals: ${name}`, layer, models: [...new Set(places.map((q) => q.model))], avoid: false, deleted: true, decal: r.shape.id };
			const k = st.fills.push(fill) - 1;
			const changes: Change[] = [];
			if (old) for (const id of st.ids()) if (st.fill[id] === k0) changes.push({ id, before: st.snapshot(id), after: null });
			const offs = new Map<number, ArrayLike<number>>();
			for (const q of places) {
				const m = st.modelId(q.model);
				if (!offs.has(m)) offs.set(m, await ed.offset(m));
				changes.push({ id: NEW, before: null, after: { model: m, t: fromText({ ...q, z: 0, scale: 1 }, offs.get(m)!, 0, 0, true, ground), layer, fill: k } });
			}
			ed.commit(changes, () => {
				fill.deleted = !fill.deleted;
				if (old) old.deleted = !old.deleted;
				added?.flip();
			});
			this.settings.seed = newSeed();
			this.onError?.(`${places.length} decal(s) on ${name}${old ? " (the earlier decals of this road are replaced)" : ""}.`);
		} finally {
			this.busy = false;
			this.onChange?.();
		}
	}
}
