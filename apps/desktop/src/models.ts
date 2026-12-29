// Model library: build Three.js meshes from the P3D meshes and the PAA (DXT) textures. Each model and texture loads one time.
import * as THREE from "three";
import { DECAL_DEPTH_LIFT, groundUniforms, HEIGHT_COMMON, withFog, withSurfaceBias, withWind } from "./env";
import { skewOf, type Skew } from "./skew";
import { oneGroupBox } from "./viewer";
import { buildingInfo, loadDds, loadMaterial, loadMesh, type Dds, type Material, type Mesh } from "./data";

export interface Model {
	name: string;
	geometry: THREE.BufferGeometry;
	materials: THREE.Material[];
	triangles: number;
	// Textures that did not load, with the reason.
	missing: string[];
	// Shift of the binarizer in Arma model space (original origin = centered origin + offset). Zero when the model did not load.
	offset: number[];
	// The game skews the model to the terrain (placement = slopelandcontact or slope, for example fences), so it must stay upright.
	skew?: Skew | null;
	// Set when the model did not load. The geometry is then a red box.
	error?: string;
	// The model has no visual LOD, or an empty one, and no roadway LOD. It shows nothing, and it is not an error.
	empty?: boolean;
	// The model has no visual faces, but a roadway LOD (for example a clutter cutter). The roadway shows as a see-through helper, so
	// that the object can be seen and selected. It is not in the game view.
	helper?: boolean;
}

// See-through helper material (the roadway of a model without visual faces). Not lit, no shadow, no depth write.
const helperMaterial = new THREE.MeshBasicMaterial({ color: 0x30c0ff, transparent: true, opacity: 0.35, side: THREE.DoubleSide, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -4 });
helperMaterial.userData.helper = true;

// The roadway LOD of a model as a helper (see Model.helper), or null when the model has no roadway LOD.
async function roadwayHelper(name: string, offset: number[]): Promise<Model | null> {
	const info = await buildingInfo(name).catch(() => null);
	if (!info?.roadway.length) return null;
	// Model x, y (height), z to Three.js x, y, -z (see meshGeometry).
	const p = new Float32Array(info.roadway.flatMap((tri, k) => tri.flatMap((c, j) => [c[0], info.roadwayH[k]?.[j] ?? 0, -c[1]])));
	const geometry = new THREE.BufferGeometry();
	geometry.setAttribute("position", new THREE.BufferAttribute(p, 3));
	geometry.computeVertexNormals();
	geometry.addGroup(0, p.length / 3, 0);
	return { name, geometry, materials: [helperMaterial], triangles: info.roadway.length, missing: [], offset, helper: true };
}

const failMaterial = new THREE.MeshLambertMaterial({ color: 0xff2020 });
const greyTexture = new THREE.DataTexture(new Uint8Array([128, 128, 128, 255]), 1, 1);
greyTexture.needsUpdate = true;

// The surface of an object material, as in the pixel shaders of the game (read from its shader code, Dec 2026):
// - ambient[] and diffuse[] of the RVMAT are the gain of the sky light and of the sun light, forcedDiffuse[] is sun light on all sides.
// - Shadow map (_as, _ads, _adshq): green is the gain of the sky light. Blue (the sun) is only for objects past the shadow distance.
// - Super: the macro map (_mc) replaces the color by its alpha, then the color x 2 x the detail map (_dt).
// - Trunks of trees (TreeAdvTrunk): the color x MCA_GAIN x the macro map (_mca), and its alpha is the gain of the sky light.
// _co, _mc, and _mca are colors (sRGB). _as, _ads, _dt, and the Multi mask are data: the sRGB decode of the texture is taken back.
// shortcut: no normal maps, no specular light, and no DTSMDI detail textures (only a constant DTSMDI color).
interface Stage {
	tex: THREE.Texture;
	// 0: the first UV set, 1: the second. xf: the uvTransform.
	uv: number;
	xf: THREE.Matrix3;
}
interface Surface {
	ambient: number[];
	diffuse: number[];
	forced: number[];
	shade?: Stage;
	macro?: Stage;
	detail?: Stage;
	mca?: Stage;
}
// The gain of an _mca macro map: 2 ^ 2.2, so that a texture of 0.5 (raw) does not change the color.
const MCA_GAIN = 4.5948;
// The color of a procedural texture "#(argb,8,8,3)color(r,g,b,a,TYPE)", or null.
export function proceduralColor(texture: string): number[] | null {
	const m = /^#\([^)]*\)\s*color\(([^)]*)\)/i.exec(texture.trim());
	if (!m) return null;
	const v = m[1].split(",").slice(0, 4).map(Number);
	if (v.length === 3 || Number.isNaN(v[3])) v[3] = 1;
	return v.length >= 3 && v.every(Number.isFinite) ? v.slice(0, 4) : null;
}
const constants = new Map<string, THREE.DataTexture>();
function constantTexture(c: number[]): THREE.DataTexture {
	const b = c.map((x) => Math.round(Math.max(0, Math.min(1, x)) * 255));
	let t = constants.get(b.join());
	if (!t) {
		t = new THREE.DataTexture(new Uint8Array(b), 1, 1);
		t.colorSpace = THREE.SRGBColorSpace;
		t.needsUpdate = true;
		constants.set(b.join(), t);
	}
	return t;
}
const NEUTRAL: Record<"macro" | "shade" | "detail" | "mca", number[]> = { macro: [0, 0, 0, 0], shade: [1, 1, 1, 1], detail: [0.5, 0.5, 0.5, 0.5], mca: [0.5, 0.5, 0.5, 1] };
const PARTS = ["macro", "shade", "detail", "mca"] as const;
const surfaceUniforms = (s: Surface) => ({
	sfAmbient: { value: new THREE.Vector3(...s.ambient) },
	sfDiffuse: { value: new THREE.Vector3(...s.diffuse) },
	sfForced: { value: new THREE.Vector3(...s.forced) },
	...Object.fromEntries(PARTS.flatMap((k) => (s[k] ? [[`sf_${k}`, { value: s[k].tex }], [`sf_${k}Uv`, { value: s[k].uv }], [`sf_${k}Xf`, { value: s[k].xf }]] : []))),
});
const surfaceCommon = (s: Surface) => `
uniform vec3 sfAmbient, sfDiffuse, sfForced;
varying vec2 vUvA, vUvB;
${PARTS.filter((k) => s[k]).map((k) => `uniform sampler2D sf_${k};\nuniform float sf_${k}Uv;\nuniform mat3 sf_${k}Xf;`).join("\n")}
float sfShade = 1.0;
vec3 sfRaw(vec4 c) { return sRGBTransferOETF(vec4(c.rgb, 1.0)).rgb; }`;
const readStage = (k: string) => `texture2D(sf_${k}, (sf_${k}Xf * vec3(mix(vUvA, vUvB, sf_${k}Uv), 1.0)).xy)`;
const SHADE_CODE = `\nvec4 sfS = ${readStage("shade")};\nvec3 sfSr = sfRaw(sfS);\nsfShade = mix(pow(sfS.a, 2.2), sfSr.g, sfSr.r);`;
const surfaceColor = (s: Surface) =>
	`${s.macro ? `\nvec4 sfM = ${readStage("macro")};\ndiffuseColor.rgb = mix(diffuseColor.rgb, sfM.rgb, sfM.a);` : ""}${s.detail ? `\ndiffuseColor.rgb *= 2.0 * sfRaw(${readStage("detail")});` : ""}${s.shade ? SHADE_CODE : ""}${
		s.mca ? `\nvec4 sfC = ${readStage("mca")};\ndiffuseColor.rgb *= sfC.rgb * ${MCA_GAIN};\nsfShade = sfC.a;` : ""
	}`;
const UV_VERTEX = (v: string) => v.replace("#include <common>", "#include <common>\nattribute vec2 uvA;\nattribute vec2 uvB;\nvarying vec2 vUvA;\nvarying vec2 vUvB;").replace("#include <begin_vertex>", "#include <begin_vertex>\nvUvA = uvA;\nvUvB = uvB;");
const swap = (text: string, a: string, b: string) => {
	if (!text.includes(a)) throw new Error(`three.js shader text not found: ${a}`);
	return text.replace(a, b);
};
const SURFACE_LIGHT = swap(
	swap(THREE.ShaderChunk.lights_lambert_pars_fragment, "vec3 irradiance = dotNL * directLight.color;", "vec3 irradiance = (dotNL * sfDiffuse + sfForced) * directLight.color;"),
	"reflectedLight.indirectDiffuse += irradiance *",
	"reflectedLight.indirectDiffuse += sfAmbient * sfShade * irradiance *",
);
// Add the surface to a material with a color texture.
function withSurface(m: THREE.MeshLambertMaterial, s: Surface | undefined): THREE.MeshLambertMaterial {
	if (!s) return m;
	m.onBeforeCompile = (sh) => {
		Object.assign(sh.uniforms, surfaceUniforms(s));
		sh.vertexShader = UV_VERTEX(sh.vertexShader);
		sh.fragmentShader = sh.fragmentShader
			.replace("#include <common>", `#include <common>${surfaceCommon(s)}`)
			.replace("#include <map_fragment>", `#include <map_fragment>${surfaceColor(s)}`)
			.replace("#include <lights_lambert_pars_fragment>", SURFACE_LIGHT);
	};
	const key = PARTS.filter((k) => s[k]).join();
	m.customProgramCacheKey = () => `surface|${key}`;
	return m;
}

// Multimaterial (pixel shader Multi): stages 0 to 3 are tiled layers, stage 4 is the mask, stage 9 is the macro color (_mc), and
// stage 10 the shadow map (_ads). Mask: black selects layer 0, red layer 1, green layer 2, blue layer 3.
// As the shader of the game: layer 0, then a lerp to layer 1, 2, and 3 with the mask red, green, and blue. The macro map changes only
// the mean color of the layers: the macro color divided by the mean color of the masked layers (smallest mipmap), limited to 0 to 2,
// times the layers, lerped with the macro alpha. Then the color x 2 x the red of the DTSMDI stages 5 to 8, mixed by the mask.
function multiMaterial(mat: Material, tex: THREE.Texture[], s: Surface): THREE.Material {
	const xf = mat.stages.slice(0, 4).map((s) => new THREE.Vector4(s.aside[0], s.up[1], s.pos[0], s.pos[1]));
	while (xf.length < 4) xf.push(new THREE.Vector4(1, 1, 0, 0));
	const second = (i: number) => (mat.stages[i]?.uvSource === "tex1" ? 1 : 0);
	const uniforms = {
		mL0: { value: tex[0] },
		mL1: { value: tex[1] },
		mL2: { value: tex[2] },
		mL3: { value: tex[3] },
		mMask: { value: tex[4] },
		mMacro: { value: tex[9] },
		mHasMacro: { value: mat.stages[9]?.texture.toLowerCase().endsWith("_mc.paa") && tex[9] !== greyTexture ? 1 : 0 },
		mXf: { value: xf },
		mMaskUv: { value: second(4) },
		mMacroUv: { value: second(9) },
		mDt: { value: new THREE.Vector4(...[5, 6, 7, 8].map((i) => 2 * (proceduralColor(mat.stages[i]?.texture ?? "")?.[0] ?? 0.5))) },
		...surfaceUniforms(s),
	};
	const m = new THREE.MeshLambertMaterial({ shadowSide: THREE.DoubleSide });
	m.onBeforeCompile = (sh) => {
		Object.assign(sh.uniforms, uniforms);
		sh.vertexShader = UV_VERTEX(sh.vertexShader);
		sh.fragmentShader = sh.fragmentShader
			.replace(
				"#include <common>",
				`#include <common>${surfaceCommon(s)}\nuniform sampler2D mL0, mL1, mL2, mL3, mMask, mMacro;\nuniform vec4 mXf[4], mDt;\nuniform float mHasMacro, mMaskUv, mMacroUv;\nvec2 mUv(int i) { return vUvA * mXf[i].xy + mXf[i].zw; }`,
			)
			.replace(
				"#include <map_fragment>",
				`vec3 mk = sfRaw(texture2D(mMask, mix(vUvA, vUvB, mMaskUv)));
				vec3 col = texture2D(mL0, mUv(0)).rgb;
				col = mix(col, texture2D(mL1, mUv(1)).rgb, mk.r);
				col = mix(col, texture2D(mL2, mUv(2)).rgb, mk.g);
				col = mix(col, texture2D(mL3, mUv(3)).rgb, mk.b);
				vec3 avg = textureLod(mL0, vec2(0.5), 16.0).rgb;
				avg = mix(avg, textureLod(mL1, vec2(0.5), 16.0).rgb, mk.r);
				avg = mix(avg, textureLod(mL2, vec2(0.5), 16.0).rgb, mk.g);
				avg = mix(avg, textureLod(mL3, vec2(0.5), 16.0).rgb, mk.b);
				vec4 mc = texture2D(mMacro, mix(vUvA, vUvB, mMacroUv));
				vec3 adjust = clamp(mc.rgb / max(avg, vec3(0.001)), 0.0, 2.0);
				col = mix(col, col * adjust, mc.a * mHasMacro);
				diffuseColor.rgb *= col * mix(mix(mix(mDt.x, mDt.y, mk.r), mDt.z, mk.g), mDt.w, mk.b);${surfaceColor(s)}`,
			)
			.replace("#include <lights_lambert_pars_fragment>", SURFACE_LIGHT);
	};
	m.customProgramCacheKey = () => `multi${s.shade ? "|shade" : ""}`;
	return withFog(m);
}
// Foliage (leaves of trees and bushes), as the TreeAdv shader of the game (read from its shader code, Dec 2026). The RVMAT values are
// packed parameters (BI wiki, Arma 3 Trees). The rules below give the shader constants of captured frames:
// - Color: the texture (sRGB) x MCA_GAIN x the macro map (_mca) x diffuse[]. The leaf textures of Livonia are very dark, and their
//   macro map is white, so they get 4.6 x.
// - Sun light: the lit side (bleed: ambient[2, 3]) and the light through the leaves (forcedDiffuse[0, 1], in the color emmisive[] x 2 x
//   emmisive[3]), times the shade of the crown (ambient[0, 1]).
// - Sky light: on the leaf, and through it from the other side, in the color emmisive[].
// - The two lights x the alpha of the macro map (forcedDiffuse[2, 3]).
// - The alpha of the texture x 2 x diffuse[3], cut at 0.5: a higher value makes a full crown.
// The normals of the leaf cards point in random directions, so this material uses a normal that points out from the center of the crown
// (and a little up), the same on the two sides of a card.
// shortcut: FOLIAGE_SHADOW is a part of the shadow strength, because the shadow map has each leaf card. The specular light is not used.
const FOLIAGE_SHADOW = 0.5;
export interface Foliage {
	color: number[];
	// Multiplier and offset: the crown shade and the lit side (cosine of the sun angle), the light through the leaf, the macro alpha.
	crown: number[];
	lit: number[];
	through: number[];
	shade: number[];
	sky: number[];
	sun: number[];
	alphaTest: number;
}
type LightValues = Pick<Material, "ambient" | "diffuse" | "forced" | "emissive">;
// The usual values of the A3 pines and of the CUP plants, for leaves without a TreeAdv RVMAT.
const USUAL_LEAVES: LightValues = { ambient: [0.3, 0.48, 0.35, 0.35], diffuse: [0.5, 0.5, 0.5, 0.5], forced: [0.35, 0.35, 0.5, 1], emissive: [1, 1, 1, 0.5] };
// The light values of an RVMAT below ca\, as in CUP Terrains Core. A work drive often has the files of Arma 2 there, with values for
// the light of Arma 2 (ambient[] 1 to 2, diffuse[] 1), but the game loads the files of CUP. CUP sets the two to 0.5 in almost all of its
// RVMATs (measured on 2,100 pairs, Dec 2026), so without this rule the Arma 2 buildings are two times too bright.
// The files of CUP already have 0.5: the rule does not change them.
// shortcut: 17 of the pairs keep a higher value in CUP. CUP gives each tree its own values, the rule gives the leaves of Arma 2
// (emmisive[] above 1) the usual ones. Unpack CUP Terrains Core to ca\ for the exact values.
export function cupLight<T extends LightValues & { pixelShader: string }>(path: string, m: T): T {
	if (!/^\\?ca[\\/]/i.test(path)) return m;
	if (/^treeadv$/i.test(m.pixelShader)) return Math.max(...m.emissive.slice(0, 3)) > 1 ? { ...m, ...USUAL_LEAVES, diffuse: [...m.diffuse.slice(0, 3).map((x) => Math.min(x, 0.5)), m.diffuse[3]] } : m;
	if (!/^(super|multi|normal|detail|treeadvtrunk)/i.test(m.pixelShader)) return m;
	const cap = (v: number[]) => (Math.max(...v.slice(0, 3)) > 0.5 ? [0.5, 0.5, 0.5, v[3]] : v);
	return { ...m, ambient: cap(m.ambient), diffuse: cap(m.diffuse) };
}
export function foliageValues(m: LightValues | undefined): Foliage {
	const { ambient: a, diffuse: d, forced: f, emissive: e } = m ?? USUAL_LEAVES;
	return {
		color: d.slice(0, 3).map((x) => x * MCA_GAIN),
		crown: [10 * a[0], 10 * a[1] - 5],
		lit: [1 - a[2], a[2] + a[3]],
		through: [-2 * f[0], 2 * f[1] - 1],
		shade: [10 * f[2], 5 * f[3] - 2.5],
		sky: e.slice(0, 3),
		sun: e.slice(0, 3).map((x) => x * 2 * e[3]),
		alphaTest: Math.max(0.05, Math.min(0.95, 0.25 / Math.max(d[3], 1e-3))),
	};
}
const FOLIAGE_LIGHT = swap(
	swap(
		THREE.ShaderChunk.lights_lambert_pars_fragment,
		"float dotNL = saturate( dot( geometryNormal, directLight.direction ) );",
		"float tN = dot(geometryNormal, directLight.direction);\n\tvec2 tLit = saturate(tN * vec2(tLt.x, tTh.x) + vec2(tLt.y, tTh.y));",
	),
	"vec3 irradiance = dotNL * directLight.color;",
	"vec3 irradiance = (tLit.x + tLit.y * tSun) * saturate(tN * tCr.x + tCr.y) * tShade * directLight.color;",
);
function foliageMaterial(t: THREE.Texture, crown: THREE.Vector3, v: Foliage, mca: Stage): THREE.Material {
	const m = new THREE.MeshLambertMaterial({ map: t, alphaTest: v.alphaTest, side: THREE.DoubleSide });
	const v2 = (a: number[]) => ({ value: new THREE.Vector2(...a) });
	const v3 = (a: number[]) => ({ value: new THREE.Vector3(...a) });
	m.onBeforeCompile = (sh) => {
		Object.assign(sh.uniforms, { uCrown: { value: crown }, tCo: v3(v.color), tCr: v2(v.crown), tLt: v2(v.lit), tTh: v2(v.through), tSh: v2(v.shade), tSky: v3(v.sky), tSun: v3(v.sun), tMca: { value: mca.tex }, tMcaUv: { value: mca.uv }, tMcaXf: { value: mca.xf } });
		sh.vertexShader = UV_VERTEX(sh.vertexShader)
			.replace("#include <common>", "#include <common>\nuniform vec3 uCrown;")
			.replace(
				"#include <beginnormal_vertex>",
				"vec3 crownDir = position - uCrown;\nvec3 objectNormal = normalize((dot(crownDir, crownDir) > 1e-6 ? normalize(crownDir) : vec3(0.0)) + vec3(0.0, 0.6, 0.0));",
			);
		sh.fragmentShader = sh.fragmentShader
			.replace("#include <common>", "#include <common>\nuniform vec3 tCo, tSky, tSun;\nuniform vec2 tCr, tLt, tTh, tSh;\nuniform sampler2D tMca;\nuniform float tMcaUv;\nuniform mat3 tMcaXf;\nvarying vec2 vUvA, vUvB;\nfloat tShade = 1.0;")
			.replace("#include <map_fragment>", "#include <map_fragment>\nvec4 tM = texture2D(tMca, (tMcaXf * vec3(mix(vUvA, vUvB, tMcaUv), 1.0)).xy);\ndiffuseColor.rgb *= tM.rgb * tCo;\ntShade = saturate(tM.a * tSh.x + tSh.y);")
			.replace("#include <normal_fragment_begin>", "#include <normal_fragment_begin>\n#ifdef DOUBLE_SIDED\nnormal *= faceDirection;\n#endif")
			.replace("#include <lights_lambert_pars_fragment>", FOLIAGE_LIGHT)
			.replace("#include <lights_fragment_begin>", THREE.ShaderChunk.lights_fragment_begin.replaceAll("directionalLightShadow.shadowIntensity", `${FOLIAGE_SHADOW.toFixed(2)} * directionalLightShadow.shadowIntensity`))
			.replace("#include <lights_fragment_end>", "#if defined( RE_IndirectDiffuse ) && defined( USE_LIGHT_PROBES )\nirradiance = (irradiance + tSky * getLightProbeIrradiance(lightProbe, -geometryNormal)) * tShade;\n#endif\n#include <lights_fragment_end>");
	};
	m.customProgramCacheKey = () => "foliage";
	return withFog(m);
}
// A face is foliage when its RVMAT uses a tree shader that is not the trunk shader (TreeAdv, checked in a3\plants_f and
// a3\vegetation_f_enoch). The texture name does not matter: the far LODs have alpha textures without _ca (t_malusdomestica_3s_lod4.paa).
// Without an RVMAT, a _ca texture on a vegetation path is foliage.
function isFoliage(texture: string, mat: Material | string | undefined): boolean {
	if (mat && typeof mat !== "string") return /^tree/i.test(mat.pixelShader) && !/trunk/i.test(mat.pixelShader);
	return /_ca\.paa$/i.test(texture) && /plants|vegetation|tree|bush|polyplane|leaves|crown|foliage/i.test(texture);
}
// The game moves some vertices to the terrain: "On surface" vertices (attribute aLand = 1, decals such as helipads) go onto the
// ground, and a model with placement = slopelandcontact or slope (fences, camouflage nets) is skewed with the terrain (see skew.ts).
// The heights are on the terrain triangles, as Viewer.meshHeightAt, so a decal lies on the same surface as a road.
// shortcut: the shadow map uses the model without these changes.
const GROUND_COMMON = /* glsl */ `${HEIGHT_COMMON}
attribute float aLand;
uniform int uKN;
uniform vec3 uKO;
uniform vec3 uKP[3];
uniform vec3 uKW[3];
// The height, and the rise per meter to the east and the north, of the terrain triangle at a world position.
vec3 gTri(vec3 w) {
	vec2 c = clamp(vec2(w.x, -w.z) / uGCell, vec2(0.0), uGSize - 1.0);
	vec2 i = min(floor(c), uGSize - 2.0);
	vec2 f = c - i;
	ivec2 k = ivec2(i);
	float h10 = gAt(k + ivec2(1, 0));
	float h01 = gAt(k + ivec2(0, 1));
	if (f.x + f.y <= 1.0) {
		float h00 = gAt(k);
		return vec3(h00 + f.x * (h10 - h00) + f.y * (h01 - h00), vec2(h10 - h00, h01 - h00) / uGCell);
	}
	float h11 = gAt(k + ivec2(1, 1));
	return vec3(h11 + (1.0 - f.x) * (h01 - h11) + (1.0 - f.y) * (h10 - h11), vec2(h11 - h01, h11 - h10) / uGCell);
}`;
// uKN: 0 no skew, 1 to 3 the number of LandContact points, 4 the slope of the terrain.
const GROUND_VERTEX = /* glsl */ `
mat4 gM = modelMatrix;
#ifdef USE_INSTANCING
gM = gM * instanceMatrix;
#endif
float gDy = 0.0;
vec3 gW = (gM * vec4(transformed, 1.0)).xyz;
if (aLand > 0.5) {
	gDy = gTri(gW).x + 0.02 - gW.y;
} else if (uKN > 0) {
	vec3 o = (gM * vec4(uKO, 1.0)).xyz;
	vec3 g = gTri(o);
	if (uKN > 3) {
		gDy = g.y * (gW.x - o.x) - g.z * (gW.z - o.z);
	} else {
		for (int i = 0; i < 3; i++) {
			if (i < uKN) gDy += (gTri((gM * vec4(uKP[i], 1.0)).xyz).x - g.x) * dot(uKW[i], vec3(1.0, transformed.x, transformed.z));
		}
	}
}
transformed += inverse(mat3(gM)) * vec3(0.0, gDy * uGOn, 0.0);`;

// The draw rank of a decal from the area (x by z, square meters) of its "On surface" vertices: 1 for 4096 m² or more, up to 61 for
// 1 m² or less (a smaller decal is on top). 0 when the model has no "On surface" vertices.
export function decalRank(positions: ArrayLike<number>, land: ArrayLike<number>): number {
	let [x0, z0, x1, z1] = [Infinity, Infinity, -Infinity, -Infinity];
	for (let i = 0; i < land.length; i++) {
		if (land[i] <= 0) continue;
		[x0, x1] = [Math.min(x0, positions[i * 3]), Math.max(x1, positions[i * 3])];
		[z0, z1] = [Math.min(z0, positions[i * 3 + 2]), Math.max(z1, positions[i * 3 + 2])];
	}
	if (x0 > x1) return 0;
	return 1 + Math.round(Math.min(60, Math.max(0, 5 * Math.log2(4096 / Math.max(1, (x1 - x0) * (z1 - z0))))));
}

// Helpers (the roadway of a clutter cutter) are not in the game view, and decals that lie fully on the terrain are flat: no shadow.
export const castsShadow = (materials: THREE.Material[]) => !materials.some((m) => m.userData.helper || m.userData.surface);

// Add the terrain changes above to a material.
function withGround<T extends THREE.Material>(m: T, skew: Skew | null): T {
	const prev = m.onBeforeCompile.bind(m);
	const key = m.customProgramCacheKey();
	const three = (v: THREE.Vector3[] = []) => [0, 1, 2].map((i) => v[i] ?? new THREE.Vector3());
	const u = { uKN: { value: skew ? skew.at.length || 4 : 0 }, uKO: { value: skew?.origin ?? new THREE.Vector3() }, uKP: { value: three(skew?.at) }, uKW: { value: three(skew?.w) } };
	m.onBeforeCompile = (sh, r) => {
		prev(sh, r);
		Object.assign(sh.uniforms, groundUniforms, u);
		sh.vertexShader = sh.vertexShader.replace("#include <common>", `#include <common>${GROUND_COMMON}`).replace("#include <begin_vertex>", `#include <begin_vertex>${GROUND_VERTEX}`);
	};
	m.customProgramCacheKey = () => `${key}|ground`;
	return m;
}
const greyMaterial = withFog(new THREE.MeshLambertMaterial({ color: 0x9a9a9a, shadowSide: THREE.DoubleSide }));

export function ddsTexture(d: Dds): THREE.CompressedTexture {
	const mips = d.mips.map((m) => ({ data: m.data, width: m.width, height: m.height }));
	// WebGL needs mipmaps down to 1 x 1. PAA stops at 4 x 4. A smaller DXT mipmap still uses one block, so repeat the last block.
	let last = mips[mips.length - 1];
	while (last.width > 1 || last.height > 1) {
		last = { data: last.data.subarray(0, d.dxt5 ? 16 : 8), width: Math.max(1, last.width >> 1), height: Math.max(1, last.height >> 1) };
		mips.push(last);
	}
	const t = new THREE.CompressedTexture(mips, mips[0].width, mips[0].height, d.dxt5 ? THREE.RGBA_S3TC_DXT5_Format : THREE.RGBA_S3TC_DXT1_Format);
	t.minFilter = THREE.LinearMipmapLinearFilter;
	t.magFilter = THREE.LinearFilter;
	t.wrapS = t.wrapT = THREE.RepeatWrapping;
	t.colorSpace = THREE.SRGBColorSpace;
	t.anisotropy = 8;
	t.userData.alpha = d.alpha;
	t.needsUpdate = true;
	return t;
}

// Convert to Three.js space: z is flipped. The mirror also changes the corner order from clockwise (Direct3D front) to counterclockwise (Three.js front).
export function meshGeometry(m: Mesh): THREE.BufferGeometry {
	const p = Float32Array.from(m.positions);
	const n = Float32Array.from(m.normals);
	// The z flip mirrors the positions. The normals of the reader point into the model (checked: the trunk of t_PinusSylvestris_2sb,
	// the roof of Barracks_01_camo_F, and the walls of IndustrialShed_01_F all face in), so x and y change sign and z stays.
	for (let i = 0; i < p.length; i++) {
		if (i % 3 === 2) p[i] = -p[i];
		else n[i] = -n[i];
	}
	const g = new THREE.BufferGeometry();
	g.setAttribute("position", new THREE.BufferAttribute(p, 3));
	g.setAttribute("normal", new THREE.BufferAttribute(n, 3));
	const uv = new THREE.BufferAttribute(Float32Array.from(m.uvs), 2);
	g.setAttribute("uv", uv);
	// Own names for the multimaterial shader, so that they do not collide with the attributes of Three.js.
	g.setAttribute("uvA", uv);
	g.setAttribute("uvB", new THREE.BufferAttribute(Float32Array.from(m.uv1), 2));
	g.setAttribute("aLand", new THREE.BufferAttribute(m.land ? Float32Array.from(m.land) : new Float32Array(p.length / 3), 1));
	const total = m.groups.reduce((s, x) => s + x.indices.length, 0);
	const idx = new Uint32Array(total);
	let o = 0;
	m.groups.forEach((x, i) => {
		idx.set(x.indices, o);
		g.addGroup(o, x.indices.length, i);
		o += x.indices.length;
	});
	// A zero normal (Object Builder gives one to a vertex on a straight edge of a face) makes NaN in the lighting, and the bloom
	// spreads one NaN pixel into a large flickering square. Use the normal of the triangle, or for a flat triangle (all corners on
	// one line) the normal of another corner.
	const zero = (v: number) => !(Math.hypot(n[v], n[v + 1], n[v + 2]) > 1e-6);
	for (let t = 0; t < idx.length; t += 3) {
		const [a, b, c] = [idx[t] * 3, idx[t + 1] * 3, idx[t + 2] * 3];
		for (const v of [a, b, c]) {
			if (!zero(v)) continue;
			const f = new THREE.Vector3(p[b] - p[a], p[b + 1] - p[a + 1], p[b + 2] - p[a + 2]).cross(new THREE.Vector3(p[c] - p[a], p[c + 1] - p[a + 1], p[c + 2] - p[a + 2]));
			const other = [a, b, c].find((o) => !zero(o));
			if (f.lengthSq() > 0) f.normalize().toArray(n, v);
			else if (other !== undefined) n.copyWithin(v, other, other + 3);
			else n.set([0, 1, 0], v);
		}
	}
	g.setIndex(new THREE.BufferAttribute(idx, 1));
	g.computeBoundingSphere();
	return g;
}

// Center of the bounding box of the vertices of a group, in Three.js space (z flipped, as in meshGeometry).
function groupCenter(m: Mesh, indices: ArrayLike<number>): THREE.Vector3 {
	const box = new THREE.Box3();
	const v = new THREE.Vector3();
	for (let i = 0; i < indices.length; i++) {
		const k = indices[i] * 3;
		box.expandByPoint(v.set(m.positions[k], m.positions[k + 1], -m.positions[k + 2]));
	}
	return box.isEmpty() ? new THREE.Vector3() : box.getCenter(new THREE.Vector3());
}

export class ModelLibrary {
	private textures = new Map<string, Promise<THREE.Texture | string>>();
	// The textures that loaded, for the next library (see the constructor).
	private loaded = new Map<string, THREE.Texture>();
	private materials = new Map<string, Promise<Material | string>>();

	// `before`: the library of the scan before. Its textures that loaded are used again: no second load, no second copy on the GPU, and
	// other parts of the tool (road materials, the placement ghosts) can still use them. A texture of the 3D view has no pixels after
	// its upload (see upload), so it must not be disposed while something can still use it. The textures that did not load are loaded
	// again when a model needs them (the new folders can have them). `changed`: textures whose file changed (see texturesChanged); they
	// load again too. The old copy stays on the GPU while something can still use it.
	constructor(before?: ModelLibrary, changed?: Set<string>) {
		for (const [path, t] of before?.loaded ?? []) {
			if (changed?.has(path)) continue;
			this.textures.set(path, Promise.resolve(t));
			this.loaded.set(path, t);
		}
	}

	material(path: string): Promise<Material | string> {
		let m = this.materials.get(path);
		if (!m) {
			m = loadMaterial(path).then((x) => cupLight(path, x), (e) => String(e));
			this.materials.set(path, m);
		}
		return m;
	}

	// A stage of an RVMAT for a surface: its texture or its procedural color. A stage that is not there, or whose texture does not load,
	// gets the neutral color.
	private async stage(mat: Material | undefined, i: number, kind: keyof typeof NEUTRAL): Promise<Stage> {
		const s = mat?.stages[i];
		const c = s ? proceduralColor(s.texture) : null;
		const t = s?.texture && !s.texture.startsWith("#") ? await this.texture(s.texture) : "";
		const xf = new THREE.Matrix3();
		if (s) xf.set(s.aside[0], s.up[0], s.pos[0], s.aside[1], s.up[1], s.pos[1], 0, 0, 1);
		return { tex: typeof t === "string" ? constantTexture(c ?? NEUTRAL[kind]) : t, uv: s?.uvSource === "tex1" ? 1 : 0, xf };
	}

	// The surface of a color texture with an RVMAT (not Multi, not leaves). Undefined without an RVMAT: the full light.
	private async surface(mat: Material | string | undefined, trunk: boolean): Promise<Surface | undefined> {
		if (!mat || typeof mat === "string") return undefined;
		const [ambient, diffuse, forced] = [mat.ambient, mat.diffuse, mat.forced].map((v) => v.slice(0, 3));
		// A trunk shader uses only diffuse[], for the two lights.
		if (trunk) return { ambient: diffuse, diffuse, forced: [0, 0, 0], mca: await this.stage(mat, 2, "mca") };
		if (/^tree/i.test(mat.pixelShader)) return undefined;
		const s: Surface = { ambient, diffuse, forced };
		if (/^super/i.test(mat.pixelShader)) [s.detail, s.macro, s.shade] = await Promise.all([this.stage(mat, 2, "detail"), this.stage(mat, 3, "macro"), this.stage(mat, 4, "shade")]);
		return s;
	}

	// Face material for a group: the face texture, or else the RVMAT (multimaterial, or its first color texture).
	// `crown` is the center of the faces of the group in Three.js space (see foliageMaterial).
	private async faceMaterial(g: Mesh["groups"][number], missing: string[], crown: THREE.Vector3): Promise<THREE.Material> {
		// A texture has real alpha when its name ends with _ca or its PAA flag tells so (GameProofFence_01_Net_CO.paa). The alpha of other
		// textures (for example tree bark) can be 0 or carry other data, so a cut-out would hide the trunk.
		const alpha = (t: THREE.Texture, path: string) => /_ca\.paa$/i.test(path) || t.userData.alpha === true;
		// The game draws only the front of a face. Two-sided faces show back faces that fight with the faces behind them (flicker).
		// The shadows stay two-sided, as before.
		// A trunk shader (TreeAdvTrunk) uses the alpha for other data: t_CocosNucifera3s_tall_F has the trunk texture
		// cocosnucifera_bark_combine_cs.paa with the PAA alpha flag, and a cut-out showed only rings of the trunk.
		const plain = async (t: THREE.Texture, path: string, mat?: Material | string) => withFog(withSurface(new THREE.MeshLambertMaterial({ map: t, alphaTest: alpha(t, path) && !trunk(mat) ? 0.5 : 0, shadowSide: THREE.DoubleSide }), await this.surface(mat, trunk(mat))));
		const leaves = async (t: THREE.Texture, mat?: Material | string) => {
			const m = typeof mat === "string" ? undefined : mat;
			// Only TreeAdv has the packed values. The other tree shaders get the usual values.
			return foliageMaterial(t, crown, foliageValues(m && /^treeadv/i.test(m.pixelShader) ? m : undefined), await this.stage(m, 2, "mca"));
		};
		const trunk = (m: Material | string | undefined) => !!m && typeof m !== "string" && /trunk/i.test(m.pixelShader);
		// An RVMAT with renderFlags NoZWrite (glass, decals) is blended with its alpha, not cut out.
		const blended = async (t: THREE.Texture, mat?: Material | string) => withFog(withSurface(new THREE.MeshLambertMaterial({ map: t, transparent: true, depthWrite: false, alphaTest: 0.01, shadowSide: THREE.DoubleSide }), await this.surface(mat, false)));
		const noZWrite = (m: Material | string | undefined) => !!m && typeof m !== "string" && m.renderFlags.some((f) => f.toLowerCase() === "nozwrite");
		if (g.texture && !g.texture.startsWith("#")) {
			const t = await this.texture(g.texture);
			if (typeof t !== "string") {
				const mat = g.material ? await this.material(g.material) : undefined;
				if (alpha(t, g.texture) && noZWrite(mat)) return blended(t, mat);
				return isFoliage(g.texture, mat) ? leaves(t, mat) : plain(t, g.texture, mat);
			}
			missing.push(`${g.texture}: ${t}`);
		}
		if (!g.material) return greyMaterial;
		const mat = await this.material(g.material);
		if (typeof mat === "string") {
			missing.push(`${g.material}: ${mat}`);
			return greyMaterial;
		}
		if (mat.pixelShader.toLowerCase().startsWith("multi")) {
			const tex = await Promise.all(
				mat.stages.map(async (s) => {
					const t = await this.texture(s.texture);
					if (typeof t === "string") {
						if (s.texture && !s.texture.startsWith("#")) missing.push(`${s.texture}: ${t}`);
						return greyTexture;
					}
					return t;
				}),
			);
			while (tex.length < 10) tex.push(greyTexture);
			return multiMaterial(mat, tex, { ambient: mat.ambient.slice(0, 3), diffuse: mat.diffuse.slice(0, 3), forced: mat.forced.slice(0, 3), shade: mat.stages[10]?.texture ? await this.stage(mat, 10, "shade") : undefined });
		}
		const co = mat.stages.find((s) => /_(co|ca)\.paa$/i.test(s.texture));
		if (!g.texture && co) {
			const t = await this.texture(co.texture);
			if (typeof t !== "string") return noZWrite(mat) ? blended(t, mat) : isFoliage(co.texture, mat) ? leaves(t, mat) : plain(t, co.texture, mat);
		}
		return greyMaterial;
	}
	private models = new Map<string, Promise<Model>>();
	// Set by the main 3D view: sends each new texture to the GPU at once (WebGLRenderer.initTexture). After the upload, the texture keeps
	// no copy of its pixels in memory, because a map with many mod models has GBs of textures. Such a texture can go to this one renderer
	// only, so the model preview has its own library (see ModelPanel). Do not set needsUpdate on these textures: there is nothing to upload again.
	upload?: (t: THREE.Texture) => void;

	texture(path: string): Promise<THREE.Texture | string> {
		let t = this.textures.get(path);
		if (!t) {
			// Procedural textures such as #(argb,8,8,3)color(...) have no file.
			t = path.startsWith("#") || !path ? Promise.resolve("procedural or empty") : loadDds(path).then((d) => this.sent(path, ddsTexture(d)), (e) => String(e));
			this.textures.set(path, t);
		}
		return t;
	}

	// See upload.
	private sent(path: string, t: THREE.CompressedTexture): THREE.Texture {
		this.loaded.set(path, t);
		if (!this.upload) return t;
		t.onUpdate = () => (t.mipmaps = []);
		this.upload(t);
		return t;
	}

	// `low` selects the least detailed visual LOD.
	model(name: string, low = false): Promise<Model> {
		const key = `${low ? "low" : "high"}|${name}`;
		let m = this.models.get(key);
		if (!m) {
			m = this.build(name, low);
			this.models.set(key, m);
		}
		return m;
	}

	clear() {
		this.textures.clear();
		this.loaded.clear();
		this.materials.clear();
		this.models.clear();
	}

	// Release the GPU memory of the model meshes, then forget all. For a library that is not used now. The textures stay on the GPU:
	// the next library uses them (see the constructor). A disposed mesh can still show (a placement ghost): it keeps its vertices and uploads again.
	dispose() {
		for (const m of this.models.values()) m.then((x) => x.geometry.dispose());
		this.clear();
	}

	private async build(name: string, low: boolean): Promise<Model> {
		try {
			const mesh = await loadMesh(name, low);
			// No visual faces (a clutter cutter has an empty visual LOD and a roadway LOD): show the roadway as a helper, else nothing.
			if (!mesh.groups.some((g) => g.indices.length)) return (await roadwayHelper(name, [...mesh.offset])) ?? { name, geometry: new THREE.BufferGeometry(), materials: [], triangles: 0, missing: [], offset: [...mesh.offset], empty: true };
			const missing: string[] = [];
			let materials = await Promise.all(mesh.groups.map((g) => this.faceMaterial(g, missing, groupCenter(mesh, g.indices))));
			const skew = skewOf(mesh.offset, mesh.contact, mesh.slope);
			if (skew || mesh.land.some((v) => v > 0)) {
				// The grey material is shared, so a model with terrain changes gets its own.
				materials = materials.map((x) => withGround(x === greyMaterial ? withFog(new THREE.MeshLambertMaterial({ color: 0x9a9a9a, shadowSide: THREE.DoubleSide })) : x, skew));
			}
			// Decals ("On surface" vertices) all lie 2 cm above the terrain, so two decals on top of each other flickered. A smaller decal
			// draws later, so the largest decal is at the bottom and the smallest on top.
			const rank = decalRank(mesh.positions, mesh.land);
			if (rank && mesh.land.every((v) => v > 0)) {
				// All vertices are on the surface: the model is flat. It draws after the roads and does not write depth (see SURFACE_ORDER in env.ts).
				materials = materials.map((x) => Object.assign(withSurfaceBias(x, DECAL_DEPTH_LIFT), { transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -4, userData: { ...x.userData, decal: rank, surface: true } }));
			} else if (rank) {
				// Some vertices are above the surface: the model keeps its depth write, and a depth offset puts the smaller decal nearer.
				for (const m of materials) Object.assign(m, { polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -4 - rank, userData: { ...m.userData, decal: rank } });
			}
			const triangles = mesh.groups.reduce((s, g) => s + g.indices.length / 3, 0);
			const geometry = meshGeometry(mesh);
			// Vanilla trees (t_) and bushes (b_) move in the wind, from the bottom of the model up.
			const plant = /^(t|b)_/i.exec(name.split(/[\\/]/).pop()!);
			if (plant) {
				geometry.computeBoundingBox();
				const base = geometry.boundingBox!.min.y;
				materials = materials.map((x) => withWind(x === greyMaterial ? withFog(new THREE.MeshLambertMaterial({ color: 0x9a9a9a, shadowSide: THREE.DoubleSide })) : x, base, plant[1].toLowerCase() === "t" ? 0.008 : 0.05));
			}
			// Many faces can use the same missing texture: show each message one time.
			return { name, geometry, materials, triangles, missing: [...new Set(missing)], offset: [...mesh.offset], skew };
		} catch (e) {
			if (String(e).includes("no visual LOD")) return (await roadwayHelper(name, [0, 0, 0])) ?? { name, geometry: new THREE.BufferGeometry(), materials: [], triangles: 0, missing: [], offset: [0, 0, 0], empty: true };
			return { name, geometry: oneGroupBox(), materials: [failMaterial], triangles: 12, missing: [], offset: [0, 0, 0], error: String(e) };
		}
	}
}
