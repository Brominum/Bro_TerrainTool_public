// Clutter on the ground detail layers, as in the game: one try in each clutter grid cell near the camera. The layer of the cell (from
// the mask) gives the clutter items of its surface (CfgSurfaces, CfgSurfaceCharacters), and a random value picks one item by its
// probability (the rest of the probability is an empty cell). Position, yaw and scale are random, the same each time for a cell.
// As in the game, the clutter shows on all slopes and is skewed to the terrain: each vertex moves up or down with the slope of the ground
// at the clutter position, so the bottom of the model is on the ground and the blades stay vertical.
// The clutter moves in the wind (see withWind), from the bottom of each model up.
// As in the game, the clutter grows from 0 at the end of the clutter range (no hard cut). The vertex shader scales each instance.
import * as THREE from "three";
import type { Model, ModelLibrary } from "./models";
import { withFog, withWind } from "./env";

// Clutter material: the texture of the model material, lit with an up normal (as the terrain). The normals of grass blades point to the
// sides, and the back faces of DoubleSide blades got the reversed normal, so most of the clutter was dark. The second faceDirection
// multiply cancels the reversal of Three.js, so both faces use the up normal.
const clutterMaterials = new WeakMap<THREE.Material, THREE.Material>();
// Clutter range in meters (Clutter.update sets it). The clutter grows from 0 at the end to full size at FADE times the range.
const fadeUniforms = { uClutterEnd: { value: 50 } };
const FADE = 0.7;
function clutterMaterial(src: THREE.Material, base: number): THREE.Material {
	const map = (src as THREE.MeshLambertMaterial).map;
	if (!map) return src;
	let m = clutterMaterials.get(src);
	if (!m) {
		m = withFog(new THREE.MeshLambertMaterial({ map, alphaTest: Math.max(0.5, src.alphaTest), side: THREE.DoubleSide }));
		m.onBeforeCompile = ((prev) => (sh: THREE.WebGLProgramParametersWithUniforms, r: THREE.WebGLRenderer) => {
			sh.vertexShader = sh.vertexShader.replace("#include <beginnormal_vertex>", "vec3 objectNormal = vec3(0.0, 1.0, 0.0);");
			sh.fragmentShader = sh.fragmentShader.replace("#include <normal_fragment_begin>", "#include <normal_fragment_begin>\n#ifdef DOUBLE_SIDED\nnormal *= faceDirection;\n#endif");
			// Scale the instance from the bottom of the model (base), by the distance from the camera to the root.
			Object.assign(sh.uniforms, fadeUniforms, { uClutterBase: { value: base } });
			sh.vertexShader = sh.vertexShader.replace("#include <common>", "#include <common>\nuniform float uClutterEnd, uClutterBase;").replace(
				"#include <begin_vertex>",
				`#include <begin_vertex>
#ifdef USE_INSTANCING
{
	vec3 root = (modelMatrix * instanceMatrix * vec4(0.0, uClutterBase, 0.0, 1.0)).xyz;
	float f = 1.0 - smoothstep(uClutterEnd * ${FADE.toFixed(2)}, uClutterEnd, distance(root, cameraPosition));
	transformed = vec3(transformed.x * f, uClutterBase + (transformed.y - uClutterBase) * f, transformed.z * f);
}
#endif`,
			);
			prev(sh, r);
		})(m.onBeforeCompile.bind(m));
		m.customProgramCacheKey = () => "clutter";
		m = withWind(m, base, 0.6);
		clutterMaterials.set(src, m);
	}
	return m;
}

export interface ClutterItem {
	model: string;
	probability: number;
	scaleMin: number;
	scaleMax: number;
}

export interface MaskIds {
	w: number;
	h: number;
	data: Uint8Array;
	size: number;
	layers: Uint8Array;
}

export interface ClutterHost {
	heightAt(x: number, y: number): number | null;
	// Palette index of each mask texel (255: none), w x h, row 0 is the north row, over the full terrain (size meters), and the ground
	// detail layer of each index.
	ids(): MaskIds | null;
	// True where the game has no clutter (road bands and roadway LODs, see cutter.ts).
	cut(x: number, y: number): boolean;
}

// Hash of a cell and a channel, 0 to 1. The same cell gives the same clutter after each update.
function rand(cx: number, cy: number, k: number): number {
	let h = Math.imul(cx, 0x27d4eb2d) ^ Math.imul(cy, 0x165667b1) ^ Math.imul(k + 1, 0x9e3779b1);
	h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
	h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
	return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

interface Kind {
	model?: Model;
	mesh?: THREE.InstancedMesh;
	// The radius of a sphere around the instance origin that holds the model for any yaw (scale 1).
	radius?: number;
}

// The clutter cells in a block (BLOCK x BLOCK cells). The cache keeps the instances of each block, so that a camera move makes only the
// blocks that come into the circle.
const BLOCK = 16;

interface Block {
	// Instance matrices (16 numbers each) of each model.
	models: Map<string, Float32Array>;
	// A box (Three.js space) around the spheres of all instances, for the view test. Empty when the block has no instances.
	box: THREE.Box3;
	// The block area in map meters (x east, y north): x0, y0, x1, y1.
	area: [number, number, number, number];
}

// True when the box is fully inside the frustum.
function boxInside(f: THREE.Frustum, b: THREE.Box3): boolean {
	const v = new THREE.Vector3();
	for (const pl of f.planes) {
		// The corner of the box that is farthest on the back side of the plane.
		v.set(pl.normal.x > 0 ? b.min.x : b.max.x, pl.normal.y > 0 ? b.min.y : b.max.y, pl.normal.z > 0 ? b.min.z : b.max.z);
		if (pl.distanceToPoint(v) < 0) return false;
	}
	return true;
}

export class Clutter {
	readonly group = new THREE.Group();
	private layers: ClutterItem[][] = [];
	private grid = 1.1;
	// The part of the cells that get a clutter try, 0 to 1 (Settings tab: clutter density). Less clutter for a faster view; the game is
	// not changed. A change needs dirty().
	density = 1;
	private kinds = new Map<string, Kind>();
	// Camera cell of the last update; NaN makes the next update run.
	private at = [NaN, NaN];
	private pos = [0, 0];
	private dist = 50;
	// The blocks that were made, by key (see blockKey), and the blocks in the circle of the last update.
	private blocks = new Map<number, Block>();
	private active: Block[] = [];
	// View and projection of the last cull. A change of either one culls again.
	private lastView = new THREE.Matrix4();
	private lastProj = new THREE.Matrix4();
	count = 0;

	constructor(private host: ClutterHost) {
		this.group.name = "clutter";
	}

	// Clutter items of each layer and the grid (meters between cells, clutterGrid of the world). Null removes the clutter.
	// `onMissing` gets the clutter models that did not load (name and error), after all models are read.
	set(c: { layers: ClutterItem[][]; grid?: number | null } | null, lib?: ModelLibrary, onMissing?: (models: string[]) => void) {
		for (const k of this.kinds.values()) {
			if (!k.mesh) continue;
			this.group.remove(k.mesh);
			k.mesh.dispose();
		}
		this.kinds.clear();
		this.layers = c?.layers ?? [];
		this.grid = c?.grid && c.grid > 0.1 ? c.grid : 1.1;
		if (lib) {
			const missing: string[] = [];
			const loads = [...new Set(this.layers.flat().map((i) => i.model))].map((name) => {
				const kind: Kind = {};
				this.kinds.set(name, kind);
				return lib.model(name).then((m) => {
					if (m.error) missing.push(`${name} (${m.error})`);
					if (this.kinds.get(name) !== kind || m.error || m.empty) return;
					kind.model = m;
					const g = m.geometry;
					if (!g.boundingSphere) g.computeBoundingSphere();
					kind.radius = g.boundingSphere!.center.length() + g.boundingSphere!.radius;
					this.dirty();
				});
			});
			Promise.all(loads).then(() => missing.length && onMissing?.(missing));
		}
		this.dirty();
	}

	// Run the next update again (new mask, new heights, new models). The cached blocks are made again.
	dirty() {
		this.at = [NaN, NaN];
		this.blocks.clear();
	}

	// Find the blocks in the circle of dist meters around the camera (x east, y north). This runs only after the camera moves 2 cells;
	// only the new blocks are made. Then only the instances in the view frustum go to the meshes. That runs again when the view
	// changes: most of the circle is outside a 60 degree view, and drawing all of it cost about half the frame rate at 50 m.
	update(x: number, y: number, dist: number, visible: boolean, frustum: THREE.Frustum, view: THREE.Camera) {
		this.group.visible = visible && this.kinds.size > 0;
		if (!this.group.visible) return;
		fadeUniforms.uClutterEnd.value = dist;
		const [cx, cy] = [Math.floor(x / this.grid), Math.floor(y / this.grid)];
		if (dist === this.dist && Math.abs(cx - this.at[0]) < 2 && Math.abs(cy - this.at[1]) < 2) {
			if (view.matrixWorld.equals(this.lastView) && view.projectionMatrix.equals(this.lastProj)) return;
		} else this.fill(x, y, cx, cy, dist);
		this.lastView.copy(view.matrixWorld);
		this.lastProj.copy(view.projectionMatrix);
		this.cull(frustum);
	}

	private fill(x: number, y: number, cx: number, cy: number, dist: number) {
		this.at = [cx, cy];
		this.pos = [x, y];
		this.dist = dist;
		const ids = this.host.ids();
		const size = BLOCK * this.grid;
		const n = Math.ceil(dist / size);
		const [bx, by] = [Math.floor(x / size), Math.floor(y / size)];
		const keep = new Set<number>();
		this.active = [];
		for (let j = by - n; ids && j <= by + n; j++) {
			for (let i = bx - n; i <= bx + n; i++) {
				// The nearest point of the block to the camera must be in the circle.
				const dx = Math.max(i * size - x, 0, x - (i + 1) * size);
				const dy = Math.max(j * size - y, 0, y - (j + 1) * size);
				if (dx * dx + dy * dy > dist * dist) continue;
				const key = (i + 32768) * 65536 + (j + 32768);
				keep.add(key);
				let b = this.blocks.get(key);
				if (!b) this.blocks.set(key, (b = this.block(i, j, ids)));
				if (b.models.size) this.active.push(b);
			}
		}
		// Blocks out of the circle use no memory.
		for (const k of this.blocks.keys()) if (!keep.has(k)) this.blocks.delete(k);
	}

	// Make the instances of the cells of block (i, j).
	private block(bi: number, bj: number, ids: MaskIds): Block {
		const temp = new Map<string, number[]>();
		const box = new THREE.Box3();
		const m = new THREE.Matrix4();
		const q = new THREE.Quaternion();
		const up = new THREE.Vector3(0, 1, 0);
		const s = new THREE.Vector3();
		const p = new THREE.Vector3();
		const c = new THREE.Vector3();
		for (let j = bj * BLOCK; j < (bj + 1) * BLOCK; j++) {
			for (let i = bi * BLOCK; i < (bi + 1) * BLOCK; i++) {
				const px = (i + rand(i, j, 1)) * this.grid;
				const py = (j + rand(i, j, 2)) * this.grid;
				if (px < 0 || py < 0 || px >= ids.size || py >= ids.size) continue;
				if (this.density < 1 && rand(i, j, 5) >= this.density) continue;
				const layer = ids.layers[ids.data[Math.floor((1 - py / ids.size) * ids.h) * ids.w + Math.floor((px / ids.size) * ids.w)]];
				const items = this.layers[layer];
				if (!items?.length || this.host.cut(px, py)) continue;
				let r = rand(i, j, 0);
				const item = items.find((it) => (r -= it.probability) < 0);
				const kind = item && this.kinds.get(item.model);
				const model = kind?.model;
				if (!item || !kind || !model) continue;
				const h = this.host.heightAt(px, py);
				if (h == null) continue;
				const k = item.scaleMin + (item.scaleMax - item.scaleMin) * rand(i, j, 3);
				// The original origin of the model stands on the ground (see Model.offset).
				p.set(px, h + model.offset[1] * k, -py);
				q.setFromAxisAngle(up, rand(i, j, 4) * Math.PI * 2);
				m.compose(p, q, s.setScalar(k));
				// Skew to the terrain: the height changes by the slope (east, and Three.js z = south) times the horizontal offset.
				const gx = (this.host.heightAt(px + 0.5, py) ?? h) - (this.host.heightAt(px - 0.5, py) ?? h);
				const gz = -((this.host.heightAt(px, py + 0.5) ?? h) - (this.host.heightAt(px, py - 0.5) ?? h));
				const e = m.elements;
				for (let n = 0; n < 3; n++) e[n * 4 + 1] += gx * e[n * 4] + gz * e[n * 4 + 2];
				let a = temp.get(item.model);
				if (!a) temp.set(item.model, (a = []));
				for (const v of e) a.push(v);
				const rad = (kind.radius ?? 1) * Math.hypot(e[0], e[1], e[2]);
				box.expandByPoint(c.set(e[12] - rad, e[13] - rad, e[14] - rad)).expandByPoint(c.set(e[12] + rad, e[13] + rad, e[14] + rad));
			}
		}
		const size = BLOCK * this.grid;
		const models = new Map<string, Float32Array>();
		for (const [name, a] of temp) models.set(name, new Float32Array(a));
		return { models, box, area: [bi * size, bj * size, (bi + 1) * size, (bj + 1) * size] };
	}

	private cull(frustum: THREE.Frustum) {
		const sphere = new THREE.Sphere();
		const [x, y] = this.pos;
		const d2 = this.dist * this.dist;
		// For each block: 0 outside the view, 1 all instances in the view and in the circle, 2 test each instance.
		const test = this.active.map((b) => {
			if (!frustum.intersectsBox(b.box)) return 0;
			const fx = Math.max(Math.abs(b.area[0] - x), Math.abs(b.area[2] - x));
			const fy = Math.max(Math.abs(b.area[1] - y), Math.abs(b.area[3] - y));
			return fx * fx + fy * fy <= d2 && boxInside(frustum, b.box) ? 1 : 2;
		});
		this.count = 0;
		for (const [name, kind] of this.kinds) {
			let total = 0;
			for (const b of this.active) total += (b.models.get(name)?.length ?? 0) / 16;
			if (!kind.model || (!total && !kind.mesh)) continue;
			// The capacity is for the whole circle, so a turn of the camera does not make a new mesh.
			if (!kind.mesh || kind.mesh.instanceMatrix.count < total) {
				// dispose frees only the instance buffers; the geometry and the materials belong to the model library.
				if (kind.mesh) {
					this.group.remove(kind.mesh);
					kind.mesh.dispose();
				}
				const g = kind.model.geometry;
				if (!g.boundingBox) g.computeBoundingBox();
				const base = g.boundingBox!.min.y;
				kind.mesh = new THREE.InstancedMesh(g, kind.model.materials.map((x) => clutterMaterial(x, base)), Math.max(64, total * 2));
				kind.mesh.frustumCulled = false;
				// No shadows: the thin clutter got dark shadow acne from the sun shadow map.
				kind.mesh.receiveShadow = false;
				this.group.add(kind.mesh);
			}
			const r = kind.radius ?? 1;
			const dst = kind.mesh.instanceMatrix.array as Float32Array;
			let count = 0;
			this.active.forEach((b, k) => {
				const a = b.models.get(name);
				if (!a || !test[k]) return;
				if (test[k] === 1) {
					dst.set(a, count * 16);
					count += a.length / 16;
					return;
				}
				for (let o = 0; o < a.length; o += 16) {
					if ((a[o + 12] - x) ** 2 + (a[o + 14] + y) ** 2 > d2) continue;
					sphere.center.set(a[o + 12], a[o + 13], a[o + 14]);
					sphere.radius = r * Math.hypot(a[o], a[o + 1], a[o + 2]);
					if (!frustum.intersectsSphere(sphere)) continue;
					dst.set(a.subarray(o, o + 16), count * 16);
					count++;
				}
			});
			kind.mesh.count = count;
			kind.mesh.instanceMatrix.clearUpdateRanges();
			kind.mesh.instanceMatrix.addUpdateRange(0, count * 16);
			kind.mesh.instanceMatrix.needsUpdate = true;
			this.count += count;
		}
	}
}
