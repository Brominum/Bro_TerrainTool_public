// Post effects of the 3D view: ambient occlusion (GTAO) and bloom. Each one can be off. The tone curve of Arma 3 (TONE in lighting.ts)
// is the custom tone mapping of three.js: the materials use it when they draw to the screen, the OutputPass after the effects.
// The scene renders into one target with a depth texture. GTAO reads that depth (the normals come from the depth), because its own
// normal pass would draw the terrain flat: the terrain gets its heights in the vertex shader.
import * as THREE from "three";
import { GTAOPass } from "three/examples/jsm/postprocessing/GTAOPass.js";
import { OutputPass } from "three/examples/jsm/postprocessing/OutputPass.js";
import { UnrealBloomPass } from "three/examples/jsm/postprocessing/UnrealBloomPass.js";
import { GAMMA, TONE, untone } from "./lighting";

const f = (x: number) => x.toFixed(6);
const { a, b, c, d, e, f: ff, w } = TONE;
const hable = (x: string) => `((${x} * (${f(a)} * ${x} + ${f(c * b)}) + ${f(d * e)}) / (${x} * (${f(a)} * ${x} + ${f(b)}) + ${f(d * ff)}) - ${f(e / ff)})`;
const white = (w * (a * w + c * b) + d * e) / (w * (a * w + b) + d * ff) - e / ff;
THREE.ShaderChunk.tonemapping_pars_fragment = THREE.ShaderChunk.tonemapping_pars_fragment.replace(
	"vec3 CustomToneMapping( vec3 color ) { return color; }",
	// The game writes curve ^ (1 / GAMMA) to the screen. three.js encodes the result as sRGB after this, so the function gives the value
	// that the sRGB curve changes into curve ^ (1 / GAMMA).
	`vec3 CustomToneMapping( vec3 color ) {
	vec3 x = max(color * toneMappingExposure, vec3(0.0));
	vec3 y = pow(clamp(${hable("x")} / ${f(white)}, vec3(0.0), vec3(1.0)), vec3(${f(1 / GAMMA)}));
	return mix(pow((y + 0.055) / 1.055, vec3(2.4)), y / 12.92, vec3(lessThanEqual(y, vec3(0.04045))));
}`,
);

export interface PostSettings {
	ao: boolean;
	bloom: boolean;
}

export class Post {
	private scene: THREE.WebGLRenderTarget;
	private mid: THREE.WebGLRenderTarget;
	private ao?: GTAOPass;
	private bloom?: UnrealBloomPass;
	private out = new OutputPass();
	private size = new THREE.Vector2(1, 1);

	constructor(private renderer: THREE.WebGLRenderer, private world: THREE.Scene, private camera: THREE.PerspectiveCamera) {
		this.scene = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, samples: 4, depthTexture: new THREE.DepthTexture(1, 1) });
		this.mid = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType });
		this.out.renderToScreen = true;
		renderer.toneMapping = THREE.CustomToneMapping;
	}

	setSize(w: number, h: number) {
		this.size.set(w, h);
		this.scene.setSize(w, h);
		this.mid.setSize(w, h);
		// The ambient occlusion works at half the size (it is soft), so it costs less.
		this.ao?.setSize(Math.ceil(w / 2), Math.ceil(h / 2));
		this.bloom?.setSize(w, h);
	}

	// Draw one frame. Without effects the scene goes straight to the screen.
	// `view` is the camera that draws. The ambient occlusion always uses the perspective camera of the constructor.
	render(s: PostSettings, view: THREE.Camera = this.camera) {
		const r = this.renderer;
		if (!s.ao && !s.bloom) {
			r.setRenderTarget(null);
			r.render(this.world, view);
			return;
		}
		r.setRenderTarget(this.scene);
		r.clear();
		r.render(this.world, view);
		let read = this.scene;
		if (s.ao) {
			if (!this.ao) {
				this.ao = new GTAOPass(this.world, this.camera, Math.ceil(this.size.x / 2), Math.ceil(this.size.y / 2));
				// setGBuffer with a depth texture needs the normal target of the first call (three r186), so it comes after the constructor.
				this.ao.setGBuffer(this.scene.depthTexture!, undefined);
				// Radius in meters: the contact shadows under trees, walls, and in small valleys.
				this.ao.updateGtaoMaterial({ radius: 4, distanceExponent: 1.5, thickness: 4, scale: 1.2, samples: 16, distanceFallOff: 1 });
				this.ao.blendIntensity = 0.85;
				// Far away the depth is too coarse for the normals that GTAO makes from it (blotches on far hills), so the AO fades out from 250 to 600 m.
				this.ao.gtaoMaterial.defines.FRAGMENT_OUTPUT = "vec4(vec3(mix(ao, 1., smoothstep(250., 600., -viewPos.z))), 1.)";
				this.ao.gtaoMaterial.needsUpdate = true;
			}
			this.ao.render(r, this.mid, read, 0, false);
			read = this.mid;
		}
		if (s.bloom) {
			if (!this.bloom) {
				// A gentle bloom: only the brightest parts (the sky near the sun, bright sand, lit roofs) glow a little, close around them.
				// The threshold is in scene values before the tone curve: the value that shows as 0.95.
				this.bloom = new UnrealBloomPass(this.size.clone(), 0.035, 0.3, untone(0.95));
				this.bloom.setSize(this.size.x, this.size.y);
			}
			// The bloom adds its glow into the input target.
			this.bloom.render(r, read, read, 0, false);
		}
		this.out.render(r, null!, read, 0, false);
	}
}
