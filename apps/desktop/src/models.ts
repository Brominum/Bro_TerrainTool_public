// Model library: build Three.js meshes from the P3D meshes and the PAA (DXT) textures. Each model and texture loads one time.
import * as THREE from "three";
import { DECAL_DEPTH_LIFT, groundUniforms, HEIGHT_COMMON, withFog, withSurfaceBias, withWind } from "./env";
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
	// The model has LandContact points (placement = slopelandcontact, for example fences). The game shears it to the terrain, so it must stay upright.
	contact?: boolean;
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

// Multimaterial (pixel shader Multi): stages 0 to 3 are tiled layers, stage 4 is the mask, stage 9 is the macro color (_mc).
// Mask: black selects layer 0, red layer 1, green layer 2, blue layer 3. Found from the user test with IndustrialShed_01_F.
// Layers and macro map as the Multi shader code on the BI wiki page "Multimaterial": layer 0, then a lerp to layer 1, 2, and 3 with
// the mask red, green, and blue. The macro map does not replace the layers. It changes only their mean color: the macro color
// divided by the mean color of the masked layers (smallest mipmap), limited to 0 to 2, times the layers, lerped with the macro alpha.
// Before, the macro map was lerped over the layers. Livonia macro maps (barn_w_01_mc.paa) have alpha 1, so only the macro map showed.
// shortcut: the normal maps, the specular maps, and the ambient shadow (_ads) are not used. The uvTransform uses only scale and offset.
function multiMaterial(mat: Material, tex: THREE.Texture[]): THREE.Material {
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
	};
	const m = new THREE.MeshLambertMaterial({ shadowSide: THREE.DoubleSide });
	m.onBeforeCompile = (sh) => {
		Object.assign(sh.uniforms, uniforms);
		sh.vertexShader = sh.vertexShader
			.replace("#include <common>", "#include <common>\nattribute vec2 uvA;\nattribute vec2 uvB;\nvarying vec2 vUvA;\nvarying vec2 vUvB;")
			.replace("#include <begin_vertex>", "#include <begin_vertex>\nvUvA = uvA;\nvUvB = uvB;");
		sh.fragmentShader = sh.fragmentShader
			.replace(
				"#include <common>",
				"#include <common>\nuniform sampler2D mL0, mL1, mL2, mL3, mMask, mMacro;\nuniform vec4 mXf[4];\nuniform float mHasMacro, mMaskUv, mMacroUv;\nvarying vec2 vUvA;\nvarying vec2 vUvB;\nvec2 mUv(int i) { return vUvA * mXf[i].xy + mXf[i].zw; }",
			)
			.replace(
				"#include <map_fragment>",
				`vec3 mk = texture2D(mMask, mix(vUvA, vUvB, mMaskUv)).rgb;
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
				diffuseColor.rgb *= col;`,
			);
	};
	m.customProgramCacheKey = () => "multi";
	return withFog(m);
}
// Foliage (leaves of trees and bushes). The normals of the leaf cards point in random directions, so the sun lights only some of the cards
// and the crown is dark. Arma lights a crown almost evenly. This material uses a normal that points out from the center of the crown
// (and a little up), the same normal on the two sides of a card, and FOLIAGE_SHADOW of the shadow strength (the crown bleed of TreeAdv).
// As the TreeAdv shader of Arma 3, the light goes through the leaves: FOLIAGE_FORCED of the sun light comes to all leaves, the rest
// follows a wrapped cosine (also some light on the far side of the crown). The sky light is FOLIAGE_AMBIENT times stronger.
// The leaf textures are used as linear values (no sRGB decode), times FOLIAGE_GAIN. The Livonia leaf textures are very dark (the mean
// of t_piceaabies_leaves_ca.paa is 12, 15, 10 of 255). With the sRGB decode they had to be 11 times brighter than the ground light to
// match the game. As linear values, the needles near the camera and the far LOD (t_piceaabies_3s_lod4_ca.paa) both match the game
// with the same factor. So TreeAdv does not decode the texture as sRGB.
// shortcut: the values are set to the spruces of an Arma 3 screenshot (the user, Nov 2026), not taken from the RVMAT (TreeAdv keeps
// other data in ambient[], forcedDiffuse[], and emmisive[]). Check them with other tree packs (plants_f, Tanoa).
const FOLIAGE_FORCED = 0.6;
const FOLIAGE_WRAP = 0.5;
const FOLIAGE_AMBIENT = 1.3;
const FOLIAGE_SHADOW = 0.3;
const FOLIAGE_GAIN = 0.22;
const FOLIAGE_LIGHT = THREE.ShaderChunk.lights_lambert_pars_fragment.replace(
	"float dotNL = saturate( dot( geometryNormal, directLight.direction ) );",
	`float dotNL = mix(saturate((dot(geometryNormal, directLight.direction) + ${FOLIAGE_WRAP.toFixed(2)}) / ${(1 + FOLIAGE_WRAP).toFixed(2)}), 1.0, ${FOLIAGE_FORCED.toFixed(2)});`,
);
function foliageMaterial(t: THREE.Texture, crown: THREE.Vector3): THREE.Material {
	const m = new THREE.MeshLambertMaterial({ map: t, alphaTest: 0.5, side: THREE.DoubleSide });
	m.onBeforeCompile = (sh) => {
		sh.uniforms.uCrown = { value: crown };
		sh.vertexShader = sh.vertexShader
			.replace("#include <common>", "#include <common>\nuniform vec3 uCrown;")
			.replace(
				"#include <beginnormal_vertex>",
				"vec3 crownDir = position - uCrown;\nvec3 objectNormal = normalize((dot(crownDir, crownDir) > 1e-6 ? normalize(crownDir) : vec3(0.0)) + vec3(0.0, 0.6, 0.0));",
			);
		sh.fragmentShader = sh.fragmentShader
			.replace("#include <map_fragment>", `#include <map_fragment>\ndiffuseColor.rgb = sRGBTransferOETF(vec4(diffuseColor.rgb, 1.0)).rgb * ${FOLIAGE_GAIN.toFixed(3)};`)
			.replace("#include <normal_fragment_begin>", "#include <normal_fragment_begin>\n#ifdef DOUBLE_SIDED\nnormal *= faceDirection;\n#endif")
			.replace("#include <lights_lambert_pars_fragment>", FOLIAGE_LIGHT)
			.replace("#include <lights_fragment_begin>", THREE.ShaderChunk.lights_fragment_begin.replaceAll("directionalLightShadow.shadowIntensity", `${FOLIAGE_SHADOW.toFixed(2)} * directionalLightShadow.shadowIntensity`))
			.replace("#include <lights_fragment_end>", `#if defined( RE_IndirectDiffuse )\nirradiance *= ${FOLIAGE_AMBIENT.toFixed(2)};\n#endif\n#include <lights_fragment_end>`);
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
// ground, and a model with LandContact points (placement = slopelandcontact, fences) is sheared up or down so that the points
// touch the ground. The shear changes linearly between the two points (one point: a shift). LandContact heights are bilinear, as
// Viewer.heightAt. "On surface" heights are on the terrain triangles, as Viewer.meshHeightAt, so a decal lies on the same surface as a road.
// shortcut: the shadow map uses the model without these changes, and more than 2 LandContact points use the 2 that are furthest apart.
const GROUND_COMMON = /* glsl */ `${HEIGHT_COMMON}
attribute float aLand;
uniform vec3 uC0;
uniform vec3 uC1;
uniform float uCN;
float gH(vec3 w) {
	vec2 c = clamp(vec2(w.x, -w.z) / uGCell, vec2(0.0), uGSize - 1.0);
	vec2 i = min(floor(c), uGSize - 2.0);
	vec2 f = c - i;
	ivec2 k = ivec2(i);
	return mix(mix(gAt(k), gAt(k + ivec2(1, 0)), f.x), mix(gAt(k + ivec2(0, 1)), gAt(k + ivec2(1, 1)), f.x), f.y);
}
float gHT(vec3 w) {
	vec2 c = clamp(vec2(w.x, -w.z) / uGCell, vec2(0.0), uGSize - 1.0);
	vec2 i = min(floor(c), uGSize - 2.0);
	vec2 f = c - i;
	ivec2 k = ivec2(i);
	float h10 = gAt(k + ivec2(1, 0));
	float h01 = gAt(k + ivec2(0, 1));
	if (f.x + f.y <= 1.0) {
		float h00 = gAt(k);
		return h00 + f.x * (h10 - h00) + f.y * (h01 - h00);
	}
	float h11 = gAt(k + ivec2(1, 1));
	return h11 + (1.0 - f.x) * (h01 - h11) + (1.0 - f.y) * (h10 - h11);
}`;
const GROUND_VERTEX = /* glsl */ `
mat4 gM = modelMatrix;
#ifdef USE_INSTANCING
gM = gM * instanceMatrix;
#endif
float gDy = 0.0;
if (uCN > 0.5) {
	vec3 w0 = (gM * vec4(uC0, 1.0)).xyz;
	vec3 w1 = (gM * vec4(uC1, 1.0)).xyz;
	vec2 dd = uC1.xz - uC0.xz;
	float t = uCN > 1.5 ? clamp(dot(transformed.xz - uC0.xz, dd) / max(dot(dd, dd), 1e-6), 0.0, 1.0) : 0.0;
	gDy = mix(gH(w0) - w0.y, gH(w1) - w1.y, t);
}
if (aLand > 0.5) {
	vec3 w = (gM * vec4(transformed, 1.0)).xyz;
	gDy = gHT(w) + 0.02 - w.y;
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

// Add the terrain changes above to a material. `contact` holds 0 to 2 LandContact points (Three.js model space).
function withGround<T extends THREE.Material>(m: T, contact: THREE.Vector3[]): T {
	const prev = m.onBeforeCompile.bind(m);
	const key = m.customProgramCacheKey();
	const u = { uC0: { value: contact[0] ?? new THREE.Vector3() }, uC1: { value: contact[1] ?? new THREE.Vector3() }, uCN: { value: contact.length } };
	m.onBeforeCompile = (sh, r) => {
		prev(sh, r);
		Object.assign(sh.uniforms, groundUniforms, u);
		sh.vertexShader = sh.vertexShader.replace("#include <common>", `#include <common>${GROUND_COMMON}`).replace("#include <begin_vertex>", `#include <begin_vertex>${GROUND_VERTEX}`);
	};
	m.customProgramCacheKey = () => `${key}|ground`;
	return m;
}

// LandContact points (Arma model space, x y z for each) in Three.js space. More than 2: the 2 that are furthest apart.
function contactPoints(c: Float32Array): THREE.Vector3[] {
	const p: THREE.Vector3[] = [];
	for (let i = 0; i + 2 < c.length; i += 3) p.push(new THREE.Vector3(c[i], c[i + 1], -c[i + 2]));
	if (p.length <= 2) return p;
	let best = [p[0], p[1]];
	for (const a of p) for (const b of p) if (a.distanceToSquared(b) > best[0].distanceToSquared(best[1])) best = [a, b];
	return best;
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
			m = loadMaterial(path).catch((e) => String(e));
			this.materials.set(path, m);
		}
		return m;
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
		const plain = (t: THREE.Texture, path: string, mat?: Material | string) => withFog(new THREE.MeshLambertMaterial({ map: t, alphaTest: alpha(t, path) && !trunk(mat) ? 0.5 : 0, shadowSide: THREE.DoubleSide }));
		const trunk = (m: Material | string | undefined) => !!m && typeof m !== "string" && /trunk/i.test(m.pixelShader);
		// An RVMAT with renderFlags NoZWrite (glass, decals) is blended with its alpha, not cut out.
		const blended = (t: THREE.Texture) => withFog(new THREE.MeshLambertMaterial({ map: t, transparent: true, depthWrite: false, alphaTest: 0.01, shadowSide: THREE.DoubleSide }));
		const noZWrite = (m: Material | string | undefined) => !!m && typeof m !== "string" && m.renderFlags.some((f) => f.toLowerCase() === "nozwrite");
		if (g.texture && !g.texture.startsWith("#")) {
			const t = await this.texture(g.texture);
			if (typeof t !== "string") {
				const mat = g.material ? await this.material(g.material) : undefined;
				if (alpha(t, g.texture) && noZWrite(mat)) return blended(t);
				return isFoliage(g.texture, mat) ? foliageMaterial(t, crown) : plain(t, g.texture, mat);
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
			return multiMaterial(mat, tex);
		}
		const co = mat.stages.find((s) => /_(co|ca)\.paa$/i.test(s.texture));
		if (!g.texture && co) {
			const t = await this.texture(co.texture);
			if (typeof t !== "string") return noZWrite(mat) ? blended(t) : isFoliage(co.texture, mat) ? foliageMaterial(t, crown) : plain(t, co.texture, mat);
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
			const contact = contactPoints(mesh.contact);
			if (contact.length || mesh.land.some((v) => v > 0)) {
				// The grey material is shared, so a model with terrain changes gets its own.
				materials = materials.map((x) => withGround(x === greyMaterial ? withFog(new THREE.MeshLambertMaterial({ color: 0x9a9a9a, shadowSide: THREE.DoubleSide })) : x, contact));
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
			return { name, geometry, materials, triangles, missing: [...new Set(missing)], offset: [...mesh.offset], contact: contact.length > 0 };
		} catch (e) {
			if (String(e).includes("no visual LOD")) return (await roadwayHelper(name, [0, 0, 0])) ?? { name, geometry: new THREE.BufferGeometry(), materials: [], triangles: 0, missing: [], offset: [0, 0, 0], empty: true };
			return { name, geometry: oneGroupBox(), materials: [failMaterial], triangles: 12, missing: [], offset: [0, 0, 0], error: String(e) };
		}
	}
}
