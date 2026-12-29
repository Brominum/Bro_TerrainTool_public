// 3D terrain viewer. Data stays in Arma units: x east, y north, z up. Only this file converts to Three.js:
// Arma x = Three x, Arma z (height) = Three y, Arma y (north) = Three -z.
import * as THREE from "three";
import type { Dds, Picture, Terrain } from "./data";
import { castsShadow, type Model, type ModelLibrary } from "./models";
import type { ObjectStore } from "./store";
import { DEFAULT_ENV, DEFAULT_LATITUDE, farShadowUniforms, fogUniforms, groundUniforms, SURFACE_ORDER, windUniforms, withFog, type Environment } from "./env";
import { dayOfYear, DEFAULT_LIGHT, exposure, HAZE, lightAt, shadowStrength, SKY_FROM, SKY_LIGHT, SKY_TO, skyColors, sunVector, type WorldLight } from "./lighting";
import { Post } from "./post";
import { codeName, held, is } from "./keys";
import { onSettings, setting } from "./settings";
import { skewMatrix, type Skew } from "./skew";
import { toThree } from "./transform";
import { Clutter, type ClutterItem } from "./clutter";
import { Reflector } from "three/examples/jsm/objects/Reflector.js";
import { SEA_COLOR, waterMaterial, waterUniforms } from "./water";
import type { CutGrid } from "./cutter";
import { ObjectGrid, type Bucket } from "./cells";
import { SatWindow } from "./satwindow";
import { OffMapGround } from "./offmap";
import { detailArrays, detailUniforms, emptyLayers, greyLayer, overlayUniforms, paletteTexture, terrainDepth, terrainMaterial, type TerrainMaterial, type TerrainUniforms } from "./terrainmat";

// Cells on each side of one terrain chunk at full detail.
const CHUNK = 256;
const box = oneGroupBox();

// A 2 m box with one material group. BoxGeometry has one group for each side, and the objects use one material.
export function oneGroupBox(): THREE.BoxGeometry {
	const b = new THREE.BoxGeometry(2, 2, 2);
	b.clearGroups();
	b.addGroup(0, b.index!.count, 0);
	return b;
}
// The most detailed visual LOD shows to NEAR x r meters (r: the bounding radius of the model), between the limits. After that the
// least detailed LOD shows, up to the draw distance (setDrawDistance), the same for all models.
const NEAR = 15;
const NEAR_LIMITS = [40, 250];
// Objects are sorted into square grid cells of this size (meters). An update checks only the cells near the camera.
const CELL = 250;
// First size of the instance buffers. A buffer doubles when more instances are visible.
const START_CAPACITY = 256;
// A click selects an object that is at most this deep (m) under the terrain. The pick uses other heights than the drawn terrain (bilinear, not triangles).
const PICK_SINK = 0.2;

interface ObjectGroup {
	model: number;
	high: THREE.InstancedMesh;
	low: THREE.InstancedMesh;
	// Object ID of each instance in the last update.
	highIds: number[];
	lowIds: number[];
	// Model offset and skew (see Model).
	offset: number[];
	skew?: Skew | null;
	radius: number;
	near: number;
	// Grid cell key (ObjectGrid.key) and the object IDs in that cell: the cells of this model in Viewer.grid.
	cells: Map<number, Bucket>;
}

// The time (ms) at which the next frame is due with a limit of `limit` frames each second, when a frame starts now. Null: it is too early
// for a frame now. The monitor gives the possible times, so a late frame does not move the times of the next frames. Without this rule,
// 60 FPS gives only 48 FPS on a monitor with 144 Hz. A frame up to 2 ms early is in time (the times of the monitor vary a little).
export const nextFrame = (now: number, due: number, limit: number): number | null => (now < due - 2 ? null : Math.max(Math.min(due, now) + 1000 / limit, now));

function instanced(geometry: THREE.BufferGeometry, materials: THREE.Material[], capacity: number, name: string): THREE.InstancedMesh {
	const mesh = new THREE.InstancedMesh(geometry, materials, capacity);
	// The viewer selects the visible instances itself.
	mesh.frustumCulled = false;
	mesh.castShadow = castsShadow(materials);
	mesh.receiveShadow = !materials.some((m) => m.userData.helper);
	mesh.count = 0;
	mesh.name = name;
	// Decals: a smaller decal draws later (see decalRank in models.ts). Flat decals do not write depth, so the draw order decides.
	// They draw after the roads and before all other blended faces (see SURFACE_ORDER in env.ts).
	const rank = Math.max(0, ...materials.map((m) => m.userData.decal ?? 0));
	mesh.renderOrder = materials.some((m) => m.userData.surface) ? SURFACE_ORDER.decal + rank : rank;
	return mesh;
}

// One byte for each texel (the mask indices).
function redTexture(w: number, h: number, data: Uint8Array): THREE.DataTexture {
	const t = new THREE.DataTexture(data, w, h, THREE.RedFormat);
	// The rows are not padded to 4 bytes.
	t.unpackAlignment = 1;
	t.needsUpdate = true;
	return t;
}

function hue(name: string): number {
	let h = 0;
	for (const ch of name) h = (h * 31 + ch.charCodeAt(0)) | 0;
	return ((h >>> 0) % 360) / 360;
}

export interface Cursor {
	// Local meters from the south-west corner, and the height.
	x: number;
	y: number;
	h: number;
}

// One grid geometry for each detail level. Step s uses every s-th cell. The border ring has skirt copies.
function chunkGeometry(cells: number): THREE.BufferGeometry {
	const k = cells + 1;
	const pos: number[] = [];
	const idx: number[] = [];
	for (let j = 0; j < k; j++) for (let i = 0; i < k; i++) pos.push(i, 0, j);
	for (let j = 0; j < cells; j++) {
		for (let i = 0; i < cells; i++) {
			const a = j * k + i;
			// Counterclockwise from above (the shader flips z), so the front faces point up. The diagonal goes from (i + 1, j) to (i, j + 1).
			idx.push(a, a + 1, a + k, a + 1, a + k + 1, a + k);
		}
	}
	const ring: number[] = [];
	for (let i = 0; i < cells; i++) ring.push(i);
	for (let j = 0; j < cells; j++) ring.push(j * k + cells);
	for (let i = cells; i > 0; i--) ring.push(cells * k + i);
	for (let j = cells; j > 0; j--) ring.push(j * k);
	const base = pos.length / 3;
	for (const r of ring) pos.push(pos[r * 3], 1, pos[r * 3 + 2]);
	for (let n = 0; n < ring.length; n++) {
		const a = ring[n];
		const b = ring[(n + 1) % ring.length];
		const sa = base + n;
		const sb = base + ((n + 1) % ring.length);
		idx.push(a, sa, b, b, sa, sb);
	}
	const g = new THREE.BufferGeometry();
	g.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
	// The shader makes the normals from the heights. Without a normal attribute, Three.js uses flat shading (one normal for each triangle).
	g.setAttribute("normal", new THREE.Float32BufferAttribute(new Float32Array(pos.length), 3));
	g.setIndex(idx);
	return g;
}

// The sky dome: the horizon color up to SKY_FROM degrees, then a linear blend to the zenith color at SKY_TO degrees (see skyColors in
// lighting.ts), and the sun disc. The colors are scene values (the table x the exposure); the tone curve comes after, as for all
// materials.
function makeSky(): THREE.Mesh<THREE.SphereGeometry, THREE.ShaderMaterial> {
	const m = new THREE.ShaderMaterial({
		uniforms: { uHorizon: { value: new THREE.Color() }, uZenith: { value: new THREE.Color() }, uSunDir: { value: new THREE.Vector3(0, 1, 0) }, uSunDisc: { value: 0 } },
		vertexShader: `varying vec3 vDir;
void main() {
	vec4 w = modelMatrix * vec4(position, 1.0);
	vDir = w.xyz - cameraPosition;
	gl_Position = projectionMatrix * viewMatrix * w;
	gl_Position.z = gl_Position.w;
}`,
		fragmentShader: `uniform vec3 uHorizon;
uniform vec3 uZenith;
uniform vec3 uSunDir;
uniform float uSunDisc;
varying vec3 vDir;
void main() {
	vec3 d = normalize(vDir);
	float e = degrees(asin(clamp(d.y, -1.0, 1.0)));
	vec3 c = mix(uHorizon, uZenith, clamp((e - ${SKY_FROM.toFixed(1)}) / ${(SKY_TO - SKY_FROM).toFixed(1)}, 0.0, 1.0));
	// The sun disc (0.5 degrees): bright enough to be white after the tone curve.
	c += vec3(uSunDisc * 50.0 * smoothstep(0.99996, 0.99998, dot(d, uSunDir)));
	gl_FragColor = vec4(c, 1.0);
	#include <tonemapping_fragment>
	#include <colorspace_fragment>
}`,
		side: THREE.BackSide,
		depthWrite: false,
	});
	const sky = new THREE.Mesh(new THREE.SphereGeometry(1, 32, 16), m);
	sky.frustumCulled = false;
	sky.renderOrder = -1;
	return sky;
}

// Terrain shadows over the whole map: for each texel, a march to the sun over the heights (larger steps further away, to about
// 40 km). The value falls from 1 to 0 across 0.03 radians above the terrain line, for a soft edge. 1 is lit.
const FAR_SHADOW_FRAGMENT = `
uniform sampler2D uGHeight;
uniform vec2 uGSize;
uniform float uGCell;
uniform vec3 uSun;
varying vec2 vUv;
float hAt(vec2 p) {
	ivec2 k = ivec2(clamp(p / uGCell, vec2(0.0), uGSize - 1.0));
	return texelFetch(uGHeight, ivec2(k.x, int(uGSize.y) - 1 - k.y), 0).r;
}
void main() {
	vec2 size = (uGSize - 1.0) * uGCell;
	vec2 p = vUv * size;
	vec2 d = normalize(vec2(uSun.x, -uSun.z) + vec2(1e-6));
	float tanE = uSun.y / max(length(uSun.xz), 1e-4);
	float h0 = hAt(p) + 0.5;
	float lit = 1.0;
	float t = uGCell;
	for (int i = 0; i < 96; i++) {
		vec2 q = p + d * t;
		if (q.x < 0.0 || q.y < 0.0 || q.x > size.x || q.y > size.y) break;
		lit = min(lit, clamp(1.0 - (hAt(q) - h0 - t * tanE) / (t * 0.03), 0.0, 1.0));
		t = t * 1.07 + uGCell * 0.5;
	}
	gl_FragColor = vec4(vec3(lit), 1.0);
}`;

interface Chunk {
	mesh: THREE.Mesh<THREE.BufferGeometry, TerrainMaterial>;
	box: THREE.Box3;
	// The chunk shows in the water reflection (its mirror image at 0 m is in the view).
	refl?: boolean;
}

export class Viewer {
	readonly renderer: THREE.WebGLRenderer;
	readonly scene = new THREE.Scene();
	// The sun (or the moon at night) with the shadow map.
	private sun = new THREE.DirectionalLight();
	// The lighting table of the map world and the latitude of the map config (see setWorldLight).
	private light: WorldLight = DEFAULT_LIGHT;
	private latitude = DEFAULT_LATITUDE;
	// The latitude of the map config, null when it has none.
	mapLatitude: number | null = null;
	// The world class of the lighting table.
	get lightSource(): string {
		return this.activeLight.source;
	}
	// The table that the view uses: CAWorld when the viewport setting asks for it (a fallback for a bad map lighting config).
	private get activeLight(): WorldLight {
		return this.env.defaultLight ? DEFAULT_LIGHT : this.light;
	}
	env: Environment = DEFAULT_ENV;
	private post!: Post;
	readonly camera = new THREE.PerspectiveCamera(60, 1, 1, 50000);
	// Top-down orthographic view (Viewport tab). It looks down on the point below the perspective camera, with the same heading.
	// Its half height in meters is the zoom. W A S D and the right mouse pan, the wheel zooms.
	ortho = false;
	readonly orthoCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 1, 100000);
	private orthoHalf = 500;
	private topHeight = 1000;
	// The camera that draws: the perspective or the orthographic camera.
	get view(): THREE.PerspectiveCamera | THREE.OrthographicCamera {
		return this.ortho ? this.orthoCam : this.camera;
	}
	terrain?: Terrain;
	// The full resolution satellite window around the camera, and the ground outside the map.
	readonly satWindow: SatWindow;
	readonly offMap = new OffMapGround(this);
	onCursor?: (c: Cursor | null) => void;
	// Ground point below the mouse in the last frame.
	lastCursor: Cursor | null = null;
	onStats?: (fps: number, triangles: number, objectsDrawn: number) => void;
	private chunks: Chunk[] = [];
	private lods: THREE.BufferGeometry[] = [];
	private heightTex?: THREE.DataTexture;
	private satTex?: THREE.DataTexture;
	// The ground detail layer of each palette index of the mask (255: none).
	private maskLayers = new Uint8Array(256).fill(255);
	// The preview of an object fill: its objects (not in the store of the map) with their own cells and meshes, and the crown circles.
	private fillPreview?: { store: ObjectStore; grid: ObjectGrid; groups: Map<number, ObjectGroup>; circles: THREE.InstancedMesh; outline?: THREE.LineLoop; models: boolean };
	private objects = new THREE.Group();
	private clutter = new Clutter({
		heightAt: (x, y) => this.meshHeightAt(x, y),
		ids: () => {
			const t = this.terrain;
			const img = (detailUniforms.uIds.value as THREE.DataTexture).image;
			return t && img.data ? { w: img.width, h: img.height, data: img.data as Uint8Array, size: t.ncols * t.cell, layers: this.maskLayers } : null;
		},
		cut: (x, y) => this.clutterCut?.has(x, y, this.meshHeightAt(x, y)) ?? false,
	});
	private clutterCut: CutGrid | null = null;

	// The highest roadway surface at a point (see CutGrid.surfaceAt), or null.
	surfaceAt(x: number, y: number, skip?: Set<number>): number | null {
		return this.clutterCut?.surfaceAt(x, y, skip) ?? null;
	}

	// The areas without clutter (road bands and roadway LODs). The clutter near the camera is made again.
	setClutterCut(g: CutGrid | null) {
		this.clutterCut = g;
		this.clutter.dirty();
		this.redraw();
	}
	// Sea at 0 m (Arma 3 sea level). A square of 5 map sizes around the map, transparent so that the ground below shows (see water.ts).
	// It writes depth: the ambient occlusion then sees the flat water, not the ground below it (that made the water flicker).
	private sea = new THREE.Mesh(new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2), waterMaterial());
	// The reflection of the scene in the sea plane (0 m, facing up), at half the view size. Only its camera math and its target are used.
	private reflector = new Reflector(new THREE.PlaneGeometry(1, 1), { textureWidth: 1, textureHeight: 1, multisample: 0 });
	// From world points to the plane space of the reflector (its texture matrix ends with the reflector matrix).
	private reflectorInverse = new THREE.Matrix4();
	// The sky dome, and the sky light of the lighting table: a light probe with the light from above, from the sides, and from below
	// (ambient, ambientMid, and groundReflection of Arma 3).
	private sky = makeSky();
	private probe = new THREE.LightProbe();
	// The far terrain shadows (see FAR_SHADOW_FRAGMENT): made again after a change of the heights or of the sun (at most 4 times a second).
	private farTarget = new THREE.WebGLRenderTarget(1, 1, { depthBuffer: false });
	private farScene = new THREE.Scene();
	private farCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
	private farMaterial = new THREE.ShaderMaterial({
		uniforms: { ...groundUniforms, uSun: { value: new THREE.Vector3(0, 1, 0) } },
		vertexShader: "varying vec2 vUv;\nvoid main() {\n\tvUv = uv;\n\tgl_Position = vec4(position.xy, 0.0, 1.0);\n}",
		fragmentShader: FAR_SHADOW_FRAGMENT,
	});
	private farDirty = false;
	// True during a height brush stroke. The far shadows, the clutter, and the roads update at the end of the stroke, not during it.
	// Each of them works on a large area (the far shadows on all the map). Many times during a stroke, they made the stroke stutter.
	private heightsHeld = false;
	private farTime = 0;

	// Sea color (r, g, b from 0 to 1, as in the config), null for the default.
	setWaterColor(rgb: number[] | null) {
		const c = this.sea.material.color;
		if (rgb) c.setRGB(rgb[0], rgb[1], rgb[2], THREE.SRGBColorSpace);
		else c.set(SEA_COLOR);
	}
	private store?: ObjectStore;
	private lib?: ModelLibrary;
	private groups = new Map<number, ObjectGroup>();
	// Grid cell of each object ID, -1 when the object is in no cell.
	// The grid cell of each object (see cells.ts).
	private grid = new ObjectGrid(CELL);
	// Selected objects, with a wire box around each.
	readonly selection = new Set<number>();
	private selectionBoxes?: THREE.InstancedMesh;
	// Models that did not load (red boxes).
	failed: Model[] = [];
	private lastView = new THREE.Matrix4();
	// The selection boxes change only after a change of the objects or the selection (redraw), not after a camera move.
	private boxesDirty = true;
	// Number of objects in the last update, for the status bar.
	objectsDrawn = 0;
	// Called after each frame (the height brush moves its ring).
	onFrame?: () => void;
	// Called after updateHeights (the roads go on the new heights).
	onHeights?: () => void;
	// Multiplier of the far draw distance of the objects (the setting "Draw distance").
	// Draw distance in meters: all objects show up to it, none after it (a hard cut, the user's choice).
	private drawDist = 2500;
	private keys = new Set<string>();
	private yaw = 0;
	private pitch = -0.5;
	private speed = 50;
	private mouse?: THREE.Vector2;
	private last = performance.now();
	// The time of the next frame with a frame rate limit (see nextFrame).
	private due = 0;
	private frames = 0;
	private fpsTime = performance.now();
	private frustum = new THREE.Frustum();

	constructor(private canvas: HTMLCanvasElement) {
		// Antialiasing is a setting of the start (Settings tab): the renderer cannot change it later.
		this.renderer = new THREE.WebGLRenderer({ canvas, antialias: setting("antialias") });
		this.satWindow = new SatWindow(this.renderer, () => this.redraw());
		this.renderer.setPixelRatio(window.devicePixelRatio);
		this.renderer.shadowMap.enabled = true;
		this.renderer.shadowMap.type = THREE.PCFShadowMap;
		this.reflector.rotation.x = -Math.PI / 2;
		this.reflector.updateMatrixWorld();
		this.reflectorInverse.copy(this.reflector.matrixWorld).invert();
		waterUniforms.uRefl.value = this.reflector.getRenderTarget().texture;
		this.scene.background = new THREE.Color();
		this.sun.castShadow = true;
		this.applySettings();
		onSettings(() => this.applySettings());
		this.scene.add(this.sun, this.sun.target, this.probe, this.sky, this.clutter.group);
		this.farScene.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.farMaterial));
		farShadowUniforms.uFarShadow.value = this.farTarget.texture;
		this.post = new Post(this.renderer, this.scene, this.camera);
		this.renderer.info.autoReset = false;
		this.setEnvironment(DEFAULT_ENV);
		this.bindInput();
		new ResizeObserver(() => this.resize()).observe(canvas);
		this.resize();
		this.renderer.setAnimationLoop(() => this.frame());
	}

	// The settings of the Settings tab for the view: the field of view, the contour step, the clutter density, and the shadow map size.
	// A new shadow map size makes a new map.
	private applySettings() {
		this.camera.fov = setting("fov");
		this.camera.updateProjectionMatrix();
		overlayUniforms.uContour.value = this.env.contours ? setting("contourStep") : 0;
		const d = setting("clutterDensity") / 100;
		if (this.clutter.density !== d) {
			this.clutter.density = d;
			this.clutter.dirty();
		}
		const n = setting("shadowSize");
		if (this.sun.shadow.mapSize.x === n) return;
		this.sun.shadow.mapSize.set(n, n);
		this.sun.shadow.map?.dispose();
		this.sun.shadow.map = null;
	}

	// The lighting table and the haze of the map world, and the latitude of the map config (degrees, negative is north). Null: CAWorld
	// and the default latitude.
	setWorldLight(w: WorldLight | null, latitude: number | null) {
		this.light = w ?? DEFAULT_LIGHT;
		this.mapLatitude = latitude;
		this.latitude = latitude ?? DEFAULT_LATITUDE;
		this.setEnvironment(this.env);
	}

	// The sun height of the environment in degrees (for the panel).
	sunHeight(e: Environment = this.env): number {
		const up = sunVector(this.latitude, dayOfYear(e.month, e.day), e.hour)[2];
		return THREE.MathUtils.radToDeg(Math.asin(Math.max(-1, Math.min(1, up))));
	}

	// Date, time of day, shadows, haze, and fog. See env.ts and lighting.ts.
	setEnvironment(e: Environment) {
		this.env = e;
		const [east, north, up] = sunVector(this.latitude, dayOfYear(e.month, e.day), e.hour);
		const sunDir = new THREE.Vector3(east, up, -north).normalize();
		const el = Math.asin(Math.max(-1, Math.min(1, up)));
		const light = this.activeLight;
		const k = lightAt(light, THREE.MathUtils.radToDeg(el));
		// The light comes from the sun to 3 degrees below the horizon (the red light of the table), then from the moon (opposite to the sun).
		const dir = el > THREE.MathUtils.degToRad(-3) ? sunDir.clone().setY(Math.max(0.03, sunDir.y)).normalize() : new THREE.Vector3(-east, Math.max(0.35, -up), north).normalize();
		const x = exposure(k) * 2 ** e.ev;
		// Three.js divides the light by pi for a Lambert material. The view shows ground color x exposure x (sun x cos + sky light).
		const top = Math.max(...k.diffuse, 1e-9);
		this.sun.color.setRGB(k.diffuse[0] / top, k.diffuse[1] / top, k.diffuse[2] / top);
		this.sun.intensity = Math.PI * x * top;
		// As in the game, the shadows fade out when the sun is low.
		const shade = e.shadows ? shadowStrength(THREE.MathUtils.radToDeg(el)) : 0;
		// castShadow stays on: a change of it compiles all the materials again.
		this.sun.castShadow = e.shadows;
		this.sun.shadow.intensity = shade;
		const part = (c: number[], n: number) => c.map((v) => v * n);
		this.setSkyLight(part(k.ambient, SKY_LIGHT.up), part(k.mid, SKY_LIGHT.side), part(k.ground, SKY_LIGHT.down), Math.PI * x);
		const sk = skyColors(k);
		const horizon = new THREE.Color(sk.horizon[0] * x, sk.horizon[1] * x, sk.horizon[2] * x);
		const u = this.sky.material.uniforms;
		u.uHorizon.value.copy(horizon);
		u.uZenith.value.setRGB(sk.zenith[0] * x, sk.zenith[1] * x, sk.zenith[2] * x);
		u.uSunDir.value.copy(sunDir);
		u.uSunDisc.value = el > THREE.MathUtils.degToRad(-1) ? 1 : 0;
		if (!this.farMaterial.uniforms.uSun.value.equals(dir)) {
			this.farMaterial.uniforms.uSun.value.copy(dir);
			this.farDirty = true;
		}
		farShadowUniforms.uFarOn.value = shade;
		this.sunDir.copy(dir);
		this.sea.visible = e.sea;
		detailUniforms.uDetailOn.value = this.detailReady && e.detail ? 1 : 0;
		(detailUniforms.uDetailFade.value as THREE.Vector2).set(Math.max(0, e.detailStart), Math.max(e.detailStart + 1, e.detailEnd));
		detailUniforms.uSatTint.value = e.detailTint ? 1 : 0;
		overlayUniforms.uContour.value = e.contours ? setting("contourStep") : 0;
		const [a0, a1] = [Math.min(e.slopeMin, e.slopeMax), Math.max(e.slopeMin, e.slopeMax)].map((a) => THREE.MathUtils.degToRad(Math.max(0, Math.min(90, a))));
		(overlayUniforms.uSlope.value as THREE.Vector3).set(e.slope ? 1 : 0, Math.cos(a1), Math.cos(a0));
		(this.scene.background as THREE.Color).copy(horizon);
		// The height fog and the water without a reflection use the horizon color of the sky.
		fogUniforms.uFogColor.value.copy(horizon);
		fogUniforms.uFogK.value = (Math.max(0, e.fogDensity) / 100) * 0.05;
		fogUniforms.uHazeK.value = e.haze ? 1 : 0;
		fogUniforms.uHaze.value.set(light.hazeBeta, light.hazeDecay, light.hazeBase);
		fogUniforms.uRayleigh.value.set(k.rayleigh[0] / 1000, k.rayleigh[1] / 1000, k.rayleigh[2] / 1000);
		fogUniforms.uHazeColor.value.copy(horizon).multiplyScalar(HAZE);
		fogUniforms.uFogBase.value = e.fogBase;
		fogUniforms.uFogDecay.value = Math.max(0, e.fogDecay) / 100;
		this.redraw();
	}
	private sunDir = new THREE.Vector3(0, 1, 0);

	// The sky light as spherical harmonics: `up` on a face that points up, `side` on a vertical face, `down` on a face that points down,
	// a smooth curve a + b y + c y^2 of the normal height y between them (linear RGB, times `k`).
	private setSkyLight(up: number[], side: number[], down: number[], k: number) {
		const c = this.probe.sh.coefficients;
		for (const v of c) v.set(0, 0, 0);
		for (let i = 0; i < 3; i++) {
			const a = side[i] * k;
			const b = ((up[i] - down[i]) / 2) * k;
			const q = ((up[i] + down[i]) / 2 - side[i]) * k;
			// The irradiance formula of three.js (shGetIrradianceAt): band 0, the y term of band 1, and y^2 from the z^2 and x^2 - y^2 terms.
			c[0].setComponent(i, (a + q / 3) / 0.886227);
			c[1].setComponent(i, b / 1.023328);
			c[6].setComponent(i, (-0.5 * q) / 0.743125);
			c[8].setComponent(i, (-0.5 * q) / 0.429043);
		}
		this.probe.intensity = 1;
	}

	// Make the far terrain shadows again when the heights or the sun changed.
	private updateFarShadow(now: number) {
		const t = this.terrain;
		if (!this.farDirty || this.heightsHeld || !t || !this.env.shadows || now - this.farTime < 250) return;
		this.farDirty = false;
		this.farTime = now;
		const [w, h] = [Math.min(2048, t.ncols), Math.min(2048, t.nrows)];
		if (this.farTarget.width !== w || this.farTarget.height !== h) this.farTarget.setSize(w, h);
		farShadowUniforms.uFarSize.value.set((t.ncols - 1) * t.cell, (t.nrows - 1) * t.cell);
		this.renderer.setRenderTarget(this.farTarget);
		this.renderer.render(this.farScene, this.farCamera);
		this.renderer.setRenderTarget(null);
	}

	// The shadow map covers a square around the point that the camera looks at. Its size grows with the camera height.
	private updateSun() {
		const c = this.camera.position;
		const fwd = new THREE.Vector3();
		this.camera.getWorldDirection(fwd);
		const ground = this.heightAt(c.x, -c.z) ?? 0;
		const r = this.ortho ? THREE.MathUtils.clamp(this.orthoHalf * 1.5, 150, 4000) : THREE.MathUtils.clamp((c.y - ground) * 3, 150, 1500);
		const focus = this.ortho ? new THREE.Vector3(c.x, ground, c.z) : c.clone().addScaledVector(fwd.setY(0).normalize(), r * 0.6);
		this.sun.target.position.copy(focus);
		farShadowUniforms.uFarFocus.value.set(focus.x, focus.z, r);
		this.sun.position.copy(focus).addScaledVector(this.sunDir, 4000);
		const cam = this.sun.shadow.camera;
		[cam.left, cam.right, cam.top, cam.bottom, cam.near, cam.far] = [-r, r, r, -r, 100, 8000];
		cam.updateProjectionMatrix();
		// The normal offset grows with the size of one shadow map texel (a fixed 0.6 m was too much near the camera).
		const texel = (2 * r) / this.sun.shadow.mapSize.x;
		this.sun.shadow.normalBias = texel * 1.5;
		// The depth bias is a part of the depth range (100 to 8000 m). The fixed -0.0004 was more than 3 m, so the shadows moved away from their objects.
		this.sun.shadow.bias = -(texel * 0.5) / (cam.far - cam.near);
	}

	setTerrain(t: Terrain) {
		this.terrain = t;
		this.clutter.dirty();
		for (const c of this.chunks) this.scene.remove(c.mesh);
		this.lods.forEach((g) => g.dispose());
		this.heightTex?.dispose();
		const chunk = Math.min(CHUNK, t.ncols - 1, t.nrows - 1);
		this.lods = [];
		for (let s = 1; chunk / s >= 4; s *= 2) this.lods.push(chunkGeometry(chunk / s));
		this.heightTex = new THREE.DataTexture(t.heights, t.ncols, t.nrows, THREE.RedFormat, THREE.FloatType);
		this.heightTex.needsUpdate = true;
		groundUniforms.uGHeight.value = this.heightTex;
		groundUniforms.uGSize.value.set(t.ncols, t.nrows);
		groundUniforms.uGCell.value = t.cell;
		this.farDirty = true;
		let lo = Infinity;
		let hi = -Infinity;
		for (const h of t.heights) {
			if (h < lo) lo = h;
			if (h > hi) hi = h;
		}
		this.chunks = [];
		for (let cy = 0; cy < t.nrows - 1; cy += chunk) {
			for (let cx = 0; cx < t.ncols - 1; cx += chunk) {
				let clo = Infinity;
				let chi = -Infinity;
				for (let y = cy; y <= Math.min(cy + chunk, t.nrows - 1); y++) {
					const row = (t.nrows - 1 - y) * t.ncols;
					for (let x = cx; x <= Math.min(cx + chunk, t.ncols - 1); x++) {
						const h = t.heights[row + x];
						if (h < clo) clo = h;
						if (h > chi) chi = h;
					}
				}
				const u: TerrainUniforms = {
						uHeight: { value: this.heightTex },
						uSize: { value: new THREE.Vector2(t.ncols, t.nrows) },
						uOffset: { value: new THREE.Vector2(cx, cy) },
						uStep: { value: 1 },
						uCell: { value: t.cell },
						uSkirt: { value: 0 },
						uSat: { value: this.satTex ?? null },
						uHasSat: { value: !!this.satTex },
						uRange: { value: new THREE.Vector2(lo, hi) },
				};
				const mesh = new THREE.Mesh(this.lods[0], terrainMaterial(u));
				mesh.customDepthMaterial = terrainDepth(u);
				mesh.castShadow = mesh.receiveShadow = true;
				// The shader moves the vertices, so the chunk uses its own box for culling.
				mesh.frustumCulled = false;
				const x0 = cx * t.cell;
				const x1 = Math.min(cx + chunk, t.ncols - 1) * t.cell;
				const y0 = cy * t.cell;
				const y1 = Math.min(cy + chunk, t.nrows - 1) * t.cell;
				const box = new THREE.Box3(new THREE.Vector3(x0, clo - 50, -y1), new THREE.Vector3(x1, chi + 1, -y0));
				this.scene.add(mesh);
				this.chunks.push({ mesh, box });
			}
		}
		const size = t.ncols * t.cell;
		this.topHeight = hi + 1000;
		this.sea.scale.set(size * 5, 1, size * 5);
		this.sea.position.set(size / 2, 0, -(t.nrows * t.cell) / 2);
		if (!this.sea.parent) this.scene.add(this.sea);
		this.camera.far = size * 3;
		this.camera.updateProjectionMatrix();
		this.speed = Math.max(20, size / 40);
		this.offMap.build();
		this.resetCamera();
	}

	// Show the whole map: the camera south of the map center, looking north and down. The top-down view shows the whole map.
	resetCamera() {
		const t = this.terrain;
		if (!t) return;
		const size = t.ncols * t.cell;
		this.camera.position.set(size / 2, this.topHeight - 1000 + size * 0.25, -size * 0.05);
		this.yaw = 0;
		this.pitch = -0.6;
		this.vel.set(0, 0, 0);
		this.look.set(0, 0);
		this.orthoHalf = (t.nrows * t.cell) / 2 / 0.95;
		if (this.ortho) this.camera.position.z = -(t.nrows * t.cell) / 2;
		this.orthoProjection();
	}

	// New heights for a rectangle of cells (x0, y0, x1, y1, row 0 is the north row). v has the values row by row.
	// Only the changed rows of the height texture go to the GPU. The chunk bounds for culling are made again.
	updateHeights(r: number[], v: Float32Array) {
		const t = this.terrain;
		const tex = this.heightTex;
		if (!t || !tex) return;
		if (!this.heightsHeld) this.clutter.dirty();
		const w = r[2] - r[0];
		for (let row = r[1]; row < r[3]; row++) {
			t.heights.set(v.subarray((row - r[1]) * w, (row - r[1] + 1) * w), row * t.ncols + r[0]);
			// Three.js counts the update ranges in RGBA components (4 for each texel). The texture has 1, so the values are times 4.
			tex.addUpdateRange((row * t.ncols + r[0]) * 4, w * 4);
		}
		tex.needsUpdate = true;
		// Chunk columns and rows from the south-west corner, as in setTerrain.
		const [c0, c1, s0, s1] = [r[0], r[2] - 1, t.nrows - r[3], t.nrows - 1 - r[1]];
		for (const c of this.chunks) {
			const [x0, x1] = [Math.round(c.box.min.x / t.cell), Math.round(c.box.max.x / t.cell)];
			const [y0, y1] = [Math.round(-c.box.max.z / t.cell), Math.round(-c.box.min.z / t.cell)];
			if (x1 < c0 || x0 > c1 || y1 < s0 || y0 > s1) continue;
			let lo = Infinity;
			let hi = -Infinity;
			for (let y = y0; y <= y1; y++) {
				const row = (t.nrows - 1 - y) * t.ncols;
				for (let x = x0; x <= x1; x++) {
					const h = t.heights[row + x];
					if (h < lo) lo = h;
					if (h > hi) hi = h;
				}
			}
			c.box.min.y = lo - 50;
			c.box.max.y = hi + 1;
		}
		this.farDirty = true;
		this.offMap.heightsChanged(r);
		if (!this.heightsHeld) {
			this.offMap.heightsDone();
			this.onHeights?.();
		}
	}

	// Start (true) or end (false) a height brush stroke. At the end, the far shadows, the clutter, and the roads update.
	holdHeights(on: boolean) {
		const was = this.heightsHeld;
		this.heightsHeld = on;
		if (on || !was) return;
		this.clutter.dirty();
		this.offMap.heightsDone();
		this.onHeights?.();
	}

	// Move the camera to look at a point from the current direction. r: the radius to show in meters.
	focus(x: number, y: number, h: number, r: number) {
		this.pitch = -0.7;
		const fwd = new THREE.Vector3(-Math.sin(this.yaw) * Math.cos(this.pitch), Math.sin(this.pitch), -Math.cos(this.yaw) * Math.cos(this.pitch));
		this.camera.position.set(x, h, -y).addScaledVector(fwd, -Math.max(30, r * 2.5));
		this.camera.lookAt(x, h, -y);
		this.redraw();
	}

	setSatellite(p: Picture) {
		this.satTex?.dispose();
		this.satTex = new THREE.DataTexture(p.rgba, p.width, p.height, THREE.RGBAFormat);
		this.satTex.colorSpace = THREE.SRGBColorSpace;
		this.satTex.magFilter = THREE.LinearFilter;
		this.satTex.minFilter = THREE.LinearMipmapLinearFilter;
		this.satTex.generateMipmaps = true;
		this.satTex.anisotropy = this.renderer.capabilities.getMaxAnisotropy();
		this.satTex.needsUpdate = true;
		for (const c of this.chunks) {
			c.mesh.material.uniforms.uSat.value = this.satTex;
			c.mesh.material.uniforms.uHasSat.value = true;
		}
	}

	// Change a part of the satellite drape (pixels of the drape texture, RGBA rows). Only this rectangle goes to the GPU again,
	// in one upload (an upload for each row is slow on a large texture).
	patchSatellite(x: number, y: number, w: number, h: number, rgba: Uint8Array) {
		const tex = this.satTex;
		if (!tex) return;
		const W = tex.image.width;
		const data = tex.image.data as Uint8Array;
		for (let r = 0; r < h; r++) data.set(rgba.subarray(r * w * 4, (r + 1) * w * 4), ((y + r) * W + x) * 4);
		if (this.satWindow.uploaded(tex)) this.renderer.copyTextureToTexture(new THREE.DataTexture(rgba, w, h, THREE.RGBAFormat), tex, null, new THREE.Vector2(x, y));
		else tex.needsUpdate = true;
		this.redraw();
	}

	// Fill preview: the models near the camera (up to the draw distance, as the objects of the map), the crown circles, and the outline of
	// the live area. Null removes it. The old preview stays in view until the new one is ready.
	async setFillPreview(p: { store: ObjectStore; circles: THREE.InstancedMesh; outline?: THREE.LineLoop } | null) {
		const run = ++this.fillPreviewRun;
		const next = p && { ...p, grid: new ObjectGrid(CELL), groups: new Map<number, ObjectGroup>(), models: true };
		if (next) {
			await Promise.all(next.store.models.map((_, m) => this.makeGroup(m, next.groups, [], next)));
			// Another preview came while the models loaded.
			if (run !== this.fillPreviewRun) return this.dropFillPreview(next);
			next.grid.addAll(Int32Array.from({ length: next.store.count }, (_, i) => i), next.store.model, next.store.t, () => true);
		}
		if (this.fillPreview) this.dropFillPreview(this.fillPreview);
		this.fillPreview = next ?? undefined;
		if (next) {
			this.scene.add(next.circles);
			if (next.outline) this.scene.add(next.outline);
			this.showFillPreview(...this.fillPreviewShow);
		}
		this.redraw();
	}
	private fillPreviewRun = 0;
	private fillPreviewShow: [boolean, boolean] = [true, true];

	private dropFillPreview(p: NonNullable<Viewer["fillPreview"]>) {
		this.dropGroups(p.groups.values());
		for (const m of [p.circles, p.outline]) {
			if (!m) continue;
			this.scene.remove(m);
			m.geometry.dispose();
			(m.material as THREE.Material).dispose();
		}
		p.circles.dispose();
	}

	// Show or hide the two parts of the fill preview.
	showFillPreview(models: boolean, circles: boolean) {
		this.fillPreviewShow = [models, circles];
		const p = this.fillPreview;
		if (!p) return;
		p.models = models;
		p.circles.visible = circles;
		this.redraw();
	}

	// Ground detail: the _co texture of each layer (null: none), the scale (texture repeats for each meter), and the diffuse value.
	// Null turns the detail off. Gives the layers that have a texture in the view (see detailArrays).
	// blend: terrainBlendMaxDarkenCoef and terrainBlendMaxBrightenCoef of the world.
	// diffuse: the diffuse value of the layer RVMAT (only with the satellite tint off).
	setDetail(d: { layers: (Dds | null)[]; scale: number; blend: [number, number]; diffuse: number; mid: THREE.Texture | null } | null): boolean[] {
		for (const k of ["uL1", "uL5"]) if (detailUniforms[k].value !== emptyLayers.dxt1 && detailUniforms[k].value !== emptyLayers.dxt5) (detailUniforms[k].value as THREE.Texture).dispose();
		const a = d ? detailArrays(d.layers) : emptyLayers;
		detailUniforms.uL1.value = a.dxt1;
		detailUniforms.uL5.value = a.dxt5;
		const bits = new Uint32Array(8);
		d?.layers.forEach((x, i) => x?.dxt5 && i < 255 && (bits[i >> 5] |= 1 << (i & 31)));
		detailUniforms.uL5Bits.value = bits;
		detailUniforms.uLayers.value = d ? Math.min(255, d.layers.length) : 0;
		detailUniforms.uMid.value = d?.mid ?? greyLayer;
		detailUniforms.uMidOn.value = d?.mid ? 1 : 0;
		this.detailReady = !!d;
		if (d) {
			detailUniforms.uDetailScale.value = d.scale;
			(detailUniforms.uBlend.value as THREE.Vector2).set(d.blend[0], d.blend[1]);
			detailUniforms.uDiffuse.value = d.diffuse;
		}
		detailUniforms.uDetailOn.value = this.detailReady && this.env.detail ? 1 : 0;
		return a.used;
	}
	private detailReady = false;

	// The palette index of each mask texel (255: none), w x h, row 0 is the north row. The mask colors, the ground detail, and the clutter
	// use it. Null removes the mask.
	setMaskIds(p: { w: number; h: number; ids: Uint8Array } | null) {
		detailUniforms.uIds.value.dispose();
		const { w, h, ids } = p ?? { w: 1, h: 1, ids: Uint8Array.of(255) };
		detailUniforms.uIds.value = redTexture(w, h, ids);
		this.clutter.dirty();
		this.redraw();
	}

	// Change a part of the mask (texels). Only this rectangle goes to the GPU, in one upload.
	patchMaskIds(x: number, y: number, w: number, h: number, ids: Uint8Array) {
		const tex = detailUniforms.uIds.value as THREE.DataTexture;
		const W = tex.image.width;
		// The mask was closed or changed after the request.
		if (x + w > W || y + h > tex.image.height) return;
		const data = tex.image.data as Uint8Array;
		for (let r = 0; r < h; r++) data.set(ids.subarray(r * w, (r + 1) * w), (y + r) * W + x);
		if (this.satWindow.uploaded(tex)) this.renderer.copyTextureToTexture(redTexture(w, h, ids), tex, null, new THREE.Vector2(x, y));
		else tex.needsUpdate = true;
		this.clutter.dirty();
		this.redraw();
	}

	// The palette index of the mask at a point (local meters), 255 for none.
	maskAt(x: number, y: number): number {
		const t = this.terrain;
		const { width: w, height: h, data } = (detailUniforms.uIds.value as THREE.DataTexture).image;
		if (!t || !data) return 255;
		const [px, py] = [Math.floor((x / (t.ncols * t.cell)) * w), Math.floor((1 - y / (t.nrows * t.cell)) * h)];
		return px < 0 || py < 0 || px >= w || py >= h ? 255 : data[py * w + px];
	}

	// The mask colors (RGB) and the ground detail layer of each palette index (255: none; null: no detail).
	setPalette(colors: number[][], layers: Uint8Array | null) {
		detailUniforms.uPalette.value.dispose();
		detailUniforms.uPalette.value = paletteTexture(colors, layers);
		this.maskLayers.fill(255);
		if (layers) this.maskLayers.set(layers);
		this.clutter.dirty();
		this.redraw();
	}

	// Clutter of each ground detail layer (see clutter.ts), null for none. It shows with the ground detail.
	setClutter(c: { layers: ClutterItem[][]; grid?: number | null } | null, lib?: ModelLibrary, onMissing?: (models: string[]) => void) {
		this.clutter.set(c, lib, onMissing);
	}

	// The opacity of the mask over the satellite image (0: the mask does not show).
	setMaskAlpha(alpha: number) {
		detailUniforms.uMaskAlpha.value = alpha;
		this.redraw();
	}

	// Show the objects of a store. With a model library, each model shows with its mesh and textures. Without a library,
	// or when a model does not load, each object is a 2 m box (red when it did not load). Models without a visual LOD show nothing.
	// Each model has two instanced meshes: the most detailed visual LOD near the camera, and the least detailed one further away.
	async setStore(store: ObjectStore, lib?: ModelLibrary) {
		for (const g of this.groups.values()) {
			g.high.dispose();
			g.low.dispose();
		}
		this.groups.clear();
		this.objects.clear();
		this.scene.add(this.objects);
		this.store = store;
		this.lib = lib;
		this.failed = [];
		this.grid.clear();
		this.selection.clear();
		// All IDs as a typed array (a usual array of 10 million numbers is slow to make).
		const ids = new Int32Array(store.count);
		for (let id = 0, n = 0; id < store.size; id++) if (store.model[id] >= 0) ids[n++] = id;
		await this.refresh(ids);
	}

	// A new model library (after a model scan): make the meshes of all models again from it. The old meshes stay in view until all new
	// meshes are ready, so the objects do not go away during the change. The selection stays.
	async setLibrary(lib: ModelLibrary) {
		const st = this.store;
		this.lib = lib;
		if (!st) return;
		const next = new Map<number, ObjectGroup>();
		const failed: Model[] = [];
		const todo = [...this.groups.keys()];
		await Promise.all(Array.from({ length: Math.min(16, todo.length) }, async () => {
			for (let m = todo.pop(); m !== undefined; m = todo.pop()) await this.makeGroup(m, next, failed);
		}));
		// Another store or another library came while the models loaded: they make their own meshes.
		if (st !== this.store || lib !== this.lib) return this.dropGroups(next.values());
		this.dropGroups(this.groups.values());
		this.groups = next;
		this.failed = failed;
		// Models that were added while the new meshes loaded get their meshes now, and all objects go to the cells of their positions.
		const ids = new Int32Array(st.count);
		for (let id = 0, n = 0; id < st.size; id++) if (st.model[id] >= 0) ids[n++] = id;
		await this.refresh(ids);
	}

	// Remove the meshes of these models from the view.
	private dropGroups(groups: Iterable<ObjectGroup>) {
		for (const g of groups) {
			this.objects.remove(g.high, g.low);
			g.high.dispose();
			g.low.dispose();
		}
	}

	// Set while a project opens: the count of the models that have their meshes, of all new models (for the progress bar).
	onModels?: (done: number, total: number) => void;

	// Update the grid cells after objects are added, moved, or removed. Makes the instanced meshes for new models.
	async refresh(ids: ArrayLike<number>) {
		const st = this.store;
		if (!st) return;
		const models = new Set<number>();
		for (let i = 0; i < ids.length; i++) {
			const id = ids[i];
			if (st.alive(id) && !this.groups.has(st.model[id])) models.add(st.model[id]);
		}
		// A few models at a time: thousands of loads at once (a large WRP with mod models) keep all their files in memory together.
		const todo = [...models];
		const total = todo.length;
		let done = 0;
		await Promise.all(Array.from({ length: Math.min(16, todo.length) }, async () => {
			for (let m = todo.pop(); m !== undefined; m = todo.pop()) {
				await this.makeGroup(m);
				this.onModels?.(++done, total);
			}
		}));
		// The store can be another one now (a project was opened while the models loaded).
		if (st !== this.store) return;
		// Objects that are gone leave the grid. All others go to the cell of their position (an object that moved changes its cell).
		let gone = 0;
		for (let i = 0; i < ids.length; i++) {
			const id = ids[i];
			if (st.alive(id)) continue;
			this.grid.remove(id);
			this.selection.delete(id);
			gone++;
		}
		const live = gone ? Array.prototype.filter.call(ids, (id: number) => st.alive(id)) as number[] : ids;
		this.grid.addAll(live, st.model, st.t, (m) => this.groups.has(m));
		this.redraw();
	}

	// Make the meshes of a model into `into` (the groups of the view, the next groups of setLibrary, or the groups of the fill preview).
	// from: the store with the model name, and the cells of its objects.
	private async makeGroup(model: number, into = this.groups, failed = this.failed, from: { store: ObjectStore; grid: ObjectGrid } = { store: this.store!, grid: this.grid }) {
		const name = from.store.models[model];
		let high: { geometry: THREE.BufferGeometry; materials: THREE.Material[] } = { geometry: box, materials: [withFog(new THREE.MeshLambertMaterial({ color: new THREE.Color().setHSL(hue(name), 0.7, 0.5) }))] };
		let low = high;
		let offset = [0, 0, 0];
		let skew: Skew | null | undefined;
		if (this.lib) {
			const [h, l] = await Promise.all([this.lib.model(name), this.lib.model(name, true)]);
			if (h.error) failed.push(h);
			high = h;
			offset = h.offset;
			skew = h.skew;
			low = l.error ? h : l;
		}
		if (into.has(model)) return;
		high.geometry.computeBoundingSphere();
		const s = high.geometry.boundingSphere;
		const radius = Math.max(0.5, s && s.radius > 0 ? s.center.length() + s.radius : 1);
		const make = (x: typeof high) => {
			const mesh = instanced(x.geometry, x.materials, START_CAPACITY, name);
			this.objects.add(mesh);
			return mesh;
		};
		const clamp = (v: number, l: number[]) => Math.min(l[1], Math.max(l[0], v));
		into.set(model, { model, offset, skew, high: make(high), low: make(low), highIds: [], lowIds: [], radius, near: clamp(radius * NEAR, NEAR_LIMITS), cells: from.grid.cells(model) });
	}

	// The objects in the grid cells of a rectangle (local meters). This does not go through all objects of the map.
	idsNear(r: number[]): number[] {
		const out: number[] = [];
		const c = (v: number) => Math.floor(v / CELL);
		for (const g of this.groups.values()) {
			for (let cy = c(r[1]); cy <= c(r[3]); cy++) {
				for (let cx = c(r[0]); cx <= c(r[2]); cx++) {
					const b = g.cells.get(ObjectGrid.key(cx, cy));
					for (let i = 0; i < (b?.n ?? 0); i++) out.push(b!.ids[i]);
				}
			}
		}
		return out;
	}

	// The ground point in the middle of the view, for the live preview. When it is farther than `far` meters (or the sky), a point at
	// `far` meters in front of the camera.
	lookPoint(far: number): number[] {
		const p = this.pose();
		const c = this.pick(new THREE.Vector2(0, 0));
		const d = c ? Math.hypot(c.x - p.x, c.y - p.y) : Infinity;
		if (c && (this.ortho || d <= far)) return [c.x, c.y];
		return [p.x - Math.sin(p.yaw) * far, p.y + Math.cos(p.yaw) * far];
	}

	// The name of the GPU that WebGL uses. "SwiftShader" or "Basic Render Driver" is software rendering: very slow with many objects.
	gpuName(): string {
		const gl = this.renderer.getContext();
		const ext = gl.getExtension("WEBGL_debug_renderer_info");
		return String(ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER));
	}

	// Draw the objects again in the next frame (after a change of objects, layers, or the selection).
	redraw() {
		this.lastView.identity();
		this.boxesDirty = true;
	}

	modelOffset(model: number): number[] {
		return this.groups.get(model)?.offset ?? [0, 0, 0];
	}

	setDrawDistance(m: number) {
		this.drawDist = m;
		this.redraw();
	}

	// Bounding box of a model in its centered model space (Three.js axes).
	modelBox(model: number): THREE.Box3 {
		const g = this.groups.get(model)?.high.geometry ?? box;
		if (!g.boundingBox) g.computeBoundingBox();
		return g.boundingBox && !g.boundingBox.isEmpty() ? g.boundingBox : new THREE.Box3(new THREE.Vector3(-1, -1, -1), new THREE.Vector3(1, 1, 1));
	}

	// Put the objects in view into the instanced meshes. This runs again only when the camera or the objects change.
	// Only the grid cells within the draw distance of each model are checked, and only the used part of each buffer goes to the GPU.
	private updateObjects() {
		const st = this.store;
		if (!st || !this.objects.visible || this.view.matrixWorld.equals(this.lastView)) return;
		this.lastView.copy(this.view.matrixWorld);
		const p = this.fillPreview;
		this.objectsDrawn = this.drawGroups(this.groups.values(), st) + (p ? this.drawGroups(p.groups.values(), p.store, p.models) : 0);
		if (this.boxesDirty) this.updateSelectionBoxes();
	}

	// Put the objects in view of some models into their instanced meshes. Gives their number. `on` false: none of them.
	private drawGroups(groups: Iterable<ObjectGroup>, st: ObjectStore, on = true): number {
		const c = this.view.position;
		const sphere = new THREE.Sphere();
		const cellBox = new THREE.Box3();
		const hidden = st.layers.map((l) => !l.visible);
		let drawn = 0;
		for (const g of groups) {
			g.highIds.length = 0;
			g.lowIds.length = 0;
			const far = on ? this.drawDist : -1;
			const near = Math.min(g.near, far);
			const x0 = Math.floor((c.x - far) / CELL);
			const x1 = Math.floor((c.x + far) / CELL);
			const y0 = Math.floor((-c.z - far) / CELL);
			const y1 = Math.floor((-c.z + far) / CELL);
			for (let cy = y0; cy <= y1; cy++) {
				for (let cx = x0; cx <= x1; cx++) {
					const cell = g.cells.get(ObjectGrid.key(cx, cy));
					if (!cell?.n) continue;
					// The cell box is high, because the cells have no height range.
					cellBox.min.set(cx * CELL - g.radius, -2000, -(cy + 1) * CELL - g.radius);
					cellBox.max.set((cx + 1) * CELL + g.radius, 10000, -cy * CELL + g.radius);
					if (cellBox.distanceToPoint(c) > far || !this.frustum.intersectsBox(cellBox)) continue;
					for (let q = 0; q < cell.n; q++) {
						const id = cell.ids[q];
						if (hidden[st.layer[id]] || (st.hidden.size && st.hidden.has(id))) continue;
						const i = id * 12;
						sphere.center.set(st.t[i + 9], st.t[i + 10], -st.t[i + 11]);
						const d2 = sphere.center.distanceToSquared(c);
						if (d2 > far * far) continue;
						sphere.radius = g.radius;
						if (!this.frustum.intersectsSphere(sphere)) continue;
						const high = d2 < near * near;
						const ids = high ? g.highIds : g.lowIds;
						let mesh = high ? g.high : g.low;
						if (ids.length === mesh.instanceMatrix.count) {
							mesh = this.grow(mesh);
							if (high) g.high = mesh;
							else g.low = mesh;
						}
						toThree(st.t, i, mesh.instanceMatrix.array as Float32Array, ids.length * 16);
						ids.push(id);
					}
				}
			}
			for (const [mesh, count] of [[g.high, g.highIds.length], [g.low, g.lowIds.length]] as const) {
				mesh.count = count;
				// An empty mesh is hidden, so that the passes (view, reflection, shadows) do not go through it.
				mesh.visible = count > 0;
				const a = mesh.instanceMatrix;
				a.clearUpdateRanges();
				a.addUpdateRange(0, count * 16);
				a.needsUpdate = true;
			}
			drawn += g.highIds.length + g.lowIds.length;
		}
		return drawn;
	}

	// A wire box around each selected object. Only the used part of the buffer goes to the GPU. A buffer much larger than the
	// selection (after a large selection) is made smaller again, so it does not keep its memory.
	private updateSelectionBoxes() {
		this.boxesDirty = false;
		const st = this.store!;
		const ids = [...this.selection].filter((id) => st.alive(id));
		const cap = this.selectionBoxes?.instanceMatrix.count ?? 0;
		if (!this.selectionBoxes || cap < ids.length || (cap > 4096 && cap > ids.length * 8)) {
			if (this.selectionBoxes) {
				this.scene.remove(this.selectionBoxes);
				this.selectionBoxes.dispose();
			}
			const cap = Math.max(64, ids.length * 2);
			this.selectionBoxes = new THREE.InstancedMesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial({ color: 0xffd400, wireframe: true }), cap);
			this.selectionBoxes.frustumCulled = false;
			this.scene.add(this.selectionBoxes);
		}
		const m = new THREE.Matrix4();
		const b = new THREE.Matrix4();
		const size = new THREE.Vector3();
		const center = new THREE.Vector3();
		ids.forEach((id, n) => {
			const bb = this.modelBox(st.model[id]);
			bb.getSize(size);
			bb.getCenter(center);
			toThree(st.t, id * 12, m.elements, 0);
			b.makeScale(size.x * 1.02 + 0.05, size.y * 1.02 + 0.05, size.z * 1.02 + 0.05).setPosition(center);
			this.selectionBoxes!.setMatrixAt(n, m.multiply(b));
		});
		const a = this.selectionBoxes.instanceMatrix;
		this.selectionBoxes.count = ids.length;
		this.selectionBoxes.visible = ids.length > 0;
		a.clearUpdateRanges();
		a.addUpdateRange(0, ids.length * 16);
		a.needsUpdate = true;
	}

	// The object under a screen position (-1 to 1), from the instances in the last update. Null when there is none, or when the
	// terrain hides it. `ok` skips the objects that it gives false for (the ray goes through them).
	objectAt(ndc: THREE.Vector2, ok?: (id: number) => boolean): number | null {
		const ray = new THREE.Raycaster();
		ray.setFromCamera(ndc, this.view);
		const owner = new Map<THREE.Object3D, { g: ObjectGroup; ids: number[] }>();
		for (const g of this.groups.values()) owner.set(g.high, { g, ids: g.highIds }).set(g.low, { g, ids: g.lowIds });
		const meshes = [...owner.keys()] as THREE.InstancedMesh[];
		// The vertex shader skews some models to the terrain (see skew.ts). Do the same here, and put the matrices back at the end.
		const each = (set: (m: THREE.Matrix4, s: Skew) => THREE.Matrix4) => {
			const m = new THREE.Matrix4();
			for (const [mesh, { g, ids }] of owner) {
				if (!g.skew) continue;
				for (let k = 0; k < ids.length; k++) {
					toThree(this.store!.t, ids[k] * 12, m.elements, 0);
					(mesh as THREE.InstancedMesh).setMatrixAt(k, set(m, g.skew));
				}
			}
		};
		// The first object of a ray that is not farther than `far`. `land`: only the faces on "On surface" vertices, or only the others.
		const first = (r: THREE.Raycaster, land: boolean, far: number) => {
			r.far = far;
			for (const hit of r.intersectObjects(meshes, false)) {
				const id = hit.instanceId === undefined ? undefined : owner.get(hit.object)!.ids[hit.instanceId];
				const on = (hit.object as THREE.InstancedMesh).geometry.getAttribute("aLand")?.getX(hit.face!.a) > 0;
				if (id !== undefined && on === land && (!ok || ok(id))) return id;
			}
			return null;
		};
		each((m, s) => skewMatrix(m, s, (x, y) => this.meshHeightAt(x, y), (x, y) => this.meshSlopeAt(x, y)));
		try {
			// The raycast uses the bounding sphere of all instances. The instances change, so compute it again.
			for (const m of meshes) m.boundingSphere = null;
			const dist = (c: Cursor | null) => (c ? ray.ray.origin.distanceTo(new THREE.Vector3(c.x, c.h, -c.y)) : Infinity);
			// A camera under the terrain sees all objects.
			const { x, y, z } = ray.ray.origin;
			const ground = y > (this.heightAt(x, -z) ?? -Infinity) ? this.pick(ndc) : null;
			const near = first(ray, false, dist(ground));
			if (near !== null || !ground) return near;
			// The game puts "On surface" faces (decals) onto the ground: look for them straight down at the ground point.
			const down = new THREE.Raycaster(new THREE.Vector3(ground.x, 1e4, -ground.y), new THREE.Vector3(0, -1, 0));
			return first(down, true, Infinity) ?? first(ray, false, dist(this.pick(ndc, PICK_SINK)));
		} finally {
			each((m) => m);
		}
	}

	// The objects in the last update whose position is inside a screen rectangle (-1 to 1).
	objectsIn(a: THREE.Vector2, b: THREE.Vector2): number[] {
		const st = this.store;
		if (!st) return [];
		const [x0, x1, y0, y1] = [Math.min(a.x, b.x), Math.max(a.x, b.x), Math.min(a.y, b.y), Math.max(a.y, b.y)];
		const v = new THREE.Vector3();
		const out: number[] = [];
		for (const g of this.groups.values()) {
			for (const id of [...g.highIds, ...g.lowIds]) {
				v.set(st.t[id * 12 + 9], st.t[id * 12 + 10], -st.t[id * 12 + 11]).project(this.view);
				if (v.z < 1 && v.x >= x0 && v.x <= x1 && v.y >= y0 && v.y <= y1) out.push(id);
			}
		}
		return out;
	}

	// Replace an instanced mesh with one of double capacity. The visible instances are copied.
	private grow(mesh: THREE.InstancedMesh): THREE.InstancedMesh {
		const next = instanced(mesh.geometry, mesh.material as THREE.Material[], mesh.instanceMatrix.count * 2, mesh.name);
		(next.instanceMatrix.array as Float32Array).set(mesh.instanceMatrix.array);
		this.objects.remove(mesh);
		this.objects.add(next);
		mesh.dispose();
		return next;
	}

	set objectsVisible(v: boolean) {
		this.objects.visible = v;
		this.lastView.identity();
	}

	// Height with bilinear interpolation at local meters (x east, y north). Null outside the terrain.
	// The height on the drawn terrain mesh (detail level 0): the triangles of chunkGeometry (diagonal from (i + 1, j) to (i, j + 1)), not
	// bilinear. Bands on the terrain (roads) use it, so that they do not go into the mesh.
	meshHeightAt(x: number, y: number): number | null {
		const t = this.terrain;
		if (!t) return null;
		const fx = x / t.cell;
		const fy = y / t.cell;
		if (fx < 0 || fy < 0 || fx > t.ncols - 1 || fy > t.nrows - 1) return null;
		const x0 = Math.min(Math.floor(fx), t.ncols - 2);
		const y0 = Math.min(Math.floor(fy), t.nrows - 2);
		const ax = fx - x0;
		const ay = fy - y0;
		const h = (c: number, r: number) => t.heights[(t.nrows - 1 - r) * t.ncols + c];
		const [h00, h10, h01, h11] = [h(x0, y0), h(x0 + 1, y0), h(x0, y0 + 1), h(x0 + 1, y0 + 1)];
		return ax + ay <= 1 ? h00 + ax * (h10 - h00) + ay * (h01 - h00) : h11 + (1 - ax) * (h01 - h11) + (1 - ay) * (h10 - h11);
	}

	// The rise per meter to the east and the north of the terrain triangle at local meters. Null outside the terrain.
	meshSlopeAt(x: number, y: number): number[] | null {
		const t = this.terrain;
		if (!t || this.meshHeightAt(x, y) === null) return null;
		const x0 = Math.min(Math.floor(x / t.cell), t.ncols - 2);
		const y0 = Math.min(Math.floor(y / t.cell), t.nrows - 2);
		const h = (c: number, r: number) => t.heights[(t.nrows - 1 - r) * t.ncols + c];
		const [h10, h01] = [h(x0 + 1, y0), h(x0, y0 + 1)];
		if (x / t.cell - x0 + y / t.cell - y0 <= 1) return [(h10 - h(x0, y0)) / t.cell, (h01 - h(x0, y0)) / t.cell];
		const h11 = h(x0 + 1, y0 + 1);
		return [(h11 - h01) / t.cell, (h11 - h10) / t.cell];
	}

	heightAt(x: number, y: number): number | null {
		const t = this.terrain;
		if (!t) return null;
		const fx = x / t.cell;
		const fy = y / t.cell;
		if (fx < 0 || fy < 0 || fx > t.ncols - 1 || fy > t.nrows - 1) return null;
		const x0 = Math.min(Math.floor(fx), t.ncols - 2);
		const y0 = Math.min(Math.floor(fy), t.nrows - 2);
		const ax = fx - x0;
		const ay = fy - y0;
		const h = (c: number, r: number) => t.heights[(t.nrows - 1 - r) * t.ncols + c];
		return (h(x0, y0) * (1 - ax) + h(x0 + 1, y0) * ax) * (1 - ay) + (h(x0, y0 + 1) * (1 - ax) + h(x0 + 1, y0 + 1) * ax) * ay;
	}

	// Find the ground point under a screen position (-1 to 1). The ray goes in steps of one cell, then bisects.
	// The terrain point (local meters) under a mouse event on the 3D view, or null.
	groundAt(e: { clientX: number; clientY: number }): number[] | null {
		const r = this.canvas.getBoundingClientRect();
		const c = this.pick(new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1));
		return c && [c.x, c.y];
	}

	// `sink`: the point where the ray is this deep (m) under the terrain.
	pick(ndc: THREE.Vector2, sink = 0): Cursor | null {
		const t = this.terrain;
		if (!t) return null;
		const ray = new THREE.Raycaster();
		ray.setFromCamera(ndc, this.view);
		const o = ray.ray.origin;
		const d = ray.ray.direction;
		const above = (s: number) => {
			const h = this.heightAt(o.x + d.x * s, -(o.z + d.z * s));
			return h === null ? null : o.y + d.y * s - h + sink;
		};
		const step = t.cell;
		const max = this.view.far;
		let prev = 0;
		for (let s = step; s < max; s += step) {
			const a = above(s);
			if (a === null || a > 0) {
				prev = s;
				continue;
			}
			let lo = prev;
			let hi = s;
			for (let i = 0; i < 20; i++) {
				const mid = (lo + hi) / 2;
				const am = above(mid);
				if (am !== null && am > 0) lo = mid;
				else hi = mid;
			}
			const x = o.x + d.x * hi;
			const y = -(o.z + d.z * hi);
			return { x, y, h: (this.heightAt(x, y) ?? 0) - sink };
		}
		return null;
	}

	private resize() {
		const [w, h, ratio] = [this.canvas.clientWidth, this.canvas.clientHeight, window.devicePixelRatio];
		if (!w || !h) return;
		// The UI size (Settings tab) changes the pixel ratio of the window, and the view size in CSS pixels with it.
		if (this.renderer.getPixelRatio() !== ratio) this.renderer.setPixelRatio(ratio);
		this.renderer.setSize(w, h, false);
		this.post.setSize(Math.round(w * this.renderer.getPixelRatio()), Math.round(h * this.renderer.getPixelRatio()));
		this.reflector.getRenderTarget().setSize(Math.ceil((w * this.renderer.getPixelRatio()) / 2), Math.ceil((h * this.renderer.getPixelRatio()) / 2));
		this.camera.aspect = w / h;
		this.camera.updateProjectionMatrix();
		this.orthoProjection();
		this.lastView.identity();
	}

	private bindInput() {
		const c = this.canvas;
		c.tabIndex = 0;
		// Ctrl is for the editor shortcuts (Ctrl+Z, Ctrl+D, Ctrl+click). A key with Ctrl does not move the camera.
		// Inputs must not stay held: a release outside the view, a lost focus, or a late pointer lock clears them. The cancel key (Escape)
		// clears all. The keys are in the set by codeName (see keys.ts), so the left and the right Shift are one key.
		let right = false;
		const release = () => {
			this.keys.clear();
			right = false;
			if (document.pointerLockElement === c) document.exitPointerLock();
		};
		c.addEventListener("keydown", (e) => {
			if (is(e, "tool.cancel")) release();
			else if (is(e, "cam.home")) this.resetCamera();
			else if (is(e, "cam.map")) this.toggleMap();
			else if (!e.ctrlKey && !e.metaKey) this.keys.add(codeName(e.code));
		});
		window.addEventListener("keyup", (e) => this.keys.delete(codeName(e.code)));
		c.addEventListener("blur", () => this.keys.clear());
		window.addEventListener("blur", release);
		document.addEventListener("visibilitychange", release);
		c.addEventListener("contextmenu", (e) => e.preventDefault());
		c.addEventListener("mousedown", (e) => {
			c.focus();
			if (e.button === 0 && e.altKey && !this.ortho) this.startOrbit(e);
			if (e.button === 1 && this.ortho) {
				e.preventDefault();
				this.jumpTo(e);
			}
			if (e.button === 2) {
				right = true;
				c.requestPointerLock();
			}
		});
		window.addEventListener("mouseup", (e) => {
			if (e.button === 0) this.orbit = undefined;
			if (e.button !== 2) return;
			right = false;
			if (document.pointerLockElement === c) document.exitPointerLock();
		});
		// The lock comes some time after the request. If the button is already up, end the lock.
		document.addEventListener("pointerlockchange", () => {
			if (document.pointerLockElement === c && !right) document.exitPointerLock();
		});
		c.addEventListener("mousemove", (e) => {
			if (document.pointerLockElement === c) {
				// The right button is not down (its release was lost): end the look.
				if (!(e.buttons & 2)) {
					right = false;
					document.exitPointerLock();
					return;
				}
				if (this.ortho) {
					// Drag the map: the ground point under the mouse follows the mouse.
					const m = (2 * this.orthoHalf) / Math.max(1, c.clientHeight);
					const [f, r] = this.flatAxes();
					this.camera.position.addScaledVector(r, -e.movementX * m).addScaledVector(f, e.movementY * m);
					return;
				}
				// The frame applies the look a little at a time (smooth look).
				const s = 0.003 * setting("lookSpeed");
				this.look.x -= e.movementX * s;
				this.look.y -= e.movementY * s * (setting("invertY") ? -1 : 1);
				return;
			}
			if (this.orbit) {
				if (e.buttons & 1) this.moveOrbit(e.movementX, e.movementY);
				else this.orbit = undefined;
			}
			const r = c.getBoundingClientRect();
			this.mouse = new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
		});
		c.addEventListener("mouseleave", () => {
			this.mouse = undefined;
			this.lastCursor = null;
			this.onCursor?.(null);
		});
		c.addEventListener("wheel", (e) => {
			e.preventDefault();
			// Windows sends the wheel to an inactive window below the mouse ("Scroll inactive windows"). Only the active window changes the speed.
			if (!document.hasFocus()) return;
			if (e.ctrlKey && this.onBrushSize?.(e.deltaY < 0)) return;
			if (this.ortho) {
				const half = Math.max(10, Math.min(20000, this.orthoHalf * (e.deltaY < 0 ? 0.8 : 1.25)));
				// The ground point under the mouse stays under the mouse.
				const b = c.getBoundingClientRect();
				const [f, r] = this.flatAxes();
				const m = (2 * (this.orthoHalf - half)) / Math.max(1, b.height);
				this.camera.position.addScaledVector(r, (e.clientX - b.left - b.width / 2) * m).addScaledVector(f, -(e.clientY - b.top - b.height / 2) * m);
				this.orthoHalf = half;
				this.orthoProjection();
				return;
			}
			this.speed = Math.max(1, Math.min(5000, this.speed * (e.deltaY < 0 ? 1.25 : 0.8)));
		}, { passive: false });
	}

	private frame() {
		const now = performance.now();
		// The frame rate limit (Settings tab; 0: no limit), and 10 frames each second while the window is not active (if set).
		let limit = setting("fpsLimit");
		if (setting("slowInBackground") && !document.hasFocus()) limit = limit ? Math.min(limit, 10) : 10;
		if (limit) {
			const due = nextFrame(now, this.due, limit);
			if (due === null) return;
			this.due = due;
		}
		const dt = Math.min(0.1, (now - this.last) / 1000);
		this.last = now;
		this.move(dt);
		waterUniforms.uTime.value = now / 1000;
		windUniforms.uWindTime.value = now / 1000;
		this.updateChunks();
		this.updateObjects();
		const p = this.camera.position;
		this.clutter.update(p.x, -p.z, this.env.clutterEnd, this.detailReady && this.env.detail && !this.ortho, this.frustum, this.view);
		this.updateSun();
		// The post effects draw more than once in a frame, so the triangle count is reset here and not after each draw.
		this.renderer.info.reset();
		this.updateFarShadow(now);
		// The sky dome goes with the camera, inside the far plane.
		this.sky.visible = !this.ortho;
		this.sky.position.copy(this.camera.position);
		this.sky.scale.setScalar(this.camera.far * 0.9);
		this.renderReflection();
		// The ambient occlusion works with the perspective camera only.
		this.post.render(this.ortho ? { ...this.env, ao: false } : this.env, this.view);
		this.offMap.frame();
		if (this.mouse) this.onCursor?.((this.lastCursor = this.pick(this.mouse)));
		this.onFrame?.();
		this.frames++;
		if (now - this.fpsTime > 500) {
			this.onStats?.((this.frames * 1000) / (now - this.fpsTime), this.renderer.info.render.triangles, this.objectsDrawn);
			this.frames = 0;
			this.fpsTime = now;
		}
	}

	// Forward and right on the ground (Three.js axes), from the heading.
	private flatAxes(): THREE.Vector3[] {
		return [new THREE.Vector3(-Math.sin(this.yaw), 0, -Math.cos(this.yaw)), new THREE.Vector3(Math.cos(this.yaw), 0, -Math.sin(this.yaw))];
	}

	private orthoProjection() {
		const a = this.camera.aspect;
		const o = this.orthoCam;
		[o.left, o.right, o.top, o.bottom] = [-this.orthoHalf * a, this.orthoHalf * a, this.orthoHalf, -this.orthoHalf];
		o.updateProjectionMatrix();
		this.redraw();
	}

	// Called when the camera that draws changes (the gizmo of the editor uses it).
	onView?: (c: THREE.Camera) => void;

	// The map (key M): the top-down view of the whole map, north up. A middle click puts the camera at that point; M again goes back to the
	// 3D view (at the point of the last middle click, else where the camera was).
	private mapFrom?: { pos: THREE.Vector3; yaw: number; half: number; ortho: boolean; jump?: number[] };
	get mapOpen(): boolean {
		return !!this.mapFrom;
	}

	toggleMap() {
		const t = this.terrain;
		const m = this.mapFrom;
		if (m) {
			this.mapFrom = undefined;
			[this.yaw, this.orthoHalf] = [m.yaw, m.half];
			this.camera.position.copy(m.pos);
			this.applyOrtho(m.ortho);
			if (m.jump) this.teleport(m.jump[0], m.jump[1]);
		} else if (t) {
			this.mapFrom = { pos: this.camera.position.clone(), yaw: this.yaw, half: this.orthoHalf, ortho: this.ortho };
			const [w, h] = [t.ncols * t.cell, t.nrows * t.cell];
			this.camera.position.x = w / 2;
			this.camera.position.z = -h / 2;
			this.yaw = 0;
			this.orthoHalf = Math.max(h, w / this.camera.aspect) / 2 / 0.95;
			this.applyOrtho(true);
		}
		this.onMap?.();
	}

	// Alt+left drag turns the camera around a point (orbit). The editor gives the point: the center of its selection, null for the
	// point under the mouse, or false for no orbit (another tool uses the mouse).
	orbitCenter?: () => THREE.Vector3 | null | false;
	private orbit?: { c: THREE.Vector3; dist: number };

	private startOrbit(e: MouseEvent) {
		const c0 = this.orbitCenter?.();
		if (c0 === false || c0 === undefined) return;
		const r = this.canvas.getBoundingClientRect();
		const g = c0 ? null : this.pick(new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1));
		const c = c0 ?? (g && new THREE.Vector3(g.x, g.h, -g.y));
		if (!c) return;
		// Look at the point from where the camera is.
		const d = c.clone().sub(this.camera.position);
		const dist = Math.max(1, d.length());
		d.normalize();
		this.pitch = Math.asin(Math.max(-1, Math.min(1, d.y)));
		this.yaw = Math.atan2(-d.x, -d.z);
		this.vel.set(0, 0, 0);
		this.look.set(0, 0);
		this.orbit = { c, dist };
	}

	private moveOrbit(dx: number, dy: number) {
		const o = this.orbit!;
		this.yaw -= dx * 0.005;
		this.pitch = Math.max(-1.5, Math.min(1.5, this.pitch - dy * 0.005));
		const fwd = new THREE.Vector3(-Math.sin(this.yaw) * Math.cos(this.pitch), Math.sin(this.pitch), -Math.cos(this.yaw) * Math.cos(this.pitch));
		this.camera.position.copy(o.c).addScaledVector(fwd, -o.dist);
		this.redraw();
	}

	// Show an area (local meters x0, y0, x1, y1) in the map from above.
	showArea(a: number[]) {
		if (!this.mapFrom) this.toggleMap();
		this.camera.position.x = (a[0] + a[2]) / 2;
		this.camera.position.z = -(a[1] + a[3]) / 2;
		this.orthoHalf = Math.max(a[3] - a[1], (a[2] - a[0]) / this.camera.aspect) / 2 / 0.9;
		this.orthoProjection();
	}

	// Ctrl+wheel: make the active brush larger or smaller. False: no brush is active, and the wheel changes the camera.
	onBrushSize?: (larger: boolean) => boolean;
	// Called when the map opens or closes.
	onMap?: () => void;

	// A middle click in the top-down view: the view centers on the point, and the map remembers it for the 3D camera.
	private jumpTo(e: MouseEvent) {
		const g = this.groundAt(e);
		if (!g) return;
		this.camera.position.x = g[0];
		this.camera.position.z = -g[1];
		if (this.mapFrom) this.mapFrom.jump = g;
	}

	setOrtho(on: boolean) {
		this.mapFrom = undefined;
		this.applyOrtho(on);
	}

	private applyOrtho(on: boolean) {
		this.ortho = on;
		this.onView?.(this.view);
		this.orthoProjection();
	}

	// Camera position (local meters) and heading (radians, 0 is north, counterclockwise), for the parts of the view that follow the camera.
	pose(): { x: number; y: number; yaw: number } {
		return { x: this.camera.position.x, y: -this.camera.position.z, yaw: this.yaw };
	}

	// The full camera state for the project file: position (Three.js axes), heading, pitch, speed, and the top-down view.
	cameraState(): number[] {
		const p = this.camera.position;
		return [p.x, p.y, p.z, this.yaw, this.pitch, this.speed, this.ortho ? 1 : 0, this.orthoHalf];
	}

	setCameraState(c: number[]) {
		if (c.length !== 8 || !c.every(Number.isFinite)) return;
		this.camera.position.set(c[0], c[1], c[2]);
		[this.yaw, this.pitch, this.speed, this.orthoHalf] = [c[3], c[4], c[5], c[7]];
		this.vel.set(0, 0, 0);
		this.look.set(0, 0);
		this.setOrtho(c[6] === 1);
	}

	// Move the camera to 50 m above the terrain at a point (local meters), looking down at 45 degrees. The heading stays.
	teleport(x: number, y: number) {
		const h = this.heightAt(x, y) ?? 0;
		this.camera.position.set(x, h + 50, -y);
		this.pitch = -Math.PI / 4;
		this.vel.set(0, 0, 0);
		this.look.set(0, 0);
		this.redraw();
	}

	// Camera smoothing: the velocity follows the keys, and the mouse look not applied yet. A higher rate is less smooth.
	private vel = new THREE.Vector3();
	private look = new THREE.Vector2();
	private static readonly MOVE_RATE = 10;
	private static readonly LOOK_RATE = 30;
	private smooth(target: THREE.Vector3, dt: number) {
		this.vel.lerp(target, 1 - Math.exp(-dt * Viewer.MOVE_RATE));
		if (this.vel.lengthSq() < 1e-6 && target.lengthSq() === 0) this.vel.set(0, 0, 0);
		this.camera.position.addScaledVector(this.vel, dt);
	}

	private move(dt: number) {
		const k = this.keys;
		const lk = 1 - Math.exp(-dt * Viewer.LOOK_RATE);
		this.yaw += this.look.x * lk;
		this.pitch = Math.max(-1.55, Math.min(1.55, this.pitch + this.look.y * lk));
		this.look.multiplyScalar(1 - lk);
		if (this.ortho) {
			const [f, r] = this.flatAxes();
			const v = new THREE.Vector3();
			if (held(k, "cam.forward")) v.add(f);
			if (held(k, "cam.back")) v.sub(f);
			if (held(k, "cam.right")) v.add(r);
			if (held(k, "cam.left")) v.sub(r);
			const fast = held(k, "cam.fast") ? setting("fastFactor") : 1;
			this.smooth(v.multiplyScalar(this.orthoHalf * fast), dt);
			const p = this.camera.position;
			const o = this.orthoCam;
			o.position.set(p.x, this.topHeight, p.z);
			o.up.copy(f);
			o.lookAt(p.x, this.topHeight - 1, p.z);
			return;
		}
		const fwd = new THREE.Vector3(-Math.sin(this.yaw) * Math.cos(this.pitch), Math.sin(this.pitch), -Math.cos(this.yaw) * Math.cos(this.pitch));
		const right = new THREE.Vector3(Math.cos(this.yaw), 0, -Math.sin(this.yaw));
		const v = new THREE.Vector3();
		if (held(k, "cam.forward")) v.add(fwd);
		if (held(k, "cam.back")) v.sub(fwd);
		if (held(k, "cam.right")) v.add(right);
		if (held(k, "cam.left")) v.sub(right);
		if (held(k, "cam.up")) v.y += 1;
		if (held(k, "cam.down")) v.y -= 1;
		const fast = held(k, "cam.fast") ? setting("fastFactor") : 1;
		this.smooth(v.multiplyScalar(this.speed * fast), dt);
		const p = this.camera.position;
		const ground = this.heightAt(p.x, -p.z);
		if (ground !== null && p.y < ground + 1.5) p.y = ground + 1.5;
		this.camera.lookAt(p.clone().add(fwd));
	}

	// Choose the detail level of each chunk from its distance to the camera. Hide chunks outside the view.
	// Draw the scene as the sea plane reflects it (before the frame). Not in the top view, under the water, or without the sea.
	// The terrain chunks of the mirror image show; the clutter does not (it costs much and shows little).
	// shortcut: the objects are the ones of the main view, so an object above the top of the view has no reflection. Cull the objects for the mirror view if the user sees it.
	private renderReflection() {
		const on = this.env.sea && this.env.reflect && !this.ortho && !!this.sea.parent && this.camera.position.y > 0.05;
		waterUniforms.uReflOn.value = on ? 1 : 0;
		if (!on) return;
		const shown = this.chunks.map((c) => c.mesh.visible);
		for (const c of this.chunks) c.mesh.visible = !!c.refl;
		this.sea.visible = false;
		this.clutter.group.visible = false;
		const noReflect = this.scene.children.filter((o) => o.userData.noReflect && o.visible);
		for (const o of noReflect) o.visible = false;
		this.reflector.onBeforeRender(this.renderer, this.scene, this.camera, this.reflector.geometry, this.reflector.material as THREE.Material, null as unknown as THREE.Group);
		this.chunks.forEach((c, i) => (c.mesh.visible = shown[i]));
		this.sea.visible = true;
		this.clutter.group.visible = true;
		for (const o of noReflect) o.visible = true;
		const m = (this.reflector.material as THREE.ShaderMaterial).uniforms.textureMatrix.value as THREE.Matrix4;
		waterUniforms.uReflMat.value.multiplyMatrices(m, this.reflectorInverse);
	}

	private updateChunks() {
		const t = this.terrain;
		if (!t) return;
		const view = this.view;
		view.updateMatrixWorld();
		this.frustum.setFromProjectionMatrix(new THREE.Matrix4().multiplyMatrices(view.projectionMatrix, view.matrixWorldInverse));
		const span = Math.min(CHUNK, t.ncols - 1) * t.cell;
		const mirror = new THREE.Box3();
		for (const c of this.chunks) {
			c.mesh.visible = this.frustum.intersectsBox(c.box);
			// The mirror image of the chunk at 0 m: the reflection camera sees the chunk where the view camera sees this box.
			mirror.min.set(c.box.min.x, -c.box.max.y, c.box.min.z);
			mirror.max.set(c.box.max.x, -c.box.min.y, c.box.max.z);
			c.refl = !this.ortho && c.box.min.y < this.camera.position.y && this.frustum.intersectsBox(mirror);
			if (!c.mesh.visible && !c.refl) continue;
			const d = this.ortho ? c.box.distanceToPoint(this.camera.position.clone().setY(c.box.max.y)) : Math.min(c.box.distanceToPoint(this.camera.position), mirror.distanceToPoint(this.camera.position));
			const level = Math.min(this.lods.length - 1, Math.max(0, Math.floor(Math.log2(Math.max(1, d / (span * 0.75))))));
			c.mesh.geometry = this.lods[level];
			const u = c.mesh.material.uniforms;
			u.uStep.value = 2 ** level;
			u.uSkirt.value = 2 ** level * t.cell * 4;
		}
	}
}
