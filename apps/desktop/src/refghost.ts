// Preview of the reference heightmap of the Blend brush in the 3D view: a see-through surface (colored by height) and its outline, at the
// place of the reference. The view shows it only while the Blend brush is active.
import * as THREE from "three";
import type { RefPlace, ReferenceInfo } from "./data";

export class RefGhost {
	readonly group = new THREE.Group();
	// Size in meters at scale 1.
	w = 0;
	h = 0;

	constructor(scene: THREE.Scene) {
		this.group.visible = false;
		scene.add(this.group);
	}

	build(info: ReferenceInfo) {
		for (const c of [...this.group.children] as (THREE.Mesh | THREE.LineLoop)[]) {
			this.group.remove(c);
			c.geometry.dispose();
			(c.material as THREE.Material).dispose();
		}
		const { pw, ph, preview } = info;
		[this.w, this.h] = [(info.ncols - 1) * info.cell, (info.nrows - 1) * info.cell];
		let [lo, hi] = [Infinity, -Infinity];
		for (const v of preview) [lo, hi] = [Math.min(lo, v), Math.max(hi, v)];
		const pos = new Float32Array(pw * ph * 3);
		const col = new Float32Array(pw * ph * 3);
		const [low, high] = [new THREE.Color(0x103060), new THREE.Color(0x80e8ff)];
		const c = new THREE.Color();
		for (let j = 0; j < ph; j++) {
			for (let i = 0; i < pw; i++) {
				const k = j * pw + i;
				// Row 0 is the north row. The three.js z axis points south.
				pos.set([(i / (pw - 1) - 0.5) * this.w, preview[k], (j / (ph - 1) - 0.5) * this.h], k * 3);
				c.lerpColors(low, high, hi > lo ? (preview[k] - lo) / (hi - lo) : 0.5);
				col.set([c.r, c.g, c.b], k * 3);
			}
		}
		const idx = new Uint32Array((pw - 1) * (ph - 1) * 6);
		let n = 0;
		for (let j = 0; j < ph - 1; j++) {
			for (let i = 0; i < pw - 1; i++) {
				const a = j * pw + i;
				idx.set([a, a + pw, a + 1, a + 1, a + pw, a + pw + 1], n);
				n += 6;
			}
		}
		const g = new THREE.BufferGeometry();
		g.setAttribute("position", new THREE.BufferAttribute(pos, 3));
		g.setAttribute("color", new THREE.BufferAttribute(col, 3));
		g.setIndex(new THREE.BufferAttribute(idx, 1));
		// A small depth offset: where the reference is on the terrain, it stays visible.
		const surface = new THREE.Mesh(g, new THREE.MeshBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.45, depthWrite: false, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 }));
		surface.renderOrder = 9;
		// The outline: the edge cells clockwise from the northwest corner. It is visible through the terrain.
		const ring: number[] = [];
		const add = (i: number, j: number) => ring.push(pos[(j * pw + i) * 3], pos[(j * pw + i) * 3 + 1], pos[(j * pw + i) * 3 + 2]);
		for (let i = 0; i < pw - 1; i++) add(i, 0);
		for (let j = 0; j < ph - 1; j++) add(pw - 1, j);
		for (let i = pw - 1; i > 0; i--) add(i, ph - 1);
		for (let j = ph - 1; j > 0; j--) add(0, j);
		const lg = new THREE.BufferGeometry();
		lg.setAttribute("position", new THREE.BufferAttribute(new Float32Array(ring), 3));
		const outline = new THREE.LineLoop(lg, new THREE.LineBasicMaterial({ color: 0x40c0ff, depthTest: false }));
		outline.renderOrder = 10;
		for (const o of [surface, outline]) o.frustumCulled = false;
		this.group.add(surface, outline);
	}

	update(p: RefPlace) {
		this.group.position.set(p.x, p.offset, -p.y);
		this.group.rotation.y = (p.turn * Math.PI) / 180;
		this.group.scale.set(p.scale, 1, p.scale);
	}
}
