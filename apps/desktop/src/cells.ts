// Grid cells of the placed objects for the 3D view: the object IDs in each square cell, for each model. The view draws only the cells
// near the camera. A cell keeps its IDs in an Int32Array (not in a Set): a map with 10 million objects took more than 5 s to sort into
// Sets, and each Set entry used about 10 times the memory.

// The IDs of one cell: ids[0] to ids[n - 1]. The order has no meaning.
export class Bucket {
	ids: Int32Array<ArrayBufferLike> = new Int32Array(0);
	n = 0;
}

// From this number of IDs, addAll sorts the IDs with a count for each cell (see addAll).
const BULK_MIN = 50_000;
// Most cells of the count table of addAll (for each model: the cell columns x the cell rows of the area of the objects).
const BULK_CELLS = 1 << 24;

export class ObjectGrid {
	// Cell size in meters.
	constructor(readonly cell: number) {}
	// For each model: the cell key (see key) and the IDs in that cell.
	private models = new Map<number, Map<number, Bucket>>();
	// For each object ID: its place in the IDs of its cell (-1: the object is not in the grid), its cell key, and its model.
	private slot = new Int32Array(0);
	private cellOf = new Float64Array(0);
	private modelOf = new Int32Array(0);

	// Cell key of a cell column and row.
	static key(cx: number, cy: number): number {
		return cx + cy * 65536;
	}

	// The cells of a model. The view keeps this map: it stays the same map until clear.
	cells(model: number): Map<number, Bucket> {
		let m = this.models.get(model);
		if (!m) this.models.set(model, (m = new Map()));
		return m;
	}

	clear() {
		this.models.clear();
		this.slot = new Int32Array(0);
		this.cellOf = new Float64Array(0);
		this.modelOf = new Int32Array(0);
	}

	// Make room for the object IDs below `size`.
	reserve(size: number) {
		if (this.slot.length >= size) return;
		const n = Math.max(size, this.slot.length * 2);
		const slot = new Int32Array(n).fill(-1);
		slot.set(this.slot);
		this.slot = slot;
		const cellOf = new Float64Array(n);
		cellOf.set(this.cellOf);
		this.cellOf = cellOf;
		const modelOf = new Int32Array(n);
		modelOf.set(this.modelOf);
		this.modelOf = modelOf;
	}

	has(id: number): boolean {
		return id < this.slot.length && this.slot[id] >= 0;
	}

	// Put an object into the cell of its position (x east, y north, in meters). An object that is in the grid moves.
	// An object without a position (not a number) is not put into the grid: no cell can show it.
	add(id: number, model: number, x: number, y: number) {
		this.reserve(id + 1);
		if (this.slot[id] >= 0) this.remove(id);
		const key = ObjectGrid.key(Math.floor(x / this.cell), Math.floor(y / this.cell));
		if (!Number.isFinite(key)) return;
		const cells = this.cells(model);
		let b = cells.get(key);
		if (!b) cells.set(key, (b = new Bucket()));
		if (b.n === b.ids.length) {
			const ids = new Int32Array(Math.max(8, b.n * 2));
			ids.set(b.ids.subarray(0, b.n));
			b.ids = ids;
		}
		b.ids[b.n] = id;
		this.slot[id] = b.n++;
		this.cellOf[id] = key;
		this.modelOf[id] = model;
	}

	// Take an object out of the grid: the last ID of its cell goes to its place.
	remove(id: number) {
		if (!this.has(id)) return;
		const b = this.models.get(this.modelOf[id])?.get(this.cellOf[id]);
		const at = this.slot[id];
		this.slot[id] = -1;
		if (!b || b.ids[at] !== id) return;
		const last = b.ids[--b.n];
		if (last !== id) {
			b.ids[at] = last;
			this.slot[last] = at;
		}
	}

	// Put many objects into the grid: `model` has the model of each object ID, `t` the transform (12 values for each ID, x at 9 and y at 11,
	// as in ObjectStore). `use` tells if the objects of a model go into the grid (the others go out of it). The result is the same as
	// add for each ID.
	// For a large list (a project load), the function counts the objects of each cell first, and then gives each cell its part of one
	// list of all IDs: two passes over typed arrays, without a map request for each object.
	addAll(ids: ArrayLike<number>, model: ArrayLike<number>, t: Float32Array, use: (model: number) => boolean) {
		const n = ids.length;
		const c = this.cell;
		let maxId = -1;
		for (let i = 0; i < n; i++) if (ids[i] > maxId) maxId = ids[i];
		this.reserve(maxId + 1);
		// The area of the objects in cells, and the largest model number.
		let [x0, x1, y0, y1, models] = [Infinity, -Infinity, Infinity, -Infinity, 0];
		if (n >= BULK_MIN) {
			for (let i = 0; i < n; i++) {
				const id = ids[i];
				const cx = Math.floor(t[id * 12 + 9] / c);
				const cy = Math.floor(t[id * 12 + 11] / c);
				if (cx < x0) x0 = cx;
				if (cx > x1) x1 = cx;
				if (cy < y0) y0 = cy;
				if (cy > y1) y1 = cy;
				if (model[id] >= models) models = model[id] + 1;
			}
		}
		const [w, h] = [x1 - x0 + 1, y1 - y0 + 1];
		const total = models * w * h;
		// A small list, or objects very far from each other (the count table would be too large): one object at a time.
		if (!(n >= BULK_MIN && total > 0 && total <= BULK_CELLS)) {
			for (let i = 0; i < n; i++) {
				const id = ids[i];
				if (use(model[id])) this.add(id, model[id], t[id * 12 + 9], t[id * 12 + 11]);
				else this.remove(id);
			}
			return;
		}
		const used = new Uint8Array(models);
		for (let m = 0; m < models; m++) used[m] = use(m) ? 1 : 0;
		// The count table entry of an object: its model and its cell. -1: the object does not go into the grid.
		const entry = (id: number) => {
			const m = model[id];
			const cx = Math.floor(t[id * 12 + 9] / c);
			const cy = Math.floor(t[id * 12 + 11] / c);
			// An object without a position (not a number) fails this check.
			if (!(m >= 0 && used[m] && cx >= x0 && cy >= y0)) return -1;
			return (m * h + (cy - y0)) * w + (cx - x0);
		};
		// Number of objects of each entry, then the first place of each entry in `all`.
		const start = new Int32Array(total + 1);
		// An ID can be in the list more than one time. The place -2 marks an ID that is counted, -3 an ID that is in `all`.
		const slot = this.slot;
		for (let i = 0; i < n; i++) {
			const id = ids[i];
			if (slot[id] >= 0) this.remove(id);
			if (slot[id] !== -1) continue;
			const e = entry(id);
			if (e < 0) continue;
			start[e + 1]++;
			slot[id] = -2;
		}
		for (let e = 0; e < total; e++) start[e + 1] += start[e];
		const all = new Int32Array(start[total]);
		const next = start.slice(0, total);
		for (let i = 0; i < n; i++) {
			const id = ids[i];
			if (slot[id] !== -2) continue;
			all[next[entry(id)]++] = id;
			slot[id] = -3;
		}
		for (let m = 0; m < models; m++) {
			if (!used[m]) continue;
			let cells: Map<number, Bucket> | undefined;
			for (let j = 0; j < h; j++) {
				for (let i = 0; i < w; i++) {
					const e = (m * h + j) * w + i;
					const [a, z] = [start[e], start[e + 1]];
					if (a === z) continue;
					const key = ObjectGrid.key(i + x0, j + y0);
					cells ??= this.cells(m);
					let b = cells.get(key);
					if (!b) cells.set(key, (b = new Bucket()));
					const base = b.n;
					if (base === 0) {
						// The cell uses its part of the list of all IDs. A later add makes its own list for the cell.
						b.ids = all.subarray(a, z);
					} else {
						const ids = new Int32Array(base + z - a);
						ids.set(b.ids.subarray(0, base));
						ids.set(all.subarray(a, z), base);
						b.ids = ids;
					}
					b.n = base + z - a;
					for (let q = a; q < z; q++) {
						const id = all[q];
						this.slot[id] = base + q - a;
						this.cellOf[id] = key;
						this.modelOf[id] = m;
					}
				}
			}
		}
	}
}
