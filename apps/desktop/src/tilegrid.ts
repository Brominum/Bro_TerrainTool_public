// The outlines of the game tiles on the terrain (Paint tab), after a tile check of the Export tab: the tiles with more than 6 layers in
// red, the tile that "Show" selected (focus) in yellow, the other tiles in grey.
import * as THREE from "three";
import type { TileLayers } from "./data";
import type { Viewer } from "./viewer";

// File name part of a tile: M_001_004 is column 1 from the west, row 4 from the north.
export const tileName = (t: { tx: number; ty: number }) => `M_${String(t.tx).padStart(3, "0")}_${String(t.ty).padStart(3, "0")}`;

export type TileGridData = { tiles: TileLayers[]; focus?: [number, number] } | null;
const GREY = [0.6, 0.6, 0.6];
const RED = [1, 0.05, 0.05];
const YELLOW = [1, 0.65, 0.05];
// Points on each side of a tile, so that the outline follows the ground.
const STEPS = 16;

export class TileGrid {
	private lines = new THREE.LineSegments(new THREE.BufferGeometry(), new THREE.LineBasicMaterial({ vertexColors: true, depthTest: false, transparent: true }));

	constructor(private viewer: Viewer) {
		this.lines.frustumCulled = false;
		this.lines.renderOrder = 9;
		this.lines.visible = false;
		viewer.scene.add(this.lines);
	}

	show(on: boolean) {
		this.lines.visible = on;
		this.viewer.redraw();
	}

	// size: the mask size in pixels.
	set(g: TileGridData, size?: { width: number; height: number }) {
		const t = this.viewer.terrain;
		const [pos, col]: number[][] = [[], []];
		if (g && size && t) {
			const [kx, ky] = [(t.ncols * t.cell) / size.width, (t.nrows * t.cell) / size.height];
			const rank = (x: TileLayers) => (g.focus && x.tx === g.focus[0] && x.ty === g.focus[1] ? 2 : x.layers.length > 6 ? 1 : 0);
			// The red and the yellow outlines are on top of the grey ones.
			for (const x of [...g.tiles].sort((a, b) => rank(a) - rank(b))) {
				const c = [GREY, RED, YELLOW][rank(x)];
				const [x0, y0, x1, y1] = x.rect;
				const ring = [[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]];
				const at = (i: number, k: number) => {
					const [a, b] = [ring[i], ring[i + 1]];
					const [px, py] = [(a[0] + ((b[0] - a[0]) * k) / STEPS) * kx, (size.height - a[1] - ((b[1] - a[1]) * k) / STEPS) * ky];
					pos.push(px, (this.viewer.heightAt(px, py) ?? 0) + 0.5, -py);
					col.push(...c);
				};
				for (let i = 0; i < 4; i++) for (let k = 0; k < STEPS; k++) (at(i, k), at(i, k + 1));
			}
		}
		this.lines.geometry.dispose();
		this.lines.geometry = new THREE.BufferGeometry().setAttribute("position", new THREE.Float32BufferAttribute(pos, 3)).setAttribute("color", new THREE.Float32BufferAttribute(col, 3));
		this.viewer.redraw();
	}
}
