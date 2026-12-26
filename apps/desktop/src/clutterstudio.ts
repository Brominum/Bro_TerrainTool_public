// Pictures of clutter models, and the test patch of a layer (its ground texture with its clutter), for the Ground page of the Config tab. All pictures
// come from one WebGL context: the scene is rendered, then copied into a usual canvas. The models have their own library, because the
// textures of the 3D view library keep no pixels after their upload.
import * as THREE from "three";
import { Clutter, type ClutterItem } from "./clutter";
import { ModelLibrary } from "./models";
import { withoutMap } from "./preview";

// The edge length of the test patch in meters.
const PATCH = 12;
const THUMB = 96;

export interface PatchLook {
	// The ground texture (game path), and the meters of one repeat.
	texture?: string;
	repeat: number;
	items: ClutterItem[];
	grid: number;
}

export class ClutterStudio {
	private renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true });
	private lib = new ModelLibrary();
	private thumbs = new Map<string, Promise<HTMLCanvasElement | null>>();
	private camera = new THREE.PerspectiveCamera(35, 1, 0.01, 200);
	private patch = this.stage();
	private ground = new THREE.Mesh(new THREE.PlaneGeometry(PATCH, PATCH).rotateX(-Math.PI / 2), new THREE.MeshLambertMaterial({ color: 0x777777 }));
	private clutter = new Clutter({ heightAt: () => 0, ids: () => ({ w: 1, h: 1, data: new Uint8Array(1), size: PATCH, layers: new Uint8Array(1) }), cut: () => false });
	// The number of the last patch request: an older one stops.
	private last = 0;

	constructor() {
		this.ground.position.set(PATCH / 2, 0, -PATCH / 2);
		this.patch.add(this.ground, this.clutter.group);
	}

	// Read the models and the textures again (a new scan of the asset folders).
	reset() {
		this.lib = new ModelLibrary();
		this.thumbs.clear();
	}

	private stage(): THREE.Scene {
		const s = new THREE.Scene();
		s.add(new THREE.AmbientLight(0xffffff, 3.5));
		const sun = new THREE.DirectionalLight(0xffffff, 3.5);
		sun.position.set(0.5, 0.8, 0.6);
		s.add(sun);
		return s;
	}

	private shoot(scene: THREE.Scene, w: number, h: number, to: HTMLCanvasElement) {
		this.renderer.setSize(w, h, false);
		this.camera.aspect = w / h;
		this.camera.updateProjectionMatrix();
		this.camera.updateMatrixWorld();
		withoutMap(() => this.renderer.render(scene, this.camera));
		to.width = w;
		to.height = h;
		to.getContext("2d")!.drawImage(this.renderer.domElement, 0, 0);
	}

	// The picture of a model, or null when it does not load. A picture is made one time.
	thumb(model: string): Promise<HTMLCanvasElement | null> {
		const key = model.toLowerCase();
		let t = this.thumbs.get(key);
		if (!t) this.thumbs.set(key, (t = this.makeThumb(model)));
		return t;
	}

	private async makeThumb(model: string): Promise<HTMLCanvasElement | null> {
		const m = await this.lib.model(model);
		if (m.error || m.empty) return null;
		const scene = this.stage();
		scene.add(new THREE.Mesh(m.geometry, m.materials));
		if (!m.geometry.boundingSphere) m.geometry.computeBoundingSphere();
		const b = m.geometry.boundingSphere!;
		this.camera.position.copy(b.center).add(new THREE.Vector3(0.5, 0.35, 0.8).normalize().multiplyScalar(Math.max(0.05, b.radius) * 2.6));
		this.camera.lookAt(b.center);
		const c = document.createElement("canvas");
		this.shoot(scene, THUMB, THUMB, c);
		return c;
	}

	// Load the models and the texture of a patch. Returns the function that renders it for a turn of the camera (radians), or null when a newer
	// request came.
	async look(o: PatchLook): Promise<((yaw: number, to: HTMLCanvasElement) => void) | null> {
		const run = ++this.last;
		const [tex] = await Promise.all([o.texture ? this.lib.texture(o.texture) : "", ...o.items.map((i) => this.lib.model(i.model))]);
		if (run !== this.last) return null;
		const mat = this.ground.material;
		const map = typeof tex === "string" ? null : tex.clone();
		if (map) {
			map.wrapS = map.wrapT = THREE.RepeatWrapping;
			map.repeat.setScalar(PATCH / o.repeat);
			map.needsUpdate = true;
		}
		mat.map?.dispose();
		mat.map = map;
		mat.color.set(map ? 0xffffff : 0x777777);
		mat.needsUpdate = true;
		this.clutter.set({ layers: [o.items], grid: o.grid }, this.lib);
		// The models are in the library, so the clutter has them after this step.
		await Promise.all(o.items.map((i) => this.lib.model(i.model)));
		return (yaw, to) => {
			if (run !== this.last) return;
			const [w, h] = [to.clientWidth || 280, to.clientHeight || 180];
			const mid = PATCH / 2;
			this.camera.position.set(mid + Math.sin(yaw) * 10, 5, -mid + Math.cos(yaw) * 10);
			this.camera.lookAt(mid, 0.2, -mid);
			this.camera.aspect = w / h;
			this.camera.updateProjectionMatrix();
			this.camera.updateMatrixWorld();
			const f = new THREE.Frustum().setFromProjectionMatrix(new THREE.Matrix4().multiplyMatrices(this.camera.projectionMatrix, this.camera.matrixWorldInverse));
			this.clutter.update(mid, mid, 60, true, f, this.camera);
			this.shoot(this.patch, w * window.devicePixelRatio, h * window.devicePixelRatio, to);
		};
	}
}
