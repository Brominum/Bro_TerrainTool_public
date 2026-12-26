// Obstacles for new objects (scatter brush and object fill): the faces of the objects in the visible layers (not their boxes, so that
// new objects can go up to large rocks; see clearbox.ts tops), the trunks of trees and bushes, and the shapes. A new object is blocked
// when its base point is in or under the faces of an object within the gap, within the gap of a tree or bush position, within the
// shape gap of a shape line (half the road width more for a road), or inside a polygon.
import * as THREE from "three";
import { tops, under, type Tops } from "./clearbox";
import type { Editor } from "./editor";
import { inside, segDist } from "./shapes";
import { matrixOf } from "./transform";

// The cell size (meters) of the grids.
const C = 16;
const key = (cx: number, cy: number) => cx * 100003 + cy;

export interface ObstacleOptions {
	// The objects of the visible layers. plants: also the trees and bushes (at their position); false: they are not in the obstacles.
	objects: boolean;
	plants: boolean;
	// The models that are not obstacles (for example the recipe models, which use the spacing).
	skip: Set<number>;
	gap: number;
	// The shape lines (start x, y, end x, y, extra distance) and polygons (see Editor.avoidShapes), and the shape gap.
	lines: number[][];
	rings: number[][][];
	shapeGap: number;
	// Only these objects (default: all objects of the visible layers).
	ids?: number[];
}

export class Obstacles {
	// The objects and the shape lines that can block a point in each cell.
	private objects = new Map<number, number[]>();
	private lines = new Map<number, number[]>();
	private boxes = new Map<number, THREE.Box3>();
	private faces = new Map<number, THREE.BufferGeometry | null>();
	private plants = new Set<number>();
	// The tops of the faces of each object, made at the first point near it.
	private made = new Map<number, Tops | null>();
	// The models with faces: their objects are in the obstacles (the fill gives the other objects to the core as rectangles).
	readonly withFaces = new Set<number>();
	private rings: { r: number[][]; box: number[] }[];

	private constructor(private ed: Editor, private o: ObstacleOptions) {
		this.rings = o.rings.map((r) => ({ r, box: r.reduce((b, p) => [Math.min(b[0], p[0]), Math.min(b[1], p[1]), Math.max(b[2], p[0]), Math.max(b[3], p[1])], [Infinity, Infinity, -Infinity, -Infinity]) }));
	}

	static async make(ed: Editor, o: ObstacleOptions): Promise<Obstacles> {
		const ob = new Obstacles(ed, o);
		const add = (grid: Map<number, number[]>, x0: number, y0: number, x1: number, y1: number, v: number) => {
			for (let cx = Math.floor(x0 / C); cx <= Math.floor(x1 / C); cx++) {
				for (let cy = Math.floor(y0 / C); cy <= Math.floor(y1 / C); cy++) (grid.get(key(cx, cy)) ?? grid.set(key(cx, cy), []).get(key(cx, cy))!).push(v);
			}
		};
		o.lines.forEach((l, i) => {
			const d = l[4] + o.shapeGap;
			add(ob.lines, Math.min(l[0], l[2]) - d, Math.min(l[1], l[3]) - d, Math.max(l[0], l[2]) + d, Math.max(l[1], l[3]) + d, i);
		});
		if (!o.objects) return ob;
		const st = ed.store;
		const ids = [...(o.ids ?? st.ids())].filter((id) => !o.skip.has(st.model[id]) && st.inShownLayer(id));
		const models = [...new Set(ids.map((id) => st.model[id]))];
		for (const m of models) if (["tree", "bush"].includes(ed.kindOf(m) ?? "")) ob.plants.add(m);
		const solid = models.filter((m) => !ob.plants.has(m));
		await ed.modelBoxes(solid, ob.boxes);
		await Promise.all(solid.map(async (m) => ob.faces.set(m, await ed.facesOf(st.models[m]))));
		for (const m of solid) if (ob.faces.get(m)) ob.withFaces.add(m);
		for (const id of ids) {
			const m = st.model[id];
			const [x, y] = [st.t[id * 12 + 9], st.t[id * 12 + 11]];
			if (ob.plants.has(m)) {
				if (o.plants) add(ob.objects, x - o.gap, y - o.gap, x + o.gap, y + o.gap, id);
				continue;
			}
			if (!ob.withFaces.has(m)) continue;
			// The world box (Three.js frame: z is south), larger by the gap.
			const b = ob.boxes.get(m)!.clone().applyMatrix4(matrixOf(st.t, id * 12));
			add(ob.objects, b.min.x - o.gap, -b.max.z - o.gap, b.max.x + o.gap, -b.min.z + o.gap, id);
		}
		return ob;
	}

	// True when a new object at (x, y) (local meters), with its base at height z, is blocked.
	blocked(x: number, y: number, z: number): boolean {
		const o = this.o;
		const k = key(Math.floor(x / C), Math.floor(y / C));
		for (const i of this.lines.get(k) ?? []) {
			const l = o.lines[i];
			if (segDist(x, y, [l[0], l[1]], [l[2], l[3]]) <= l[4] + o.shapeGap) return true;
		}
		for (const { r, box } of this.rings) if (x >= box[0] && y >= box[1] && x <= box[2] && y <= box[3] && inside(r, x, y)) return true;
		const ids = this.objects.get(k);
		if (!ids) return false;
		const st = this.ed.store;
		// Three.js frame: x east, y up, z south.
		const q = new THREE.Vector3(x, z, -y);
		for (const id of ids) {
			if (!st.alive(id)) continue;
			const m = st.model[id];
			if (this.plants.has(m)) {
				if (Math.hypot(st.t[id * 12 + 9] - x, st.t[id * 12 + 11] - y) <= o.gap) return true;
				continue;
			}
			let t = this.made.get(id);
			if (t === undefined) {
				t = tops({ box: this.boxes.get(m)!, m: matrixOf(st.t, id * 12) }, this.faces.get(m)!, o.gap);
				this.made.set(id, t);
			}
			if (t && under(t, q, o.gap)) return true;
		}
		return false;
	}
}
