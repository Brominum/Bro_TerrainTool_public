// Mask and satellite painting in the view (Paint tab). The paint tools (MaskView) get image points from the terrain under the mouse:
// the brushes and the flood fill. The polygon and the lasso are drawn on the terrain (see area.ts).
import * as THREE from "three";
import { AreaDraw } from "./area";
import type { MaskView } from "./maskview";
import type { Viewer } from "./viewer";

export class Paint3D {
	enabled = false;
	private ring: THREE.LineLoop;
	// The place that the clone brush copies from.
	private cloneRing: THREE.LineLoop;
	private painting = false;

	constructor(private viewer: Viewer, private mv: MaskView, private canvas: HTMLCanvasElement) {
		this.ring = this.circle(0x40e0ff);
		this.cloneRing = this.circle(0xffd040);
		const prev = viewer.onFrame;
		viewer.onFrame = () => {
			prev?.();
			this.updateRing();
		};
		canvas.addEventListener("pointerdown", (e) => this.down(e));
		canvas.addEventListener("pointermove", (e) => this.move(e));
		window.addEventListener("pointerup", () => this.up());
		new AreaDraw(viewer, canvas, 0x40e0ff, () => (this.enabled ? mv.areaTool() : null), (pts) => {
			const t = this.viewer.terrain;
			const z = this.mv.size();
			if (!t || !z) return;
			const [w, h] = [t.ncols * t.cell, t.nrows * t.cell];
			this.mv.paintPolygon(pts.map((p) => [(p[0] / w) * z.width, ((h - p[1]) / h) * z.height]));
		});
	}

	private circle(color: number): THREE.LineLoop {
		const g = new THREE.BufferGeometry();
		g.setAttribute("position", new THREE.BufferAttribute(new Float32Array(64 * 3), 3));
		const ring = new THREE.LineLoop(g, new THREE.LineBasicMaterial({ color, depthTest: false }));
		ring.frustumCulled = false;
		ring.renderOrder = 10;
		ring.visible = false;
		this.viewer.scene.add(ring);
		return ring;
	}

	// Image pixel (row 0 is the north row) of the terrain under the mouse.
	private image(e: PointerEvent): number[] | null {
		const r = this.canvas.getBoundingClientRect();
		const c = this.viewer.pick(new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1));
		return c && this.pixel(c);
	}

	// Image pixel of a point on the terrain (local meters).
	private pixel(c: { x: number; y: number }): number[] | null {
		const t = this.viewer.terrain;
		const z = this.mv.size();
		if (!t || !z) return null;
		return [(c.x / (t.ncols * t.cell)) * z.width, ((t.nrows * t.cell - c.y) / (t.nrows * t.cell)) * z.height];
	}

	// Pick the mask layer or the color under the mouse (see MaskView.pick).
	pick() {
		const c = this.viewer.lastCursor;
		const p = c && this.pixel(c);
		if (p) this.mv.pick(p);
	}

	private updateRing() {
		const c = this.viewer.lastCursor;
		const { mv } = this;
		const k = mv.metersPerPx();
		this.place(this.ring, this.enabled && c && k > 0 && mv.in3d() ? [c.x, c.y] : null);
		const t = this.viewer.terrain;
		let s: number[] | null = null;
		if (this.enabled && t && k > 0 && mv.target === "sat" && mv.satTool === "clone") {
			if (mv.cloneOff && c) s = [c.x + mv.cloneOff[0] * k, c.y - mv.cloneOff[1] * k];
			else if (mv.cloneSrc) s = [mv.cloneSrc[0] * k, t.nrows * t.cell - mv.cloneSrc[1] * k];
		}
		this.place(this.cloneRing, s);
	}

	// Put a ring with the brush radius on the ground at a point (local meters), or hide it.
	private place(ring: THREE.LineLoop, at: number[] | null) {
		ring.visible = !!at;
		if (!at) return;
		const r = this.mv.radius;
		const p = ring.geometry.getAttribute("position") as THREE.BufferAttribute;
		const h = this.viewer.heightAt(at[0], at[1]) ?? 0;
		for (let i = 0; i < 64; i++) {
			const a = (i / 64) * Math.PI * 2;
			const [x, y] = [at[0] + Math.cos(a) * r, at[1] + Math.sin(a) * r];
			p.setXYZ(i, x, (this.viewer.heightAt(x, y) ?? h) + 0.5, -y);
		}
		p.needsUpdate = true;
	}

	private down(e: PointerEvent) {
		if (!this.enabled || e.button !== 0 || !this.mv.in3d()) return;
		const p = this.image(e);
		if (!p) return;
		this.mv.begin(p, e);
		this.painting = true;
	}

	private move(e: PointerEvent) {
		if (!this.painting) return;
		if (!(e.buttons & 1)) return this.up();
		const p = this.image(e);
		if (p) this.mv.strokeTo(p);
	}

	private up() {
		if (!this.painting) return;
		this.painting = false;
		this.mv.endStroke();
	}
}
