// Clear around (pure part): the objects near the bounding boxes of other objects (for example trees that clip into cliff rocks).
// Three.js frame (see transform.ts toThree). A box is the model bounding box (model space) with the world matrix of the object.
import * as THREE from "three";
import { OBB } from "three/examples/jsm/math/OBB.js";

export interface Placed {
	box: THREE.Box3;
	m: THREE.Matrix4;
}

// "base": the bottom center of the object box (the foot of a tree trunk) is near the box. "box": a part of the object box is near it.
// "under": the bottom center is under the faces of the model (see tops), not only in its box. Large turned rocks have boxes that are
// much larger than the rock.
export type ClearTest = "base" | "box" | "under";

// The turned world box of an object, larger by dist meters on all sides.
export function grow(p: Placed, dist: number): OBB {
	const s = new THREE.Vector3().setFromMatrixScale(p.m);
	const o = new OBB(p.box.getCenter(new THREE.Vector3()), p.box.getSize(new THREE.Vector3()).multiplyScalar(0.5));
	o.halfSize.add(new THREE.Vector3(dist / s.x, dist / s.y, dist / s.z));
	return o.applyMatrix4(p.m);
}

// The world box (not turned) of an object, larger by dist meters on all sides.
export function worldBox(p: Placed, dist: number): THREE.Box3 {
	return p.box.clone().applyMatrix4(p.m).expandByScalar(dist);
}

// The world position of the bottom center of the object box (the foot of a tree trunk).
export function basePoint(p: Placed): THREE.Vector3 {
	return p.box.getCenter(new THREE.Vector3()).setY(p.box.min.y).applyMatrix4(p.m);
}

// True when the object is near the grown box. The "under" test uses the box as "base" does; then `under` checks the faces.
export function hits(p: Placed, near: OBB, test: ClearTest): boolean {
	if (test === "box") return near.intersectsOBB(grow(p, 0));
	return near.containsPoint(basePoint(p));
}

// The highest point of the faces of an object in each cell of a grid (Three.js frame: x east, z south) over its world box, larger by
// `dist`. -Infinity: no face over the cell.
export interface Tops {
	x0: number;
	z0: number;
	w: number;
	h: number;
	cell: number;
	top: Float32Array;
}

// The tops of the faces of geometry g (model space, the space of p.box) with the world matrix of p. Each face gives its height at
// the centers of the cells in it, and its corners give their height at their cells (for faces smaller than a cell and steep faces).
export function tops(p: Placed, g: THREE.BufferGeometry, dist: number, cell = 0.5): Tops {
	const b = worldBox(p, dist);
	const [x0, z0] = [b.min.x, b.min.z];
	const [w, h] = [Math.ceil((b.max.x - x0) / cell) + 1, Math.ceil((b.max.z - z0) / cell) + 1];
	const top = new Float32Array(w * h).fill(-Infinity);
	const put = (cx: number, cz: number, y: number) => {
		if (cx < 0 || cz < 0 || cx >= w || cz >= h) return;
		const i = cz * w + cx;
		if (y > top[i]) top[i] = y;
	};
	const pos = g.getAttribute("position");
	const idx = g.getIndex();
	const n = idx ? idx.count : pos?.count ?? 0;
	const v = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()];
	for (let i = 0; i + 2 < n; i += 3) {
		for (let k = 0; k < 3; k++) {
			v[k].fromBufferAttribute(pos, idx ? idx.getX(i + k) : i + k).applyMatrix4(p.m);
			put(Math.floor((v[k].x - x0) / cell), Math.floor((v[k].z - z0) / cell), v[k].y);
		}
		const [a, bb, c] = v;
		const d = (bb.x - a.x) * (c.z - a.z) - (c.x - a.x) * (bb.z - a.z);
		if (Math.abs(d) < 1e-9) continue;
		const [cx0, cx1] = [Math.floor((Math.min(a.x, bb.x, c.x) - x0) / cell), Math.floor((Math.max(a.x, bb.x, c.x) - x0) / cell)];
		const [cz0, cz1] = [Math.floor((Math.min(a.z, bb.z, c.z) - z0) / cell), Math.floor((Math.max(a.z, bb.z, c.z) - z0) / cell)];
		for (let cz = cz0; cz <= cz1; cz++) {
			const pz = z0 + (cz + 0.5) * cell;
			for (let cx = cx0; cx <= cx1; cx++) {
				const px = x0 + (cx + 0.5) * cell;
				// The weights of the corners a and b (the parts of the face area), then of c.
				const la = ((bb.x - px) * (c.z - pz) - (c.x - px) * (bb.z - pz)) / d;
				const lb = ((c.x - px) * (a.z - pz) - (a.x - px) * (c.z - pz)) / d;
				const lc = 1 - la - lb;
				if (la >= 0 && lb >= 0 && lc >= 0) put(cx, cz, la * a.y + lb * bb.y + lc * c.y);
			}
		}
	}
	return { x0, z0, w, h, cell, top };
}

// True when a face is higher than the point q (world) within `dist` meters (horizontal) of it: the point is in the model or under it.
export function under(t: Tops, q: THREE.Vector3, dist: number): boolean {
	const n = Math.ceil(dist / t.cell);
	const [qc, qr] = [Math.floor((q.x - t.x0) / t.cell), Math.floor((q.z - t.z0) / t.cell)];
	for (let cz = Math.max(0, qr - n); cz <= Math.min(t.h - 1, qr + n); cz++) {
		for (let cx = Math.max(0, qc - n); cx <= Math.min(t.w - 1, qc + n); cx++) {
			if (Math.hypot((cx - qc) * t.cell, (cz - qr) * t.cell) > dist + t.cell) continue;
			if (t.top[cz * t.w + cx] > q.y + 0.05) return true;
		}
	}
	return false;
}

// The ground rectangle of an object, for the fill (see fill::Settings avoid): center x, y (local meters: x east, y north), unit vector
// of the first side, and the half sizes along it and across it. The 8 corners of the turned and scaled box go down to the ground,
// and the rectangle holds them. The first side follows the model x axis (the east axis for a model turned on its side).
// The values are rounded to 1 cm (to make the data to the core smaller). The half sizes get 1 cm more for the rounding.
export function groundRect(p: Placed): number[] {
	const e = p.m.elements;
	// Three.js frame: z is south.
	let [ux, uy] = [e[0], -e[2]];
	const l = Math.hypot(ux, uy);
	[ux, uy] = l > 1e-6 ? [ux / l, uy / l] : [1, 0];
	const v = new THREE.Vector3();
	let [a0, a1, b0, b1] = [Infinity, -Infinity, Infinity, -Infinity];
	for (let k = 0; k < 8; k++) {
		v.set(k & 1 ? p.box.max.x : p.box.min.x, k & 2 ? p.box.max.y : p.box.min.y, k & 4 ? p.box.max.z : p.box.min.z).applyMatrix4(p.m);
		const [x, y] = [v.x, -v.z];
		const [a, b] = [x * ux + y * uy, y * ux - x * uy];
		[a0, a1, b0, b1] = [Math.min(a0, a), Math.max(a1, a), Math.min(b0, b), Math.max(b1, b)];
	}
	const [ca, cb] = [(a0 + a1) / 2, (b0 + b1) / 2];
	const r = (x: number, k = 100) => Math.round(x * k) / k;
	return [r(ca * ux - cb * uy), r(ca * uy + cb * ux), r(ux, 1e5), r(uy, 1e5), r((a1 - a0) / 2 + 0.01), r((b1 - b0) / 2 + 0.01)];
}
