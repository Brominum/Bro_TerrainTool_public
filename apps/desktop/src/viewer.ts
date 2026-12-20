// 3D terrain viewer. Data stays in Arma units: x east, y north, z up. Only this file converts to Three.js:
// Arma x = Three x, Arma z (height) = Three y, Arma y (north) = Three -z.
import * as THREE from "three";
import type { Dds, Picture, Terrain } from "./data";
import type { Model, ModelLibrary } from "./models";
import type { ObjectStore } from "./store";
import { DEFAULT_ENV, DEFAULT_LATITUDE, farShadowUniforms, fogUniforms, groundUniforms, skyLook, SURFACE_ORDER, windUniforms, withFog, type Environment } from "./env";
import { dayOfYear, DEFAULT_LIGHT, exposure, groundAdapt, lightAt, meanLuminance, sunVector, type WorldLight } from "./lighting";
import { Post } from "./post";
import { codeName, held, is } from "./keys";
import { onSettings, setting } from "./settings";
import { toThree } from "./transform";
import { Clutter, type ClutterItem } from "./clutter";
import { Reflector } from "three/examples/jsm/objects/Reflector.js";
import { Sky } from "three/examples/jsm/objects/Sky.js";
import { SEA_COLOR, waterMaterial, waterUniforms } from "./water";
import type { CutGrid } from "./cutter";
import { ObjectGrid, type Bucket } from "./cells";
import { analysisCells, DEFAULT_SHAPE, OutsideField, rayRanges, ringMesh, tintMatrix3, toLinear, type OutsideShape, type Tint, type ViewSample } from "./outside";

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

interface ObjectGroup {
	model: number;
	high: THREE.InstancedMesh;
	low: THREE.InstancedMesh;
	// Object ID of each instance in the last update.
	highIds: number[];
	lowIds: number[];
	// Model offset (see Model.offset).
	offset: number[];
	radius: number;
	near: number;
	// Grid cell key (ObjectGrid.key) and the object IDs in that cell: the cells of this model in Viewer.grid.
	cells: Map<number, Bucket>;
}

function instanced(geometry: THREE.BufferGeometry, materials: THREE.Material[], capacity: number, name: string): THREE.InstancedMesh {
	const mesh = new THREE.InstancedMesh(geometry, materials, capacity);
	// The viewer selects the visible instances itself.
	mesh.frustumCulled = false;
	// Helpers (the roadway of a clutter cutter, see models.ts) are not in the game view: no shadow.
	mesh.castShadow = mesh.receiveShadow = !materials.some((m) => m.userData.helper);
	mesh.count = 0;
	mesh.name = name;
	// Decals: a smaller decal draws later (see decalRank in models.ts). Flat decals do not write depth, so the draw order decides.
	// They draw after the roads and before all other blended faces (see SURFACE_ORDER in env.ts).
	const rank = Math.max(0, ...materials.map((m) => m.userData.decal ?? 0));
	mesh.renderOrder = materials.some((m) => m.userData.surface) ? SURFACE_ORDER.decal + rank : rank;
	return mesh;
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

type TerrainUniforms = Record<string, THREE.IUniform>;
export type TerrainMaterial = THREE.MeshLambertMaterial & { uniforms: TerrainUniforms };

// The terrain chunks are Lambert materials (sun, shadows, fog), with the height texture in the vertex shader.
const TERRAIN_COMMON = /* glsl */ `
uniform sampler2D uHeight;
uniform ivec2 uSize;
uniform vec2 uOffset;
uniform float uStep;
uniform float uCell;
uniform float uSkirt;
varying vec2 vTUv;
varying vec2 vWorld;
varying float vH;
varying float vUpN;
float hAt(ivec2 c) {
	c = clamp(c, ivec2(0), uSize - 1);
	// The texture row 0 is the north row. c.y counts from the south.
	return texelFetch(uHeight, ivec2(c.x, uSize.y - 1 - c.y), 0).r;
}`;

const TERRAIN_NORMAL = /* glsl */ `
ivec2 tcN = min(ivec2(uOffset + position.xz * uStep), uSize - 1);
vec3 objectNormal = normalize(vec3(hAt(tcN - ivec2(1, 0)) - hAt(tcN + ivec2(1, 0)), 2.0 * uCell, hAt(tcN + ivec2(0, 1)) - hAt(tcN - ivec2(0, 1))));
vUpN = objectNormal.y;`;

// Skirt vertices (position.y = 1) go down to hide the gaps between chunks of different detail.
const TERRAIN_POSITION = /* glsl */ `
ivec2 tc = min(ivec2(uOffset + position.xz * uStep), uSize - 1);
float th = hAt(tc);
vec2 tm = vec2(tc) * uCell;
vec3 transformed = vec3(tm.x, th - position.y * uSkirt, -tm.y);
vH = th;
vWorld = tm;
vTUv = vec2(tm.x / (float(uSize.x) * uCell), 1.0 - tm.y / (float(uSize.y) * uCell));`;

// Ground detail textures near the camera (Arma shows the layer textures of layers.cfg near the camera, colored by the satellite image).
// uIds holds the layer of each mask texel (255: none). The 4 nearest texels blend, so the layer borders are soft.
// The fade distances are viewport settings (default 10 m to 65 m, as in Arma). shortcut: the scale (texture layer size / repeat of the layer RVMAT) is assumed, not checked in the game.
// WebView2 (ANGLE, D3D11) has 16 textures in a fragment shader. The terrain uses 7 more: the satellite drape, the full resolution window,
// the mask, the layer ids, the mid detail, the shadow map, and the far shadows. So the layer textures are in 2 texture arrays (see
// detailArrays), not one texture each: the count of layers has no limit (the layer ids go to 254).
// Mid detail texture (midDetailTexture of the world): one tile is MID_TILE meters, it fades out between the MID_FADE distances.
// shortcut: the tile size and the fade are guesses, not measured in the game. Make them settings if they look wrong.
const MID_TILE = 40;
const MID_FADE = [1500, 2000];
// Opacity of the mid detail (1 was too strong, 0.7 too weak for the user).
const MID_OPACITY = 0.8;
const DETAIL_COMMON = /* glsl */ `
uniform float uDetailOn;
uniform sampler2D uIds;
uniform float uDetailScale;
uniform vec2 uBlend;
uniform float uSatTint;
uniform float uDiffuse;
uniform vec2 uDetailFade;
uniform sampler2D uMid;
uniform float uMidOn;
uniform mediump sampler2DArray uL1;
uniform mediump sampler2DArray uL5;
// Bit (id % 32) of uL5Bits[id / 32]: the layer is in the DXT5 array uL5, else in the DXT1 array uL1. uLayers: the count of layers.
uniform uint uL5Bits[8];
uniform int uLayers;
varying vec2 vWorld;
bool inL5(int id) {
	return ((uL5Bits[id >> 5] >> uint(id & 31)) & 1u) == 1u;
}
vec3 layerColor(int id, vec2 uv, vec2 gx, vec2 gy) {
	if (id >= uLayers) return vec3(-1.0);
	vec3 p = vec3(uv, float(id));
	return inL5(id) ? textureGrad(uL5, p, gx, gy).rgb : textureGrad(uL1, p, gx, gy).rgb;
}
// Mean color of a layer texture (its 1 x 1 mipmap).
vec3 layerMean(int id) {
	vec3 p = vec3(0.5, 0.5, float(id));
	return max(inL5(id) ? textureLod(uL5, p, 16.0).rgb : textureLod(uL1, p, 16.0).rgb, vec3(0.02));
}`;
// Mid detail (the off-map ground uses it too).
const MID_COLOR = /* glsl */ `
if (uDetailOn > 0.5 && uMidOn > 0.5) {
	// Mid detail: an overlay on the satellite image. The texture divided by its mean color (the 1 x 1 mipmap) changes the variation only,
	// not the mean brightness or color: a texture that is darker than 0.5 grey does not make the near ground darker.
	// It fades in linearly while the ground detail fades out, and fades out far away.
	float vd = length(vViewPosition);
	float mf = clamp((vd - uDetailFade.x) / (uDetailFade.y - uDetailFade.x), 0.0, 1.0) * (1.0 - smoothstep(${MID_FADE[0].toFixed(1)}, ${MID_FADE[1].toFixed(1)}, vd)) * ${MID_OPACITY.toFixed(2)};
	vec3 midMean = max(textureLod(uMid, vec2(0.5), 16.0).rgb, vec3(0.02));
	base *= mix(vec3(1.0), texture(uMid, vWorld / ${MID_TILE.toFixed(1)}).rgb / midMean, mf);
}`;
const DETAIL_COLOR = /* glsl */ `
${MID_COLOR}
if (uDetailOn > 0.5) {
	float fade = 1.0 - smoothstep(uDetailFade.x, uDetailFade.y, length(vViewPosition));
	if (fade > 0.0) {
		vec2 uv = vWorld * uDetailScale;
		vec2 gx = dFdx(uv);
		vec2 gy = dFdy(uv);
		vec2 ts = vec2(textureSize(uIds, 0));
		vec2 p = vTUv * ts - 0.5;
		vec2 f = fract(p);
		ivec2 i0 = ivec2(floor(p));
		// uSatTint on, as Arma 3: the satellite image gives the color, the layer texture divided by its mean color gives the variation only.
		// The variation is limited by terrainBlendMaxDarkenCoef and terrainBlendMaxBrightenCoef of the world (uBlend).
		// uSatTint off: the layer texture colors (times the diffuse value of the layer RVMAT) replace the satellite color.
		vec3 dc = vec3(0.0);
		float ws = 0.0;
		for (int k = 0; k < 4; k++) {
			ivec2 o = clamp(i0 + ivec2(k & 1, k >> 1), ivec2(0), ivec2(ts) - 1);
			float w = ((k & 1) == 1 ? f.x : 1.0 - f.x) * ((k >> 1) == 1 ? f.y : 1.0 - f.y);
			int id = int(texelFetch(uIds, o, 0).r * 255.0 + 0.5);
			vec3 c = layerColor(id, uv, gx, gy);
			if (c.r >= 0.0) {
				dc += w * (uSatTint > 0.5 ? c / layerMean(id) : c);
				ws += w;
			}
		}
		if (ws > 0.0 && uSatTint > 0.5) base *= mix(vec3(1.0), clamp(dc / ws, vec3(1.0 - uBlend.x), vec3(1.0 + uBlend.y)), fade * ws);
		else if (ws > 0.0) base = mix(base, dc / ws * uDiffuse, fade * ws);
	}
}`;
// The off-map ground (Viewer.setOffMap). With a satout: the satout color (times the tint matrix) with the ground texture as detail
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

// The look of the off-map ground (Viewer.setOffMap).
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

// The ground detail textures of the layers as 2 texture arrays: an array has one format and one size, so the DXT1 layers go into one
// array and the DXT5 layers into the other. Each array has a slot for each layer; the slots of the other format and of missing layers
// are grey (the shader does not read them). `used`: the layers that have a texture in an array.
// shortcut: an array has the size of its smallest layer (a larger layer uses its mipmap of that size), and a layer without a square
// mipmap of that size is not drawn. Ground textures are square powers of two, so this is fine; scale the mipmaps if a map needs it.
export function detailArrays(layers: (Dds | null)[]): { dxt1: THREE.CompressedArrayTexture; dxt5: THREE.CompressedArrayTexture; used: boolean[] } {
	const n = Math.max(1, layers.length);
	const used = layers.map(() => false);
	const make = (dxt5: boolean) => {
		const block = dxt5 ? 16 : 8;
		// Grey DXT block: RGB565 grey for both colors, all indices 0 (DXT5: opaque alpha first).
		const grey = Uint8Array.from([...(dxt5 ? [255, 255, 0, 0, 0, 0, 0, 0] : []), 0x10, 0x84, 0x10, 0x84, 0, 0, 0, 0]);
		const own = layers.map((d) => (d && d.dxt5 === dxt5 ? d : null));
		const sizes = own.flatMap((d) => (d ? [d.mips[0].width] : []));
		const size = Math.max(4, sizes.length ? Math.min(...sizes) : 4);
		const bytes = (s: number) => Math.max(1, s >> 2) ** 2 * block;
		// The mipmaps of each layer from the array size down to 4 x 4, or null.
		const src = own.map((d) => {
			const k = d ? d.mips.findIndex((m) => m.width === size && m.height === size) : -1;
			if (k < 0) return null;
			const mips = d!.mips.slice(k);
			for (let s = size, i = 0; s >= 4; s >>= 1, i++) if (mips[i]?.width !== s || mips[i].data.length < bytes(s)) return null;
			return mips;
		});
		src.forEach((m, i) => m && (used[i] = true));
		// WebGL needs mipmaps down to 1 x 1. PAA stops at 4 x 4: the smaller mipmaps repeat the first block of the last one (as ddsTexture).
		const mipmaps = [];
		for (let i = 0, s = size; ; i++, s >>= 1) {
			const b = bytes(s);
			const data = new Uint8Array(b * n);
			for (let l = 0; l < n; l++) {
				const m = src[l];
				if (m) data.set(m[Math.min(i, m.length - 1)].data.subarray(0, b), l * b);
				else for (let o = l * b; o < (l + 1) * b; o += block) data.set(grey, o);
			}
			mipmaps.push({ data, width: s, height: s });
			if (s === 1) break;
		}
		const t = new THREE.CompressedArrayTexture(mipmaps, size, size, n, dxt5 ? THREE.RGBA_S3TC_DXT5_Format : THREE.RGBA_S3TC_DXT1_Format);
		t.minFilter = THREE.LinearMipmapLinearFilter;
		t.magFilter = THREE.LinearFilter;
		t.wrapS = t.wrapT = THREE.RepeatWrapping;
		t.colorSpace = THREE.SRGBColorSpace;
		t.anisotropy = 8;
		t.needsUpdate = true;
		return t;
	};
	return { dxt1: make(false), dxt5: make(true), used };
}
const emptyLayers = detailArrays([]);

const flatTexture = (data: number[], format: THREE.PixelFormat) => {
	const t = new THREE.DataTexture(new Uint8Array(data), 1, 1, format);
	t.needsUpdate = true;
	return t;
};
const greyLayer = flatTexture([128, 128, 128, 255], THREE.RGBAFormat);
// Shared by all terrain chunks. Viewer.setDetail and setDetailIds fill them.
const detailUniforms: Record<string, THREE.IUniform> = {
	uDetailOn: { value: 0 },
	uIds: { value: flatTexture([255], THREE.RedFormat) },
	uDetailScale: { value: 5 / 64 },
	uBlend: { value: new THREE.Vector2(0.35, 0.35) },
	uSatTint: { value: 1 },
	uDiffuse: { value: 1 },
	uDetailFade: { value: new THREE.Vector2(10, 65) },
	uMid: { value: greyLayer },
	uMidOn: { value: 0 },
	uL1: { value: emptyLayers.dxt1 as THREE.Texture },
	uL5: { value: emptyLayers.dxt5 as THREE.Texture },
	uL5Bits: { value: new Uint32Array(8) },
	uLayers: { value: 0 },
};

// Full resolution satellite pixels around the camera (Viewer.setSatNear): the drape of the whole map has less pixels than the image.
// uNearRect: the window in drape coordinates (u0, v0, u1, v1). The window fades out at its border.
// The window texture is a ring buffer: it keeps the image pixel (x, y) at (x mod width, y mod height), so that a move of the window
// loads only the new strips. uNearScale: the image size divided by the texture size.
const nearUniforms: Record<string, THREE.IUniform> = {
	uSatNear: { value: greyLayer },
	uNearOn: { value: 0 },
	uNearRect: { value: new THREE.Vector4(0, 0, 1, 1) },
	uNearScale: { value: new THREE.Vector2(1, 1) },
};
// Overlays of the view (Viewer.setEnvironment sets them). uContour: the height between the contour lines in meters, 0 for no lines.
// uSlope: on (1 or 0), then the cosine of the largest and of the smallest slope angle. The ground in that slope range shows red.
const overlayUniforms: Record<string, THREE.IUniform> = {
	uContour: { value: 0 },
	uSlope: { value: new THREE.Vector3(0, 0, 1) },
};
const OVERLAY_COMMON = "\nuniform float uContour;\nuniform vec3 uSlope;\nvarying float vUpN;";
// Each fifth contour line is a major line (darker and wider). The lines fade out where they are nearer than about 3 pixels.
const OVERLAY_COLOR = /* glsl */ `
if (uSlope.x > 0.5 && vUpN <= uSlope.z && vUpN >= uSlope.y) base = mix(base, vec3(0.9, 0.05, 0.02), 0.6);
if (uContour > 0.0) {
	float cl = vH / uContour;
	float cw = max(fwidth(cl), 1e-5);
	float cd = abs(fract(cl + 0.5) - 0.5) / cw;
	bool major = abs(mod(floor(cl + 0.5), 5.0)) < 0.5;
	float line = (1.0 - smoothstep(major ? 1.0 : 0.5, major ? 2.0 : 1.5, cd)) * (1.0 - smoothstep(0.15, 0.35, cw));
	base = mix(base, major ? vec3(0.22, 0.1, 0.02) : vec3(0.35, 0.2, 0.06), line * (major ? 0.9 : 0.65));
}`;
const TERRAIN_COLOR = /* glsl */ `
float tt = clamp((vH - uRange.x) / max(uRange.y - uRange.x, 1.0), 0.0, 1.0);
vec3 base = uHasSat ? texture(uSat, vTUv).rgb : mix(vec3(0.09, 0.15, 0.05), vec3(0.52, 0.45, 0.33), tt);
if (uHasSat && uNearOn > 0.5) {
	vec2 nu = (vTUv - uNearRect.xy) / (uNearRect.zw - uNearRect.xy);
	vec2 ne = min(nu, 1.0 - nu);
	// The gradients of the coordinates before fract: the wrap of the ring buffer does not select a small mipmap (a seam line).
	vec2 nr = vTUv * uNearScale;
	vec3 nc = textureGrad(uSatNear, fract(nr), dFdx(nr), dFdy(nr)).rgb;
	base = mix(base, nc, clamp(min(ne.x, ne.y) / 0.05, 0.0, 1.0));
}
${DETAIL_COLOR}
if (uMaskAlpha > 0.0) {
	vec4 mk = texture(uMask, vTUv);
	base = mix(base, mk.rgb, mk.a * uMaskAlpha);
}
${OVERLAY_COLOR}
diffuseColor.rgb = base;`;

function terrainMaterial(u: TerrainUniforms): TerrainMaterial {
	const m = new THREE.MeshLambertMaterial({ side: THREE.DoubleSide }) as TerrainMaterial;
	m.uniforms = u;
	m.onBeforeCompile = (sh) => {
		Object.assign(sh.uniforms, u, detailUniforms, nearUniforms, overlayUniforms);
		sh.vertexShader = sh.vertexShader.replace("#include <common>", `#include <common>${TERRAIN_COMMON}`).replace("#include <beginnormal_vertex>", TERRAIN_NORMAL).replace("#include <begin_vertex>", TERRAIN_POSITION);
		sh.fragmentShader = sh.fragmentShader
			.replace("#include <common>", `#include <common>\nuniform sampler2D uSat;\nuniform bool uHasSat;\nuniform sampler2D uSatNear;\nuniform float uNearOn;\nuniform vec4 uNearRect;\nuniform vec2 uNearScale;\nuniform sampler2D uMask;\nuniform float uMaskAlpha;\nuniform vec2 uRange;\nvarying vec2 vTUv;\nvarying float vH;${OVERLAY_COMMON}${DETAIL_COMMON}`)
			.replace("#include <map_fragment>", TERRAIN_COLOR);
	};
	m.customProgramCacheKey = () => "terrain";
	return withFog(m);
}

// The depth material of a chunk for the shadow map: the same vertex positions.
function terrainDepth(u: TerrainUniforms): THREE.MeshDepthMaterial {
	const m = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking, side: THREE.DoubleSide });
	m.onBeforeCompile = (sh) => {
		Object.assign(sh.uniforms, u);
		sh.vertexShader = sh.vertexShader.replace("#include <common>", `#include <common>${TERRAIN_COMMON}`).replace("#include <begin_vertex>", TERRAIN_POSITION);
	};
	m.customProgramCacheKey = () => "terrain-depth";
	return m;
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

// The sky dome (Preetham sky of three.js) from the sun position, without clouds. Its values are about 8 times too bright for this view, so
// `uSkyScale` brings them down (the sun disc is cut at 4, so that the bloom stays small). At night `uSkyFloor` keeps the night color.
const SKY_SCALE = 0.12;
// The haze color is the fogColor of the lighting table times the exposure times this value. 0.5 matched the far hills of an Arma 3
// screenshot at 08:25 (the user, Nov 2026).
const HAZE_SCALE = 0.5;
function makeSky(): Sky {
	const sky = new Sky();
	const u = sky.material.uniforms;
	u.turbidity.value = 4;
	u.rayleigh.value = 1.5;
	u.mieCoefficient.value = 0.004;
	u.mieDirectionalG.value = 0.8;
	u.cloudCoverage.value = 0;
	u.showSunDisc.value = 1;
	u.uSkyScale = { value: SKY_SCALE };
	u.uSkyFloor = { value: new THREE.Color() };
	u.uSkyHaze = { value: new THREE.Color() };
	u.uSkyHazeK = { value: 0 };
	// The haze (skyLook in env.ts) is stronger near the horizon. The sun disc stays.
	sky.material.fragmentShader = sky.material.fragmentShader
		.replace("uniform float time;", "uniform float time;\nuniform float uSkyScale;\nuniform vec3 uSkyFloor;\nuniform vec3 uSkyHaze;\nuniform float uSkyHazeK;")
		.replace(
			"gl_FragColor = vec4( texColor, 1.0 );",
			"float skyF = uSkyHazeK * (0.7 + 0.3 * (1.0 - clamp(direction.y, 0.0, 1.0)));\nvec3 skyC = mix(texColor * uSkyScale, uSkyHaze, skyF) + sundiscColor * uSkyScale * skyF;\ngl_FragColor = vec4( min( max( skyC, uSkyFloor ), vec3( 4.0 ) ), 1.0 );",
		);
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
	onCursor?: (c: Cursor | null) => void;
	// Ground point below the mouse in the last frame.
	lastCursor: Cursor | null = null;
	onStats?: (fps: number, triangles: number, objectsDrawn: number) => void;
	private chunks: Chunk[] = [];
	private lods: THREE.BufferGeometry[] = [];
	private heightTex?: THREE.DataTexture;
	private satTex?: THREE.DataTexture;
	private maskTex?: THREE.DataTexture;
	private maskAlpha = 0;
	private preview?: THREE.Points;
	private objects = new THREE.Group();
	private clutter = new Clutter({
		heightAt: (x, y) => this.meshHeightAt(x, y),
		ids: () => {
			const t = this.terrain;
			const img = (detailUniforms.uIds.value as THREE.DataTexture).image;
			return t && img.data ? { w: img.width, h: img.height, data: img.data as Uint8Array, size: t.ncols * t.cell } : null;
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
	// True while the 2D mask view covers the 3D view. The view does not render.
	paused = false;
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
	private frames = 0;
	private fpsTime = performance.now();
	private frustum = new THREE.Frustum();

	constructor(private canvas: HTMLCanvasElement) {
		// Antialiasing is a setting of the start (Settings tab): the renderer cannot change it later.
		this.renderer = new THREE.WebGLRenderer({ canvas, antialias: setting("antialias") });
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
		const x = exposure(light, k, dir.y) * 2 ** e.ev * this.adapt;
		// Three.js divides the light by pi for a Lambert material. The view shows ground color x exposure x (sun x cos + sky light).
		const top = Math.max(...k.diffuse, 1e-9);
		this.sun.color.setRGB(k.diffuse[0] / top, k.diffuse[1] / top, k.diffuse[2] / top);
		this.sun.intensity = Math.PI * x * top;
		this.sun.castShadow = e.shadows;
		this.setSkyLight(k.ambient, k.mid, k.ground, Math.PI * x);
		const look = skyLook(el);
		this.updateSky(sunDir, el <= 0 ? look.sky : new THREE.Color(0, 0, 0), look.sky, look.skyHaze, 2 ** e.ev * this.adapt);
		if (!this.farMaterial.uniforms.uSun.value.equals(dir)) {
			this.farMaterial.uniforms.uSun.value.copy(dir);
			this.farDirty = true;
		}
		farShadowUniforms.uFarOn.value = e.shadows ? 1 : 0;
		this.sunDir.copy(dir);
		this.sea.visible = e.sea;
		detailUniforms.uDetailOn.value = this.detailReady && e.detail ? 1 : 0;
		(detailUniforms.uDetailFade.value as THREE.Vector2).set(Math.max(0, e.detailStart), Math.max(e.detailStart + 1, e.detailEnd));
		detailUniforms.uSatTint.value = e.detailTint ? 1 : 0;
		overlayUniforms.uContour.value = e.contours ? setting("contourStep") : 0;
		const [a0, a1] = [Math.min(e.slopeMin, e.slopeMax), Math.max(e.slopeMin, e.slopeMax)].map((a) => THREE.MathUtils.degToRad(Math.max(0, Math.min(90, a))));
		(overlayUniforms.uSlope.value as THREE.Vector3).set(e.slope ? 1 : 0, Math.cos(a1), Math.cos(a0));
		(this.scene.background as THREE.Color).copy(look.sky);
		fogUniforms.uFogColor.value.copy(look.sky);
		fogUniforms.uFogK.value = (Math.max(0, e.fogDensity) / 100) * 0.05;
		fogUniforms.uHazeK.value = e.haze ? 1 : 0;
		fogUniforms.uHaze.value.set(light.hazeBeta, light.hazeDecay, light.hazeBase);
		fogUniforms.uRayleigh.value.set(k.rayleigh[0] / 1000, k.rayleigh[1] / 1000, k.rayleigh[2] / 1000);
		fogUniforms.uHazeColor.value.setRGB(k.fog[0] * x * HAZE_SCALE, k.fog[1] * x * HAZE_SCALE, k.fog[2] * x * HAZE_SCALE);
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

	// The sky dome for a sun position. `scale` is the exposure change (2^EV).
	private updateSky(sunDir: THREE.Vector3, floor: THREE.Color, haze: THREE.Color, hazeK: number, scale: number) {
		const u = this.sky.material.uniforms;
		u.sunPosition.value.copy(sunDir);
		u.uSkyFloor.value.copy(floor).multiplyScalar(scale);
		u.uSkyHaze.value.copy(haze).multiplyScalar(scale);
		u.uSkyHazeK.value = hazeK;
		u.uSkyScale.value = SKY_SCALE * scale;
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
						uMask: { value: this.maskTex ?? null },
						uMaskAlpha: { value: this.maskTex ? this.maskAlpha : 0 },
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
		this.buildOffMap();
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
		// The outside ground uses the heights of the rays (analysisCells from the border) and the edge heights.
		const a = analysisCells(this.outsideLength) + 1;
		if (this.offMap && (r[0] < a || r[1] < a || r[2] > t.ncols - a || r[3] > t.nrows - a)) this.outsideDirty = true;
		if (!this.heightsHeld) {
			if (this.outsideDirty) this.outsideLater();
			this.onHeights?.();
		}
	}
	private outsideDirty = false;

	// Start (true) or end (false) a height brush stroke. At the end, the far shadows, the clutter, and the roads update.
	holdHeights(on: boolean) {
		const was = this.heightsHeld;
		this.heightsHeld = on;
		if (on || !was) return;
		this.clutter.dirty();
		if (this.outsideDirty) this.outsideLater();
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

	// The exposure change for the brightness of the satellite image (see groundAdapt). 1: no image.
	private adapt = 1;

	setSatellite(p: Picture) {
		this.adapt = groundAdapt(meanLuminance(p.rgba));
		this.setEnvironment(this.env);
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

	// Full resolution satellite pixels around the camera: rect is x, y, w, h in pixels of the image (rgba has w x h pixels), size is the
	// image size. Null removes them.
	setSatNear(p: { rect: [number, number, number, number]; size: [number, number]; rgba: Uint8Array } | null) {
		let tex = nearUniforms.uSatNear.value as THREE.DataTexture;
		if (!p) {
			nearUniforms.uNearOn.value = 0;
			this.nearRect = undefined;
			this.redraw();
			return;
		}
		const [x, y, w, h] = p.rect;
		if (tex === greyLayer || tex.image.width !== w || tex.image.height !== h) {
			if (tex !== greyLayer) tex.dispose();
			tex = new THREE.DataTexture(new Uint8Array(w * h * 4), w, h, THREE.RGBAFormat);
			tex.colorSpace = THREE.SRGBColorSpace;
			tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
			tex.magFilter = THREE.LinearFilter;
			tex.minFilter = THREE.LinearMipmapLinearFilter;
			tex.generateMipmaps = true;
			tex.anisotropy = this.renderer.capabilities.getMaxAnisotropy();
			nearUniforms.uSatNear.value = tex;
		}
		// All pixels change: one full upload.
		this.nearCopy(tex, x, y, w, h, p.rgba);
		tex.needsUpdate = true;
		this.nearPlace(p.rect, p.size);
	}

	// Move the full resolution window to rect (image pixels) and load only the new parts (image pixels x, y, w, h and their RGBA rows).
	// The parts must cover all pixels of rect that are not in the old window.
	moveSatNear(rect: [number, number, number, number], size: [number, number], parts: { x: number; y: number; w: number; h: number; rgba: Uint8Array }[]) {
		const tex = nearUniforms.uSatNear.value as THREE.DataTexture;
		if (tex === greyLayer || tex.image.width !== rect[2] || tex.image.height !== rect[3]) return;
		for (const q of parts) this.nearUpload(tex, q.x, q.y, q.w, q.h, q.rgba);
		this.nearPlace(rect, size);
	}

	// The window of setSatNear in image pixels (x, y, w, h), or undefined.
	nearRect?: [number, number, number, number];

	private nearPlace(rect: [number, number, number, number], size: [number, number]) {
		const [x, y, w, h] = rect;
		this.nearRect = [...rect];
		(nearUniforms.uNearRect.value as THREE.Vector4).set(x / size[0], y / size[1], (x + w) / size[0], (y + h) / size[1]);
		(nearUniforms.uNearScale.value as THREE.Vector2).set(size[0] / w, size[1] / h);
		nearUniforms.uNearOn.value = 1;
		this.redraw();
	}

	// The parts of the image rectangle (x, y, w, h) in the ring buffer: the texture position (tx, ty) and the rectangle in the source rows
	// (sx, sy, pw, ph). A rectangle that crosses the wrap gives up to four parts.
	private nearParts(W: number, H: number, x: number, y: number, w: number, h: number): { tx: number; ty: number; sx: number; sy: number; pw: number; ph: number }[] {
		const out: { tx: number; ty: number; sx: number; sy: number; pw: number; ph: number }[] = [];
		for (let y0 = y; y0 < y + h; ) {
			const ty = ((y0 % H) + H) % H;
			const ph = Math.min(y + h - y0, H - ty);
			for (let x0 = x; x0 < x + w; ) {
				const tx = ((x0 % W) + W) % W;
				const pw = Math.min(x + w - x0, W - tx);
				out.push({ tx, ty, sx: x0 - x, sy: y0 - y, pw, ph });
				x0 += pw;
			}
			y0 += ph;
		}
		return out;
	}

	// Copy image pixels into the CPU data of the ring buffer (for a full upload, for example after a new texture).
	private nearCopy(tex: THREE.DataTexture, x: number, y: number, w: number, h: number, rgba: Uint8Array) {
		const W = tex.image.width;
		const data = tex.image.data as Uint8Array;
		for (const q of this.nearParts(W, tex.image.height, x, y, w, h)) {
			for (let r = 0; r < q.ph; r++) {
				const o = ((q.sy + r) * w + q.sx) * 4;
				data.set(rgba.subarray(o, o + q.pw * 4), ((q.ty + r) * W + q.tx) * 4);
			}
		}
	}

	// Copy image pixels into the ring buffer and send them to the GPU: one upload for each part, not one for each row.
	private nearUpload(tex: THREE.DataTexture, x: number, y: number, w: number, h: number, rgba: Uint8Array) {
		this.nearCopy(tex, x, y, w, h, rgba);
		// A texture with a full upload that waits gets the CPU data then.
		if (!this.uploaded(tex)) return;
		const src = new THREE.DataTexture(rgba, w, h, THREE.RGBAFormat);
		for (const q of this.nearParts(tex.image.width, tex.image.height, x, y, w, h)) {
			this.renderer.copyTextureToTexture(src, tex, new THREE.Box2(new THREE.Vector2(q.sx, q.sy), new THREE.Vector2(q.sx + q.pw, q.sy + q.ph)), new THREE.Vector2(q.tx, q.ty));
		}
	}

	// True when the texture is on the GPU and no full upload waits. Then a part of it can go to the GPU alone (copyTextureToTexture).
	private uploaded(tex: THREE.Texture): boolean {
		const p = this.renderer.properties;
		return p.has(tex) && (p.get(tex) as { __version?: number }).__version === tex.version;
	}

	// Change a part of the full resolution window (x, y, w, h in pixels of the image, the part outside nearRect is not used).
	patchSatNear(x: number, y: number, w: number, h: number, rgba: Uint8Array) {
		const tex = nearUniforms.uSatNear.value as THREE.DataTexture;
		const n = this.nearRect;
		if (!n || tex === greyLayer) return;
		// The window can have moved since the request: use only the pixels that are in it now.
		const [x0, y0] = [Math.max(x, n[0]), Math.max(y, n[1])];
		const [x1, y1] = [Math.min(x + w, n[0] + n[2]), Math.min(y + h, n[1] + n[3])];
		if (x1 <= x0 || y1 <= y0) return;
		const [cw, ch] = [x1 - x0, y1 - y0];
		const part = cw === w && ch === h ? rgba : new Uint8Array(cw * ch * 4);
		if (part !== rgba) for (let r = 0; r < ch; r++) part.set(rgba.subarray(((y0 - y + r) * w + (x0 - x)) * 4, ((y0 - y + r) * w + (x0 - x) + cw) * 4), r * cw * 4);
		this.nearUpload(tex, x0, y0, cw, ch, part);
		this.redraw();
	}

	// Change a part of the satellite or mask drape (pixels of the drape texture, RGBA rows). Only this rectangle goes to the GPU again,
	// in one upload (an upload for each row is slow on a large texture).
	patchDrape(which: "sat" | "mask", x: number, y: number, w: number, h: number, rgba: Uint8Array) {
		const tex = which === "sat" ? this.satTex : this.maskTex;
		if (!tex) return;
		const W = tex.image.width;
		const data = tex.image.data as Uint8Array;
		for (let r = 0; r < h; r++) data.set(rgba.subarray(r * w * 4, (r + 1) * w * 4), ((y + r) * W + x) * 4);
		if (this.uploaded(tex)) this.renderer.copyTextureToTexture(new THREE.DataTexture(rgba, w, h, THREE.RGBAFormat), tex, null, new THREE.Vector2(x, y));
		else tex.needsUpdate = true;
		this.redraw();
	}

	// Fill preview: one point for each object on the ground. Null removes it. xy has x and y (local meters) for each point.
	setPreview(xy: ArrayLike<number> | null, stride = 2) {
		if (this.preview) {
			this.scene.remove(this.preview);
			this.preview.geometry.dispose();
			this.preview = undefined;
		}
		if (!xy) return;
		const n = Math.floor(xy.length / stride);
		const pos = new Float32Array(n * 3);
		for (let i = 0; i < n; i++) {
			const [x, y] = [xy[i * stride], xy[i * stride + 1]];
			pos.set([x, (this.heightAt(x, y) ?? 0) + 0.5, -y], i * 3);
		}
		const g = new THREE.BufferGeometry();
		g.setAttribute("position", new THREE.BufferAttribute(pos, 3));
		this.preview = new THREE.Points(g, new THREE.PointsMaterial({ color: 0xffe040, size: 3, sizeAttenuation: false }));
		this.preview.frustumCulled = false;
		this.scene.add(this.preview);
	}

	// Off-map ground (see outside.ts): a ring around the map, out to 2 map sizes. With synthesis on, hills between the low and high
	// heights of the rays of the map border; else the edge heights continue straight out. With a satout texture, the satout gives the
	// color and the ground texture (Layer0 of OutsideTerrain) gives the detail near the camera, as on the map. Without a satout, the
	// ground texture shows (the selected mask layer). Null: no ring.
	// The heights are on the CPU: a change of the heights near the border makes the ring again (at the end of a brush stroke).
	setOffMap(o: OffMapLook | null) {
		this.offMapSet = o;
		this.buildOffMap();
	}
	private offMapSet: OffMapLook | null = null;
	private offMap?: THREE.Mesh;
	private outsideShape: OutsideShape = DEFAULT_SHAPE;
	private outsideLength = 300;
	private outsideTimer = 0;
	// The heights outside the map (null: no ring). The satout match and the ground pick use it.
	outsideField: OutsideField | null = null;
	// The tint of the satout (a uniform: no new ring).
	private outsideTint = { value: new THREE.Matrix3() };

	// The shape of the outside ground, and analysisLength of OutsideTerrain (the ray length, see analysisCells).
	setOutsideShape(shape: OutsideShape, analysisLength: number) {
		if (JSON.stringify(shape) === JSON.stringify(this.outsideShape) && analysisLength === this.outsideLength) return;
		this.outsideShape = { ...shape };
		this.outsideLength = analysisLength;
		this.buildOffMap();
	}

	setOutsideTint(t: Tint) {
		this.outsideTint.value.copy(tintMatrix3(t));
	}

	// Make the ring again a short time after the last call (height edits near the border).
	private outsideLater() {
		window.clearTimeout(this.outsideTimer);
		this.outsideTimer = window.setTimeout(() => this.buildOffMap(), 300);
	}

	private buildOffMap() {
		window.clearTimeout(this.outsideTimer);
		this.outsideDirty = false;
		if (this.offMap) {
			this.scene.remove(this.offMap);
			this.offMap.geometry.dispose();
			(this.offMap.material as THREE.Material).dispose();
			this.offMap = undefined;
		}
		const t = this.terrain;
		const o = this.offMapSet;
		this.outsideField = null;
		if (!t || !o) return;
		const f = new OutsideField(t, rayRanges(t, analysisCells(this.outsideLength)), this.outsideShape);
		this.outsideField = f;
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
			uTint: this.outsideTint,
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
		this.offMap = new THREE.Mesh(g, withFog(mat));
		this.offMap.frustumCulled = false;
		this.offMap.receiveShadow = true;
		this.scene.add(this.offMap);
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

	// Layer of each mask texel for the ground detail (255: none), w x h, row 0 is the north row. With x and y: a part of the texture.
	setDetailIds(w: number, h: number, ids: Uint8Array, x?: number, y?: number) {
		let tex = detailUniforms.uIds.value as THREE.DataTexture;
		if (x === undefined || y === undefined) {
			tex.dispose();
			tex = new THREE.DataTexture(ids, w, h, THREE.RedFormat);
			// One byte for each texel: rows are not padded to 4 bytes.
			tex.unpackAlignment = 1;
			detailUniforms.uIds.value = tex;
		} else {
			const W = tex.image.width;
			const data = tex.image.data as Uint8Array;
			for (let r = 0; r < h; r++) {
				data.set(ids.subarray(r * w, (r + 1) * w), (y + r) * W + x);
				// Three.js counts the update ranges in RGBA components; the texture has 1.
				tex.addUpdateRange(((y + r) * W + x) * 4, w * 4);
			}
		}
		tex.needsUpdate = true;
		this.clutter.dirty();
		this.redraw();
	}

	// Clutter of each ground detail layer (see clutter.ts), null for none. It shows with the ground detail.
	setClutter(c: { layers: ClutterItem[][]; grid?: number | null } | null, lib?: ModelLibrary, onMissing?: (models: string[]) => void) {
		this.clutter.set(c, lib, onMissing);
	}

	// Show the layer mask over the terrain with an opacity from 0 to 1. Null removes it. The mask covers the terrain like the satellite image.
	setMaskOverlay(p: Picture | null, alpha: number) {
		this.maskTex?.dispose();
		this.maskTex = undefined;
		if (p) {
			this.maskTex = new THREE.DataTexture(p.rgba, p.width, p.height, THREE.RGBAFormat);
			this.maskTex.colorSpace = THREE.SRGBColorSpace;
			this.maskTex.magFilter = THREE.NearestFilter;
			this.maskTex.minFilter = THREE.NearestFilter;
			this.maskTex.needsUpdate = true;
		}
		for (const c of this.chunks) c.mesh.material.uniforms.uMask.value = this.maskTex ?? null;
		this.setMaskAlpha(alpha);
	}

	// The opacity of the mask over the satellite image.
	setMaskAlpha(alpha: number) {
		this.maskAlpha = alpha;
		for (const c of this.chunks) c.mesh.material.uniforms.uMaskAlpha.value = this.maskTex ? alpha : 0;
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
		const drop = (groups: Iterable<ObjectGroup>) => {
			for (const g of groups) {
				this.objects.remove(g.high, g.low);
				g.high.dispose();
				g.low.dispose();
			}
		};
		// Another store or another library came while the models loaded: they make their own meshes.
		if (st !== this.store || lib !== this.lib) return drop(next.values());
		drop(this.groups.values());
		this.groups = next;
		this.failed = failed;
		// Models that were added while the new meshes loaded get their meshes now, and all objects go to the cells of their positions.
		const ids = new Int32Array(st.count);
		for (let id = 0, n = 0; id < st.size; id++) if (st.model[id] >= 0) ids[n++] = id;
		await this.refresh(ids);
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

	// Make the meshes of a model into `into` (the groups of the view, or the next groups of setLibrary).
	private async makeGroup(model: number, into = this.groups, failed = this.failed) {
		const name = this.store!.models[model];
		let high: { geometry: THREE.BufferGeometry; materials: THREE.Material[] } = { geometry: box, materials: [withFog(new THREE.MeshLambertMaterial({ color: new THREE.Color().setHSL(hue(name), 0.7, 0.5) }))] };
		let low = high;
		let offset = [0, 0, 0];
		if (this.lib) {
			const [h, l] = await Promise.all([this.lib.model(name), this.lib.model(name, true)]);
			if (h.error) failed.push(h);
			high = h;
			offset = h.offset;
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
		into.set(model, { model, offset, high: make(high), low: make(low), highIds: [], lowIds: [], radius, near: clamp(radius * NEAR, NEAR_LIMITS), cells: this.grid.cells(model) });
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
		const c = this.view.position;
		const sphere = new THREE.Sphere();
		const cellBox = new THREE.Box3();
		const hidden = st.layers.map((l) => !l.visible);
		let drawn = 0;
		for (const g of this.groups.values()) {
			g.highIds.length = 0;
			g.lowIds.length = 0;
			const far = this.drawDist;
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
		this.objectsDrawn = drawn;
		if (this.boxesDirty) this.updateSelectionBoxes();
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

	// The object under a screen position (-1 to 1), from the instances in the last update. Null when there is none.
	// `ok` skips the objects that it gives false for (the ray goes through them).
	objectAt(ndc: THREE.Vector2, ok?: (id: number) => boolean): number | null {
		const ray = new THREE.Raycaster();
		ray.setFromCamera(ndc, this.view);
		const meshes: THREE.Object3D[] = [];
		for (const g of this.groups.values()) meshes.push(g.high, g.low);
		// The raycast uses the bounding sphere of all instances. The instances change, so compute it again.
		for (const m of meshes as THREE.InstancedMesh[]) m.boundingSphere = null;
		for (const hit of ray.intersectObjects(meshes, false)) {
			const g = [...this.groups.values()].find((x) => x.high === hit.object || x.low === hit.object);
			const id = g && hit.instanceId !== undefined ? (hit.object === g.high ? g.highIds : g.lowIds)[hit.instanceId] : undefined;
			if (id !== undefined && (!ok || ok(id))) return id;
		}
		return null;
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

	pick(ndc: THREE.Vector2): Cursor | null {
		const t = this.terrain;
		if (!t) return null;
		const ray = new THREE.Raycaster();
		ray.setFromCamera(ndc, this.view);
		const o = ray.ray.origin;
		const d = ray.ray.direction;
		const above = (s: number) => {
			const h = this.heightAt(o.x + d.x * s, -(o.z + d.z * s));
			return h === null ? null : o.y + d.y * s - h;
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
			return { x, y, h: this.heightAt(x, y) ?? 0 };
		}
		return null;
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

	private readSamples(band: number): ViewSample[] {
		const f = this.outsideField;
		if (!f) return [];
		const gl = this.renderer.getContext();
		const [W, H] = [gl.drawingBufferWidth, gl.drawingBufferHeight];
		const px = new Uint8Array(W * H * 4);
		this.renderer.setRenderTarget(null);
		gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, px);
		const lin = Float32Array.from({ length: 256 }, (_, i) => toLinear(i / 255));
		const ray = new THREE.Raycaster();
		const ndc = new THREE.Vector2();
		const out: ViewSample[] = [];
		const [nx, ny] = [64, 36];
		const sea = this.env.sea;
		for (let gy = 0; gy < ny; gy++) {
			for (let gx = 0; gx < nx; gx++) {
				ndc.set(((gx + 0.5) / nx) * 2 - 1, ((gy + 0.5) / ny) * 2 - 1);
				ray.setFromCamera(ndc, this.view);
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
			const h = this.heightAt(x, y) ?? f.heightAt(x, y);
			return { x, y, h, above: o.y + d.y * s - h };
		};
		const max = this.view.far;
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

	private resize() {
		const w = this.canvas.clientWidth;
		const h = this.canvas.clientHeight;
		if (!w || !h) return;
		// The UI size (Settings tab) changes the pixel ratio of the window, and the view size in CSS pixels with it.
		if (this.renderer.getPixelRatio() !== window.devicePixelRatio) this.renderer.setPixelRatio(window.devicePixelRatio);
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
			if (this.ortho) {
				this.orthoHalf = Math.max(10, Math.min(20000, this.orthoHalf * (e.deltaY < 0 ? 0.8 : 1.25)));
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
		if (limit && now - this.last < 1000 / limit - 2) return;
		const dt = Math.min(0.1, (now - this.last) / 1000);
		this.last = now;
		if (this.paused) return;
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
		if (this.sampleWait) {
			const done = this.sampleWait;
			this.sampleWait = undefined;
			done(this.readSamples(this.sampleBand));
		}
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

	// Camera position (local meters) and heading (radians, 0 is north, counterclockwise), for the marker of the 2D view.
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
