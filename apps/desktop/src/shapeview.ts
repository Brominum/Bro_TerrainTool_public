// Shape editor in the 3D view (the "Shapes" view). The shapes are in the object store (ObjectStore.shapes).
// Mouse: while a new shape is open, each click adds a point (a thin line goes from the last point to the mouse); a click on the last
// point, Enter, a double-click, or Escape ends it, and a click on the first point closes a polygon (Backspace removes the last point).
// Else: drag a point to move it, click a shape to select it, Shift+click adds a shape to the selection (or removes it),
// drag a box from a free area to select the shapes with a point in it (Shift adds them),
// Ctrl+click on the selected shape adds a point there; Ctrl+click away from it adds a point at its nearer end.
// Ctrl+drag a box to select the points in it (Ctrl+Shift+drag adds them). Drag a selected point: all selected points move with it.
// Delete removes all selected points; "Split off" cuts the shapes at the selected points (see splitPieces).
// Click an end point of a line, then Shift+click an end point of another line: "Join ends" makes one line of the two.
// Delete removes the selected point. Each change is one undo step of the editor, together with the objects of its spline.
// A line with the property ID shows as a road when RoadsLib.cfg has that road type: a band of the road width with the road texture.
// The property ORDER sets the layering: 0 is on top, higher numbers are below.
import * as THREE from "three";
import { ROAD_DEPTH_LIFT, SURFACE_ORDER, withFog, withSurfaceBias } from "./env";
import { roadsRead, type FillSettings, type RoadType } from "./data";
import type { Editor } from "./editor";
import { along, curve, hasInside, joinPoints, joinProps, junctions, prop, propConflicts, roadId, simplifyAngle, simplifyRing, snapEnds, splinePlaces, splitPieces, type Junction, type Shape, type ShapeKind } from "./shapes";
import { polePlaces, POWER_SETS, wirePlaces } from "./powerline";
import { NEW, type Change } from "./store";
import { fromText } from "./transform";
import type { Viewer } from "./viewer";
import { is, keyText } from "./keys";
import type { Say } from "./messages";

// Pick distance in CSS pixels. The point markers have a fixed screen size (device pixels times the pixel ratio).
const PICK_PX = 14;
// A mouse drag of more pixels than this is a box selection, not a click.
const DRAG_PX = 5;
// Vertices of road bands: positions, UVs, and the triangles of the road texture (0) and the end texture (1).
interface Band {
	pos: number[];
	uv: number[];
	idx: number[][];
}
const COLORS: Record<ShapeKind, number> = { line: 0xffd040, polygon: 0x40d0ff, point: 0xff60ff };
const MIN_POINTS: Record<ShapeKind, number> = { line: 2, polygon: 3, point: 1 };

// The drawn parts of a shape. `xy` and `mode` have the points and the settings that they come from.
interface Part {
	xy: Float64Array;
	mode: number;
	// A new number for each change.
	rev: number;
	// The line on the terrain: segment pairs (x, up, -y).
	line?: Float32Array;
}

// A copy of plain data (the shapes are JSON data). structuredClone is much slower for thousands of small arrays.
function copy<T>(x: T): T {
	if (Array.isArray(x)) return x.map(copy) as T;
	if (!x || typeof x !== "object") return x;
	const o: Record<string, unknown> = {};
	for (const k in x) o[k] = copy(x[k]);
	return o as T;
}
function same(a: unknown, b: unknown): boolean {
	if (a === b) return true;
	if (!a || !b || typeof a !== "object" || typeof b !== "object" || Array.isArray(a) !== Array.isArray(b)) return false;
	const [p, q] = [a as Record<string, unknown>, b as Record<string, unknown>];
	const keys = Object.keys(p);
	return keys.length === Object.keys(q).length && keys.every((k) => same(p[k], q[k]));
}

export class ShapeEditor {
	enabled = false;
	// Another tool takes the mouse and the keys (the least-cost path tool).
	paused = false;
	selected: number | null = null;
	point: number | null = null;
	// The id of the new shape while the user adds its points.
	drawing: number | null = null;
	// Shape layers are the shape groups. Hidden groups do not draw; hidden and locked groups cannot be clicked or changed in the view.
	// New shapes go into the active group (null: lines, polygons, or points by kind).
	// The project file keeps hidden, locked, and active (shapeGroups).
	hidden = new Set<string>();
	locked = new Set<string>();
	activeGroup: string | null = null;
	// "From mask" (Shapes tab): the next click on the terrain makes a closed line on the outline of the mask region there.
	// `outlineAt` (set by the app) gives the outline in local meters.
	maskPicking = false;
	outlineAt?: (x: number, y: number) => Promise<number[][]>;
	// Show the road bands, and the shape lines (the selected shapes always show their lines).
	showRoads = true;
	showLines = true;
	// More shapes selected in the list (for "Delete selected"). They draw white like the selected shape.
	picked = new Set<number>();
	// The line ends to join (see joinEnds): the shape id and the point index (0 or the last).
	ends: { id: number; i: number }[] = [];
	// The selected points (Ctrl+drag box): the point indices for each shape id.
	pts = new Map<number, Set<number>>();
	onChange?: () => void;
	onError?: Say;
	private group = new THREE.Group();
	// Road types of RoadsLib.cfg by ID, and one material for each.
	roads = new Map<number, RoadType>();
	private roadMats = new Map<string, THREE.MeshLambertMaterial>();
	// One material for all shape lines (the color is in the vertices).
	private lineMat = new THREE.LineBasicMaterial({ vertexColors: true });
	// The path of the RoadsLib.cfg (saved in the project).
	roadsPath = "";
	// Imported shapes that are mostly outside the map: their ids, their box (x0, y0, x1, y1, local meters), and the proposed move.
	// The SHP import of the ribbon sets it, the shape list shows it.
	offMap: { ids: number[]; box: number[]; dx: number; dy: number } | null = null;
	// Junction check (Shapes tab): red markers at road ends that are not more than this distance (meters) from another road, but not on
	// one of its points. 0: off. `gaps` has the result of the last draw.
	gapCheck = 0;
	gapMin = 0.01;
	gaps: Junction[] = [];
	// The road lines and the distance of the last check. The check runs again only when they change (it takes about 0.3 s on a large map).
	private gapKey = "";
	private heightsTimer = 0;
	// The parts of each shape (by id), and the road meshes with the parts that they have (`sig`). `draw` makes only the changed ones again.
	private parts = new Map<number, Part>();
	private roadMeshes = new Map<string, { sig: string; mesh: THREE.Mesh }>();
	private rev = 0;
	// The terrain of the parts. Undefined: make all parts again (the heights or the road types changed).
	private partsOf?: unknown;
	// A point drag. `from`: the points of the shape before it. `group`: the start positions of all selected points (they move with the dragged point).
	private drag?: { id: number; i: number; from: number[][]; moved: boolean; group?: Map<number, number[][]> };
	// Box selection: the start of the drag (client pixels), and add (Shift) or set. `points`: select points (Ctrl), and the
	// Ctrl+click to do when the mouse does not move.
	private box?: { x: number; y: number; add: boolean; points?: PointerEvent };
	private rect: HTMLDivElement;
	// From the last point of the open shape to the mouse.
	private rubber = new THREE.Line(new THREE.BufferGeometry().setAttribute("position", new THREE.BufferAttribute(new Float32Array(6), 3)), new THREE.LineBasicMaterial({ color: 0xffffff, depthTest: false, transparent: true, opacity: 0.7 }));

	constructor(private viewer: Viewer, private ed: Editor, private canvas: HTMLCanvasElement) {
		viewer.scene.add(this.group);
		// The water reflection does not show the shapes (thousands of road triangles for an image that does not show them).
		this.group.userData.noReflect = true;
		this.rubber.renderOrder = 10;
		this.rubber.frustumCulled = false;
		this.rubber.visible = false;
		viewer.scene.add(this.rubber);
		this.rect = document.createElement("div");
		this.rect.className = "select-rect";
		canvas.parentElement!.appendChild(this.rect);
		canvas.addEventListener("pointerdown", (e) => this.down(e));
		canvas.addEventListener("pointermove", (e) => this.move(e));
		window.addEventListener("pointerup", (e) => this.up(e));
		canvas.addEventListener("dblclick", () => this.enabled && this.finish());
		canvas.addEventListener("keydown", (e) => this.key(e));
		// After a change of the terrain, put the roads on the new heights (not more than 5 times a second).
		viewer.onHeights = () => {
			this.partsOf = undefined;
			if (!this.roads.size || this.heightsTimer) return;
			this.heightsTimer = window.setTimeout(() => ((this.heightsTimer = 0), this.draw()), 200);
		};
	}

	// Read a RoadsLib.cfg. Returns the warnings of the parser.
	async loadRoads(path: string): Promise<string[]> {
		const lib = await roadsRead(path);
		this.roadsPath = path;
		this.setRoads(lib.types);
		return lib.warnings;
	}

	// Move the camera to the selected shape. Returns false when no shape is selected.
	focus(): boolean {
		const s = this.shape(this.selected);
		if (!s || !s.points.length) return false;
		const xs = s.points.map((p) => p[0]);
		const ys = s.points.map((p) => p[1]);
		const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
		const [x, y] = [(x0 + x1) / 2, (y0 + y1) / 2];
		this.viewer.focus(x, y, this.viewer.heightAt(x, y) ?? 0, Math.max(x1 - x0, y1 - y0) / 2);
		return true;
	}

	get shapes(): Shape[] {
		return this.ed.store.shapes;
	}

	shape(id: number | null): Shape | undefined {
		return this.shapes.find((s) => s.id === id && !s.deleted);
	}

	setEnabled(on: boolean) {
		this.enabled = on;
		this.ed.enabled = !on;
		if (!on) {
			this.maskPicking = false;
			this.finish();
		}
		this.draw();
	}

	// Change the shapes as one undo step. f changes the shapes and returns the ids of the shapes whose spline objects must change.
	// Move each road end near another road (see gapCheck, 3 m when the check is off) to an exact point of that road, as one undo step.
	// Returns the number of ends.
	async snapRoadEnds(): Promise<number> {
		const max = this.gapCheck || 3;
		if (!junctions(this.roadLines(), max, this.gapMin).length) return 0;
		let n = 0;
		await this.edit((all) => {
			const ids = new Set(this.roadLines().map((s) => s.id));
			n = snapEnds(all.filter((s) => ids.has(s.id)), max, this.gapMin);
			return [];
		});
		return n;
	}

	// The edit in progress (see edit).
	private busy?: Promise<void>;
	// True while a shape has a change without an undo step: an edit reads its models, or the mouse moves points (see Editor.hold).
	painting(): boolean {
		return !!this.busy || !!this.drag?.moved;
	}

	// One edit at a time: an edit can wait for the models of its objects. The next edits wait for it in their order. Without a wait, `f`
	// runs before edit() returns.
	async edit(f: (shapes: Shape[]) => number[]) {
		while (this.busy) await this.busy;
		let done = () => {};
		this.busy = new Promise((r) => (done = r));
		try {
			await this.editNow(f);
		} finally {
			this.busy = undefined;
			done();
		}
	}

	private async editNow(f: (shapes: Shape[]) => number[]) {
		const st = this.ed.store;
		const list = st.shapes.slice();
		const old = copy(list);
		const ids = f(st.shapes);
		const again = st.shapes.filter((s) => ids.includes(s.id));
		for (const s of again) this.fillEntry(s);
		// The step keeps only the shapes that changed, and the list when shapes were added or removed.
		const now = st.shapes.slice();
		const pairs = list.flatMap((s, i) => (same(s, old[i]) ? [] : [{ s, before: old[i], after: copy(s) }]));
		const moved = now.length !== list.length || now.some((s, i) => s !== list[i]);
		const changes: Change[] = [];
		for (const s of again) for (const c of await this.regenerate(s)) changes.push(c);
		st.apply(changes, true);
		const put = (undo: boolean) => {
			for (const { s, before, after } of pairs) {
				for (const k of Object.keys(s)) delete (s as unknown as Record<string, unknown>)[k];
				Object.assign(s, copy(undo ? before : after));
			}
			st.shapes = (moved ? (undo ? list : now) : st.shapes).slice();
			// A shape that is not in the list (a new shape that has no points in an earlier step) comes back.
			const has = new Set(st.shapes);
			for (const { s } of pairs) if (!has.has(s)) st.shapes.push(s);
			// A shape without points goes out of the list (the undo of its first point), but not the shape that is drawn now.
			st.shapes = st.shapes.filter((s) => s.points.length || s.id === this.drawing);
			this.draw();
			this.onChange?.();
		};
		const size = (s: Shape) => 1000 + s.points.length * 100;
		const bytes = pairs.reduce((n, p) => n + size(p.before) + size(p.after), 0) + (moved ? (list.length + now.length) * 8 : 0);
		this.ed.pushStep({ label: "Shape change", changes, bytes, flip: () => put(true), redo: () => put(false) });
		this.draw();
		this.onChange?.();
	}

	// The rows (splines), the power lines (see powerline.ts), and the name of the objects of a shape.
	private rows(s: Shape) {
		const sps = (s.splines ?? []).filter((sp) => sp.model);
		const pws = (s.powers ?? []).filter((pw) => POWER_SETS[pw.set]);
		return { sps, pws, name: `${pws.length && sps.length ? "objects and power line" : pws.length ? "power line" : "spline"}: ${s.name}` };
	}

	// All rows and power lines of a shape go into the one fill entry of the shape. Make it when the shape gets its first row.
	private fillEntry(s: Shape) {
		const { sps, pws, name } = this.rows(s);
		if (s.fill !== undefined || (!sps.length && !pws.length)) return;
		s.fill = this.ed.store.fills.push({ name, layer: this.ed.activeLayer, settings: {} as FillSettings, models: [], avoid: false, shape: s.id }) - 1;
	}

	// The object changes that make the generated objects of a shape new (or remove them when the shape has none or is deleted).
	private async regenerate(s: Shape): Promise<Change[]> {
		const st = this.ed.store;
		const { sps, pws, name } = this.rows(s);
		const changes: Change[] = [];
		if (s.fill === undefined) return changes;
		const k = s.fill;
		for (const id of st.ids()) if (st.fill[id] === k) changes.push({ id, before: st.snapshot(id), after: null });
		if (s.deleted || s.kind === "point" || s.points.length < 2) return changes;
		const fill = st.fills[k];
		fill.name = name;
		const ground = (x: number, y: number) => this.ed.ground(x, y);
		const add = (model: number, t: Float32Array) => changes.push({ id: NEW, before: null, after: { model, t, layer: fill.layer, fill: k } });
		for (const pw of pws) {
			const { poles, closed } = polePlaces(s, pw);
			const ts: Float32Array[] = [];
			for (const p of poles) {
				const model = st.modelId(p.type.model);
				// The poles stand upright on the terrain.
				const t = fromText({ x: p.x, y: p.y, yaw: p.yaw, pitch: 0, roll: 0, scale: 1, z: 0 }, await this.ed.offset(model), 0, 0, true, ground);
				ts.push(t);
				add(model, t);
			}
			for (const w of wirePlaces(POWER_SETS[pw.set], poles, ts, closed)) add(st.modelId(w.model), w.t);
		}
		for (const sp of sps) {
			const model = st.modelId(sp.model);
			const [off, size] = await Promise.all([this.ed.offset(model), this.ed.modelSize(sp.model)]);
			for (const p of splinePlaces(s, sp, size.length, size.xLong, ground)) add(model, fromText({ x: p.x, y: p.y, yaw: p.yaw, pitch: p.pitch, roll: p.roll, scale: 1, z: 0 }, off, 0, 0, true, ground));
		}
		return changes;
	}

	// A new shape: the next clicks add its points.
	start(kind: ShapeKind) {
		this.finish();
		const n = this.shapes.filter((s) => s.kind === kind).length + 1;
		const id = this.shapes.reduce((m, s) => Math.max(m, s.id), 0) + 1;
		const name = `${{ line: "Line", polygon: "Polygon", point: "Point" }[kind]} ${n}`;
		// Lines are smooth curves by default, as the roads of TB.
		this.shapes.push({ id, kind, name, group: kind === "point" ? "points" : kind === "line" ? "lines" : "polygons", points: [], props: [], smooth: kind === "line", closed: false });
		const group = this.activeGroup;
		if (group) this.shapes[this.shapes.length - 1].group = group;
		this.drawing = this.selected = id;
		this.point = null;
		this.draw();
		this.onChange?.();
	}

	// Start or stop "From mask" (see maskPicking).
	setMaskPicking(on: boolean) {
		this.finish();
		this.maskPicking = on;
		this.onChange?.();
	}

	// A closed line on the outline of the mask region at a point (local meters), as one undo step. The staircase of the pixel sides
	// goes: no point of the outline is more than one pixel from the line. The line is sharp (not smooth), so the corners stay.
	private async fromMask(x: number, y: number) {
		if (!this.outlineAt) return;
		const raw = await this.outlineAt(x, y);
		if (raw.length < 3) throw "No mask region at that point.";
		// The pixel size: the shortest side of the outline.
		const px = Math.min(...raw.slice(1).map((p, i) => Math.hypot(p[0] - raw[i][0], p[1] - raw[i][1])).filter((d) => d > 0));
		const points = simplifyRing(raw, px * 1.01);
		const id = this.shapes.reduce((m, s) => Math.max(m, s.id), 0) + 1;
		const n = this.shapes.filter((s) => s.name.startsWith("Mask outline")).length + 1;
		await this.edit((all) => {
			all.push({ id, kind: "line", name: `Mask outline ${n}`, group: this.activeGroup ?? "lines", points, props: [], smooth: false, closed: true });
			return [id];
		});
		this.selected = id;
		this.draw();
		this.onChange?.();
	}

	// End the new shape. A shape with too few points is removed.
	finish() {
		const s = this.shape(this.drawing);
		this.drawing = null;
		this.rubber.visible = false;
		if (s && s.points.length < MIN_POINTS[s.kind]) {
			this.ed.store.shapes = this.shapes.filter((x) => x !== s);
			if (this.selected === s.id) this.selected = null;
		}
		this.draw();
		this.onChange?.();
	}

	remove(id: number) {
		this.removeMany([id]);
	}

	// Delete shapes as one undo step (with their spline objects).
	removeMany(ids: number[]) {
		const set = new Set(ids);
		this.edit((all) => {
			for (const s of all) if (set.has(s.id)) s.deleted = true;
			if (this.selected !== null && set.has(this.selected)) this.selected = this.point = null;
			for (const id of ids) this.picked.delete(id);
			return ids;
		});
	}

	// The shapes selected in the list and in the view.
	selectedShapes(): Shape[] {
		const ids = new Set(this.picked);
		if (this.selected !== null) ids.add(this.selected);
		return this.shapes.filter((s) => ids.has(s.id) && !s.deleted);
	}

	// Delete the objects near the selected shapes (one undo step): within `dist` meters of a line, of a road edge (half the road
	// width is added), of a point, or of a polygon edge, and inside polygons. Returns the number of deleted objects.
	clearNear(dist: number): number {
		const items = this.selectedShapes().map((s) => {
			const road = s.kind === "line" ? this.roads.get(roadId(s) ?? -1) : undefined;
			return { points: s.kind === "point" ? s.points : curve(s, 2), dist: dist + (road ? road.width / 2 : 0), ring: s.kind === "polygon" };
		});
		return items.length ? this.ed.deleteNear(items) : 0;
	}

	// Delete the objects inside the selected polygons and closed lines (one undo step), without a distance around the edge. Returns the
	// number of deleted objects.
	clearInside(): number {
		const items = this.selectedShapes().filter(hasInside).map((s) => ({ points: curve(s, 2), dist: -1, ring: true }));
		return items.length ? this.ed.deleteNear(items) : 0;
	}

	// The shapes in the visible groups as fill obstacles (see fill::Settings lines and rings): the segments of the lines (a road adds
	// half its width), of the polygon edges and of the points, and the polygon rings. `skip`: a shape that is not an obstacle (the area of a polygon scatter).
	avoidShapes(skip?: number): { lines: number[][]; rings: number[][][] } {
		const [lines, rings] = [[] as number[][], [] as number[][][]];
		for (const s of this.shapes) {
			if (s.deleted || s.id === skip || !s.points.length || this.hidden.has(s.group)) continue;
			const road = s.kind === "line" ? this.roads.get(roadId(s) ?? -1) : undefined;
			const extra = road ? road.width / 2 : 0;
			if (s.kind === "point") {
				for (const q of s.points) lines.push([q[0], q[1], q[0], q[1], 0]);
				continue;
			}
			const c = curve(s, 2);
			const p = s.kind === "polygon" && c.length > 2 ? [...c, c[0]] : c.length === 1 ? [c[0], c[0]] : c;
			for (let i = 0; i + 1 < p.length; i++) lines.push([p[i][0], p[i][1], p[i + 1][0], p[i + 1][1], extra]);
			if (s.kind === "polygon" && c.length > 2) rings.push(c);
		}
		return { lines, rings };
	}

	// Rename a shape group (one undo step). The hidden, locked, and active settings go with it.
	renameGroup(from: string, to: string) {
		if (!to || to === from) return;
		this.edit((all) => {
			for (const s of all) if (s.group === from) s.group = to;
			return [];
		});
		for (const set of [this.hidden, this.locked]) if (set.delete(from)) set.add(to);
		if (this.activeGroup === from) this.activeGroup = to;
	}

	// The shape can be clicked and changed in the view: its group is visible and not locked.
	usable(s: Shape): boolean {
		return !s.deleted && !this.hidden.has(s.group) && !this.locked.has(s.group);
	}

	private ndc(e: { clientX: number; clientY: number }): THREE.Vector2 {
		const r = this.canvas.getBoundingClientRect();
		return new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
	}

	// Screen pixels of a point at local meters (on the terrain).
	private screen(p: number[]): THREE.Vector2 | null {
		const v = new THREE.Vector3(p[0], (this.viewer.heightAt(p[0], p[1]) ?? 0) + 0.6, -p[1]).project(this.viewer.view);
		if (v.z > 1) return null;
		const r = this.canvas.getBoundingClientRect();
		return new THREE.Vector2(((v.x + 1) / 2) * r.width, ((1 - v.y) / 2) * r.height);
	}

	// The nearest point of a shape near the mouse: the selected shape first.
	private vertexAt(e: PointerEvent): { id: number; i: number } | null {
		const r = this.canvas.getBoundingClientRect();
		const m = new THREE.Vector2(e.clientX - r.left, e.clientY - r.top);
		let best: { id: number; i: number; d: number } | null = null;
		const order = [...this.shapes].sort((a, b) => (b.id === this.selected ? 1 : 0) - (a.id === this.selected ? 1 : 0));
		for (const s of order) {
			if (!this.usable(s)) continue;
			s.points.forEach((p, i) => {
				const q = this.screen(p);
				const d = q ? q.distanceTo(m) : Infinity;
				if (d < PICK_PX && (!best || d < best.d)) best = { id: s.id, i, d };
			});
			if (best) break;
		}
		return best;
	}

	// The shape with a line near the mouse.
	private lineAt(e: PointerEvent): number | null {
		const r = this.canvas.getBoundingClientRect();
		const m = new THREE.Vector2(e.clientX - r.left, e.clientY - r.top);
		for (const s of this.shapes) {
			if (!this.usable(s) || s.kind === "point") continue;
			const c = curve(s, 4);
			const pts = s.kind === "polygon" ? [...c, c[0]] : c;
			for (let i = 0; i + 1 < pts.length; i++) {
				const [a, b] = [this.screen(pts[i]), this.screen(pts[i + 1])];
				if (!a || !b) continue;
				const ab = b.clone().sub(a);
				const t = Math.max(0, Math.min(1, m.clone().sub(a).dot(ab) / Math.max(1e-9, ab.lengthSq())));
				if (a.clone().addScaledVector(ab, t).distanceTo(m) < PICK_PX) return s.id;
			}
		}
		return null;
	}

	// The point segment of a shape near the mouse (i: from point i to point i + 1, or to point 0 at the end of a polygon), or -1.
	private segmentAt(s: Shape, e: PointerEvent): number {
		const r = this.canvas.getBoundingClientRect();
		const m = new THREE.Vector2(e.clientX - r.left, e.clientY - r.top);
		const seg: number[] = [];
		const c = curve(s, 2, seg);
		const pts = s.kind === "polygon" ? [...c, c[0]] : c;
		if (s.kind === "polygon") seg.push(s.points.length - 1);
		let best = { i: -1, d: PICK_PX };
		for (let i = 0; i + 1 < pts.length; i++) {
			const [a, b] = [this.screen(pts[i]), this.screen(pts[i + 1])];
			if (!a || !b) continue;
			const ab = b.clone().sub(a);
			const t = Math.max(0, Math.min(1, m.clone().sub(a).dot(ab) / Math.max(1e-9, ab.lengthSq())));
			const d = a.clone().addScaledVector(ab, t).distanceTo(m);
			if (d < best.d) best = { i: s.kind === "polygon" && i === pts.length - 2 ? s.points.length - 1 : seg[i], d };
		}
		return best.i;
	}

	private down(e: PointerEvent) {
		if (!this.enabled || this.paused || e.button !== 0 || !this.viewer.terrain) return;
		const g = this.viewer.pick(this.ndc(e));
		if (this.maskPicking) {
			this.maskPicking = false;
			this.onChange?.();
			if (g) this.fromMask(g.x, g.y).catch((err) => this.onError?.(String(err), "error"));
			return;
		}
		const open = this.shape(this.drawing);
		if (open) {
			// A click on the last point ends the shape; a click on the first point closes a polygon.
			const v = this.vertexAt(e);
			const last = open.points.length - 1;
			if (v && v.id === open.id && (v.i === last || (open.kind === "polygon" && v.i === 0 && last >= 2))) return this.finish();
			if (!g) return;
			this.edit((all) => {
				const s = all.find((x) => x.id === open.id);
				if (!s) return [];
				s.points.push([g.x, g.y]);
				this.point = s.points.length - 1;
				return [s.id];
			}).then(() => open.kind === "point" && this.finish());
			return;
		}
		// Ctrl: a drag selects points, a click (no drag) is a Ctrl+click (see click).
		if (e.ctrlKey) return void (this.box = { x: e.clientX, y: e.clientY, add: e.shiftKey, points: e });
		this.click(e, g, false);
	}

	// A click when no shape is open. `ctrl`: a Ctrl+click (after a Ctrl+drag that did not move).
	private click(e: PointerEvent, g: { x: number; y: number } | null, ctrl: boolean) {
		const v = this.vertexAt(e);
		if (v) {
			// An end point of an open line: a click starts the join pair, Shift+click adds the second end.
			const vs = this.shape(v.id)!;
			const isEnd = vs.kind === "line" && !vs.closed && (v.i === 0 || v.i === vs.points.length - 1);
			if (e.shiftKey && isEnd) {
				this.ends = [...this.ends.filter((x) => x.id !== v.id), v].slice(-2);
				this.draw();
				this.onChange?.();
				return;
			}
			this.ends = isEnd ? [v] : [];
			this.selected = v.id;
			this.point = v.i;
			// A selected point: all selected points move with it. Else the point selection ends.
			const group = this.pts.get(v.id)?.has(v.i) ? new Map([...this.pts.keys()].map((id) => [id, structuredClone(this.shape(id)?.points ?? [])])) : undefined;
			if (!group && !ctrl) this.pts.clear();
			if (!ctrl) this.drag = { ...v, from: copy(this.shape(v.id)?.points ?? []), moved: false, group };
			this.draw();
			this.onChange?.();
			return;
		}
		const sel = this.shape(this.selected);
		if (sel && ctrl && g && sel.kind !== "point" && this.usable(sel)) {
			// On the shape: a new point in that segment. Else: a new point at the nearer end (a polygon gets it after its last point).
			const seg = this.segmentAt(sel, e);
			const p = sel.points;
			const first = seg < 0 && sel.kind === "line" && Math.hypot(g.x - p[0][0], g.y - p[0][1]) < Math.hypot(g.x - p[p.length - 1][0], g.y - p[p.length - 1][1]);
			const at = seg >= 0 ? seg + 1 : first ? 0 : p.length;
			this.edit((all) => {
				all.find((x) => x.id === sel.id)!.points.splice(at, 0, [g.x, g.y]);
				this.point = at;
				return [sel.id];
			});
			return;
		}
		this.ends = [];
		this.pts.clear();
		// Shift+click adds the shape to the selection, or removes it. Shift+drag from a free area adds the shapes in the box.
		if (e.shiftKey) {
			const id = this.lineAt(e);
			if (id === null) return void (ctrl || (this.box = { x: e.clientX, y: e.clientY, add: true }));
			if (this.selected !== null) this.picked.add(this.selected);
			if (this.picked.delete(id)) this.selected = this.selected === id ? ([...this.picked].pop() ?? null) : this.selected;
			else this.picked.add((this.selected = id));
			this.point = null;
			this.draw();
			this.onChange?.();
			return;
		}
		this.selected = this.lineAt(e);
		this.point = null;
		this.picked.clear();
		if (this.selected === null && !ctrl) this.box = { x: e.clientX, y: e.clientY, add: false };
		this.draw();
		this.onChange?.();
	}

	private move(e: PointerEvent) {
		const open = this.shape(this.drawing);
		if (open?.points.length) {
			const g = this.viewer.pick(this.ndc(e));
			const q = open.points[open.points.length - 1];
			if (g) {
				const pos = this.rubber.geometry.getAttribute("position") as THREE.BufferAttribute;
				pos.setXYZ(0, q[0], (this.viewer.heightAt(q[0], q[1]) ?? 0) + 0.6, -q[1]);
				pos.setXYZ(1, g.x, g.h + 0.6, -g.y);
				pos.needsUpdate = true;
				this.rubber.visible = true;
				this.viewer.redraw();
			}
		}
		const bx = this.box;
		if (bx) {
			if (!(e.buttons & 1)) return this.up(e);
			const r = this.canvas.getBoundingClientRect();
			const on = Math.hypot(e.clientX - bx.x, e.clientY - bx.y) >= DRAG_PX;
			Object.assign(this.rect.style, { display: on ? "block" : "none", left: `${Math.min(bx.x, e.clientX) - r.left}px`, top: `${Math.min(bx.y, e.clientY) - r.top}px`, width: `${Math.abs(e.clientX - bx.x)}px`, height: `${Math.abs(e.clientY - bx.y)}px` });
			return;
		}
		const d = this.drag;
		if (!d) return;
		if (!(e.buttons & 1)) return this.up(e);
		const g = this.viewer.pick(this.ndc(e));
		const s = this.shape(d.id);
		if (!g || !s) return;
		if (d.group) {
			const o = d.group.get(d.id)![d.i];
			const [dx, dy] = [g.x - o[0], g.y - o[1]];
			for (const [id, is] of this.pts) {
				const t = this.shape(id);
				const from = d.group.get(id);
				if (t && from) for (const i of is) if (from[i]) t.points[i] = [from[i][0] + dx, from[i][1] + dy];
			}
		} else s.points[d.i] = [g.x, g.y];
		d.moved = true;
		this.draw();
	}

	// The end of a drag: one undo step from the shapes before the drag.
	private up(e: PointerEvent) {
		const bx = this.box;
		this.box = undefined;
		this.rect.style.display = "none";
		if (bx && Math.hypot(e.clientX - bx.x, e.clientY - bx.y) >= DRAG_PX) return bx.points ? this.selectPointBox(bx, e, bx.add) : this.selectBox(bx, e, bx.add);
		if (bx?.points) return this.click(bx.points, this.viewer.pick(this.ndc(bx.points)), true);
		const d = this.drag;
		this.drag = undefined;
		if (!d?.moved) return;
		// Put the old points back, so that the undo step has them.
		const from = d.group ?? new Map([[d.id, d.from]]);
		const moved = [...from].flatMap(([id, p]) => {
			const s = this.shape(id);
			if (!s) return [];
			const to = s.points;
			s.points = copy(p);
			return [{ s, to }];
		});
		this.edit(() => moved.map(({ s, to }) => ((s.points = to), s.id)));
	}

	private key(e: KeyboardEvent) {
		if (!this.enabled || this.paused) return;
		if (this.maskPicking && is(e, "tool.cancel")) {
			this.maskPicking = false;
			this.onChange?.();
			return;
		}
		const open = this.shape(this.drawing);
		if (is(e, "tool.cancel") && this.ends.length && !open) {
			this.ends = [];
			this.draw();
			this.onChange?.();
		} else if (is(e, "tool.finish") || is(e, "tool.cancel")) {
			this.finish();
		} else if (is(e, "tool.backPoint") && open && open.points.length) {
			this.edit((all) => {
				all.find((x) => x.id === open.id)!.points.pop();
				return [open.id];
			});
		} else if (is(e, "tool.delete") && this.pointCount()) {
			e.stopPropagation();
			this.deletePoints();
		} else if (is(e, "tool.delete")) {
			const s = this.shape(this.selected);
			// No point is selected: delete the selected shapes.
			if (this.point === null) {
				const ids = this.selectedShapes().filter((x) => this.usable(x)).map((x) => x.id);
				if (!ids.length || open) return;
				e.preventDefault();
				this.removeMany(ids);
				return this.onError?.(`${ids.length} shape(s) deleted (${keyText("edit.undo")} gives them back).`);
			}
			if (!s || !this.usable(s)) return;
			e.stopPropagation();
			if (s.points.length <= MIN_POINTS[s.kind]) {
				this.onError?.(`A ${s.kind} needs ${MIN_POINTS[s.kind]} points at least. Use "Delete shape" to remove it.`, "warning");
				return;
			}
			const i = this.point;
			this.point = null;
			this.edit((all) => {
				all.find((x) => x.id === s.id)!.points.splice(i, 1);
				return [s.id];
			});
		} else {
			return;
		}
		e.preventDefault();
	}

	// Select the shapes (visible layers) with a point inside the screen box from a to b (client pixels). `add`: keep the selection.
	private selectBox(a: { x: number; y: number }, b: { x: number; y: number }, add: boolean) {
		const r = this.canvas.getBoundingClientRect();
		const [x0, x1, y0, y1] = [Math.min(a.x, b.x) - r.left, Math.max(a.x, b.x) - r.left, Math.min(a.y, b.y) - r.top, Math.max(a.y, b.y) - r.top];
		const ids = this.shapes.filter((s) => !s.deleted && !this.hidden.has(s.group) && s.points.some((p) => {
			const q = this.screen(p);
			return !!q && q.x >= x0 && q.x <= x1 && q.y >= y0 && q.y <= y1;
		})).map((s) => s.id);
		this.pick(ids, add);
	}

	// Select the points (usable shapes) inside the screen box from a to b (client pixels). `add`: keep the point selection.
	private selectPointBox(a: { x: number; y: number }, b: { x: number; y: number }, add: boolean) {
		const r = this.canvas.getBoundingClientRect();
		const [x0, x1, y0, y1] = [Math.min(a.x, b.x) - r.left, Math.max(a.x, b.x) - r.left, Math.min(a.y, b.y) - r.top, Math.max(a.y, b.y) - r.top];
		if (!add) this.pts.clear();
		for (const s of this.shapes) {
			if (!this.usable(s)) continue;
			s.points.forEach((p, i) => {
				const q = this.screen(p);
				if (!q || q.x < x0 || q.x > x1 || q.y < y0 || q.y > y1) return;
				if (!this.pts.has(s.id)) this.pts.set(s.id, new Set());
				this.pts.get(s.id)!.add(i);
			});
		}
		// The shapes of the points are selected too (the property panel shows the first).
		const ids = [...this.pts.keys()];
		this.picked = new Set(ids);
		this.selected = ids.includes(this.selected ?? -1) ? this.selected : (ids[0] ?? null);
		this.point = null;
		this.ends = [];
		this.draw();
		this.onChange?.();
	}

	// The number of selected points (of shapes that are there and usable).
	pointCount(): number {
		let n = 0;
		for (const [id, is] of this.pts) {
			const s = this.shape(id);
			if (s && this.usable(s)) n += [...is].filter((i) => i < s.points.length).length;
		}
		return n;
	}

	// Delete the selected points (one undo step). A shape that would have too few points keeps them; returns the names of those shapes.
	deletePoints(): string[] {
		const skip: string[] = [];
		const sel = new Map(this.pts);
		this.pts.clear();
		this.point = null;
		this.edit((all) => {
			const ids: number[] = [];
			for (const [id, is] of sel) {
				const s = all.find((x) => x.id === id);
				if (!s || !this.usable(s)) continue;
				const keep = s.points.filter((_, i) => !is.has(i));
				if (keep.length < MIN_POINTS[s.kind]) {
					skip.push(s.name);
					continue;
				}
				s.points = keep;
				ids.push(id);
			}
			return ids;
		});
		if (skip.length) this.onError?.(`${skip.length} shape(s) keep their points (a ${MIN_POINTS.line}-point line or a ${MIN_POINTS.polygon}-point polygon at least): ${skip.slice(0, 5).join(", ")}. Use "Delete shape" to remove a shape.`, "warning");
		return skip;
	}

	// Remove the points where the selected lines and polygons turn less than `maxDeg` degrees (see simplifyAngle), one undo step. With
	// selected points (Ctrl+drag), only those points can go. Returns the number of removed points and of changed shapes.
	async simplify(maxDeg: number): Promise<{ points: number; shapes: number }> {
		const only = this.pointCount() ? new Map(this.pts) : null;
		const targets = (only ? [...only.keys()].map((id) => this.shape(id)!).filter(Boolean) : this.selectedShapes()).filter((x) => x.kind !== "point" && this.usable(x));
		const r = { points: 0, shapes: 0 };
		await this.edit((all) => {
			const ids: number[] = [];
			for (const t of targets) {
				const s = all.find((x) => x.id === t.id)!;
				const keep = simplifyAngle(s.points, s.closed || s.kind === "polygon", maxDeg, only?.get(s.id));
				if (keep.length === s.points.length) continue;
				r.points += s.points.length - keep.length;
				r.shapes++;
				s.points = keep.map((i) => s.points[i]);
				ids.push(s.id);
			}
			return ids;
		});
		this.pts.clear();
		this.point = null;
		this.draw();
		this.onChange?.();
		return r;
	}

	// Cut the shapes at the selected points (see splitPieces), one undo step. The first piece keeps the shape; each other piece is a new
	// line with a copy of the properties and the object rows. A polygon becomes lines. The selected pieces are selected after the split.
	// Returns the number of new shapes.
	async splitOff(): Promise<number> {
		const sel = new Map(this.pts);
		const keep: number[] = [];
		let made = 0;
		await this.edit((all) => {
			const ids: number[] = [];
			let next = all.reduce((m, s) => Math.max(m, s.id), 0) + 1;
			for (const [id, is] of sel) {
				const a = all.find((x) => x.id === id);
				if (!a || a.kind === "point" || !this.usable(a)) continue;
				const pieces = splitPieces(a.points, a.closed || a.kind === "polygon", is);
				if (!pieces) continue;
				const base = structuredClone(a);
				ids.push(a.id);
				pieces.forEach((p, k) => {
					const s: Shape = k === 0 ? a : structuredClone(base);
					if (k > 0) {
						s.id = next++;
						s.name = `${base.name} (split ${k})`;
						// The new line makes its own fill entry for its objects (see regenerate).
						delete s.fill;
						all.push(s);
						ids.push(s.id);
						made++;
					}
					s.points = p.points;
					s.kind = "line";
					s.closed = false;
					if (p.selected) keep.push(s.id);
				});
			}
			return ids;
		});
		this.pts.clear();
		this.point = null;
		if (keep.length) this.pick(keep);
		else {
			this.draw();
			this.onChange?.();
		}
		return made;
	}

	// Select shapes: the first one shows in the property panel, all of them are in `picked`. `add`: keep the selection.
	pick(ids: number[], add = false) {
		if (!add) this.picked.clear();
		if (add && this.selected !== null) this.picked.add(this.selected);
		for (const id of ids) this.picked.add(id);
		if (!add || this.selected === null) this.selected = ids[0] ?? (add ? this.selected : null);
		this.point = null;
		this.draw();
		this.onChange?.();
	}

	// Select the shapes (visible layers) whose property `key` has the value (the key ignores case, spaces at the ends do not count).
	// Returns the number of shapes.
	selectBy(key: string, value: string, add = false): number {
		const v = value.trim();
		const ids = this.shapes.filter((s) => !s.deleted && !this.hidden.has(s.group) && prop(s, key.trim())?.trim() === v).map((s) => s.id);
		this.pick(ids, add);
		return ids.length;
	}

	// The two line ends to join, or a reason why they cannot join.
	joinPair(): { a: Shape; ea: number; b: Shape; eb: number } | string {
		if (this.ends.length < 2) return "Click an end point of a line, then Shift+click an end point of another line.";
		const [x, y] = this.ends;
		const [a, b] = [this.shape(x.id), this.shape(y.id)];
		if (!a || !b || a.id === b.id) return "The two end points must be on two different lines.";
		if (!this.usable(a) || !this.usable(b)) return "A line is in a hidden or locked layer.";
		return { a, ea: x.i, b, eb: y.i };
	}

	// The properties that are not the same on the two lines to join (the join asks which value to keep).
	joinConflicts(): { key: string; a?: string; b?: string }[] {
		const p = this.joinPair();
		return typeof p === "string" ? [] : propConflicts(p.a, p.b);
	}

	// Join the two line ends: the ends go to their middle point and the lines become one line (the first line, with the chosen
	// properties). The second line is deleted with its spline objects. One undo step.
	async joinEnds(pick: Record<string, string | undefined>) {
		const p = this.joinPair();
		if (typeof p === "string") throw p;
		await this.edit((all) => {
			const [a, b] = [all.find((x) => x.id === p.a.id)!, all.find((x) => x.id === p.b.id)!];
			a.points = joinPoints(a.points, p.ea, b.points, p.eb);
			a.props = joinProps(a, pick);
			b.deleted = true;
			this.picked.delete(b.id);
			return [a.id, b.id];
		});
		this.ends = [];
		this.selected = p.a.id;
		this.point = null;
		this.draw();
		this.onChange?.();
	}

	// The selected point of a line where the line can split, or a reason why it cannot split.
	splitPoint(): { s: Shape; i: number } | string {
		const s = this.shape(this.selected);
		if (!s || s.kind !== "line" || this.point === null) return "Click a point of a line to select it.";
		if (!this.usable(s)) return "The line is in a hidden or locked layer.";
		if (!s.closed && (this.point === 0 || this.point === s.points.length - 1)) return "Select a point between the two ends of the line.";
		return { s, i: this.point };
	}

	// Split the line at the selected point. An open line becomes two lines: both have the point, so the ends stay connected.
	// The second line gets a copy of the properties and the spline settings (with its own spline objects).
	// A closed line opens at the point (it starts and ends there). One undo step. Returns the id of the new line, or null.
	async splitAt(): Promise<number | null> {
		const p = this.splitPoint();
		if (typeof p === "string") throw p;
		let made: number | null = null;
		await this.edit((all) => {
			const a = all.find((x) => x.id === p.s.id)!;
			if (a.closed) {
				a.points = [...a.points.slice(p.i), ...a.points.slice(0, p.i + 1)];
				a.closed = false;
				return [a.id];
			}
			const b: Shape = structuredClone(a);
			b.id = all.reduce((m, s) => Math.max(m, s.id), 0) + 1;
			b.name = `${a.name} (split)`;
			// The new line makes its own fill entry for its spline objects (see regenerate).
			delete b.fill;
			b.points = a.points.slice(p.i);
			a.points = a.points.slice(0, p.i + 1);
			all.push(b);
			made = b.id;
			return [a.id, b.id];
		});
		this.point = null;
		this.draw();
		this.onChange?.();
		return made;
	}

	// Use the road types of a RoadsLib.cfg.
	setRoads(types: RoadType[]) {
		this.roads = new Map(types.map((t) => [t.id, t]));
		this.refreshRoads();
	}

	// Make the road materials again from the model library (a new library after a model scan: a texture that was not in the folders
	// of an earlier scan can load now).
	refreshRoads() {
		this.partsOf = undefined;
		this.roadMats.forEach((m) => m.dispose());
		this.roadMats.clear();
		this.draw();
	}

	// The material of a road type: its texture when the model folders have it, else its map color (or grey).
	private roadMaterial(t: RoadType, texture: string): THREE.MeshLambertMaterial {
		const key = `${t.id}|${texture}`;
		let m = this.roadMats.get(key);
		if (m) return m;
		const c = t.color ?? [0.45, 0.45, 0.45, 1];
		m = withSurfaceBias(withFog(new THREE.MeshLambertMaterial({ color: new THREE.Color(c[0], c[1], c[2]), transparent: true, opacity: 0.85, depthWrite: false, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -4 })), ROAD_DEPTH_LIFT);
		this.roadMats.set(key, m);
		const mat = m;
		this.ed.lib?.texture(texture).then((tex) => {
			if (typeof tex === "string") {
				this.onError?.(`Road type ${t.id} shows its map color: ${tex}. Add the folder of the texture to the model folders.`, "warning");
				return;
			}
			// No wrap change and no needsUpdate: a library texture repeats (see ddsTexture) and has no pixels after its upload (see ModelLibrary.upload).
			Object.assign(mat, { map: tex, color: new THREE.Color(1, 1, 1), opacity: 1, alphaTest: 0.3 });
			mat.needsUpdate = true;
			this.viewer.redraw();
		});
		return m;
	}

	// A band along the road curve, on the terrain. The texture repeats each road width along the road.
	// Each end is one road width long with the end texture (mainTerTex): v = 0 at the open end, 1 where it touches the road (checked in the game).
	// shortcut: the end length (one road width) is assumed, not checked in the game. Check it against a road in the game.
	// The bands of one road type, ORDER, and tile go into one bucket, which becomes one mesh (one draw call, not one for each road).
	// The band points are half a terrain cell apart (2 m or more), enough to follow the terrain triangles.
	private roadBand(s: Shape, t: RoadType, b: Band) {
		const cell = this.viewer.terrain?.cell ?? 1;
		const c = curve(s, Math.max(2, cell / 2));
		if (c.length < 2) return;
		const d = [0];
		for (let i = 1; i < c.length; i++) d.push(d[i - 1] + Math.hypot(c[i][0] - c[i - 1][0], c[i][1] - c[i - 1][1]));
		const total = d[d.length - 1];
		const end = t.endTexture ? Math.min(t.width, total / 2) : 0;
		// Points of the curve, with a point at each end piece border.
		const pts: number[][] = [c[0]];
		const ds = [0];
		for (let i = 1; i < c.length; i++) {
			for (const cut of end > 0 ? [end, total - end] : []) {
				if (cut > d[i - 1] + 1e-6 && cut < d[i] - 1e-6) {
					const f = (cut - d[i - 1]) / (d[i] - d[i - 1]);
					pts.push([c[i - 1][0] + (c[i][0] - c[i - 1][0]) * f, c[i - 1][1] + (c[i][1] - c[i - 1][1]) * f]);
					ds.push(cut);
				}
			}
			pts.push(c[i]);
			ds.push(d[i]);
		}
		const half = t.width / 2;
		// The band is 1 cm above the terrain. The depth lift of the material (withSurfaceBias in env.ts) keeps the terrain below it, and
		// the draw order (bandMesh) puts a lower ORDER on top.
		const lift = 0.01;
		// Vertices across the road at each point, about half a terrain cell apart, from the left edge to the right edge. The heights are on
		// the drawn terrain triangles, so the band does not go into the terrain between the edges.
		const across = Math.max(1, Math.ceil((t.width / cell) * 2));
		const edge = pts.map((p, i) => {
			const [a, b] = [pts[Math.max(0, i - 1)], pts[Math.min(pts.length - 1, i + 1)]];
			const len = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
			const [rx, ry] = [(b[1] - a[1]) / len, -(b[0] - a[0]) / len];
			return Array.from({ length: across + 1 }, (_, c) => {
				const side = -1 + (2 * c) / across;
				const [x, y] = [p[0] + rx * half * side, p[1] + ry * half * side];
				return [x, (this.viewer.meshHeightAt(x, y) ?? 0) + lift, -y];
			});
		});
		// Zone 0 is the road, 1 the start piece, 2 the end piece. Each row of vertices is shared by the segments of one zone; a zone border
		// has its own row, so the zones can have other UVs. Index list 0 is the road texture, list 1 the end texture.
		const { pos, uv, idx } = b;
		const row = (k: number, z: number) => {
			const base = pos.length / 3;
			const v = z === 0 ? ds[k] / t.width : z === 1 ? ds[k] / end : 1 - (ds[k] - (total - end)) / end;
			for (let c = 0; c <= across; c++) {
				const e = edge[k][c];
				pos.push(e[0], e[1], e[2]);
				// The end piece goes the other way (the texture turned 180 degrees), so its left and right change too.
				uv.push(z === 2 ? 1 - c / across : c / across, v);
			}
			return base;
		};
		let prev = { z: -1, k: -1, base: 0 };
		for (let i = 0; i + 1 < pts.length; i++) {
			const mid = (ds[i] + ds[i + 1]) / 2;
			const z = mid < end ? 1 : mid > total - end ? 2 : 0;
			const a = prev.z === z && prev.k === i ? prev.base : row(i, z);
			const b = row(i + 1, z);
			const list = idx[z === 0 ? 0 : 1];
			for (let c = 0; c < across; c++) {
				// Counterclockwise from above, so the front face points up. The other order showed the back face, and the light made it black.
				list.push(a + c, a + c + 1, b + c, a + c + 1, b + c + 1, b + c);
			}
			prev = { z, k: i + 1, base: b };
		}
	}

	private bandMesh(t: RoadType, order: number, b: Band): THREE.Mesh {
		const g = new THREE.BufferGeometry();
		g.addGroup(0, b.idx[0].length, 0);
		g.addGroup(b.idx[0].length, b.idx[1].length, 1);
		g.setAttribute("position", new THREE.Float32BufferAttribute(b.pos, 3));
		g.setAttribute("uv", new THREE.Float32BufferAttribute(b.uv, 2));
		g.setAttribute("normal", new THREE.Float32BufferAttribute(b.pos.map((_, i) => (i % 3 === 1 ? 1 : 0)), 3));
		g.setIndex(b.idx[0].concat(b.idx[1]));
		g.computeBoundingSphere();
		const m = new THREE.Mesh(g, [this.roadMaterial(t, t.texture), this.roadMaterial(t, t.endTexture || t.texture)]);
		// A lower ORDER draws later. All roads draw before the decals (see SURFACE_ORDER in env.ts).
		m.renderOrder = SURFACE_ORDER.road + 100 - Math.min(99, order);
		m.receiveShadow = true;
		return m;
	}

	// The part of a shape. A new one when its points or its form changed.
	private part(s: Shape): Part {
		const mode = Number(!!s.smooth) + 2 * Number(!!s.closed) + 4 * Number(s.kind === "polygon");
		const old = this.parts.get(s.id);
		if (old && old.mode === mode && old.xy.length === s.points.length * 2 && s.points.every((p, i) => old.xy[i * 2] === p[0] && old.xy[i * 2 + 1] === p[1])) return old;
		const part: Part = { mode, xy: Float64Array.from({ length: s.points.length * 2 }, (_, i) => s.points[i >> 1][i & 1]), rev: ++this.rev };
		this.parts.set(s.id, part);
		return part;
	}

	private dropRoad(key: string) {
		const m = this.roadMeshes.get(key)!.mesh;
		this.group.remove(m);
		m.geometry.dispose();
		this.roadMeshes.delete(key);
	}

	// Make the lines, the roads, and the point markers again. A shape or a road mesh without a change stays as it is.
	draw() {
		if (this.partsOf !== this.viewer.terrain) {
			this.partsOf = this.viewer.terrain;
			this.parts.clear();
			for (const key of [...this.roadMeshes.keys()]) this.dropRoad(key);
		}
		const keep = new Set<THREE.Object3D>([...this.roadMeshes.values()].map((r) => r.mesh));
		for (const c of [...this.group.children]) {
			if (keep.has(c)) continue;
			this.group.remove(c);
			(c as THREE.Line).geometry.dispose();
			// The point materials are made for each draw; the road and line materials are kept.
			if (c instanceof THREE.Points) (c.material as THREE.Material).dispose();
		}
		const t = this.viewer.terrain;
		if (!t) return;
		const lift = (p: number[]) => [p[0], (this.viewer.heightAt(p[0], p[1]) ?? 0) + 0.6, -p[1]];
		const bands = new Map<string, { t: RoadType; order: number; shapes: Shape[]; sig: string }>();
		// All lines in one draw call: segment pairs with a color for each vertex.
		const lines: { v: Float32Array; col: number[] }[] = [];
		for (const s of this.shapes) {
			if (s.deleted || !s.points.length || this.hidden.has(s.group)) continue;
			const sel = s.id === this.selected || this.picked.has(s.id);
			const road = s.kind === "line" ? this.roads.get(roadId(s) ?? -1) : undefined;
			if (road && this.showRoads) {
				const order = Number(prop(s, "ORDER")) || 0;
				// One mesh for each road type, ORDER, and 4 km tile (by the first point), so that the view skips the tiles it does not see.
				const key = `${road.id}|${order}|${Math.floor(s.points[0][0] / 4096)}|${Math.floor(s.points[0][1] / 4096)}`;
				let b = bands.get(key);
				if (!b) bands.set(key, (b = { t: road, order, shapes: [], sig: "" }));
				b.shapes.push(s);
				b.sig += `${this.part(s).rev},`;
			}
			if (s.kind !== "point" && (this.showLines || sel)) {
				const part = this.part(s);
				if (!part.line) {
					const c = curve(s, 2);
					const ring = s.kind === "polygon" ? [...c, c[0]] : c;
					// Points on the terrain, about one cell apart, so that the line follows the ground.
					const pts = ring.length > 1 ? [...along(ring, t.cell).map((p) => [p.x, p.y]), ring[ring.length - 1]] : ring;
					const v = pts.map(lift);
					part.line = new Float32Array(Math.max(0, v.length - 1) * 6);
					for (let i = 0; i + 1 < v.length; i++) {
						part.line.set(v[i], i * 6);
						part.line.set(v[i + 1], i * 6 + 3);
					}
				}
				lines.push({ v: part.line, col: new THREE.Color(sel ? 0xffffff : COLORS[s.kind]).toArray() });
			}
			const ps = this.pts.get(s.id);
			if (sel || ps || s.kind === "point") {
				const g = new THREE.BufferGeometry();
				g.setAttribute("position", new THREE.Float32BufferAttribute(s.points.flatMap(lift), 3));
				g.setAttribute("color", new THREE.Float32BufferAttribute(s.points.flatMap((_, i) => ((s.id === this.selected && i === this.point) || ps?.has(i) ? [1, 0.2, 0.2] : new THREE.Color(sel ? 0xffffff : COLORS[s.kind]).toArray())), 3));
				const m = new THREE.Points(g, new THREE.PointsMaterial({ size: (sel ? 13 : 9) * this.viewer.renderer.getPixelRatio(), sizeAttenuation: false, vertexColors: true, depthTest: false, transparent: true }));
				// Transparent and last, so that the points draw after the road bands (transparent too) and stay on top.
				m.renderOrder = 1000;
				m.frustumCulled = false;
				this.group.add(m);
			}
		}
		for (const [key, r] of [...this.roadMeshes]) if (bands.get(key)?.sig !== r.sig) this.dropRoad(key);
		for (const [key, { t: rt, order, shapes, sig }] of bands) {
			if (this.roadMeshes.has(key)) continue;
			const b: Band = { pos: [], uv: [], idx: [[], []] };
			for (const s of shapes) this.roadBand(s, rt, b);
			const mesh = this.bandMesh(rt, order, b);
			this.roadMeshes.set(key, { sig, mesh });
			this.group.add(mesh);
		}
		const count = lines.reduce((n, l) => n + l.v.length, 0);
		if (count) {
			const [pos, color] = [new Float32Array(count), new Float32Array(count)];
			let o = 0;
			for (const { v, col } of lines) {
				pos.set(v, o);
				for (let i = 0; i < v.length; i++) color[o + i] = col[i % 3];
				o += v.length;
			}
			const g = new THREE.BufferGeometry();
			g.setAttribute("position", new THREE.BufferAttribute(pos, 3));
			g.setAttribute("color", new THREE.BufferAttribute(color, 3));
			g.computeBoundingSphere();
			this.group.add(new THREE.LineSegments(g, this.lineMat));
		}
		// The line ends to join: large cyan markers.
		const ends = this.ends.filter((x) => this.shape(x.id));
		if (ends.length) {
			const g = new THREE.BufferGeometry();
			g.setAttribute("position", new THREE.Float32BufferAttribute(ends.flatMap((x) => lift(this.shape(x.id)!.points[x.i])), 3));
			const m = new THREE.Points(g, new THREE.PointsMaterial({ color: 0x20e0ff, size: 18 * this.viewer.renderer.getPixelRatio(), sizeAttenuation: false, depthTest: false, transparent: true }));
			m.renderOrder = 1002;
			m.frustumCulled = false;
			this.group.add(m);
		}
		const roads = this.gapCheck > 0 ? this.roadLines() : [];
		const key = JSON.stringify([this.gapCheck, this.gapMin, roads.map((s) => [s.id, s.smooth, s.points])]);
		if (key !== this.gapKey) {
			this.gapKey = key;
			this.gaps = this.gapCheck > 0 ? junctions(roads, this.gapCheck, this.gapMin) : [];
		}
		if (this.gaps.length) {
			const g = new THREE.BufferGeometry();
			g.setAttribute("position", new THREE.Float32BufferAttribute(this.gaps.flatMap((j) => lift(this.shape(j.id)!.points[j.end])), 3));
			const m = new THREE.Points(g, new THREE.PointsMaterial({ color: 0xff2020, size: 18 * this.viewer.renderer.getPixelRatio(), sizeAttenuation: false, depthTest: false, transparent: true }));
			m.renderOrder = 1001;
			m.frustumCulled = false;
			this.group.add(m);
		}
		this.viewer.redraw();
	}

	// The road lines (a line with an ID) in the groups that show.
	roadLines(): Shape[] {
		return this.shapes.filter((s) => !s.deleted && s.kind === "line" && roadId(s) !== undefined && !this.hidden.has(s.group));
	}
}
