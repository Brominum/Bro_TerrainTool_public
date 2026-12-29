// The materials of the terrain chunks: the shaders, and the uniforms that all chunks share (ground detail, satellite window, overlays).
import * as THREE from "three";
import type { Dds } from "./data";
import { withFog } from "./env";

export type TerrainUniforms = Record<string, THREE.IUniform>;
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
// uIds holds the palette index of each mask texel (255: none). uPalette has one texel for each index: the mask color (rgb, linear) and
// the layer of the ground detail (a, 255: none). The 4 nearest texels blend, so the layer borders are soft.
// The fade distances are viewport settings (default 10 m to 65 m, as in Arma). shortcut: the scale (texture layer size / repeat of the layer RVMAT) is assumed, not checked in the game.
// WebView2 (ANGLE, D3D11) has 16 textures in a fragment shader. The terrain uses 7 more: the satellite drape, the full resolution window,
// the mask palette, the mask indices, the mid detail, the shadow map, and the far shadows. So the layer textures are in 2 texture arrays (see
// detailArrays), not one texture each: the count of layers has no limit (the layer ids go to 254).
// Mid detail texture (midDetailTexture of the world): one tile is MID_TILE meters.
// shortcut: the tile size is a guess, not measured in the game. Make it a setting if it looks wrong.
const MID_TILE = 40;
// The layer texture near the camera, as the terrain shader of the game (read from a captured frame). `sat`: the satellite color,
// `co`: the layer color, `mean`: the mean color of the layer (its last mipmap), `lim`: terrainBlendMaxDarkenCoef and
// terrainBlendMaxBrightenCoef of the world. With 1 and 0 the result is the layer color. With other values, a satellite color that is
// darker than the layer makes the result darker, and a brighter one makes it brighter.
export const LAYER_BLEND = /* glsl */ `
vec3 layerBlend(vec3 sat, vec3 co, vec3 mean, vec2 lim) {
	vec3 k = sat * clamp(1.0 / (sat + mean + 0.001), 1.0, 10.0);
	return co * (co + (1.0 - co) * (max(k, vec3(lim.x)) + min(k, vec3(lim.y))));
}`;
const DETAIL_COMMON = /* glsl */ `
uniform float uDetailOn;
uniform sampler2D uIds;
uniform sampler2D uPalette;
uniform float uMaskAlpha;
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
varying vec2 vWorld;${LAYER_BLEND}
// The palette index of a mask texel.
int maskIndex(ivec2 o) {
	return int(texelFetch(uIds, clamp(o, ivec2(0), textureSize(uIds, 0) - 1), 0).r * 255.0 + 0.5);
}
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
// Mid detail (the off-map ground uses it too). As in the game: the satellite color x 2 x the raw texture value (no sRGB decode), at all
// distances. A texture that is darker than 0.5 makes the ground darker: l_middle_mco.paa of Livonia has a mean of 0.34, so the ground of
// each map that uses it has 0.68 of the satellite color. The layer textures near the camera do not get the mid detail.
export const MID_COLOR = /* glsl */ `
if (uMidOn > 0.5) base *= 2.0 * sRGBTransferOETF(vec4(texture(uMid, vWorld / ${MID_TILE.toFixed(1)}).rgb, 1.0)).rgb;`;
const DETAIL_COLOR = /* glsl */ `
vec3 satColor = base;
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
		// uSatTint off, as Arma 3: the layer textures with the terrain blend of the world (layerBlend).
		// uSatTint on, not as Arma 3: the satellite image gives the color, the layer texture divided by its mean color gives the variation
		// only (limited by uBlend). It shows the satellite colors near the camera, for the satellite paint tools.
		vec3 dc = vec3(0.0);
		vec3 dm = vec3(0.0);
		float ws = 0.0;
		for (int k = 0; k < 4; k++) {
			float w = ((k & 1) == 1 ? f.x : 1.0 - f.x) * ((k >> 1) == 1 ? f.y : 1.0 - f.y);
			int id = int(texelFetch(uPalette, ivec2(maskIndex(i0 + ivec2(k & 1, k >> 1)), 0), 0).a + 0.5);
			vec3 c = layerColor(id, uv, gx, gy);
			if (c.r >= 0.0) {
				vec3 cm = layerMean(id);
				dc += w * (uSatTint > 0.5 ? c / cm : c);
				dm += w * cm;
				ws += w;
			}
		}
		if (ws > 0.0 && uSatTint > 0.5) base *= mix(vec3(1.0), clamp(dc / ws, vec3(1.0 - uBlend.x), vec3(1.0 + uBlend.y)), fade * ws);
		else if (ws > 0.0) base = mix(base, layerBlend(satColor, dc / ws, dm / ws, uBlend) * uDiffuse, fade * ws);
	}
}`;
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
export const emptyLayers = detailArrays([]);

const flatTexture = (data: number[], format: THREE.PixelFormat) => {
	const t = new THREE.DataTexture(new Uint8Array(data), 1, 1, format);
	t.needsUpdate = true;
	return t;
};
// See uPalette in DETAIL_COMMON. layers: the ground detail layer of each index, or null for no detail.
export function paletteTexture(colors: number[][], layers: Uint8Array | null): THREE.DataTexture {
	const data = new Float32Array(256 * 4);
	const c = new THREE.Color();
	for (let i = 0; i < 256; i++) {
		const [r, g, b] = colors[i] ?? [0, 0, 0];
		c.setRGB(r / 255, g / 255, b / 255, THREE.SRGBColorSpace);
		data.set([c.r, c.g, c.b, layers?.[i] ?? 255], i * 4);
	}
	const t = new THREE.DataTexture(data, 256, 1, THREE.RGBAFormat, THREE.FloatType);
	t.needsUpdate = true;
	return t;
}
export const greyLayer = flatTexture([128, 128, 128, 255], THREE.RGBAFormat);
// Shared by all terrain chunks. Viewer.setDetail, setMaskIds, and setPalette fill them.
export const detailUniforms: Record<string, THREE.IUniform> = {
	uDetailOn: { value: 0 },
	uIds: { value: flatTexture([255], THREE.RedFormat) },
	uPalette: { value: paletteTexture([], null) },
	uMaskAlpha: { value: 0 },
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

// Full resolution satellite pixels around the camera (satwindow.ts): the drape of the whole map has less pixels than the image.
// uNearRect: the window in drape coordinates (u0, v0, u1, v1). The window fades out at its border.
// The window texture is a ring buffer: it keeps the image pixel (x, y) at (x mod width, y mod height), so that a move of the window
// loads only the new strips. uNearScale: the image size divided by the texture size.
export const nearUniforms: Record<string, THREE.IUniform> = {
	uSatNear: { value: greyLayer },
	uNearOn: { value: 0 },
	uNearRect: { value: new THREE.Vector4(0, 0, 1, 1) },
	uNearScale: { value: new THREE.Vector2(1, 1) },
};
// Overlays of the view (Viewer.setEnvironment sets them). uContour: the height between the contour lines in meters, 0 for no lines.
// uSlope: on (1 or 0), then the cosine of the largest and of the smallest slope angle. The ground in that slope range shows red.
export const overlayUniforms: Record<string, THREE.IUniform> = {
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
	// The mean of 4 points in the screen pixel: the indices have no mipmaps, so one point flickers when the camera moves far away.
	vec2 ms = vec2(textureSize(uIds, 0));
	vec2 mx = dFdx(vTUv) * 0.25;
	vec2 my = dFdy(vTUv) * 0.25;
	vec4 mk = vec4(0.0);
	for (int k = 0; k < 4; k++) {
		int mi = maskIndex(ivec2(floor((vTUv + ((k & 1) == 1 ? mx : -mx) + ((k >> 1) == 1 ? my : -my)) * ms)));
		if (mi < 255) mk += vec4(texelFetch(uPalette, ivec2(mi, 0), 0).rgb, 1.0);
	}
	if (mk.a > 0.0) base = mix(base, mk.rgb / mk.a, mk.a * 0.25 * uMaskAlpha);
}
${OVERLAY_COLOR}
diffuseColor.rgb = base;`;

export function terrainMaterial(u: TerrainUniforms): TerrainMaterial {
	const m = new THREE.MeshLambertMaterial({ side: THREE.DoubleSide }) as TerrainMaterial;
	m.uniforms = u;
	m.onBeforeCompile = (sh) => {
		Object.assign(sh.uniforms, u, detailUniforms, nearUniforms, overlayUniforms);
		sh.vertexShader = sh.vertexShader.replace("#include <common>", `#include <common>${TERRAIN_COMMON}`).replace("#include <beginnormal_vertex>", TERRAIN_NORMAL).replace("#include <begin_vertex>", TERRAIN_POSITION);
		sh.fragmentShader = sh.fragmentShader
			.replace("#include <common>", `#include <common>\nuniform sampler2D uSat;\nuniform bool uHasSat;\nuniform sampler2D uSatNear;\nuniform float uNearOn;\nuniform vec4 uNearRect;\nuniform vec2 uNearScale;\nuniform vec2 uRange;\nvarying vec2 vTUv;\nvarying float vH;${OVERLAY_COMMON}${DETAIL_COMMON}`)
			.replace("#include <map_fragment>", TERRAIN_COLOR);
	};
	m.customProgramCacheKey = () => "terrain";
	return withFog(m);
}

// The depth material of a chunk for the shadow map: the same vertex positions.
export function terrainDepth(u: TerrainUniforms): THREE.MeshDepthMaterial {
	const m = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking, side: THREE.DoubleSide });
	m.onBeforeCompile = (sh) => {
		Object.assign(sh.uniforms, u);
		sh.vertexShader = sh.vertexShader.replace("#include <common>", `#include <common>${TERRAIN_COMMON}`).replace("#include <begin_vertex>", TERRAIN_POSITION);
	};
	m.customProgramCacheKey = () => "terrain-depth";
	return m;
}
