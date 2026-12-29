// Objects that are inside other objects (map check, group Clipping), for example a bush in a house. Pure part.
// The test uses points on the object, and the solid parts (convex) of the geometry LOD of the other objects. A tree uses its trunk only, because a
// crown over a roof is normal. A plant, a rock, or a building is also inside when it is in a room of a
// building. Other objects in a room (furniture) are normal.
import * as THREE from "three";
import type { BuildingInfo } from "./data";
import type { FacePoints } from "./mapchecks";

// What the check knows about a model. All values are in model space, in the frame of facePoints (Three.js: z is back).
export interface ClipModel {
	// Points on the object (x, y, z for each), each with the same part of the object. Empty: the object is not tested.
	points: Float32Array;
	box: THREE.Box3;
	// The planes (nx, ny, nz, d) of each solid part. Empty: nothing can be inside the object.
	solids: Float32Array[];
	// The floor triangles (roadway LOD): x, y, z of each corner (9 values). A room has a floor below it and a solid part (a roof) above it.
	// "ground": a building that stands on the ground without a floor. null: no rooms.
	floor: Float32Array | "ground" | null;
	// Two rocks, or two walls, in each other are normal (rock groups, posts and corners of walls). Nothing is in a plant.
	kind: "plant" | "rock" | "wall" | null;
	// A room of a building is not a normal place for the object.
	loose: boolean;
}

export interface Clip {
	id: number;
	// The object that it is in, and the part of it that is inside (0 to 1).
	other: number;
	part: number;
}

// The number of points on an object, and the length of the tree trunk (m) from the ground up.
const POINTS = 64;
const TRUNK = 2;
const CELL = 20;

// `count` points of the face points with the same face area for each.
export function samples(f: FacePoints, count = POINTS): Float32Array {
	const out: number[] = [];
	let sum = 0;
	for (let k = 0; k < f.p.length && f.area > 0; k += 5) {
		sum += f.p[k + 3];
		while (out.length < count * 3 && sum >= ((out.length / 3 + 0.5) / count) * f.area) out.push(f.p[k], f.p[k + 1], f.p[k + 2]);
	}
	return Float32Array.from(out);
}

// True for a building without a floor on the ground, for example a shed: its AI positions are far below its roadway (the roof). A house without a
// roadway (an MLOD gives none) counts too.
const onGround = (i: Pick<BuildingInfo, "roadwayH" | "pos" | "map">) => (i.roadwayH.length ? Math.min(...i.pos.map((p) => p[1])) < Math.min(...i.roadwayH.flat()) - 1 : i.map === "house");

// The values of the named property `map` for a wall or a fence.
export const WALL = /wall|fence/;
// name: the model name or path.
const ROCK = /(lime|sharp|blunt|sand)stones?_|[\\/]rocks/i;
const POST = /(^|[\\/_])(pole|pillar|post)/i;
export function clipModel(name: string, f: FacePoints, info: Pick<BuildingInfo, "solids" | "roadway" | "roadwayH" | "pos" | "map"> | null | undefined, offset: ArrayLike<number>, kind?: "tree" | "bush" | "rock"): ClipModel {
	const box = new THREE.Box3();
	const p = new THREE.Vector3();
	for (let k = 0; k < f.p.length; k += 5) box.expandByPoint(p.fromArray(f.p, k));
	const plant = kind === "tree" || kind === "bush";
	const size = box.getSize(p);
	// Plates on the ground: decals (all points "On surface"), pavements. They go under houses.
	const map = info?.map ?? "";
	const wall = WALL.test(map) || POST.test(name);
	const rock = !wall && (kind === "rock" || map === "rock" || ROCK.test(name));
	const plate = f.p[f.p.length - 1] > 0 || (size.y < 0.5 && size.y * 4 < Math.min(size.x, size.z));
	return {
		// The trunk goes up from the original origin (the ground).
		points: kind === "tree" ? Float32Array.from([0.1, 0.3, 0.5, 0.7, 0.9].flatMap((h) => [-offset[0], h * TRUNK - offset[1], offset[2]])) : plate ? new Float32Array() : samples(f),
		box,
		// The data of the model is in the Arma frame (z forward).
		solids: plant ? [] : (info?.solids ?? []).map((s) => Float32Array.from(s.flatMap(([x, y, z, d]) => [x, y, -z, d]))),
		floor: plant || rock || wall || !info ? null : onGround(info) ? "ground" : Float32Array.from(info.roadway.flatMap((t, k) => t.flatMap((c, j) => [c[0], info.roadwayH[k][j], -c[1]]))),
		kind: plant ? "plant" : rock ? "rock" : wall ? "wall" : null,
		loose: plant || rock || !!info?.pos.length,
	};
}

const inPart = (s: Float32Array, x: number, y: number, z: number) => {
	for (let k = 0; k < s.length; k += 4) if (s[k] * x + s[k + 1] * y + s[k + 2] * z > s[k + 3]) return false;
	return true;
};
const inSolid = (m: ClipModel, x: number, y: number, z: number) => {
	for (const s of m.solids) if (inPart(s, x, y, z)) return true;
	return false;
};
// True when the line straight up from the point goes into the part.
const above = (s: Float32Array, x: number, y: number, z: number) => {
	let [lo, hi] = [0, Infinity];
	for (let k = 0; k < s.length; k += 4) {
		const r = s[k + 3] - s[k] * x - s[k + 1] * y - s[k + 2] * z;
		const n = s[k + 1];
		if (Math.abs(n) < 1e-6) {
			if (r < 0) return false;
		} else if (n > 0) hi = Math.min(hi, r / n);
		else lo = Math.max(lo, r / n);
		if (lo > hi) return false;
	}
	return true;
};
// True when the point is in a room: a floor under it (or up to 0.2 m above it), and a solid part above it.
const inRoom = (m: ClipModel, x: number, y: number, z: number) => {
	const f = m.floor;
	if (!f) return false;
	let floor = f === "ground";
	for (let k = 0; !floor && k < f.length; k += 9) {
		const [ax, ay, az, bx, by, bz, cx, cy, cz] = (f as Float32Array).subarray(k, k + 9);
		const d = (bx - ax) * (cz - az) - (cx - ax) * (bz - az);
		const u = ((x - ax) * (cz - az) - (cx - ax) * (z - az)) / d;
		const v = ((bx - ax) * (z - az) - (x - ax) * (bz - az)) / d;
		// A triangle that stands upright gives no number, and the test is false.
		floor = u >= 0 && v >= 0 && u + v <= 1 && ay + u * (by - ay) + v * (cy - ay) <= y + 0.2;
	}
	return floor && m.solids.some((s) => above(s, x, y, z));
};

// The objects with more than `tolerance` (0 to 1) of their points inside another object: for each, the object with the largest part.
// matrix writes the matrix of an object into m. When two objects are in each other, only the one with the larger part counts.
export function clipped(ids: ArrayLike<number>, model: (id: number) => ClipModel | undefined, matrix: (id: number, m: THREE.Matrix4) => void, tolerance: number, skip: (a: number, b: number) => boolean = () => false): Clip[] {
	const n = ids.length;
	const models = Array.from(ids, model);
	// The box of each object on the map: min x, y, z, max x, y, z.
	const boxes = new Float32Array(n * 6);
	const grid = new Map<number, number[]>();
	const cells = (k: number, f: (key: number) => void) => {
		for (let x = Math.floor(boxes[k * 6] / CELL); x <= Math.floor(boxes[k * 6 + 3] / CELL); x++) for (let z = Math.floor(boxes[k * 6 + 2] / CELL); z <= Math.floor(boxes[k * 6 + 5] / CELL); z++) f(x * 1e6 + z);
	};
	const [ma, mb, box] = [new THREE.Matrix4(), new THREE.Matrix4(), new THREE.Box3()];
	for (let k = 0; k < n; k++) {
		const m = models[k];
		if (!m || m.box.isEmpty()) continue;
		matrix(ids[k], ma);
		box.copy(m.box).applyMatrix4(ma);
		box.min.toArray(boxes, k * 6);
		box.max.toArray(boxes, k * 6 + 3);
		if (m.solids.length) cells(k, (c) => void (grid.get(c)?.push(k) ?? grid.set(c, [k])));
	}
	const best = new Map<number, Clip>();
	const seen = new Int32Array(n).fill(-1);
	for (let k = 0; k < n; k++) {
		const a = models[k];
		if (!a?.points.length || a.box.isEmpty()) continue;
		const count = a.points.length / 3;
		// The points on the map, only for an object with another box at its own.
		let pts: Float32Array | undefined;
		cells(k, (c) => {
			for (const j of grid.get(c) ?? []) {
				if (seen[j] === k || j === k) continue;
				seen[j] = k;
				const b = models[j]!;
				if (a.kind && a.kind !== "plant" && a.kind === b.kind) continue;
				if (boxes[k * 6] > boxes[j * 6 + 3] || boxes[k * 6 + 3] < boxes[j * 6] || boxes[k * 6 + 1] > boxes[j * 6 + 4] || boxes[k * 6 + 4] < boxes[j * 6 + 1] || boxes[k * 6 + 2] > boxes[j * 6 + 5] || boxes[k * 6 + 5] < boxes[j * 6 + 2]) continue;
				if (skip(ids[k], ids[j])) continue;
				if (!pts) {
					matrix(ids[k], ma);
					pts = a.points.slice();
					const e = ma.elements;
					for (let q = 0; q < pts.length; q += 3) {
						const [x, y, z] = [pts[q], pts[q + 1], pts[q + 2]];
						for (let r = 0; r < 3; r++) pts[q + r] = e[r] * x + e[4 + r] * y + e[8 + r] * z + e[12 + r];
					}
				}
				let e: number[] | undefined;
				let inside = 0;
				for (let q = 0; q < pts.length; q += 3) {
					const [X, Y, Z] = [pts[q], pts[q + 1], pts[q + 2]];
					if (X < boxes[j * 6] || X > boxes[j * 6 + 3] || Y < boxes[j * 6 + 1] || Y > boxes[j * 6 + 4] || Z < boxes[j * 6 + 2] || Z > boxes[j * 6 + 5]) continue;
					if (!e) {
						matrix(ids[j], mb);
						e = mb.invert().elements;
					}
					const x = e[0] * X + e[4] * Y + e[8] * Z + e[12];
					const y = e[1] * X + e[5] * Y + e[9] * Z + e[13];
					const z = e[2] * X + e[6] * Y + e[10] * Z + e[14];
					if (inSolid(b, x, y, z) || (a.loose && inRoom(b, x, y, z))) inside++;
				}
				const part = inside / count;
				if (part > Math.max(tolerance, best.get(ids[k])?.part ?? 0)) best.set(ids[k], { id: ids[k], other: ids[j], part });
			}
		});
	}
	return [...best.values()].filter((c) => {
		const o = best.get(c.other);
		return !(o && o.other === c.id && (o.part > c.part || (o.part === c.part && o.id < c.id)));
	});
}
