// The preview of an object fill in the 3D view: the color of each species, and the crown circles (one flat circle on the ground
// for each object, as large as its crown). The view draws the models of the preview near the camera (see Viewer.setFillPreview).
import * as THREE from "three";
import type { FillResult } from "./data";
import { SURFACE_ORDER, withSurfaceBias } from "./env";
import { speciesList } from "./fillrules";

// The first colors are easy to tell apart, also for most color-blind users. More species get hues that are far from each other.
const COLORS = ["#2a9d78", "#e69024", "#5ab4e6", "#b05cc0", "#f0dc50", "#d6503c", "#3c64dc", "#f08cb4", "#96643c", "#c8f0b4"];

// A color by its place in the list, as CSS text.
export function colorAt(i: number): string {
	return COLORS[i] ?? `hsl(${Math.round((i * 137.508) % 360)}, 70%, ${i % 2 ? 60 : 45}%)`;
}

// The color of each recipe model. The versions of a species have the same color, so that the circles show the patches.
export function recipeColors(names: string[]): string[] {
	const list = speciesList(names);
	const order = [...new Set(list)];
	return list.map((s) => colorAt(order.indexOf(s)));
}

// The number of objects of each recipe model.
export function modelCounts(r: FillResult, models: number): number[] {
	const n = new Array<number>(models).fill(0);
	for (let i = 0; i < r.count; i++) n[r.entries[i * 7 + 6]]++;
	return n;
}

// shortcut: at most this many circles. A larger fill shows each second (third, and so on) circle.
const MAX_CIRCLES = 2_000_000;

let disc: THREE.CanvasTexture | undefined;

// A white disc with a dark edge. The color of each circle multiplies it.
function discTexture(): THREE.CanvasTexture {
	if (disc) return disc;
	const c = document.createElement("canvas");
	c.width = c.height = 128;
	const g = c.getContext("2d")!;
	g.arc(64, 64, 59, 0, Math.PI * 2);
	g.fillStyle = "#fff";
	g.fill();
	g.lineWidth = 6;
	g.strokeStyle = "#333";
	g.stroke();
	disc = new THREE.CanvasTexture(c);
	disc.colorSpace = THREE.SRGBColorSpace;
	return disc;
}

// The matrix of one circle (Three.js frame): flat on the terrain at (x, y) with the slope (rise for each meter to the east and the north).
export function circleMatrix(out: Float32Array, o: number, x: number, y: number, h: number, slope: number[], r: number) {
	out.set([r, slope[0] * r, 0, 0, 0, 1, 0, 0, 0, -slope[1] * r, r, 0, x, h, -y, 1], o);
}

// The outline of the live area on the terrain. r: west, south, east, north.
export function areaOutline(r: number[], height: (x: number, y: number) => number | null): THREE.LineLoop {
	const [n, pts] = [40, [] as number[]];
	const corners = [[r[0], r[1]], [r[2], r[1]], [r[2], r[3]], [r[0], r[3]]];
	corners.forEach((a, k) => {
		const b = corners[(k + 1) % 4];
		for (let i = 0; i < n; i++) {
			const [x, y] = [a[0] + ((b[0] - a[0]) * i) / n, a[1] + ((b[1] - a[1]) * i) / n];
			pts.push(x, (height(x, y) ?? 0) + 0.5, -y);
		}
	});
	const line = new THREE.LineLoop(new THREE.BufferGeometry().setAttribute("position", new THREE.Float32BufferAttribute(pts, 3)), new THREE.LineBasicMaterial({ color: 0xffe040, transparent: true, opacity: 0.8 }));
	line.frustumCulled = false;
	return line;
}

// The rectangle of the live preview around a point: a square of `size` meters, inside the map. Its place goes in steps of a quarter of its
// size, so that a small camera move does not make a new preview.
export function liveArea(at: number[], size: number, map: number[]): number[] {
	const step = size / 4;
	const from = at.map((v, i) => Math.min(Math.max(0, map[i] - size), Math.max(0, Math.round((v - size / 2) / step) * step)));
	return [from[0], from[1], Math.min(map[0], from[0] + size), Math.min(map[1], from[1] + size)];
}

// One circle for each object of the fill. crowns: the crown radius of each recipe model at scale 1. colors: see recipeColors.
export function crownCircles(r: FillResult, crowns: number[], css: string[], height: (x: number, y: number) => number | null, slope: (x: number, y: number) => number[] | null): THREE.InstancedMesh {
	const step = Math.max(1, Math.ceil(r.count / MAX_CIRCLES));
	const n = Math.ceil(r.count / step);
	const mat = withSurfaceBias(new THREE.MeshBasicMaterial({ map: discTexture(), transparent: true, opacity: 0.7, depthWrite: false, toneMapped: false, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -4 }), 0.3);
	const mesh = new THREE.InstancedMesh(new THREE.PlaneGeometry(2, 2).rotateX(-Math.PI / 2), mat, n);
	const colors = css.map((c) => new THREE.Color(c));
	const rgb = new Float32Array(n * 3);
	for (let k = 0; k < n; k++) {
		const o = k * step * 7;
		const [x, y, e] = [r.values[o], r.values[o + 1], r.entries[o + 6]];
		circleMatrix(mesh.instanceMatrix.array as Float32Array, k * 16, x, y, height(x, y) ?? 0, slope(x, y) ?? [0, 0], crowns[e] * r.values[o + 5]);
		colors[e].toArray(rgb, k * 3);
	}
	mesh.instanceColor = new THREE.InstancedBufferAttribute(rgb, 3);
	mesh.frustumCulled = false;
	// After the roads and the decals.
	mesh.renderOrder = SURFACE_ORDER.decal + 100;
	return mesh;
}
