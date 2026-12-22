// The ground outside the map in the 3D view (Viewer.offMap): the ring around the map, its shader, and the color samples of the map border.
// See outside.ts for the heights.
import * as THREE from "three";
import { withFog } from "./env";
import { analysisCells, DEFAULT_SHAPE, OutsideField, rayRanges, ringMesh, tintMatrix3, toLinear, type OutsideShape, type Tint, type ViewSample } from "./outside";
import { detailUniforms, greyLayer, MID_COLOR, type TerrainUniforms } from "./terrainmat";
import type { Viewer } from "./viewer";

// The off-map ground (OffMapGround.set). With a satout: the satout color (times the tint matrix) with the ground texture as detail
// near the camera (the variation only, limited by uBlend, as the map with the satellite tint). Layer0 uses the scale of the map
// ground detail. Without a satout: the ground texture times the diffuse value of its RVMAT.
const OFFMAP_COMMON = /* glsl */ `
uniform sampler2D uOffTex;
uniform float uOffHasTex;
uniform float uOffScale;
uniform float uOffDiffuse;
uniform sampler2D uSatout;
uniform float uHasSatout;
uniform float uSatoutTile;
uniform mat3 uTint;
uniform float uDetailOn;
uniform float uDetailScale;
uniform vec2 uBlend;
uniform vec2 uDetailFade;
uniform sampler2D uMid;
uniform float uMidOn;
varying vec2 vWorld;`;
const OFFMAP_COLOR = /* glsl */ `
vec3 base;
if (uHasSatout > 0.5) {
	base = max(uTint * texture(uSatout, vWorld / uSatoutTile).rgb, vec3(0.0));
	float fade = uDetailOn > 0.5 && uOffHasTex > 0.5 ? 1.0 - smoothstep(uDetailFade.x, uDetailFade.y, length(vViewPosition)) : 0.0;
	if (fade > 0.0) {
		vec3 lm = max(textureLod(uOffTex, vec2(0.5), 16.0).rgb, vec3(0.02));
		base *= mix(vec3(1.0), clamp(texture(uOffTex, vWorld * uDetailScale).rgb / lm, vec3(1.0 - uBlend.x), vec3(1.0 + uBlend.y)), fade);
	}
} else {
	base = texture(uOffTex, vWorld * uOffScale).rgb * uOffDiffuse;
}
${MID_COLOR}
diffuseColor.rgb = base;`;

// The look of the off-map ground (OffMapGround.set).
export interface OffMapLook {
	// The ground texture (_co): Layer0 of OutsideTerrain, or a mask layer. Its scale (repeats for each meter, without a satout) and
	// the diffuse value of its RVMAT (without a satout).
	texture: THREE.Texture | null;
	scale: number;
	diffuse: number;
	// The satout texture (sRGB), and the size of one satout tile in meters (0: the map size).
	satout?: THREE.Texture | null;
	tile?: number;
}

export class OffMapGround {
	constructor(private v: Viewer) {}

	// Off-map ground (see outside.ts): a ring around the map, out to 2 map sizes. With synthesis on, hills between the low and high
	// heights of the rays of the map border; else the edge heights continue straight out. With a satout texture, the satout gives the
	// color and the ground texture (Layer0 of OutsideTerrain) gives the detail near the camera, as on the map. Without a satout, the
	// ground texture shows (the selected mask layer). Null: no ring.
	// The heights are on the CPU: a change of the heights near the border makes the ring again (at the end of a brush stroke).
	set(o: OffMapLook | null) {
		this.look = o;
		this.build();
	}
	private look: OffMapLook | null = null;
	private mesh?: THREE.Mesh;
	private shape: OutsideShape = DEFAULT_SHAPE;
	private length = 300;
	private timer = 0;
	// The heights outside the map (null: no ring). The satout match and the ground pick use it.
	field: OutsideField | null = null;
	// The tint of the satout (a uniform: no new ring).
	private tint = { value: new THREE.Matrix3() };

	// The shape of the outside ground, and analysisLength of OutsideTerrain (the ray length, see analysisCells).
	setShape(shape: OutsideShape, analysisLength: number) {
		if (JSON.stringify(shape) === JSON.stringify(this.shape) && analysisLength === this.length) return;
		this.shape = { ...shape };
		this.length = analysisLength;
		this.build();
	}

	setTint(t: Tint) {
		this.tint.value.copy(tintMatrix3(t));
	}

	// True when heights changed that the ring uses.
	private dirty = false;

	// After a change of the heights in the cells r: the ring uses the heights of the rays (analysisCells from the border) and the edge heights.
	heightsChanged(r: number[]) {
		const t = this.v.terrain!;
		const a = analysisCells(this.length) + 1;
		if (this.mesh && (r[0] < a || r[1] < a || r[2] > t.ncols - a || r[3] > t.nrows - a)) this.dirty = true;
	}

	// Make the ring again after the changes of the heights (at the end of a brush stroke).
	heightsDone() {
		if (this.dirty) this.later();
	}

	// Make the ring again a short time after the last call (height edits near the border).
	private later() {
		window.clearTimeout(this.timer);
		this.timer = window.setTimeout(() => this.build(), 300);
	}

	build() {
		window.clearTimeout(this.timer);
		this.dirty = false;
		if (this.mesh) {
			this.v.scene.remove(this.mesh);
			this.mesh.geometry.dispose();
			(this.mesh.material as THREE.Material).dispose();
			this.mesh = undefined;
		}
		const t = this.v.terrain;
		const o = this.look;
		this.field = null;
		if (!t || !o) return;
		const f = new OutsideField(t, rayRanges(t, analysisCells(this.length)), this.shape);
		this.field = f;
		const size = Math.max(f.w, f.h);
		// About 16 m between the points of the border ring (at most 1024 on each side).
		const m = ringMesh(f, 2 * size, Math.min(1024, Math.max(64, Math.round(size / 16))), Math.max(2 * t.cell, 8));
		const pos = m.position;
		for (let i = 2; i < pos.length; i += 3) pos[i] = -pos[i];
		const g = new THREE.BufferGeometry();
		g.setAttribute("position", new THREE.BufferAttribute(pos, 3));
		g.setIndex(new THREE.BufferAttribute(m.index, 1));
		g.computeVertexNormals();
		const tex = o.texture;
		if (tex) tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
		if (o.satout) o.satout.wrapS = o.satout.wrapT = THREE.RepeatWrapping;
		const u: TerrainUniforms = {
			uOffTex: { value: tex ?? greyLayer },
			uOffHasTex: { value: tex ? 1 : 0 },
			uOffScale: { value: o.scale },
			uOffDiffuse: { value: o.diffuse },
			uSatout: { value: o.satout ?? greyLayer },
			uHasSatout: { value: o.satout ? 1 : 0 },
			uSatoutTile: { value: o.tile || size },
			uTint: this.tint,
		};
		const mat = new THREE.MeshLambertMaterial({ side: THREE.DoubleSide });
		mat.onBeforeCompile = (sh) => {
			Object.assign(sh.uniforms, u, detailUniforms);
			sh.vertexShader = sh.vertexShader
				.replace("#include <common>", "#include <common>\nvarying vec2 vWorld;")
				.replace("#include <begin_vertex>", "#include <begin_vertex>\nvWorld = vec2(position.x, -position.z);");
			sh.fragmentShader = sh.fragmentShader
				.replace("#include <common>", `#include <common>\n${OFFMAP_COMMON}`)
				.replace("#include <map_fragment>", OFFMAP_COLOR);
		};
		mat.customProgramCacheKey = () => "offmap";
		this.mesh = new THREE.Mesh(g, withFog(mat));
		this.mesh.frustumCulled = false;
		this.mesh.receiveShadow = true;
		this.v.scene.add(this.mesh);
		this.v.redraw();
	}

	// Samples of the view for the satout match (matchGain in outside.ts), read after the next frame: a grid of screen points, each with
	// its ground point (on the map or outside), its distance, and the mean color of the pixels around it. Only ground points nearer than
	// `band` meters to the map border count. Points on the sea count not.
	sampleBorder(band: number): Promise<ViewSample[]> {
		return new Promise((resolve) => {
			this.sampleWait?.([]);
			this.sampleWait = (s) => resolve(s);
			this.sampleBand = band;
		});
	}
	private sampleWait?: (s: ViewSample[]) => void;
	private sampleBand = 3000;

	// After each frame of the view.
	frame() {
		const done = this.sampleWait;
		this.sampleWait = undefined;
		done?.(this.readSamples(this.sampleBand));
	}

	private readSamples(band: number): ViewSample[] {
		const f = this.field;
		if (!f) return [];
		const gl = this.v.renderer.getContext();
		const [W, H] = [gl.drawingBufferWidth, gl.drawingBufferHeight];
		const px = new Uint8Array(W * H * 4);
		this.v.renderer.setRenderTarget(null);
		gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, px);
		const lin = Float32Array.from({ length: 256 }, (_, i) => toLinear(i / 255));
		const ray = new THREE.Raycaster();
		const ndc = new THREE.Vector2();
		const out: ViewSample[] = [];
		const [nx, ny] = [64, 36];
		const sea = this.v.env.sea;
		for (let gy = 0; gy < ny; gy++) {
			for (let gx = 0; gx < nx; gx++) {
				ndc.set(((gx + 0.5) / nx) * 2 - 1, ((gy + 0.5) / ny) * 2 - 1);
				ray.setFromCamera(ndc, this.v.view);
				const hit = this.groundHit(ray.ray, f);
				if (!hit || (sea && hit.h < 0.2)) continue;
				const inside = f.offset(hit.x, hit.y) <= 0;
				const d = inside ? Math.min(hit.x, f.w - hit.x, hit.y, f.h - hit.y) : f.offset(hit.x, hit.y);
				if (d > band) continue;
				// 5 x 5 pixels around the point. The rows of readPixels start at the bottom, as the NDC y.
				const [cx, cy] = [Math.floor(((gx + 0.5) / nx) * W), Math.floor(((gy + 0.5) / ny) * H)];
				const rgb: [number, number, number] = [0, 0, 0];
				let n = 0;
				for (let y = Math.max(0, cy - 2); y <= Math.min(H - 1, cy + 2); y++) {
					for (let x = Math.max(0, cx - 2); x <= Math.min(W - 1, cx + 2); x++) {
						const i = (y * W + x) * 4;
						for (let k = 0; k < 3; k++) rgb[k] += lin[px[i + k]];
						n++;
					}
				}
				if (n) out.push({ rgb: [rgb[0] / n, rgb[1] / n, rgb[2] / n], dist: hit.s, inside });
			}
		}
		return out;
	}

	// The first ground point on a ray: the map heights, and the outside heights off the map. Steps grow with the distance (2 %).
	private groundHit(r: THREE.Ray, f: OutsideField): { x: number; y: number; h: number; s: number } | null {
		const [o, d] = [r.origin, r.direction];
		const at = (s: number) => {
			const x = o.x + d.x * s;
			const y = -(o.z + d.z * s);
			const h = this.v.heightAt(x, y) ?? f.heightAt(x, y);
			return { x, y, h, above: o.y + d.y * s - h };
		};
		const max = this.v.view.far;
		let prev = 0;
		for (let s = 1; s < max; s += Math.max(4, s * 0.02)) {
			if (at(s).above > 0) {
				prev = s;
				continue;
			}
			let [lo, hi] = [prev, s];
			for (let i = 0; i < 12; i++) {
				const mid = (lo + hi) / 2;
				if (at(mid).above > 0) lo = mid;
				else hi = mid;
			}
			const p = at(hi);
			return { x: p.x, y: p.y, h: p.h, s: hi };
		}
		return null;
	}
}
