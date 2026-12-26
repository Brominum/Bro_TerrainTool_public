// Object store: all placed objects, in layers.
import type { FillSettings } from "./data";
import type { Shape } from "./shapes";
// A transform has 12 values: aside, up, dir, position. Each vector is (x, z, y) in Arma order (x east, z up, y north).
// The position is the centered model origin, as in the WRP (see the model offset in p3d.rs).
export interface Layer {
	name: string;
	visible: boolean;
	locked: boolean;
	// z mode of the imported object text. The export keeps the original lines only in the same mode.
	textMode?: "relative" | "absolute";
	// The corner of the text coordinates of the import (see textCorner in objtext.ts). The export of the layer uses it again.
	textCorner?: [number, number];
	// A deleted layer stays in the list (hidden), so that the layer numbers of the objects and of undo do not change.
	deleted?: boolean;
}

// The layer list and the order of the layers, for the undo step of a layer change.
export interface LayerState {
	layers: Layer[];
	order: number[];
}

// One object fill: the settings and the recipe models, so that the fill can run again. Its objects are in one layer.
export interface Fill {
	name: string;
	layer: number;
	// The fill settings (optional).
	settings?: FillSettings;
	models: string[];
	avoid: boolean;
	avoidShapes?: boolean;
	deleted?: boolean;
	// The shape (Shape.id) of the objects of a spline.
	shape?: number;
	// A settlement: its point, settings, and model lists (see SettleSaved in settletool.ts).
	settle?: unknown;
	// The road (Shape.id) of the decals of the road decal tool (see roaddecaltool.ts).
	decal?: number;
}

// One object. `raw` is the original line of an imported object text. The export writes it again while the object is not changed.
export interface Snapshot {
	model: number;
	t: Float32Array;
	layer: number;
	raw?: string;
	// Index in ObjectStore.fills, when a fill made the object.
	fill?: number;
	// The object is locked or hidden (see ObjectStore.locked). An undo of a deletion locks or hides it again.
	locked?: boolean;
	hidden?: boolean;
}

// The id of a new object in a change list. `ObjectStore.apply` gives it a free id, so that two tools that make objects at the same
// time do not take the same id.
export const NEW = -1;

// One change for undo: the object before and after. Null is "no object" (added or deleted).
export interface Change {
	id: number;
	before: Snapshot | null;
	after: Snapshot | null;
}

// One side (before or after) of a packed change list. Only the changes with an object have a slot.
interface PackedSide {
	// The slot of each change, -1 for "no object".
	slot: Int32Array;
	model: Int32Array;
	layer: Uint16Array;
	// -1 for no fill.
	fill: Int32Array;
	t: Float32Array;
	// The original text lines, by slot (most objects have none), and the slots of the locked and the hidden objects.
	raw: Map<number, string>;
	locked: Set<number>;
	hidden: Set<number>;
}

function packSide(changes: Change[], get: (c: Change) => Snapshot | null): PackedSide {
	const slot = new Int32Array(changes.length);
	let n = 0;
	for (let i = 0; i < changes.length; i++) slot[i] = get(changes[i]) ? n++ : -1;
	const side: PackedSide = { slot, model: new Int32Array(n), layer: new Uint16Array(n), fill: new Int32Array(n), t: new Float32Array(n * 12), raw: new Map(), locked: new Set(), hidden: new Set() };
	for (let i = 0; i < changes.length; i++) {
		const s = get(changes[i]);
		const k = slot[i];
		if (!s) continue;
		side.model[k] = s.model;
		side.layer[k] = s.layer;
		side.fill[k] = s.fill ?? -1;
		side.t.set(s.t, k * 12);
		if (s.raw !== undefined) side.raw.set(k, s.raw);
		if (s.locked) side.locked.add(k);
		if (s.hidden) side.hidden.add(k);
	}
	return side;
}

// A list of changes in typed arrays, for the undo list. An object change uses about 70 bytes here, and about 400 bytes as Change
// objects with snapshots (a fill of a million trees: about 70 MB instead of 400 MB for each undo step).
export class PackedChanges {
	readonly length: number;
	readonly ids: Int32Array;
	readonly before: PackedSide;
	readonly after: PackedSide;
	// The number of added and deleted objects (for the name in the undo history).
	readonly added: number;
	readonly deleted: number;
	// The memory of the list (approximate, in bytes).
	readonly bytes: number;

	constructor(changes: Change[]) {
		this.length = changes.length;
		this.ids = Int32Array.from(changes, (c) => c.id);
		this.before = packSide(changes, (c) => c.before);
		this.after = packSide(changes, (c) => c.after);
		this.added = changes.filter((c) => !c.before && c.after).length;
		this.deleted = changes.filter((c) => c.before && !c.after).length;
		const side = (p: PackedSide) => p.slot.byteLength + p.model.byteLength + p.layer.byteLength + p.fill.byteLength + p.t.byteLength + p.raw.size * 64;
		this.bytes = this.ids.byteLength + side(this.before) + side(this.after);
	}
}

export class ObjectStore {
	models: string[] = [];
	layers: Layer[] = [];
	// Layer numbers in the order of the layer list.
	order: number[] = [];
	fills: Fill[] = [];
	// The class names (lower case) of the mission imports that had no model at the import. The class name is the model name of their
	// objects (see Editor.resolveClasses).
	missionClasses = new Set<string>();
	shapes: Shape[] = [];
	// Object data by ID. Model -1 is a free ID.
	t = new Float32Array(12 * 1024);
	model = new Int32Array(1024).fill(-1);
	layer = new Uint16Array(1024);
	// Fill of each object, -1 for none.
	fill = new Int32Array(1024).fill(-1);
	raw: (string | undefined)[] = [];
	// Objects hidden with H (not saved, not in the export changes) and locked objects (saved in the project file). Neither can be selected.
	hidden = new Set<number>();
	locked = new Set<number>();
	// All IDs are below `size`. `count` is the number of objects.
	size = 0;
	count = 0;
	private free: number[] = [];
	// The IDs that were deleted after the last map check (see liveGroups). A new object can use such an ID again.
	freed?: Set<number>;
	private modelIndex = new Map<string, number>();
	// Called after objects are added, changed, or removed, with their IDs.
	onChange?: (ids: number[]) => void;

	modelId(name: string): number {
		const key = name.toLowerCase();
		let i = this.modelIndex.get(key);
		if (i === undefined) {
			i = this.models.length;
			this.models.push(name);
			this.modelIndex.set(key, i);
		}
		return i;
	}

	// Name for a new layer: "New Layer <n>", with n one more than the largest n in use.
	newLayerName(): string {
		const n = this.layers.map((l) => /^New Layer (\d+)$/.exec(l.name)).reduce((m, r) => Math.max(m, r ? Number(r[1]) : 0), 0);
		return `New Layer ${n + 1}`;
	}

	addLayer(name: string): number {
		this.layers.push({ name, visible: true, locked: false });
		this.order.push(this.layers.length - 1);
		return this.layers.length - 1;
	}

	layerState(): LayerState {
		return { layers: this.layers.map((l) => ({ ...l })), order: [...this.order] };
	}

	// Undo or redo of a layer change: go to the state `now` from the state `other` (the state at the other side of the step). Only the
	// layers of the two states change: a layer that a later step added (for example a cliff layer) stays. A layer that only `other` has
	// (a new layer of the step) gets deleted. The layer list never gets shorter, so that the layers of the objects stay.
	setLayerState(now: LayerState, other: LayerState) {
		now.layers.forEach((l, i) => (this.layers[i] = { ...l }));
		for (let i = now.layers.length; i < other.layers.length; i++) if (this.layers[i]) this.layers[i].deleted = true;
		const order = [...now.order, ...this.order.filter((l) => !now.order.includes(l))];
		this.order.splice(0, this.order.length, ...order);
	}

	// Add the missing layers of objects with a layer number that has no layer entry. A layer with objects gets the name of its last fill
	// (or "Recovered layer N") and shows; a layer without objects is deleted. Gives the layers with objects and their object counts.
	// The undo of a layer change truncated the layer list before 15 Nov 2026 (see setLayerState), so old projects can have such objects.
	repairLayers(): { layer: number; name: string; count: number }[] {
		const count = new Map<number, number>();
		for (const id of this.ids()) if (!this.layers[this.layer[id]]) count.set(this.layer[id], (count.get(this.layer[id]) ?? 0) + 1);
		const out: { layer: number; name: string; count: number }[] = [];
		if (!count.size) return out;
		const top = Math.max(...count.keys());
		for (let l = this.layers.length; l <= top; l++) {
			const n = count.get(l) ?? 0;
			const fill = [...this.fills].reverse().find((f) => f.layer === l);
			const name = (n && fill?.name) || `Recovered layer ${l}`;
			this.layers.push({ name, visible: true, locked: false, deleted: !n });
			this.order.push(l);
			if (!n) continue;
			if (fill) fill.deleted = false;
			out.push({ layer: l, name, count: n });
		}
		return out;
	}

	// Layers that are not deleted, in the list order.
	shown(): number[] {
		return this.order.filter((l) => !this.layers[l].deleted);
	}

	// Move a layer up (-1) or down (1) in the list, past the next layer that is not deleted.
	move(l: number, dir: -1 | 1) {
		const s = this.shown();
		const i = s.indexOf(l);
		const j = i + dir;
		if (i < 0 || j < 0 || j >= s.length) return;
		const [a, b] = [this.order.indexOf(s[i]), this.order.indexOf(s[j])];
		[this.order[a], this.order[b]] = [this.order[b], this.order[a]];
	}

	alive(id: number): boolean {
		return id < this.size && this.model[id] >= 0;
	}

	*ids(): Generator<number> {
		for (let id = 0; id < this.size; id++) if (this.model[id] >= 0) yield id;
	}

	// The layer of the object exists, is not deleted, and is visible. (An object can have a layer index without a layer entry.)
	inShownLayer(id: number): boolean {
		const l = this.layers[this.layer[id]];
		return !!l && !l.deleted && l.visible;
	}

	// The object can be selected and edited: it exists, and its layer is visible and not locked.
	editable(id: number): boolean {
		const l = this.layers[this.layer[id]];
		return this.alive(id) && !!l && l.visible && !l.locked && !this.hidden.has(id) && !this.locked.has(id);
	}

	snapshot(id: number): Snapshot | null {
		if (!this.alive(id)) return null;
		return { model: this.model[id], t: this.t.slice(id * 12, id * 12 + 12), layer: this.layer[id], raw: this.raw[id], fill: this.fill[id] < 0 ? undefined : this.fill[id], locked: this.locked.has(id) || undefined, hidden: this.hidden.has(id) || undefined };
	}

	// Set an object to a snapshot, or delete it (null). Does not call onChange.
	restore(id: number, s: Snapshot | null) {
		this.reserve(id + 1);
		if (this.model[id] >= 0) this.count--;
		// A lock is not an undo step: an object that is there keeps its lock. An object that comes back gets the lock of the snapshot.
		else if (s) this.flags(id, s.locked, s.hidden);
		if (!s) {
			this.hidden.delete(id);
			this.locked.delete(id);
			this.model[id] = -1;
			this.raw[id] = undefined;
			this.free.push(id);
			this.freed?.add(id);
			return;
		}
		this.model[id] = s.model;
		this.t.set(s.t, id * 12);
		this.layer[id] = s.layer;
		this.raw[id] = s.raw;
		this.fill[id] = s.fill ?? -1;
		this.count++;
		this.size = Math.max(this.size, id + 1);
	}

	private flags(id: number, locked?: boolean, hidden?: boolean) {
		if (locked) this.locked.add(id);
		if (hidden) this.hidden.add(id);
	}

	// A free ID for a new object. Only for `add` and `apply`, which use it at once.
	private newId(): number {
		while (this.free.length) {
			const id = this.free.pop()!;
			if (this.model[id] < 0) return id;
		}
		return this.size;
	}

	add(s: Snapshot): number {
		const id = this.newId();
		this.restore(id, s);
		return id;
	}

	// Apply changes forward (after) or back (before), then report the changed IDs. A change with the id NEW gets its id here.
	apply(changes: Change[] | PackedChanges, forward: boolean) {
		if (changes instanceof PackedChanges) {
			const n = changes.length;
			for (let i = 0; i < n; i++) this.restorePacked(changes, forward ? i : n - 1 - i, forward);
			this.onChange?.(Array.from(changes.ids));
			return;
		}
		for (const c of forward ? changes : [...changes].reverse()) {
			if (c.id === NEW) c.id = this.newId();
			this.restore(c.id, forward ? c.after : c.before);
		}
		this.onChange?.(changes.map((c) => c.id));
	}

	// The same as restore, from change k of a packed list, without a snapshot object.
	private restorePacked(p: PackedChanges, k: number, after: boolean) {
		const side = after ? p.after : p.before;
		const id = p.ids[k];
		const slot = side.slot[k];
		if (slot < 0) return this.restore(id, null);
		this.reserve(id + 1);
		if (this.model[id] >= 0) this.count--;
		else this.flags(id, side.locked.has(slot), side.hidden.has(slot));
		this.model[id] = side.model[slot];
		this.t.set(side.t.subarray(slot * 12, slot * 12 + 12), id * 12);
		this.layer[id] = side.layer[slot];
		this.raw[id] = side.raw.get(slot);
		this.fill[id] = side.fill[slot];
		this.count++;
		this.size = Math.max(this.size, id + 1);
	}

	// Make an empty store ready for the objects with the IDs 0 to n - 1: the caller then writes `model`, `layer`, `fill`, and `t`
	// of each one directly (a project load: restore for each of 10 million objects is slow).
	resize(n: number) {
		this.reserve(n);
		this.size = n;
		this.count = n;
	}

	private reserve(n: number) {
		if (n <= this.model.length) return;
		let cap = this.model.length;
		while (cap < n) cap *= 2;
		const t = new Float32Array(cap * 12);
		t.set(this.t);
		this.t = t;
		const model = new Int32Array(cap).fill(-1);
		model.set(this.model);
		this.model = model;
		const layer = new Uint16Array(cap);
		layer.set(this.layer);
		this.layer = layer;
		const fill = new Int32Array(cap).fill(-1);
		fill.set(this.fill);
		this.fill = fill;
	}
}

// A store with the objects of a WRP in one layer. The WRP transforms are already in the store form.
export function storeFromWrp(o: { count: number; transforms: Float32Array; model: Uint32Array; models: string[] }, layerName: string): ObjectStore {
	const st = new ObjectStore();
	st.addLayer(layerName);
	const ids = o.models.map((n) => st.modelId(n));
	// All objects at once (see resize). The layer is 0 and the fill is "none" in a new store.
	st.resize(o.count);
	st.t.set(o.transforms.subarray(0, o.count * 12));
	for (let i = 0; i < o.count; i++) st.model[i] = ids[o.model[i]];
	return st;
}
