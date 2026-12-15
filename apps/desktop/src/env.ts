// Viewport environment: the date and the time of day (the light comes from the Arma 3 lighting table, see lighting.ts), the haze of
// the air, and the height fog as in Arma 3 (3DEN): density, base altitude, and decay. The haze and fog code goes into each material
// with withFog(), with shared uniforms.
import * as THREE from "three";
import { dayOfYear } from "./lighting";

export interface Environment {
	// Hour of the day, 0 to 24 (local solar time, 12 is noon).
	hour: number;
	// Date: month (1 to 12) and day. With the latitude of the map config, the date gives the sun path (as Arma 3).
	month: number;
	day: number;
	shadows: boolean;
	// Exposure change in EV (stops). 0 is the brightness of the game. +1 is two times brighter.
	ev: number;
	// Use the lighting table and the haze of CAWorld (vanilla Arma 3), not the ones of the map world. The latitude stays.
	defaultLight: boolean;
	// The haze of the air (hazeBaseBeta0 of the world and the Rayleigh values of the lighting table). Off: only the fog.
	haze: boolean;
	// Fog density in percent (0 to 10), base altitude in meters (also below 0), decay in percent (0 to 1) for each meter above the base.
	fogDensity: number;
	fogBase: number;
	fogDecay: number;
	// Post effects: ambient occlusion and bloom (see post.ts).
	ao: boolean;
	bloom: boolean;
	// Show a water plane at 0 m (the sea level of Arma 3).
	sea: boolean;
	// The sea reflects the terrain and the objects (one more draw of the scene at half size). Off: it reflects the sky color only.
	reflect: boolean;
	// Ground detail textures of layers.cfg near the camera: full to detailStart meters, gone at detailEnd meters.
	detail: boolean;
	detailStart: number;
	detailEnd: number;
	// The satellite image colors the ground detail textures (as Arma 3). Off: the layer texture colors show.
	detailTint: boolean;
	// Clutter of the ground detail layers (CfgSurfaces in the map config.cpp) to this distance in meters. It shows with the ground detail.
	clutterEnd: number;
	// Contour lines on the terrain, each contourStep meters of height (Settings tab).
	contours: boolean;
	// Show the ground with a slope from slopeMin to slopeMax degrees in red (cliffs and steep ground).
	slope: boolean;
	slopeMin: number;
	slopeMax: number;
}


export const DEFAULT_ENV: Environment = { hour: 9, month: 6, day: 6, shadows: true, ev: 0, defaultLight: false, haze: true, fogDensity: 0, fogBase: 0, fogDecay: 0, ao: true, bloom: false, sea: true, reflect: true, detail: true, detailStart: 10, detailEnd: 65, detailTint: false, clutterEnd: 50, contours: false, slope: false, slopeMin: 40, slopeMax: 90 };

// Default latitude when the map config has none (degrees, negative is north, as the config).
export const DEFAULT_LATITUDE = -40;

// Time presets. Sunrise and sunset come from the latitude and the date (a quarter hour after sunrise and before sunset).
export function presets(latitude: number, month: number, day: number): { name: string; icon: string; hour: number }[] {
	const rad = Math.PI / 180;
	const doy = dayOfYear(month, day);
	const dec = 23.44 * rad * Math.sin((2 * Math.PI * (284 + doy)) / 365);
	const c = Math.tan(-latitude * rad) * Math.tan(dec);
	// Hours from noon to sunset. Polar day or night: 6 hours (a usable value).
	const half = Math.abs(c) < 1 ? Math.acos(-c) / rad / 15 : 6;
	const q = (h: number) => Math.round(h * 4) / 4;
	return [
		{ name: "Sunrise", icon: "sun-foggy-line", hour: q(12 - half + 0.25) },
		{ name: "Day", icon: "sun-line", hour: 12 },
		{ name: "Sunset", icon: "haze-line", hour: q(12 + half - 0.25) },
		{ name: "Night", icon: "moon-clear-line", hour: 23 },
	];
}

// Hour as hh:mm.
export const hhmm = (h: number) => `${String(Math.floor(h)).padStart(2, "0")}:${String(Math.round((h % 1) * 60)).padStart(2, "0")}`;

// The terrain heights for the object materials (decals on the surface, fences sheared to the terrain). The viewer sets them.
export const groundUniforms = {
	uGHeight: { value: null as THREE.Texture | null },
	uGSize: { value: new THREE.Vector2(2, 2) },
	uGCell: { value: 1 },
	// 0 turns the changes off (the model preview).
	uGOn: { value: 1 },
};

// The terrain heights in a vertex shader (the uniforms above). The guard lets two changes of one material add this text.
export const HEIGHT_COMMON = /* glsl */ `
#ifndef HEIGHT_COMMON
#define HEIGHT_COMMON
uniform sampler2D uGHeight;
uniform vec2 uGSize;
uniform float uGCell;
uniform float uGOn;
float gAt(ivec2 c) {
	ivec2 s = ivec2(uGSize);
	c = clamp(c, ivec2(0), s - 1);
	return texelFetch(uGHeight, ivec2(c.x, s.y - 1 - c.y), 0).r;
}
#endif`;

// Roads and decals lie on the terrain. As in the game, the draw order sets which one is on top: the terrain, then the roads, then the
// decals, then all other blended faces (water, glass). Roads and decals do not write depth, so they cannot flicker against each other.
// The render order of a road is `road` + 1 to 100 (from its ORDER), and of a decal `decal` + its rank (1 to 61).
export const SURFACE_ORDER = { road: -300, decal: -200 };
// Depth lift in meters (see withSurfaceBias). Increase a value when the terrain shows through a road or a decal near the camera.
export const ROAD_DEPTH_LIFT = 0.06;
export const DECAL_DEPTH_LIFT = 0.08;
// The depth lift grows by this value for each meter from the camera, because far terrain chunks have less detail than the roads.
const SURFACE_GROW = 0.001;

// Depth lift for a material on the terrain (a road band or a decal). The depth test uses the depth that the vertex has `lift` meters
// higher, but the vertex does not move on the screen. Thus the face is flush with the terrain from all angles, and the terrain does
// not show through it. The depth moves along the view ray. A ray almost parallel to the terrain needs a longer move for the same
// height, so the move is divided by the angle between the ray and the terrain normal (limits: 50 times, and 25 % of the distance).
export function withSurfaceBias<T extends THREE.Material>(m: T, lift: number): T {
	const prev = m.onBeforeCompile.bind(m);
	const key = m.customProgramCacheKey();
	const vertex = /* glsl */ `
{
	vec4 sP = vec4(transformed, 1.0);
	#ifdef USE_INSTANCING
	sP = instanceMatrix * sP;
	#endif
	vec3 sW = (modelMatrix * sP).xyz;
	ivec2 sK = ivec2(floor(vec2(sW.x, -sW.z) / uGCell + 0.5));
	vec3 sSlope = vec3(gAt(sK - ivec2(1, 0)) - gAt(sK + ivec2(1, 0)), 2.0 * uGCell, gAt(sK + ivec2(0, 1)) - gAt(sK - ivec2(0, 1)));
	vec3 sN = normalize(mix(vec3(0.0, 1.0, 0.0), sSlope, uGOn));
	float sD = isOrthographic ? -mvPosition.z : length(mvPosition.xyz);
	vec3 sV = isOrthographic ? vec3(0.0, 0.0, -1.0) : mvPosition.xyz / max(sD, 1e-4);
	float sB = min((${lift.toFixed(3)} + ${SURFACE_GROW.toFixed(4)} * sD) * sN.y / max(abs(dot(sV, mat3(viewMatrix) * sN)), 0.02), 0.25 * sD);
	vec4 sC = projectionMatrix * vec4(mvPosition.xyz - sV * sB, 1.0);
	gl_Position.z = sC.z / sC.w * gl_Position.w;
}`;
	m.onBeforeCompile = (sh, r) => {
		prev(sh, r);
		Object.assign(sh.uniforms, groundUniforms);
		sh.vertexShader = sh.vertexShader.replace("#include <common>", `#include <common>${HEIGHT_COMMON}`).replace("#include <project_vertex>", `#include <project_vertex>${vertex}`);
	};
	m.customProgramCacheKey = () => `${key}|surface${lift}`;
	return m;
}

// Fog uniforms of all materials. Extinction in 1/m (density 100 % = 0.05/m, a view of about 60 m), base in the Three.js y axis, decay in 1/m.
// The haze of the air, as Arma 3: extinction uHaze.x (1/m) at the base height uHaze.z, less by exp(-uHaze.y * height) above it, and the
// Rayleigh extinction of the air for each color (1/m at 0 m, scale height 8 km). The far ground goes to uHazeColor.
// uHazeK: 1 for the haze, 0 for none (the model preview).
export const fogUniforms = {
	uFogColor: { value: new THREE.Color(0.62, 0.75, 0.86) },
	uFogK: { value: 0 },
	uHazeK: { value: 0 },
	uHaze: { value: new THREE.Vector3(8e-5, 3.6e-4, 0) },
	uRayleigh: { value: new THREE.Vector3(7e-6, 1.4e-5, 3.5e-5) },
	uHazeColor: { value: new THREE.Color(0.14, 0.21, 0.4) },
	uFogBase: { value: 0 },
	uFogDecay: { value: 0 },
};

const FOG_VERTEX = `
vec4 fogWorld = vec4(transformed, 1.0);
#ifdef USE_INSTANCING
fogWorld = instanceMatrix * fogWorld;
#endif
vFogWorld = (modelMatrix * fogWorld).xyz;`;

// Optical depth along the view ray. Each density falls by an exponential with the height. The log mean of the two end densities is
// exact for one exponential. The haze changes each color by its own extinction, then the height fog goes over it.
const FOG_COMMON = `
varying vec3 vFogWorld;
uniform vec3 uFogColor, uHaze, uRayleigh, uHazeColor;
uniform float uFogK, uHazeK, uFogBase, uFogDecay;
float fogMean(float a, float b) {
	return abs(a - b) <= 1e-6 * max(a, b) ? a : (a - b) / log(max(a, 1e-20) / max(b, 1e-20));
}`;
const FOG_FRAGMENT = `
if (uFogK > 0.0 || uHazeK > 0.0) {
	float L = length(vFogWorld - cameraPosition);
	if (uHazeK > 0.0) {
		float hm = uHaze.x * fogMean(min(1.0, exp(-uHaze.y * (cameraPosition.y - uHaze.z))), min(1.0, exp(-uHaze.y * (vFogWorld.y - uHaze.z))));
		float rm = fogMean(exp(-max(cameraPosition.y, 0.0) / 8000.0), exp(-max(vFogWorld.y, 0.0) / 8000.0));
		vec3 tr = exp(-(vec3(hm) + uRayleigh * rm) * L * uHazeK);
		gl_FragColor.rgb = gl_FragColor.rgb * tr + uHazeColor * (1.0 - tr);
	}
	if (uFogK > 0.0) {
		float mean = uFogK * fogMean(min(1.0, exp(-uFogDecay * (cameraPosition.y - uFogBase))), min(1.0, exp(-uFogDecay * (vFogWorld.y - uFogBase))));
		gl_FragColor.rgb = mix(gl_FragColor.rgb, uFogColor, 1.0 - exp(-mean * L));
	}
}`;

// Terrain shadows past the shadow map (see Viewer.updateFarShadow): a texture over the map, 1 where the sun reaches the ground.
// It fades in at the edge of the shadow map area (uFarFocus: center x and z in Three.js axes, and the radius), so that near the
// camera the shadow map gives the shadows. It changes only the sun light (not the sky light).
export const farShadowUniforms = {
	uFarShadow: { value: null as THREE.Texture | null },
	uFarOn: { value: 0 },
	// Map size in meters (east, north).
	uFarSize: { value: new THREE.Vector2(1, 1) },
	uFarFocus: { value: new THREE.Vector3(0, 0, 1) },
};

const FAR_COMMON = `
uniform sampler2D uFarShadow;
uniform float uFarOn;
uniform vec2 uFarSize;
uniform vec3 uFarFocus;
float farShadow(vec3 w) {
	if (uFarOn < 0.5) return 1.0;
	vec2 uv = vec2(w.x, -w.z) / uFarSize;
	if (uv.x < 0.0 || uv.y < 0.0 || uv.x > 1.0 || uv.y > 1.0) return 1.0;
	float f = smoothstep(0.7, 0.95, length(w.xz - uFarFocus.xy) / uFarFocus.z);
	return mix(1.0, texture2D(uFarShadow, uv).r, f);
}`;

// Add the height fog and the far terrain shadows to a built-in material (Lambert, Phong, basic). An onBeforeCompile of the
// material runs first. A material that has its own copy of lights_fragment_begin (foliage) also gets the far shadows.
export function withFog<T extends THREE.Material>(m: T): T {
	const prev = m.onBeforeCompile.bind(m);
	m.onBeforeCompile = (sh, r) => {
		prev(sh, r);
		Object.assign(sh.uniforms, fogUniforms, farShadowUniforms);
		sh.vertexShader = sh.vertexShader.replace("#include <common>", "#include <common>\nvarying vec3 vFogWorld;").replace("#include <fog_vertex>", `#include <fog_vertex>${FOG_VERTEX}`);
		sh.fragmentShader = sh.fragmentShader
			.replace("#include <common>", `#include <common>${FOG_COMMON}${FAR_COMMON}`)
			.replace("#include <lights_fragment_begin>", THREE.ShaderChunk.lights_fragment_begin)
			.replace("getDirectionalLightInfo( directionalLight, directLight );", "getDirectionalLightInfo( directionalLight, directLight );\n\t\tdirectLight.color *= farShadow(vFogWorld);")
			.replace("#include <fog_fragment>", `#include <fog_fragment>${FOG_FRAGMENT}`);
	};
	return m;
}

// Wind: the time in seconds (the viewer sets it each frame).
export const windUniforms = {
	uWindTime: { value: 0 },
};

// Wind sway for trees, bushes, and clutter. The offset grows with the height above the model bottom (`base`, model y), so the
// root stays. `strength` sets the size (trees about 0.15 m at 20 m, grass a few centimeters). Each instance has its own phase.
// shortcut: the shadow map uses the model without the sway (no custom depth material). Add one if the moving shadows look wrong.
export function withWind<T extends THREE.Material>(m: T, base: number, strength: number): T {
	const prev = m.onBeforeCompile.bind(m);
	const key = m.customProgramCacheKey();
	const u = { uWindBase: { value: base }, uWindK: { value: strength } };
	m.onBeforeCompile = (sh, r) => {
		prev(sh, r);
		Object.assign(sh.uniforms, windUniforms, u);
		sh.vertexShader = sh.vertexShader.replace("#include <common>", "#include <common>\nuniform float uWindTime, uWindBase, uWindK;").replace(
			"#include <project_vertex>",
			THREE.ShaderChunk.project_vertex.replace(
				"mvPosition = modelViewMatrix * mvPosition;",
				`{
	float wh = max(0.0, transformed.y - uWindBase);
	vec3 root = modelMatrix[3].xyz;
	#ifdef USE_INSTANCING
	root = (modelMatrix * vec4(instanceMatrix[3].xyz, 1.0)).xyz;
	#endif
	float ph = dot(root.xz, vec2(0.071, 0.053));
	float sway = sin(uWindTime * 1.1 + ph) * 0.7 + sin(uWindTime * 2.3 + ph * 1.9) * 0.3;
	mvPosition.xz += vec2(0.8, 0.6) * sway * uWindK * wh * wh / (wh + 3.0);
}
mvPosition = modelViewMatrix * mvPosition;`,
			),
		);
	};
	m.customProgramCacheKey = () => `${key}|wind`;
	return m;
}

// The look of the sky dome for a sun height (radians): the horizon color (also the color of the height fog and of the water without a
// reflection) and how much the sky dome goes to it (0 to 1), as the pale haze sky of Arma 3. 0 at night and at the horizon, for the
// sunset colors. The values are sRGB (as a color picker shows them).
// The day color matches the sky of an Arma 3 screenshot at 08:25 (the user, Nov 2026).
export function skyLook(el: number): { sky: THREE.Color; skyHaze: number } {
	const srgb = (c: number[]) => new THREE.Color().setRGB(c[0], c[1], c[2], THREE.SRGBColorSpace);
	const mix = (a: number[], b: number[], t: number) => srgb(a.map((x, i) => x + (b[i] - x) * t));
	const clamp01 = (x: number) => Math.max(0, Math.min(1, x));
	// 0 at the horizon, 1 from 15 degrees up.
	const high = clamp01(el / THREE.MathUtils.degToRad(15));
	// Twilight: from 8 degrees below the horizon to the horizon.
	const dusk = clamp01((el + THREE.MathUtils.degToRad(8)) / THREE.MathUtils.degToRad(8));
	if (el > 0) return { sky: mix([0.93, 0.6, 0.45], [0.89, 0.94, 1], high), skyHaze: 0.9 * high };
	return { sky: mix([0.03, 0.05, 0.1], [0.6, 0.4, 0.4], dusk), skyHaze: 0 };
}
