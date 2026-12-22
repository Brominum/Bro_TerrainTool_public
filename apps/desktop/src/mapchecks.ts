// Map check: problems in the objects of the shown layers (the objects that the export writes). Each problem has the object (or
// the first object of a model) and a place, so that the UI can go there and select it.
import * as THREE from "three";
import { exportIds } from "./GameExport";
import { modelKinds, type Catalog } from "./modeltree";
import vanilla from "./vanilla.json";
import { pointsOutside, roadId } from "./shapes";
import type { ObjectStore } from "./store";
import { angles, matrixOf, toText } from "./transform";

export interface Issue {
	// The objects of the problem (one object, or all objects of a model that did not load).
	ids: number[];
	x: number;
	y: number;
	text: string;
}

export interface CheckGroup {
	key: string;
	title: string;
	help: string;
	items: Issue[];
	// The group has a fix for all its objects: delete them (each item lists only the objects to delete), or turn them upright. "inside":
	// move the road points outside the map inside (the items are roads, with no objects).
	fix?: "delete" | "upright" | "inside";
}

export interface CheckInput {
	// Map size in meters (east, north).
	width: number;
	height: number;
	ground: (x: number, y: number) => number;
	// Model offset of each model number (see the binarizer offset in p3d.rs).
	offset: (model: number) => ArrayLike<number>;
	// Names of the models that did not load.
	failed: Set<string>;
	// The models that the view shows from a file at a different path: the model name and the path of that file.
	otherPath?: Map<string, string>;
	// An object with a TB relative height (z) above or below this is floating or sunk.
	tolerance: number;
	// True when the model number has LandContact points (placement = slopelandcontact, for example fences).
	contact: (model: number) => boolean;
	// The face points of each model number (see facePoints), or undefined for a model without faces (it is not in the Buried group).
	points?: (model: number) => FacePoints | undefined;
	// Buried: an object with this part (0 to 1) of its face area or less above the ground. 0: no part shows.
	buriedTolerance?: number;
}

// Points on the faces of a model (model space, Three.js frame: x, up, z). Each face is cut into m × m equal small triangles (sides of
// at most `step` meters, so that a large face over a dip of the terrain counts), and the center of each small triangle is a point with
// 1 / m² of the face area. The corners of the face are points with no area: with tolerance 0, a corner above the ground shows.
// 5 values for each point: x, y, z, its part of the face area (m² at scale 1), and 1 when it is on "On surface" vertices (aLand: the game puts them onto the terrain, for example the
// land decals), else 0. The points on the surface come first, then the others from the highest to the lowest.
export interface FacePoints {
	p: Float32Array;
	// The face area (m² at scale 1).
	area: number;
}

export function facePoints(g: THREE.BufferGeometry, step = 0.5): FacePoints {
	const pos = g.getAttribute("position");
	const land = g.getAttribute("aLand");
	const idx = g.getIndex();
	const n = idx ? idx.count : pos?.count ?? 0;
	const pts: number[][] = [];
	let area = 0;
	const v = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()];
	const [e1, e2] = [new THREE.Vector3(), new THREE.Vector3()];
	const l = [0, 0, 0];
	for (let i = 0; i + 2 < n; i += 3) {
		for (let k = 0; k < 3; k++) {
			const j = idx ? idx.getX(i + k) : i + k;
			v[k].fromBufferAttribute(pos, j);
			l[k] = land ? land.getX(j) : 0;
		}
		const [a, b, c] = v;
		const s = e1.subVectors(b, a).cross(e2.subVectors(c, a)).length() / 2;
		area += s;
		const m = Math.max(1, Math.ceil(Math.max(a.distanceTo(b), b.distanceTo(c), c.distanceTo(a)) / step));
		// A point at the weights u (of b) and t (of c), with the area w.
		const add = (u: number, t: number, w: number) => {
			const f = [1 - u - t, u, t];
			const on = f[0] * l[0] + f[1] * l[1] + f[2] * l[2] > 0.5 ? 1 : 0;
			pts.push([...[0, 1, 2].map((k) => a.getComponent(k) * f[0] + b.getComponent(k) * f[1] + c.getComponent(k) * f[2]), w, on]);
		};
		add(0, 0, 0);
		add(1, 0, 0);
		add(0, 1, 0);
		// The small triangles with the point up (p + q <= m - 1) and with the point down (p + q <= m - 2).
		const w = s / (m * m);
		for (let p = 0; p < m; p++) {
			for (let q = 0; p + q < m; q++) {
				add((3 * p + 1) / (3 * m), (3 * q + 1) / (3 * m), w);
				if (p + q < m - 1) add((3 * p + 2) / (3 * m), (3 * q + 2) / (3 * m), w);
			}
		}
	}
	pts.sort((x, y) => y[4] - x[4] || y[1] - x[1]);
	return { p: new Float32Array(pts.flat()), area };
}

// True when the part of the faces of the object above the ground is `tolerance` (0 to 1) of the face area or less (0: no part shows).
// t: the transforms of the store (see matrixOf). Points on "On surface" vertices always show (the game puts them onto the terrain).
// flat: a model with LandContact points (the game shears it to the terrain): the points use the ground height at the object position.
export function buried(fp: FacePoints, t: ArrayLike<number>, i: number, ground: (x: number, y: number) => number, tolerance = 0, flat = false): boolean {
	if (!(fp.area > 0)) return false;
	const m = matrixOf(t, i);
	const g0 = flat ? ground(t[i + 9], t[i + 11]) : 0;
	const limit = Math.max(0, tolerance) * fp.area;
	const p = new THREE.Vector3();
	let shown = 0;
	for (let k = 0; k < fp.p.length; k += 5) {
		let up = fp.p[k + 4] > 0;
		if (!up) {
			p.set(fp.p[k], fp.p[k + 1], fp.p[k + 2]).applyMatrix4(m);
			// Three.js z is south.
			up = p.y > (flat ? g0 : ground(p.x, -p.z));
		}
		if (up && (limit === 0 || (shown += fp.p[k + 3]) > limit)) return false;
	}
	return true;
}


const f1 = (v: number) => v.toFixed(1);
// A LandContact object with a pitch or roll above this (degrees) is tilted.
const TILT = 0.01;

// Models that are correct above or below the ground. Wires hang between poles; bridges span over the ground and their ends go into it.
// Rocks are often put deep into the ground (see the cliff tool). By name, and rocks also by the vanilla index (map property, editor
// subcategory); not stone walls. Not wires: wired fences, razor wire, barbed wire, trip wires.
const WIRE = /wire/i;
const NOT_WIRE = /wired|fence|razor|barb|trip|metalwire/i;
const BRIDGE = /bridge/i;
const ROCK = /rock|boulder|cliff|^stones?_/i;
let vanillaRocks: Set<string> | null = null;
export function modelRole(path: string): "wire" | "bridge" | "rock" | null {
	const key = path.split(/[\\/]/).pop()!.replace(/\.p3d$/i, "").toLowerCase();
	if (WIRE.test(key) && !NOT_WIRE.test(key)) return "wire";
	if (BRIDGE.test(key)) return "bridge";
	vanillaRocks ??= new Set([...modelKinds([], [], [vanilla as Catalog])].filter(([, k]) => k === "rock").map(([m]) => m));
	return ROCK.test(key) || vanillaRocks.has(key) ? "rock" : null;
}

// The distance from the edge (meters) for the road points that Move inside moves.
export const ROAD_PAD = 2;

export function checkMap(st: ObjectStore, c: CheckInput): CheckGroup[] {
	const { ids, outside } = exportIds(st, c.width, c.height);
	const at = (id: number) => ({ x: st.t[id * 12 + 9], y: st.t[id * 12 + 11] });
	const name = (id: number) => st.models[st.model[id]].split(/[\\/]/).pop()!;
	const out = new Set(outside);
	const dups: Issue[] = [];
	const stacked: Issue[] = [];
	const floating: Issue[] = [];
	const sunk: Issue[] = [];
	const sea: Issue[] = [];
	const tilted: Issue[] = [];
	const under: Issue[] = [];
	const failed = new Map<string, number[]>();
	const other = new Map<string, number[]>();
	const seen = new Map<string, number>();
	const roles = st.models.map(modelRole);
	const exact = new Map<string, number>();
	for (const id of ids) {
		const p = at(id);
		const m = st.models[st.model[id]];
		const add = (to: Map<string, number[]>) => void (to.get(m)?.push(id) ?? to.set(m, [id]));
		if (c.failed.has(m)) add(failed);
		else if (c.otherPath?.has(m)) add(other);
		// A copy: the same model with the same position (1 cm), turn, and scale (0.001) as another one. Else stacked: the same model
		// within 10 cm of another one.
		const t = st.t.subarray(id * 12, id * 12 + 12);
		const twin = `${st.model[id]}|${Array.from(t, (v, k) => Math.round(v * (k >= 9 ? 100 : 1000))).join("|")}`;
		const key = `${st.model[id]}|${Math.round(p.x * 10)}|${Math.round(p.y * 10)}`;
		const copyOf = exact.get(twin);
		const first = seen.get(key);
		if (copyOf !== undefined) dups.push({ ids: [id], ...p, text: `${name(id)}: copy of the object at ${f1(p.x)}, ${f1(p.y)}` });
		else if (first !== undefined) stacked.push({ ids: [id], ...p, text: `${name(id)} on another ${name(first)}` });
		if (copyOf === undefined) exact.set(twin, id);
		if (first === undefined) seen.set(key, id);
		if (c.contact(st.model[id])) {
			const a = angles(t);
			if (Math.abs(a.pitch) > TILT || Math.abs(a.roll) > TILT) tilted.push({ ids: [id], ...p, text: `${name(id)}: pitch ${f1(a.pitch)}°, roll ${f1(a.roll)}°` });
		}
		const pts = c.points?.(st.model[id]);
		if (pts && buried(pts, st.t, id * 12, c.ground, c.buriedTolerance ?? 0, c.contact(st.model[id]))) under.push({ ids: [id], ...p, text: `${name(id)}: ${c.buriedTolerance ? `${f1((c.buriedTolerance ?? 0) * 100)} % or less shows` : "all of it is under the ground"}` });
		if (out.has(id)) continue;
		const z = toText(st.t, id * 12, c.offset(st.model[id]), 0, 0, true, c.ground).z;
		const role = roles[st.model[id]];
		if (z > c.tolerance && role !== "wire" && role !== "bridge") floating.push({ ids: [id], ...p, text: `${name(id)}: ${f1(z)} m above the ground` });
		else if (z < -c.tolerance && role !== "bridge" && role !== "rock") sunk.push({ ids: [id], ...p, text: `${name(id)}: ${f1(-z)} m below the ground` });
		const g = c.ground(p.x, p.y);
		if (g < 0) sea.push({ ids: [id], ...p, text: `${name(id)}: ground ${f1(g)} m` });
	}
	const roads: Issue[] = st.shapes.flatMap((s) => {
		const out = s.deleted || s.kind !== "line" || roadId(s) === undefined ? [] : pointsOutside(s, c.width, c.height);
		const [x, y] = s.points[out[0]] ?? [];
		return out.length ? [{ ids: [], x, y, text: `${s.name || `Road ${s.id}`}: ${out.length} point(s) outside the map` }] : [];
	});
	return [
		{ key: "roadsOutside", title: "Roads outside the map", help: `Road lines (lines with an ID) with points outside the map. Move inside moves each of these points to ${ROAD_PAD} m inside the edge (one undo step). Roads in hidden or locked shape layers stay.`, items: roads, fix: "inside" },
		{ key: "outside", title: "Outside the map", help: "Binarize stops on an object outside the map. Delete or move these objects, or let the export leave them out.", items: outside.map((id) => ({ ids: [id], ...at(id), text: `${name(id)} at ${f1(at(id).x)}, ${f1(at(id).y)}` })) },
		{ key: "missing", title: "Models that did not load", help: "The model is not in the asset folders, or it does not read. The game needs it at the same path.", items: [...failed].map(([m, list]) => ({ ids: list, ...at(list[0]), text: `${m.split(/[\\/]/).pop()} (${list.length} objects)` })) },
		{ key: "otherPath", title: "Models at a different path", help: "No file is at the path of the model. The view shows a file with the same name from another folder of the asset folders, but the game does not find the model. Replace the model, or put the file at its path.", items: [...other].map(([m, list]) => ({ ids: list, ...at(list[0]), text: `${m} (${list.length} objects): the view shows ${c.otherPath!.get(m)}` })) },
		{ key: "duplicates", title: "Duplicates", help: "Copies: the same model at the same position, with the same turn and scale as another object (for example an import done two times). The first object stays out of the list. Delete duplicates deletes the copies and keeps one of each.", items: dups, fix: "delete" },
		{ key: "stacked", title: "Stacked objects", help: "The same model within 10 cm of another one, but not a duplicate (a different turn or scale, or a small move). The first one stays out of the list.", items: stacked },
		{ key: "floating", title: "Floating", help: "Higher above the ground than the tolerance (TB relative z). Wires and bridges are not in this list. Objects on roofs and bridges are correct here.", items: floating },
		{ key: "sunk", title: "Sunk", help: "Lower than the ground by more than the tolerance (TB relative z). Bridges and rocks are not in this list.", items: sunk },
		{ key: "buried", title: "Buried", help: "No part of the object shows, or only the buried tolerance: its faces are under the terrain (the real faces, not the bounding box). All the models are in this test, also rocks and bridges. Faces that the game puts onto the terrain (land decals, 'On surface' vertices) always show. Models with LandContact points use the ground at their position, because the game moves them with the terrain. Select all, then Delete.", items: under },
		{ key: "tilted", title: "Tilted LandContact objects", help: "Models with LandContact points (placement = slopelandcontact, for example fences) must stay upright: the game shears them to the terrain. A pitch or roll tilts them a second time. Make upright sets the pitch and roll to 0, and keeps the yaw, the scale, and the height above the ground.", items: tilted, fix: "upright" },
		{ key: "sea", title: "In the sea", help: "The ground under the object is below 0 m. Piers and boats are correct here.", items: sea },
	];
}
