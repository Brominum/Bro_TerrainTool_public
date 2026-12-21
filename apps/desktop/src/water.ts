// Sea material, as Source engine water: a planar reflection of the scene (see Viewer.renderReflection) moved by the waves, Fresnel
// mix of the reflection and the water body, sun highlights (Phong), the ground shows through the water (more in shallow water and at
// a steep view; depth from the terrain heights), and foam at the shore line. Without the reflection, the sky color is reflected.
// The waves are one tileable slope texture, read at four sizes that move in different directions (four texture reads for each pixel).
// shortcut: no refraction (the ground below is not moved by the waves). Add it with a copy of the scene color if the user asks.
import * as THREE from "three";
import { fogUniforms, groundUniforms, withFog } from "./env";

// Sea color when the map config.cpp has no procedural waterTexture.
export const SEA_COLOR = 0x1f5a85;

// Slopes (x, y) of a tileable wave field in R and G (0.5 is flat). Waves with whole numbers of cycles in the tile, so the edges join.
// The height of each wave falls with its frequency, as in a sea spectrum. The same seed each time.
export function waveSlopes(size = 256, count = 64): Uint8Array {
	let seed = 12345;
	const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
	const waves: number[][] = [];
	while (waves.length < count) {
		const f = 2 + rnd() * 22;
		// Most waves go in one main direction (the wind), some go across.
		const a = (rnd() - 0.5) * (rnd() < 0.7 ? 1.6 : Math.PI * 2);
		const kx = Math.round(Math.cos(a) * f);
		const ky = Math.round(Math.sin(a) * f);
		if (kx || ky) waves.push([kx, ky, Math.hypot(kx, ky) ** -1.6, rnd() * Math.PI * 2]);
	}
	const sx = new Float32Array(size * size);
	const sy = new Float32Array(size * size);
	let max = 0;
	for (let y = 0; y < size; y++) {
		for (let x = 0; x < size; x++) {
			let gx = 0;
			let gy = 0;
			for (const [kx, ky, h, ph] of waves) {
				const c = h * Math.cos(((kx * x + ky * y) / size) * Math.PI * 2 + ph);
				gx += c * kx;
				gy += c * ky;
			}
			sx[y * size + x] = gx;
			sy[y * size + x] = gy;
			max = Math.max(max, Math.abs(gx), Math.abs(gy));
		}
	}
	const out = new Uint8Array(size * size * 4);
	for (let i = 0; i < size * size; i++) out.set([Math.round(127.5 + (sx[i] / max) * 127), Math.round(127.5 + (sy[i] / max) * 127), 0, 255], i * 4);
	return out;
}

function waveTexture(): THREE.DataTexture {
	const t = new THREE.DataTexture(waveSlopes(), 256, 256, THREE.RGBAFormat);
	t.wrapS = t.wrapT = THREE.RepeatWrapping;
	t.generateMipmaps = true;
	t.minFilter = THREE.LinearMipmapLinearFilter;
	t.magFilter = THREE.LinearFilter;
	t.anisotropy = 8;
	t.needsUpdate = true;
	return t;
}

export const waterUniforms = {
	uTime: { value: 0 },
	uWaves: { value: waveTexture() },
	// The reflection image, the matrix from world points to its UV, and 1 when it is current (0: reflect the sky color).
	uRefl: { value: null as THREE.Texture | null },
	uReflMat: { value: new THREE.Matrix4() },
	uReflOn: { value: 0 },
};

const COMMON = /* glsl */ `
varying vec3 vSeaW;
uniform float uTime;
uniform vec3 uSky;
uniform sampler2D uGHeight;
uniform vec2 uGSize;
uniform float uGCell;
uniform sampler2D uWaves;
uniform sampler2D uRefl;
uniform mat4 uReflMat;
uniform float uReflOn;
// Water depth below 0 m from the terrain heights (bilinear). Outside the terrain the water is deep.
float seaDepth(vec3 w) {
	vec2 c = vec2(w.x, -w.z) / uGCell;
	if (c.x < 0.0 || c.y < 0.0 || c.x > uGSize.x - 1.0 || c.y > uGSize.y - 1.0) return 100.0;
	vec2 i = min(floor(c), uGSize - 2.0);
	vec2 f = c - i;
	ivec2 k = ivec2(i);
	int top = int(uGSize.y) - 1;
	float h00 = texelFetch(uGHeight, ivec2(k.x, top - k.y), 0).r;
	float h10 = texelFetch(uGHeight, ivec2(k.x + 1, top - k.y), 0).r;
	float h01 = texelFetch(uGHeight, ivec2(k.x, top - k.y - 1), 0).r;
	float h11 = texelFetch(uGHeight, ivec2(k.x + 1, top - k.y - 1), 0).r;
	return max(0.0, -mix(mix(h00, h10, f.x), mix(h01, h11, f.x), f.y));
}
// Slope of the wave texture at a tile size in meters, moving at a speed in tiles for each second.
vec2 seaWave(vec2 p, float size, vec2 speed) {
	return texture2D(uWaves, p / size + speed * uTime).rg * 2.0 - 1.0;
}
// World normal of the waves: four sizes in turned directions. The small waves fade out with distance, so that they do not flicker.
vec3 seaNormal(vec2 p, float dist) {
	vec2 s = seaWave(p, 83.0, vec2(0.004, 0.0025)) * 0.3;
	s += seaWave(mat2(0.8, -0.6, 0.6, 0.8) * p, 23.0, vec2(-0.009, 0.007)) * 0.28;
	s += seaWave(mat2(-0.5, 0.87, -0.87, -0.5) * p, 6.1, vec2(0.021, -0.017)) * 0.24 * exp(-dist / 400.0);
	s += seaWave(mat2(0.26, 0.97, -0.97, 0.26) * p, 1.7, vec2(-0.045, -0.035)) * 0.2 * exp(-dist / 90.0);
	return normalize(vec3(-s.x, 1.0, -s.y));
}`;

export function waterMaterial(): THREE.MeshPhongMaterial {
	const m = new THREE.MeshPhongMaterial({ color: SEA_COLOR, specular: 0x8c8c8c, shininess: 600, transparent: true });
	m.onBeforeCompile = (sh) => {
		Object.assign(sh.uniforms, waterUniforms, groundUniforms, { uSky: fogUniforms.uFogColor });
		sh.vertexShader = sh.vertexShader.replace("#include <common>", "#include <common>\nvarying vec3 vSeaW;").replace("#include <project_vertex>", "#include <project_vertex>\nvSeaW = (modelMatrix * vec4(transformed, 1.0)).xyz;");
		sh.fragmentShader = sh.fragmentShader
			.replace("#include <common>", `#include <common>${COMMON}`)
			.replace(
				"#include <color_fragment>",
				`#include <color_fragment>
float sDepth = seaDepth(vSeaW);
// The light that the water body sends back: some in shallow water (more green), little in deep water. Half of the color saturation
// goes (the config colors are strong blues).
float sDeep = 1.0 - exp(-sDepth * 0.25);
diffuseColor.rgb = mix(vec3(dot(diffuseColor.rgb, vec3(0.3, 0.59, 0.11))), diffuseColor.rgb, 0.5);
diffuseColor.rgb *= mix(vec3(0.55, 0.75, 0.7), vec3(0.16, 0.2, 0.22), sDeep);
float sDist = length(cameraPosition - vSeaW);
vec3 sN = seaNormal(vSeaW.xz, sDist);`,
			)
			.replace("#include <normal_fragment_maps>", "#include <normal_fragment_maps>\nnormal = normalize((viewMatrix * vec4(sN, 0.0)).xyz);")
			.replace(
				"#include <opaque_fragment>",
				`vec3 sV = normalize(cameraPosition - vSeaW);
float sFres = 0.02 + 0.98 * pow(1.0 - max(dot(sN, sV), 0.0), 5.0);
// The reflection: the scene image, moved by the waves. Without it, the sky (the horizon color low, a deeper blue higher up).
vec3 sR = reflect(-sV, sN);
vec3 sRefl = mix(uSky, uSky * vec3(0.5, 0.66, 0.95), smoothstep(0.0, 0.6, sR.y));
if (uReflOn > 0.5) {
	vec4 sP = uReflMat * vec4(vSeaW, 1.0);
	sRefl = texture2D(uRefl, clamp(sP.xy / sP.w + sN.xz * vec2(0.02, -0.02), 0.001, 0.999)).rgb;
}
// The ground below shows through the water. The light path in the water is longer at a low view angle.
float sPath = sDepth / max(sV.y, 0.15);
// Clear water: the ground shows to some meters of depth, and the water body never hides more than 85 % of it.
float sBody = 0.85 * (1.0 - exp(-sPath * 0.05));
// Foam: bands that move to the shore in the first 0.5 m of depth, broken up along the shore line.
float sFoam = (1.0 - smoothstep(0.0, 0.5, sDepth)) * smoothstep(0.5, 1.0, 0.5 + 0.5 * sin(sDepth * 14.0 + uTime * 1.6 + sin(vSeaW.x * 0.11) + sin(vSeaW.z * 0.13)));
sFoam *= 0.5 + 0.5 * sin(vSeaW.x * 0.7 + sin(vSeaW.z * 0.9) * 2.0 + uTime * 0.4);
vec3 sLit = reflectedLight.directDiffuse + reflectedLight.indirectDiffuse;
// The reflection, the water body, and the foam. The alpha is the part that hides the ground below.
float sAlpha = sFres + (1.0 - sFres) * sBody;
vec3 sCol = sRefl * sFres + sLit * (1.0 - sFres) * sBody;
float sF = sFoam * 0.45;
sCol = mix(sCol, vec3(0.9 * dot(uSky, vec3(0.2126, 0.7152, 0.0722))), sF);
sAlpha = mix(sAlpha, 1.0, sF);
// Normal blending gives color x alpha + ground x (1 - alpha). Divide by alpha so the result is the sum above. The sun highlights add on top.
float sA = clamp(sAlpha, 0.02, 1.0);
gl_FragColor = vec4((sCol + reflectedLight.directSpecular) / sA, sA);`,
			);
	};
	m.customProgramCacheKey = () => "sea";
	return withFog(m);
}
