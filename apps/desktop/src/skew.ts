// The skew of a model to the terrain (named property `placement` of the Geometry LOD). The WRP has no skew: the game makes it when it loads the map.
// Each vertex moves up or down, so vertical lines stay vertical. The height of the original origin (before the binarizer moved it to the
// center) above the terrain stays: a razor wire on a wall stays on the wall. See docs/design.md 18.33.
import * as THREE from "three";

export interface Skew {
	// The original origin of the model. All points are in Three.js model space.
	origin: THREE.Vector3;
	// placement = slopelandcontact or landcontact: 1 to 3 LandContact points. Empty for placement = slope: the slope of the terrain triangle under the origin.
	at: THREE.Vector3[];
	// The weight of each point for a vertex (x, z) is w.x + w.y * x + w.z * z: 1 at the point, 0 at the other points.
	w: THREE.Vector3[];
}

// The weights of 1 to 3 points: a shift, a line, or a plane.
export function weights(p: THREE.Vector3[]): THREE.Vector3[] {
	if (p.length === 1) return [new THREE.Vector3(1, 0, 0)];
	const [a, b, c] = p;
	const [x, z] = [b.x - a.x, b.z - a.z];
	if (!c) {
		const l = x * x + z * z;
		const w = new THREE.Vector3(-(a.x * x + a.z * z), x, z).divideScalar(l);
		return [new THREE.Vector3(1 - w.x, -w.y, -w.z), w];
	}
	const [u, v] = [c.x - a.x, c.z - a.z];
	const k = x * v - z * u;
	const wb = new THREE.Vector3(a.z * u - a.x * v, v, -u).divideScalar(k);
	const wc = new THREE.Vector3(a.x * z - a.z * x, -z, x).divideScalar(k);
	return [new THREE.Vector3(1 - wb.x - wc.x, -wb.y - wc.y, -wb.z - wc.z), wb, wc];
}

// The points that make the skew: the 2 that are furthest apart (seen from above), and the one that is furthest from their line.
function contactPoints(c: ArrayLike<number>): THREE.Vector3[] {
	const p: THREE.Vector3[] = [];
	for (let i = 0; i + 2 < c.length; i += 3) p.push(new THREE.Vector3(c[i], c[i + 1], -c[i + 2]));
	const dist = (a: THREE.Vector3, b: THREE.Vector3) => Math.hypot(a.x - b.x, a.z - b.z);
	let [a, b] = [p[0], p[0]];
	for (const q of p) for (const r of p) if (dist(q, r) > dist(a, b)) [a, b] = [q, r];
	const l = dist(a, b);
	// Points at one place, or in one line, give no direction for the plane.
	if (l < 0.01) return [a];
	const side = (q: THREE.Vector3) => Math.abs((b.x - a.x) * (q.z - a.z) - (b.z - a.z) * (q.x - a.x)) / l;
	const far = p.reduce((q, r) => (side(r) > side(q) ? r : q));
	return side(far) > 0.01 * l ? [a, b, far] : [a, b];
}

// The skew of a model, or null when the game does not skew it. The values are in Arma model space (see Mesh in data.ts).
export function skewOf(offset: ArrayLike<number>, contact: ArrayLike<number>, slope: boolean): Skew | null {
	if (!slope && !contact.length) return null;
	const at = slope ? [] : contactPoints(contact);
	return { origin: new THREE.Vector3(-offset[0], -offset[1], offset[2]), at, w: at.length ? weights(at) : [] };
}

// Add the skew to an instance matrix (Three.js world space). As the vertex shader (GROUND_VERTEX in models.ts).
// height and slope: the terrain at local meters (x east, y north), null outside it. slope gives the rise per meter to the east and the north.
export function skewMatrix(m: THREE.Matrix4, s: Skew, height: (x: number, y: number) => number | null, slope: (x: number, y: number) => number[] | null): THREE.Matrix4 {
	const e = m.elements;
	const o = s.origin.clone().applyMatrix4(m);
	const g = height(o.x, -o.z);
	if (g === null) return m;
	if (!s.at.length) {
		const [ge, gn] = slope(o.x, -o.z) ?? [0, 0];
		for (const k of [0, 4, 8]) e[k + 1] += ge * e[k] - gn * e[k + 2];
		e[13] += ge * (e[12] - o.x) - gn * (e[14] - o.z);
		return m;
	}
	const p = s.at.map((q) => q.clone().applyMatrix4(m));
	s.w.forEach((w, i) => {
		const d = (height(p[i].x, -p[i].z) ?? g) - g;
		e[13] += w.x * d;
		e[1] += w.y * d;
		e[9] += w.z * d;
	});
	return m;
}
