// Draw an area on the terrain in the 3D view: a polygon (click the points; Enter or a double-click ends it) or a lasso (drag).
// Backspace removes the last point of the polygon. Escape cancels the area. The closed area goes to onClose, in meters (x east, y north).
// The mask painter (paint3d.ts) and the object erase tool (EraseArea) use it.
import * as THREE from "three";
import type { Editor } from "./editor";
import type { Viewer } from "./viewer";
import { is } from "./keys";

export type AreaMode = "polygon" | "lasso";

export class AreaDraw {
	private pts: number[][] = [];
	private lassoing = false;
	private mouse: number[] | null = null;
	private line: THREE.LineLoop;

	// `mode` gives the active tool, or null when the tool is off.
	constructor(private viewer: Viewer, private canvas: HTMLCanvasElement, color: number, private mode: () => AreaMode | null, private onClose: (pts: number[][]) => void) {
		this.line = new THREE.LineLoop(new THREE.BufferGeometry(), new THREE.LineBasicMaterial({ color, depthTest: false }));
		this.line.renderOrder = 10;
		this.line.frustumCulled = false;
		this.line.userData.noReflect = true;
		viewer.scene.add(this.line);
		canvas.addEventListener("pointerdown", (e) => this.down(e));
		canvas.addEventListener("pointermove", (e) => this.move(e));
		window.addEventListener("pointerup", () => this.up());
		canvas.addEventListener("dblclick", () => this.mode() === "polygon" && this.close());
		canvas.addEventListener("keydown", (e) => this.key(e));
		// When the tool goes off (an other tool, an other tab), the open area goes away.
		const prev = viewer.onFrame;
		viewer.onFrame = () => {
			prev?.();
			if (this.pts.length && !this.mode()) this.cancel();
		};
	}

	// Remove the open area.
	cancel() {
		this.pts = [];
		this.lassoing = false;
		this.mouse = null;
		this.draw();
	}

	private pick(e: { clientX: number; clientY: number }): number[] | null {
		const r = this.canvas.getBoundingClientRect();
		const g = this.viewer.pick(new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1));
		return g ? [g.x, g.y] : null;
	}

	private down(e: PointerEvent) {
		const m = this.mode();
		if (!m || e.button !== 0 || !this.viewer.terrain) return;
		const p = this.pick(e);
		if (!p) return;
		if (m === "lasso") {
			this.pts = [];
			this.lassoing = true;
		}
		this.pts.push(p);
		this.draw();
	}

	private move(e: PointerEvent) {
		const m = this.mode();
		if (!m) return;
		if (this.lassoing) {
			if (!(e.buttons & 1)) return this.up();
			const p = this.pick(e);
			const q = this.pts[this.pts.length - 1];
			if (p && Math.hypot(p[0] - q[0], p[1] - q[1]) >= (this.viewer.terrain?.cell ?? 1)) {
				this.pts.push(p);
				this.draw();
			}
		} else if (m === "polygon" && this.pts.length) {
			// The polygon shows to the mouse.
			this.mouse = this.pick(e);
			this.draw();
		}
	}

	private up() {
		if (this.lassoing) this.close();
	}

	private key(e: KeyboardEvent) {
		if (!this.mode() || !this.pts.length) return;
		if (is(e, "tool.finish")) this.close();
		else if (is(e, "tool.cancel")) this.cancel();
		else if (is(e, "tool.backPoint") && !this.lassoing) {
			this.pts.pop();
			this.draw();
		} else return;
		e.preventDefault();
		e.stopPropagation();
	}

	private close() {
		const pts = this.pts;
		this.cancel();
		if (pts.length >= 3) this.onClose(pts);
	}

	private draw() {
		const all = this.mouse && !this.lassoing ? [...this.pts, this.mouse] : this.pts;
		const pos = all.flatMap((p) => [p[0], (this.viewer.heightAt(p[0], p[1]) ?? 0) + 0.6, -p[1]]);
		this.line.geometry.dispose();
		this.line.geometry = new THREE.BufferGeometry().setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
		this.viewer.redraw();
	}
}

// Delete page of the Objects tab: delete the objects inside a polygon or a lasso area (visible layers that are not locked; one undo step).
export class EraseArea {
	enabled = false;
	private area: AreaDraw;

	constructor(viewer: Viewer, ed: Editor, canvas: HTMLCanvasElement, readonly kind: AreaMode, onDone: (n: number) => void) {
		this.area = new AreaDraw(viewer, canvas, 0xff4040, () => (this.enabled ? kind : null), (pts) => onDone(ed.deleteInside(pts)));
	}

	setEnabled(on: boolean) {
		this.enabled = on;
		this.area.cancel();
	}
}
