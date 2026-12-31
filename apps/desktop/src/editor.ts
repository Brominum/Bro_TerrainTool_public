// Object editor: selection, gizmo, placement, copy and paste, undo and redo, and object text import and export.
// Keys (when the 3D view has the focus): 1 move, 2 rotate, 3 scale, X or Space world or local space, Delete, Escape, Ctrl+C,
// Ctrl+V (at the cursor), Ctrl+Shift+V (at the same place), Ctrl+D. Shift+drag of the gizmo: the transform applies to copies, the originals stay.
// Drag a selected object (not the gizmo) to move the selection on the terrain: the gizmo plane handles are small and hard to hit.
import * as THREE from "three";
import { TransformControls } from "three/examples/jsm/controls/TransformControls.js";
import { basePoint, groundRect, grow, hits, tops, under, worldBox, type ClearTest, type Placed, type Tops } from "./clearbox";
import { buildingInfo, modelMapTypes, undoDropped, type BuildingInfo, type FillResult, type Mission, type TbLayers } from "./data";
import { Grid, boxOf, outlineOf } from "./footprints";
import { hideBit, inHide, missionTransform, type ClassFinder, type ClassHit } from "./mission";
import { kit, snapMove, snapWorld } from "./snaps";
import { castsShadow, type ModelLibrary } from "./models";
import { fillTier } from "./fillrules";
import { stem, type Kind } from "./modeltree";
import { formatLine, joinLines, parseObjectText, TB_CORNER, textCorner, textZMode } from "./objtext";
import { inside, segDist } from "./shapes";
import { NEW, ObjectStore, PackedChanges, type Change, type Fill, type Snapshot } from "./store";
import type { Skew } from "./skew";
import { centerShift, fromTb, fromText, fromThree, matrixOf, moveOrigin, tbAngles, toTb, toText, upAngles, type TextValues } from "./transform";
import type { Viewer } from "./viewer";
import { actionFor } from "./keys";
import { onSettings, setting } from "./settings";
import type { Say } from "./messages";

export type GizmoMode = "translate" | "rotate" | "scale";
// One object of a composition: the model, the position relative to the composition center (meters, x east, y north), z above the
// terrain, the angles (degrees), and the scale. See composition() and startComposition().
export interface CompItem {
	model: string;
	x: number;
	y: number;
	z: number;
	yaw: number;
	pitch: number;
	roll: number;
	scale: number;
	// Turn to the slope of the terrain at the placement (walls and ground decals of a compound, see compound.ts).
	fit?: boolean;
}
// World: the gizmo axes are east, up, and north. Local: the gizmo axes are the axes of the last selected object.
export type GizmoSpace = "world" | "local";
// A mouse drag of more pixels than this is a box selection, not a click.
// The mouse move in pixels before a press is a drag (Settings tab).
const dragPx = () => setting("dragPx");
// The rotate step of the gizmo with rotateSnap on, in radians, and the turn steps of the placement ghost in degrees.
const rotateSnap = () => (setting("turnSnap") * Math.PI) / 180;
const turnStep = (snap: boolean) => (snap ? setting("turnSnap") : setting("turnFine"));
const SNAP_DIST = 1;
// The largest height difference in meters between an object and its imported text line, for which the export writes the line again.
const RAW_Z = 0.02;

// An image in the core that has its own undo list.
export type CoreImage = "mask" | "sat" | "heights";

export interface Step {
	// The undo list keeps the changes packed (see pushStep).
	changes: Change[] | PackedChanges;
	// The core images that the step changes, one entry for each core undo step (see trimImages).
	images?: CoreImage[];
	flip?: () => void;
	redo?: () => void;
	// The name in the undo history. Without it, the name comes from the object changes.
	label?: string;
	// The memory of the packed changes in bytes (see undoBytes).
	bytes?: number;
}

// The memory limit of the object changes in the undo list (bytes). Past it, the oldest steps go. About 30 million object changes.
// The images in the core have their own limits (see trimImages).
// The memory limit of the object undo list in bytes (Settings tab, in GB).
const undoBytes = () => setting("objectUndoGb") * 2 ** 30;

// The name of an undo step for the history list.
export function stepLabel(s: Step): string {
	if (s.label) return s.label;
	const c = s.changes;
	if (!c.length) return "Change";
	const n = (k: number) => `${k.toLocaleString()} object${k === 1 ? "" : "s"}`;
	const add = c instanceof PackedChanges ? c.added : c.filter((x) => !x.before && x.after).length;
	const del = c instanceof PackedChanges ? c.deleted : c.filter((x) => x.before && !x.after).length;
	const parts = [add && `Add ${n(add)}`, del && `Delete ${n(del)}`, c.length - add - del && `Change ${n(c.length - add - del)}`].filter(Boolean);
	return parts.join(", ");
}

// True when two names are the same model: the same name, or a file name (from the model list) and a game path (from a WRP) with that
// file name. Two different paths with the same file name are different models.
export const sameModel = (a: string, b: string): boolean => a === b || (stem(a) === stem(b) && !(/[\\/]/.test(a) && /[\\/]/.test(b)));

export class Editor {
	store = new ObjectStore();
	lib?: ModelLibrary;
	// The kind (tree, bush, rock) of each model list key, from the model scan (see modelKinds). For the kind filter of the slope selection.
	kinds = new Map<string, Kind>();
	activeLayer = 0;
	// Click and box select pick only the objects of the active layer ("Layer only" in the Objects tab). Off by default.
	layerOnly = false;
	private pickable = (id: number) => !this.layerOnly || this.store.layer[id] === this.activeLayer;
	mode: GizmoMode = "translate";
	space: GizmoSpace = "world";
	// Rotate and scale: around the center of the selection, or each object around its own center.
	pivotEach = false;
	snapGround = true;
	// Snap to ground also stands on the roadway LOD of other objects (floors, piers), as in 3DEN.
	snapSurface = true;
	// Modular pieces snap their snap_N points to the points of placed pieces of the same kit (see snaps.ts) within SNAP_DIST meters.
	snapPoints = true;
	// The roadway, snap points, and footprint of each model (null: not readable), read one time (see infos).
	infos = new Map<string, BuildingInfo | null>();
	// The objects that move now: the surface and the snap points ignore them.
	private moving = new Set<number>();
	// The snap points of the placed pieces, for the drag or placement in progress.
	private fixed: { p: number[]; kit: string }[] = [];
	gridSnap = 0;
	rotateSnap = false;
	// Model name to place with the next click, or null. A ghost of the model follows the cursor. The yaw (degrees) and the scale of the
	// next object: R or Alt+wheel turns the ghost; with the random options, each object gets new values.
	placing: string | null = null;
	placeYaw = 0;
	placeScale = 1;
	randomYaw = false;
	randomScale = false;
	scaleRange = [0.9, 1.1];
	private ghost?: THREE.Object3D;
	// The composition being placed (placing is then its name), else undefined.
	private comp?: CompItem[];
	// Called after each placement of the composition, with the new objects, the center point, and true when the placement goes on
	// (Shift+click). See startComposition.
	private compDone?: (ids: number[], at: { x: number; y: number }, more: boolean) => void;
	// Measure tool: each click adds a point; two points show the distance, the height difference, and the slope (onInfo).
	measuring = false;
	private measurePts: { x: number; y: number; h: number }[] = [];
	private measureLine = new THREE.Line(new THREE.BufferGeometry(), new THREE.LineBasicMaterial({ color: 0x20e0ff, depthTest: false }));
	// A message for the status line (measure results).
	onInfo?: Say;
	private ghostOff = [0, 0, 0];
	private ghostAt?: { x: number; y: number };
	// Called when the selection, the layers, the history, or the settings change.
	onState?: () => void;
	// One undo step: object changes, and an optional switch of other state (for example a deleted layer). The switch is its own reverse.
	// `redo` is for a switch that is not its own reverse (for example a height stroke in the core). Without it, redo uses `flip`.
	private undoStack: Step[] = [];
	private redoStack: Step[] = [];
	// The last count of removed undo steps of each core image (see trimImages).
	private dropped: Partial<Record<CoreImage, number>> = {};
	// Goes up with each change of the objects or the layers. The project file uses it to find changes that are not saved.
	version = 0;
	// True while a brush stroke is open: the core then has a change without an undo step here, so an undo would undo a different change
	// there. Undo and redo do nothing.
	hold?: () => boolean;
	// False while another tool (for example the height brush) uses the mouse and the keys in the 3D view. Then the gizmo does not show, and
	// only undo and redo work here (see key).
	private on = true;
	get enabled(): boolean {
		return this.on;
	}
	set enabled(on: boolean) {
		if (on === this.on) return;
		this.on = on;
		this.ghostAt = undefined;
		this.moveGhost();
		this.updateGizmo();
	}
	private clipboard: Snapshot[] = [];
	// Model offset that the transforms of each model use, by model ID. A new model library can change it (see setLibrary).
	// The project file keeps it, so that a model scan after an open moves the objects correctly.
	used = new Map<number, number[]>();
	private gizmo: TransformControls;
	private pivot = new THREE.Object3D();
	// Gizmo drag. `copy`: Shift was down, and the copies are not made yet (see drag). `src`: the original of a copy.
	private dragStart: { pivot: THREE.Matrix4; items: { id: number; m: THREE.Matrix4; before: Snapshot | null; src?: number }[]; copy: boolean } | null = null;
	// Shift was down at the last mouse press in the view (a gizmo drag with Shift copies the selection).
	private shiftDown = false;
	// The client position of the last mouse press and of the mouse now (a Shift drag makes the copies after dragPx).
	private press = { x: 0, y: 0 };
	private pointer = { x: 0, y: 0 };
	private down: { x: number; y: number; ndc: THREE.Vector2 } | null = null;
	// Drag of the selected objects on the terrain: the mouse down point (client pixels and ground), the objects before, and the click.
	private carry: { x: number; y: number; ground: { x: number; y: number; h: number }; items: { id: number; before: Snapshot }[]; moved: boolean; click: { ndc: THREE.Vector2; how: "set" | "add" | "toggle" }; alt: boolean } | null = null;
	private rect: HTMLDivElement;
	// The distance, angle, or scale of the drag in progress, next to the gizmo.
	private readout: HTMLDivElement;

	constructor(private viewer: Viewer, private canvas: HTMLCanvasElement) {
		this.store.addLayer("default");
		this.store.onChange = (ids) => this.viewer.refresh(ids);
		viewer.setStore(this.store);
		this.gizmo = new TransformControls(viewer.camera, canvas);
		viewer.onView = (c) => (this.gizmo.camera = c);
		viewer.scene.add(this.pivot);
		viewer.scene.add(this.gizmo.getHelper());
		this.gizmo.addEventListener("dragging-changed", (e) => (e.value ? this.beginDrag() : this.endDrag()));
		this.gizmo.addEventListener("objectChange", () => this.drag());
		this.rect = document.createElement("div");
		this.rect.className = "select-rect";
		canvas.parentElement!.appendChild(this.rect);
		this.readout = document.createElement("div");
		this.readout.className = "drag-readout";
		canvas.parentElement!.appendChild(this.readout);
		// Capture: this runs before the gizmo starts its drag (beginDrag).
		canvas.addEventListener("pointerdown", (e) => {
			// A drag that did not end (its mouse release was lost), or another button during a drag: stop the drag and undo it.
			if (this.dragStart) this.cancelDrag();
			this.shiftDown = e.shiftKey;
			this.press = this.pointer = { x: e.clientX, y: e.clientY };
		}, { capture: true });
		canvas.addEventListener("pointermove", (e) => {
			this.pointer = { x: e.clientX, y: e.clientY };
			// The right button during a drag (it comes as a move, not as a press): stop the drag and undo it.
			if (this.dragStart && e.buttons & 2) this.cancelDrag();
		}, { capture: true });
		canvas.addEventListener("pointercancel", () => (this.cancelDrag(), this.cancelCarry()));
		canvas.addEventListener("pointerdown", (e) => this.pointerDown(e));
		window.addEventListener("pointerup", (e) => this.pointerUp(e));
		canvas.addEventListener("pointermove", (e) => this.pointerMove(e));
		canvas.addEventListener("keydown", (e) => this.key(e));
		// Alt+drag orbit: around the selection, else around the point under the mouse. Not while another tool uses the mouse.
		viewer.orbitCenter = () => {
			if (!this.enabled || this.carry || this.placing || this.measuring) return false;
			const ids = [...this.selection];
			if (!ids.length) return null;
			const c = new THREE.Vector3();
			for (const id of ids) c.add(new THREE.Vector3(this.store.t[id * 12 + 9], this.store.t[id * 12 + 10], -this.store.t[id * 12 + 11]));
			return c.divideScalar(ids.length);
		};
		// Alt+wheel turns the ghost. Capture: this runs before the camera speed change of the viewer.
		canvas.addEventListener("wheel", (e) => {
			if (!this.placing || !e.altKey) return;
			e.preventDefault();
			e.stopImmediatePropagation();
			this.turnGhost((e.deltaY < 0 ? -1 : 1) * turnStep(this.rotateSnap));
		}, { capture: true, passive: false });
		// A new rotate step applies at once.
		onSettings(() => this.gizmo.setRotationSnap(this.rotateSnap ? rotateSnap() : null));
		canvas.addEventListener("pointerleave", () => ((this.ghostAt = undefined), this.moveGhost()));
	}

	// Use a new store (for example after a WRP or TB project is opened).
	async setStore(store: ObjectStore) {
		if (store !== this.store) this.used.clear();
		this.store = store;
		store.onChange = (ids) => this.viewer.refresh(ids);
		this.activeLayer = 0;
		this.undoStack = [];
		this.redoStack = [];
		this.updateGizmo();
		await this.viewer.setStore(store, this.lib);
		this.changed();
	}

	get selection(): Set<number> {
		return this.viewer.selection;
	}
	// Move the camera to the selected objects.
	focus() {
		const t = this.store.t;
		const ids = [...this.selection];
		if (!ids.length) return;
		// A loop, not Math.min(...): a spread of a large selection overflows the call stack.
		let [x0, x1, y0, y1] = [Infinity, -Infinity, Infinity, -Infinity];
		for (const id of ids) {
			const [x, y] = [t[id * 12 + 9], t[id * 12 + 11]];
			[x0, x1, y0, y1] = [Math.min(x0, x), Math.max(x1, x), Math.min(y0, y), Math.max(y1, y)];
		}
		const h = ids.reduce((a, id) => a + t[id * 12 + 10], 0) / ids.length;
		this.viewer.focus((x0 + x1) / 2, (y0 + y1) / 2, h, Math.max(10, (x1 - x0) / 2, (y1 - y0) / 2));
	}
	// The last object of focusNext.
	private focusId = -1;
	// Move the camera to one selected object at a time, in the order of the object IDs (mostly the order of placement). `step`: 1 goes to the next object, -1 goes to the previous object. At the end of the list, go to the other end.
	focusNext(step: 1 | -1 = 1) {
		const t = this.store.t;
		// The IDs multiplied by the step: then the next object is the smallest value after the last object, in the two directions.
		const last = this.focusId * step;
		let [next, first, n] = [Infinity, Infinity, 0];
		for (const id of this.selection) {
			const k = id * step;
			first = Math.min(first, k);
			if (k > last) next = Math.min(next, k);
		}
		if (first === Infinity) return;
		const id = (next === Infinity ? first : next) * step;
		for (const s of this.selection) if (s <= id) n++;
		this.focusId = id;
		this.viewer.focus(t[id * 12 + 9], t[id * 12 + 11], t[id * 12 + 10], 10);
		this.onInfo?.(`Object ${n} of ${this.selection.size}`);
	}
	get canUndo() {
		return this.undoStack.length > 0;
	}
	get canRedo() {
		return this.redoStack.length > 0;
	}

	setMode(m: GizmoMode) {
		this.mode = m;
		this.gizmo.setMode(m);
		this.changed();
	}

	setSpace(s: GizmoSpace) {
		this.space = s;
		this.gizmo.setSpace(s);
		this.updateGizmo();
		this.changed();
	}

	setSnap(grid: number, rotate: boolean, ground: boolean) {
		this.gridSnap = grid;
		this.rotateSnap = rotate;
		this.snapGround = ground;
		this.gizmo.setTranslationSnap(grid > 0 ? grid : null);
		this.gizmo.setRotationSnap(rotate ? rotateSnap() : null);
		this.changed();
	}

	// New objects go into the active layer. In a hidden or locked layer, the user cannot see or select them, so tell it and place nothing.
	private layerReady(): boolean {
		const l = this.store.layers[this.activeLayer];
		if (!l || (l.visible && !l.locked)) return true;
		this.onInfo?.(`The active layer ${l.name} is ${l.visible ? "locked" : "hidden"}. ${l.visible ? "Unlock" : "Show"} it or select another layer (Layers page).`, "warning");
		return false;
	}

	// The model of the object under the mouse, or undefined. The next object that is placed gets its yaw.
	pickModel(): string | undefined {
		const id = this.viewer.objectAt(this.ndc({ clientX: this.pointer.x, clientY: this.pointer.y }));
		if (id === null) return undefined;
		this.placeYaw = toText(this.store.t, id * 12, this.viewer.modelOffset(this.store.model[id]), 0, 0, true, (x, y) => this.ground(x, y)).yaw;
		return this.store.models[this.store.model[id]];
	}

	// The model of the last placement (see placeAgain).
	private lastPlaced?: string;

	// Place the last model again. False: no model was placed before.
	placeAgain(): boolean {
		if (!this.lastPlaced) return false;
		this.startPlace(this.lastPlaced);
		return true;
	}

	startPlace(model: string | null) {
		this.placing = model;
		if (model) this.lastPlaced = model;
		this.gizmoLock();
		this.comp = undefined;
		this.compDone = undefined;
		if (this.ghost) this.viewer.scene.remove(this.ghost);
		this.ghost = undefined;
		this.viewer.redraw();
		this.moving.clear();
		if (model && this.lib) {
			this.roll();
			this.loadInfos([model]).then(() => this.placing === model && this.collectFixed([model]));
			this.lib.model(model).then((m) => {
				if (this.placing !== model || this.ghost || m.error || m.empty) return;
				this.ghost = new THREE.Mesh(m.geometry, m.materials);
				this.ghost.matrixAutoUpdate = false;
				this.ghost.castShadow = castsShadow(m.materials);
				this.ghostOff = m.offset;
				this.viewer.scene.add(this.ghost);
				this.moveGhost();
			});
		}
		this.changed();
	}

	// During placement, the gizmo stays visible but does not take the mouse, so a Shift+click near the last placed object places
	// the next object. The gizmo works again when the placement stops.
	private gizmoLock() {
		this.gizmo.enabled = !this.placing;
		if (this.placing) this.gizmo.axis = null;
	}

	// New random values after a change of the placement options.
	reroll() {
		this.roll();
		this.moveGhost();
		this.changed();
	}

	// The selected objects as a composition (relative to the center of the selection, z above the terrain).
	composition(): CompItem[] {
		const st = this.store;
		const g = (x: number, y: number) => this.ground(x, y);
		const ids = [...this.selection].filter((id) => st.editable(id));
		const vals = ids.map((id) => ({ model: st.models[st.model[id]], ...toText(st.t, id * 12, this.viewer.modelOffset(st.model[id]), 0, 0, true, g) }));
		const [cx, cy] = [vals.reduce((s, v) => s + v.x, 0) / (vals.length || 1), vals.reduce((s, v) => s + v.y, 0) / (vals.length || 1)];
		return vals.map((v) => ({ model: v.model, x: v.x - cx, y: v.y - cy, z: v.z, yaw: v.yaw, pitch: v.pitch, roll: v.roll, scale: v.scale }));
	}

	// Place a composition as one ghost: the same keys and clicks as one model (R, Alt+wheel, Shift+click). `done` gets each placement
	// (see compDone).
	startComposition(name: string, items: CompItem[], done?: (ids: number[], at: { x: number; y: number }, more: boolean) => void) {
		this.startPlace(null);
		if (!items.length || !this.lib) return;
		this.comp = items;
		this.compDone = done;
		this.placing = `Composition: ${name}`;
		this.gizmoLock();
		const lib = this.lib;
		Promise.all(items.map((it) => lib.model(it.model))).then((models) => {
			if (this.comp !== items) return;
			const group = new THREE.Group();
			for (const m of models) {
				const mesh = new THREE.Mesh(m.geometry, m.materials);
				mesh.matrixAutoUpdate = false;
				mesh.userData.off = m.offset;
				group.add(mesh);
			}
			this.ghost = group;
			this.viewer.scene.add(group);
			this.moveGhost();
		});
		this.changed();
	}

	// The transform of one composition object for the composition center `at` and the yaw of the ghost.
	private compT(it: CompItem, at: { x: number; y: number }, off: ArrayLike<number>): Float32Array {
		const a = (this.placeYaw * Math.PI) / 180;
		const v = { ...it, x: at.x + it.x * Math.cos(a) + it.y * Math.sin(a), y: at.y - it.x * Math.sin(a) + it.y * Math.cos(a), yaw: (((it.yaw + this.placeYaw) % 360) + 360) % 360 };
		if (it.fit) Object.assign(v, upAngles(v.yaw, this.normal(v.x, v.y)));
		return fromText(v, off, 0, 0, true, (x, y) => this.stand(x, y));
	}

	// The measure tool on or off (Escape ends it).
	setMeasure(on: boolean) {
		this.measuring = on;
		if (on) this.startPlace(null);
		this.measurePts = [];
		this.drawMeasure();
		this.changed();
	}

	private drawMeasure() {
		const p = this.measurePts;
		this.measureLine.geometry.dispose();
		this.measureLine.geometry = new THREE.BufferGeometry().setAttribute("position", new THREE.Float32BufferAttribute(p.flatMap((q) => [q.x, q.h + 0.3, -q.y]), 3));
		if (!this.measureLine.parent) {
			this.measureLine.renderOrder = 1000;
			this.measureLine.frustumCulled = false;
			this.viewer.scene.add(this.measureLine);
		}
		this.viewer.redraw();
		if (p.length === 2) {
			const [d2, dh] = [Math.hypot(p[1].x - p[0].x, p[1].y - p[0].y), p[1].h - p[0].h];
			this.onInfo?.(`Measure: ${d2.toFixed(2)} m (3D ${Math.hypot(d2, dh).toFixed(2)} m), height ${dh >= 0 ? "+" : ""}${dh.toFixed(2)} m, slope ${d2 > 0 ? ((dh / d2) * 100).toFixed(1) : "0"} %`);
		}
	}

	// New random yaw and scale for the next object (when the options are on).
	private roll() {
		if (this.randomYaw) this.placeYaw = Math.floor(Math.random() * 360);
		this.placeScale = this.randomScale ? this.scaleRange[0] + Math.random() * (this.scaleRange[1] - this.scaleRange[0]) : 1;
	}

	// The transform of the next object at a ground point (grid snap, relative z 0).
	private placeT(at: { x: number; y: number }, off: ArrayLike<number>): Float32Array {
		const g = this.gridSnap;
		const [x, y] = g > 0 ? [Math.round(at.x / g) * g, Math.round(at.y / g) * g] : [at.x, at.y];
		const t = fromText({ x, y, yaw: this.placeYaw, pitch: 0, roll: 0, scale: this.placeScale, z: 0 }, off, 0, 0, true, (a, b) => this.stand(a, b));
		if (this.placing) this.snapTs([{ t, model: this.placing }]);
		return t;
	}

	private moveGhost() {
		if (!this.ghost) return;
		this.ghost.visible = !!this.ghostAt;
		const at = this.ghostAt;
		if (at && this.comp) this.comp.forEach((it, i) => (this.ghost!.children[i].matrix.copy(matrixOf(this.compT(it, at, this.ghost!.children[i].userData.off))), (this.ghost!.children[i].matrixWorldNeedsUpdate = true)));
		else if (at) this.ghost.matrix.copy(matrixOf(this.placeT(at, this.ghostOff)));
		this.ghost.matrixWorldNeedsUpdate = true;
		this.viewer.redraw();
	}

	// Turn the ghost (degrees, clockwise from above).
	turnGhost(deg: number) {
		this.placeYaw = (((this.placeYaw + deg) % 360) + 360) % 360;
		this.moveGhost();
		this.changed();
	}

	select(ids: number[], how: "set" | "add" | "toggle" = "set") {
		if (how === "set") this.selection.clear();
		// A new selection starts focusNext at its first object again.
		this.focusId = -1;
		for (const id of ids) {
			if (!this.store.editable(id)) continue;
			if (how === "toggle" && this.selection.has(id)) this.selection.delete(id);
			else this.selection.add(id);
		}
		this.updateGizmo();
		this.viewer.redraw();
		this.changed();
		// The snap points and surfaces of the selected models are ready before a drag.
		if (this.selection.size && this.selection.size < 10000) this.loadInfos([...new Set([...this.selection].map((id) => this.store.models[this.store.model[id]]))]);
	}

	// Run changes as one undo step.
	commit(changes: Change[], flip?: () => void) {
		if (!changes.length && !flip) return;
		this.store.apply(changes, true);
		flip?.();
		this.pushStep({ changes, flip });
	}

	// A new layer for a step that is not done yet. It is deleted (hidden) now. Give `flip` to `commit`: it shows the layer and makes it
	// the active one (`active`), and an undo puts both back.
	newLayer(name: string, active = true): { layer: number; flip: () => void } {
		const st = this.store;
		const back = this.activeLayer;
		const layer = st.addLayer(name);
		// The flip gets the layer from the store each time: the undo of a layer change makes new layer objects (see setLayerState).
		st.layers[layer].deleted = true;
		return {
			layer,
			flip: () => {
				const l = st.layers[layer];
				l.deleted = !l.deleted;
				if (active) this.activeLayer = !l.deleted ? layer : st.layers[back]?.deleted ? st.shown()[0] : back;
			},
		};
	}

	// The number of undo steps, for `merge`.
	get depth(): number {
		return this.undoStack.length;
	}

	// Join the undo steps after `depth` into one step (for example the commit of a generation: objects, heights, and shapes).
	merge(depth: number) {
		const steps = this.undoStack.splice(depth);
		if (steps.length < 2) return void this.undoStack.push(...steps);
		this.undoStack.push({
			changes: [],
			bytes: steps.reduce((n, s) => n + (s.bytes ?? 0), 0),
			images: steps.flatMap((s) => s.images ?? []),
			label: steps.map(stepLabel).filter((l, i, a) => a.indexOf(l) === i).join(" + "),
			flip: () => {
				for (const s of [...steps].reverse()) {
					this.store.apply(s.changes, false);
					s.flip?.();
				}
			},
			redo: () => {
				for (const s of steps) {
					this.store.apply(s.changes, true);
					(s.redo ?? s.flip)?.();
				}
			},
		});
	}

	// Put a step that is already done on the undo list. The changes go into typed arrays (PackedChanges), so a large fill uses little
	// memory. At the memory limit (undoBytes), the oldest steps go.
	pushStep(s: Step) {
		this.version++;
		if (Array.isArray(s.changes) && s.changes.length) {
			s.changes = new PackedChanges(s.changes);
			s.bytes = (s.bytes ?? 0) + s.changes.bytes;
		}
		this.undoStack.push(s);
		this.redoStack = [];
		let total = this.undoStack.reduce((n, x) => n + (x.bytes ?? 0), 0);
		let cut = 0;
		while (total > undoBytes() && cut < this.undoStack.length - 1) total -= this.undoStack[cut++].bytes ?? 0;
		if (cut) this.undoStack.splice(0, cut);
		this.updateGizmo();
		this.changed();
		if (s.images?.length) undoDropped().then((d) => this.trimImages(d), () => {});
	}

	// At its memory limit, the core removes the oldest undo steps of an image. Remove the same steps from this list, and all steps
	// before them, so that an undo never moves the objects of a terrain change without the terrain.
	private trimImages(d: Record<CoreImage, number | null>) {
		let cut = -1;
		for (const target of ["mask", "sat", "heights"] as const) {
			const n = d[target];
			if (n === null) continue;
			// The count starts at the number of the image. For a new image, count from its number.
			const image = Math.floor(n / 2 ** 32) * 2 ** 32;
			let k = n - Math.max(this.dropped[target] ?? 0, image);
			this.dropped[target] = n;
			for (let i = 0; i < this.undoStack.length && k > 0; i++) {
				for (const t of this.undoStack[i].images ?? []) {
					if (t === target && k > 0) {
						k--;
						cut = i;
					}
				}
			}
		}
		if (cut < 0) return;
		this.undoStack.splice(0, cut + 1);
		this.changed();
	}

	// Another mask or satellite image is open (open, resize): its undo steps go. A step that also changed objects or the other image stays
	// (its part of the old image does nothing, see MaskView.image).
	dropImage(target: CoreImage) {
		const keep = (l: Step[]) =>
			l.filter((s) => {
				const paint = !!s.images?.length && !s.bytes && s.images.every((t) => t === target);
				if (s.images) s.images = s.images.filter((t) => t !== target);
				return !paint;
			});
		[this.undoStack, this.redoStack] = [keep(this.undoStack), keep(this.redoStack)];
		this.changed();
	}

	// The heightmap has another grid now (see height_resize), so the height steps of the core are gone. A height step also moves objects, and
	// the steps before it need it, so all steps up to the last height step go, and the redo steps.
	dropHeightSteps() {
		let n = this.undoStack.length;
		while (n > 0 && !this.undoStack[n - 1].images?.includes("heights")) n--;
		this.undoStack.splice(0, n);
		this.redoStack = [];
		this.changed();
	}

	// The last undo step (the settlement tool checks if its settlement is the last change).
	topStep(): Step | undefined {
		return this.undoStack[this.undoStack.length - 1];
	}

	// The undo history: the steps that are done (oldest first), then the steps that redo can do again (next first).
	history(): { label: string; done: boolean }[] {
		return [...this.undoStack.map((s) => ({ label: stepLabel(s), done: true })), ...[...this.redoStack].reverse().map((s) => ({ label: stepLabel(s), done: false }))];
	}

	// Undo or redo until `n` steps are done.
	goTo(n: number) {
		if (this.hold?.() || this.dragging) return;
		while (this.undoStack.length > n && this.undoStack.length) this.undo();
		while (this.undoStack.length < n && this.redoStack.length) this.redo();
	}

	// True while the mouse moves objects: the objects have a change without an undo step.
	private get dragging(): boolean {
		return !!this.dragStart || !!this.carry;
	}

	undo() {
		if (this.hold?.() || this.dragging) return;
		const c = this.undoStack.pop();
		if (!c) return;
		this.store.apply(c.changes, false);
		c.flip?.();
		this.version++;
		this.redoStack.push(c);
		this.updateGizmo();
		this.changed();
	}

	redo() {
		if (this.hold?.() || this.dragging) return;
		const c = this.redoStack.pop();
		if (!c) return;
		this.store.apply(c.changes, true);
		(c.redo ?? c.flip)?.();
		this.version++;
		this.undoStack.push(c);
		this.updateGizmo();
		this.changed();
	}

	// Delete these objects (one undo step), but not objects that cannot be edited (locked or hidden). Gives the count deleted.
	deleteObjects(ids: number[]): number {
		const ok = [...new Set(ids)].filter((id) => this.store.editable(id));
		for (const id of ok) this.selection.delete(id);
		this.commit(ok.map((id) => ({ id, before: this.store.snapshot(id), after: null })));
		this.updateGizmo();
		this.changed();
		return ok.length;
	}

	deleteSelection() {
		this.commit([...this.selection].map((id) => ({ id, before: this.store.snapshot(id), after: null })));
	}

	copy() {
		this.clipboard = [...this.selection].map((id) => this.store.snapshot(id)!).filter(Boolean);
		this.changed();
	}

	// Paste the copied objects. With a ground point, the center of the copied objects goes there, and each object keeps its height above the terrain.
	paste(at?: { x: number; y: number }) {
		if (!this.clipboard.length || !this.layerReady()) return;
		let dx = 0;
		let dy = 0;
		if (at) {
			dx = at.x - this.clipboard.reduce((s, c) => s + c.t[9], 0) / this.clipboard.length;
			dy = at.y - this.clipboard.reduce((s, c) => s + c.t[11], 0) / this.clipboard.length;
		}
		const changes: Change[] = [];
		for (const c of this.clipboard) {
			const t = c.t.slice();
			t[9] += dx;
			t[11] += dy;
			t[10] += this.ground(t[9], t[11]) - this.ground(c.t[9], c.t[11]);
			changes.push({ id: NEW, before: null, after: { model: c.model, t, layer: this.activeLayer } });
		}
		this.commit(changes);
		this.select(changes.map((c) => c.id));
	}

	duplicate() {
		this.copy();
		this.paste();
	}

	// Place one object of the model at a ground point (relative z 0) with the yaw and the scale of the ghost. `more` (Shift): the
	// placement goes on, else it ends.
	async place(at: { x: number; y: number }, more = false) {
		if (!this.placing || !this.layerReady()) return;
		const comp = this.comp;
		if (comp) {
			const st = this.store;
			const changes: Change[] = [];
			for (const it of comp) {
				const model = st.modelId(it.model);
				const t = this.compT(it, at, await this.offset(model));
				changes.push({ id: NEW, before: null, after: { model, t, layer: this.activeLayer } });
			}
			const done = this.compDone;
			this.commit(changes);
			this.select(changes.map((c) => c.id));
			if (!more) this.startPlace(null);
			done?.(changes.map((c) => c.id), at, more);
			return;
		}
		const model = this.store.modelId(this.placing);
		const off = await this.offset(model);
		const t = this.placeT(at, off);
		const changes: Change[] = [{ id: NEW, before: null, after: { model, t, layer: this.activeLayer } }];
		this.commit(changes);
		this.select([changes[0].id]);
		if (!more) return this.startPlace(null);
		this.collectFixed([this.placing]);
		this.roll();
		this.moveGhost();
	}

	// Change the model of the selected objects. The TB text position (and the height above the terrain) stays. One undo step.
	async replaceModel(name: string): Promise<number> {
		const st = this.store;
		const model = st.modelId(name);
		const off = await this.offset(model);
		const g = (x: number, y: number) => this.ground(x, y);
		const changes: Change[] = [];
		for (const id of this.selection) {
			if (!st.editable(id) || st.model[id] === model) continue;
			const before = st.snapshot(id)!;
			const v = toText(st.t, id * 12, await this.offset(before.model), 0, 0, true, g);
			changes.push({ id, before, after: { ...before, model, t: fromText(v, off, 0, 0, true, g), raw: undefined } });
		}
		this.commit(changes);
		return changes.length;
	}

	// Import TB object text into a new layer. Returns the lines that are not correct, the corner of the text coordinates, and the z mode
	// of the import. When the z values show clearly that they are relative or absolute (see textZMode), the import uses that mode and
	// not `relative`: a text with absolute z that is read as relative puts the objects high above the terrain.
	async importText(text: string, layerName: string, relative: boolean): Promise<{ errors: string[]; corner: [number, number]; relative: boolean }> {
		const { objects, errors } = parseObjectText(text);
		const t0 = this.viewer.terrain;
		const corner = t0 ? textCorner(objects, t0) : TB_CORNER;
		const [xll, yll] = corner;
		const found = textZMode(objects.map((o) => o.z), objects.map((o) => this.viewer.heightAt(o.x - xll, o.y - yll) ?? null));
		if (found) relative = found === "relative";
		const { layer, flip } = this.newLayer(layerName);
		this.store.layers[layer].textMode = relative ? "relative" : "absolute";
		this.store.layers[layer].textCorner = corner;
		const names = [...new Set(objects.map((o) => o.name))];
		const offsets = new Map(await Promise.all(names.map(async (n) => [n, await this.offset(this.store.modelId(n))] as const)));
		const changes: Change[] = [];
		for (const o of objects) {
			const t = fromText(fromTb(o), offsets.get(o.name)!, xll, yll, relative, (x, y) => this.ground(x, y));
			changes.push({ id: NEW, before: null, after: { model: this.store.modelId(o.name), t, layer, raw: o.raw } });
		}
		this.commit(changes, flip);
		return { errors, corner, relative };
	}

	// Use the object layers of a TB project (see loadTbLayers) as a new store: one layer for each TB layer, with its visible and locked
	// state. They are text layers (relative z, TB corner), as an object text import: a new scan moves the objects to the new model
	// offsets (see migrateOffsets).
	// TB keeps a center for a model with autocenter = 0 too, but does not use it. Thus the center comes from the model (zero with
	// autocenter = 0). A model that did not load uses the center of TB with the height 0, until it loads (see migrateOffsets).
	async setTbLayers(tb: TbLayers, corner: [number, number]) {
		const st = new ObjectStore();
		const ids = tb.models.map((n) => st.modelId(n));
		const loaded = await Promise.all(tb.models.map((n) => this.lib?.model(n)));
		const offs = loaded.map((m, k) => (m && !m.error ? m.offset : [tb.centers[k][0], 0, tb.centers[k][1]]));
		const g = (x: number, y: number) => this.ground(x, y);
		const v = tb.values;
		st.resize(tb.model.length);
		let i = 0;
		for (const l of tb.layers) {
			const k = st.addLayer(l.name);
			Object.assign(st.layers[k], { visible: l.visible, locked: l.locked, textMode: "relative", textCorner: corner });
			for (const end = i + l.count; i < end; i++) {
				const o = i * 7;
				const m = tb.model[i];
				const d = centerShift([offs[m][0], offs[m][2]], v[o + 2], v[o + 3], v[o + 4], v[o + 5]);
				st.t.set(fromText(fromTb({ x: v[o] + d[0], y: v[o + 1] + d[1], yaw: v[o + 2], pitch: v[o + 3], roll: v[o + 4], scale: v[o + 5], z: v[o + 6] }), offs[m], 0, 0, true, g), i * 12);
				st.model[i] = ids[m];
				st.layer[i] = k;
			}
		}
		await this.setStore(st);
		ids.forEach((m, k) => this.used.set(m, offs[k]));
	}

	// Import an Eden mission as one undo step: first delete the map objects that its Hide Terrain Objects modules hide (`hide`), then
	// add its objects (`objects`) into new layers: one layer with the name `name` (`single`), else one layer for each Eden layer with
	// objects. `find` gives the model of a class. An unknown class is the model name until the model list has it (resolveClasses).
	// The module tests the position of an object (inHide) and the `map` type of its model. An object with a model that is not in the
	// model folders, or without a `map` type, stays (`untyped`).
	async importMission(m: Mission, name: string, o: { hide: boolean; objects: boolean; single: boolean }, find: ClassFinder) {
		const st = this.store;
		const changes: Change[] = [];
		// The category bits of the areas over each object.
		const near = new Map<number, number>();
		for (const id of o.hide ? st.ids() : []) {
			if (!st.editable(id)) continue;
			const [x, y] = [st.t[id * 12 + 9], st.t[id * 12 + 11]];
			const bits = m.hides.reduce((b, h) => (h.filter && inHide(h, x, y) ? b | h.filter : b), 0);
			if (bits) near.set(id, bits);
		}
		const models = [...new Set([...near.keys()].map((id) => st.model[id]))];
		const types = models.length ? await modelMapTypes(models.map((k) => st.models[k])) : [];
		const bit = new Map(models.map((k, i) => [k, hideBit(types[i])]));
		let untyped = 0;
		for (const [id, bits] of near) {
			const b = bit.get(st.model[id])!;
			if (!b) untyped++;
			else if (b & bits) changes.push({ id, before: st.snapshot(id), after: null });
		}
		const hidden = changes.length;
		const layers = new Map<string, ReturnType<Editor["newLayer"]>>();
		const found = new Map<string, ClassHit | null>();
		for (const ob of o.objects ? m.objects : []) {
			const ln = o.single ? name : ob.layer || name;
			let layer = layers.get(ln);
			// The first layer is the active one after the import.
			if (!layer) layers.set(ln, (layer = this.newLayer(ln, !layers.size)));
			let hit = found.get(ob.cls);
			if (hit === undefined) found.set(ob.cls, (hit = find(ob.cls)));
			changes.push({ id: NEW, before: null, after: { model: st.modelId(hit?.model ?? ob.cls), t: missionTransform(ob), layer: layer.layer } });
		}
		const unknown = [...found.keys()].filter((c) => !found.get(c));
		for (const c of unknown) st.missionClasses.add(c.toLowerCase());
		const gone = new Set(changes.slice(0, hidden).map((c) => c.id));
		this.select([...this.selection].filter((s) => !gone.has(s)));
		this.commit(changes, layers.size ? () => layers.forEach((l) => l.flip()) : undefined);
		return { hidden, untyped, added: changes.length - hidden, layers: layers.size, unknown, byName: [...found.values()].filter((h) => h?.byName).length, models: [...new Set([...found.values()].flatMap((h) => (h ? [h.model] : [])))] };
	}

	// Why a model shows as a red box (undefined: the model loaded).
	loadError(name: string): string | undefined {
		return this.viewer.failed.find((m) => m.name === name)?.error;
	}

	// The models that do not load (red boxes), with the reason.
	async modelErrors(names: string[]): Promise<{ name: string; error: string }[]> {
		const loaded = await Promise.all(names.map((n) => this.lib?.model(n)));
		return loaded.flatMap((m) => (m?.error ? [{ name: m.name, error: m.error }] : []));
	}

	// Give the objects of a mission import with an unknown class (the class name is the model name, see importMission) the model of the
	// class, when the model list now has the class. `keys` are the model keys of the model list. The mission gives the model center,
	// thus the transform stays. A model from the class name (ClassHit.byName) is only for the classes of `missionClasses`: the model of
	// a map object can have such a name too, for example "land_x" from a folder that is not in the asset folders. One undo step, or (`undo` false, at the project open) no undo step. Returns the count of changed objects.
	resolveClasses(find: ClassFinder, keys: Set<string>, undo = true): number {
		const st = this.store;
		const to = new Map<number, number>();
		for (const [i, n] of [...st.models].entries()) {
			const k = n.toLowerCase();
			const hit = keys.has(k) ? null : find(k);
			if (hit && hit.model !== k && (!hit.byName || st.missionClasses.has(k))) to.set(i, st.modelId(hit.model));
		}
		const changes: Change[] = [];
		for (const id of to.size ? st.ids() : []) {
			const m = to.get(st.model[id]);
			if (m === undefined) continue;
			const before = st.snapshot(id)!;
			changes.push({ id, before, after: { ...before, model: m } });
		}
		if (undo) this.commit(changes);
		else st.apply(changes, true);
		return changes.length;
	}

	// Put the objects of a new fill into its layer as one undo step.
	// The objects stand on the ground (relative z 0) with the model offsets, as in an object text import.
	// `layer`: the switch of a new layer for the fill (see newLayer).
	async applyFill(r: FillResult, fill: Fill, layer?: () => void): Promise<number> {
		const k = this.store.fills.push(fill) - 1;
		const { layer: l, models } = fill;
		const ids = models.map((m) => this.store.modelId(m));
		const offs = await Promise.all(ids.map((m) => this.offset(m)));
		const changes: Change[] = [];
		// The fill row shows again with a redo of the commit.
		const flip = () => ((fill.deleted = !fill.deleted), layer?.());
		fill.deleted = true;
		const [v, e] = [r.values, r.entries];
		for (let i = 0; i < r.count; i++) {
			const o = i * 7;
			changes.push({ id: NEW, before: null, after: { model: ids[e[o + 6]], t: this.fillT(v, o, offs[e[o + 6]]), layer: l, fill: k } });
		}
		this.commit(changes, flip);
		return k;
	}

	// The transform of one object of a fill result (its values start at `o`).
	private fillT(v: Float32Array, o: number, off: ArrayLike<number>): Float32Array {
		return fromText({ x: v[o], y: v[o + 1], yaw: v[o + 2], pitch: v[o + 3], roll: v[o + 4], scale: v[o + 5], z: 0 }, off, 0, 0, true, (x, y) => this.ground(x, y));
	}

	// The objects of a fill result in a store of their own, for the preview in the view. The map does not change.
	async fillStore(r: FillResult, models: string[]): Promise<ObjectStore> {
		const st = new ObjectStore();
		st.addLayer("preview");
		const ids = models.map((m) => st.modelId(m));
		const offs = await Promise.all(models.map(async (n) => {
			const m = await this.lib?.model(n).catch(() => undefined);
			return m && !m.error ? m.offset : [0, 0, 0];
		}));
		st.resize(r.count);
		for (let i = 0; i < r.count; i++) {
			const [o, e] = [i * 7, r.entries[i * 7 + 6]];
			st.t.set(this.fillT(r.values, o, offs[e]), i * 12);
			st.model[i] = ids[e];
		}
		return st;
	}

	// The terrain normal (east, up, north) at a point, from the heights one cell away.
	private normal(x: number, y: number): number[] {
		const d = this.viewer.terrain?.cell ?? 1;
		const g = (a: number, b: number) => this.ground(a, b);
		const [gx, gy] = [(g(x + d, y) - g(x - d, y)) / (2 * d), (g(x, y + d) - g(x, y - d)) / (2 * d)];
		const l = Math.hypot(gx, 1, gy);
		return [-gx / l, 1 / l, -gy / l];
	}

	// Turn these objects straight up (pitch and roll 0), but not objects that cannot be edited (locked or hidden). The yaw, the scale,
	// and the height above the terrain stay. One undo step. Gives the count turned.
	upright(ids: number[]): number {
		const st = this.store;
		const g = (x: number, y: number) => this.ground(x, y);
		const changes: Change[] = [];
		for (const id of new Set(ids)) {
			if (!st.editable(id)) continue;
			const before = st.snapshot(id)!;
			const off = this.viewer.modelOffset(before.model);
			const v = toText(st.t, id * 12, off, 0, 0, true, g);
			const t = fromText({ ...v, pitch: 0, roll: 0 }, off, 0, 0, true, g);
			changes.push({ id, before, after: { ...before, t, raw: undefined } });
		}
		this.commit(changes);
		return changes.length;
	}

	// Turn the selected objects so that their up axis is the terrain normal under them (`toTerrain`), or straight up (flat, as the sea).
	// The yaw, the scale, and the height above the terrain stay. One undo step.
	align(toTerrain: boolean) {
		const st = this.store;
		const g = (x: number, y: number) => this.ground(x, y);
		const changes: Change[] = [];
		for (const id of this.selection) {
			if (!st.editable(id)) continue;
			const before = st.snapshot(id)!;
			const off = this.viewer.modelOffset(before.model);
			const v = toText(st.t, id * 12, off, 0, 0, true, g);
			const r = upAngles(v.yaw, toTerrain ? this.normal(v.x, v.y) : [0, 1, 0]);
			const t = fromText({ ...v, pitch: r.pitch, roll: r.roll }, off, 0, 0, true, g);
			changes.push({ id, before, after: { ...before, t, raw: undefined } });
		}
		this.commit(changes);
		return changes.length;
	}

	// The TB text values of the selected objects (x and y with the TB offset, z relative or above sea level). Change some of them
	// (undefined keeps a value) as one undo step.
	values(relative: boolean): TextValues[] {
		const t0 = this.viewer.terrain;
		const g = (x: number, y: number) => this.ground(x, y);
		return [...this.selection].filter((id) => this.store.editable(id)).map((id) => toText(this.store.t, id * 12, this.viewer.modelOffset(this.store.model[id]), t0?.xll ?? 0, t0?.yll ?? 0, relative, g));
	}

	setValues(c: Partial<TextValues>, relative: boolean) {
		const st = this.store;
		const t0 = this.viewer.terrain;
		const [xll, yll] = [t0?.xll ?? 0, t0?.yll ?? 0];
		const g = (x: number, y: number) => this.ground(x, y);
		const changes: Change[] = [];
		for (const id of this.selection) {
			if (!st.editable(id)) continue;
			const before = st.snapshot(id)!;
			const off = this.viewer.modelOffset(before.model);
			const v = { ...toText(st.t, id * 12, off, xll, yll, relative, g), ...c };
			changes.push({ id, before, after: { ...before, t: fromText(v, off, xll, yll, relative, g), raw: undefined } });
		}
		this.commit(changes);
	}

	// Spread the selected objects evenly on the line between the two objects that are furthest apart (along the longer axis of the
	// selection box). `turn`: each object also turns its yaw along the line. Heights stay above the terrain. One undo step.
	distribute(turn: boolean): number {
		const st = this.store;
		const ids = [...this.selection].filter((id) => st.editable(id));
		if (ids.length < 3 && !turn) return 0;
		const pos = (id: number) => [st.t[id * 12 + 9], st.t[id * 12 + 11]];
		const xs = ids.map((id) => pos(id)[0]);
		const ys = ids.map((id) => pos(id)[1]);
		const k = Math.max(...xs) - Math.min(...xs) >= Math.max(...ys) - Math.min(...ys) ? 0 : 1;
		ids.sort((a, b) => pos(a)[k] - pos(b)[k]);
		const [a, b] = [pos(ids[0]), pos(ids[ids.length - 1])];
		const yaw = (Math.atan2(b[0] - a[0], b[1] - a[1]) * 180) / Math.PI;
		const g = (x: number, y: number) => this.ground(x, y);
		const changes: Change[] = ids.map((id, i) => {
			const before = st.snapshot(id)!;
			const off = this.viewer.modelOffset(before.model);
			const f = ids.length > 1 ? i / (ids.length - 1) : 0;
			const v = { ...toText(st.t, id * 12, off, 0, 0, true, g), x: a[0] + (b[0] - a[0]) * f, y: a[1] + (b[1] - a[1]) * f };
			if (turn) v.yaw = (yaw + 360) % 360;
			return { id, before, after: { ...before, t: fromText(v, off, 0, 0, true, g), raw: undefined } };
		});
		this.commit(changes);
		return changes.length;
	}

	// A new random yaw and/or scale for each selected object (the Placement options and range). One undo step.
	randomize(yaw: boolean, scale: boolean): number {
		if (!yaw && !scale) return 0;
		const [lo, hi] = this.scaleRange;
		const c = () => ({ ...(yaw ? { yaw: Math.floor(Math.random() * 360) } : {}), ...(scale ? { scale: lo + Math.random() * (hi - lo) } : {}) });
		const st = this.store;
		const g = (x: number, y: number) => this.ground(x, y);
		const changes: Change[] = [];
		for (const id of this.selection) {
			if (!st.editable(id)) continue;
			const before = st.snapshot(id)!;
			const off = this.viewer.modelOffset(before.model);
			const t = fromText({ ...toText(st.t, id * 12, off, 0, 0, true, g), ...c() }, off, 0, 0, true, g);
			changes.push({ id, before, after: { ...before, t, raw: undefined } });
		}
		this.commit(changes);
		return changes.length;
	}

	// The kind of a store model: its name is a model list key, or a model path.
	kindOf(model: number): Kind | undefined {
		return this.kindOfName(this.store.models[model]);
	}
	private kindOfName(n: string): Kind | undefined {
		return this.kinds.get(n) ?? this.kinds.get(stem(n));
	}

	// The terrain slope (degrees) at a point (local meters).
	slopeAt(x: number, y: number): number {
		return (Math.acos(Math.min(1, this.normal(x, y)[1])) * 180) / Math.PI;
	}

	// Select the objects (that can be selected) with a terrain slope of min to max degrees at their position, of one kind (null: all
	// kinds): in the selection, in the view, or on the map. Gives the number selected.
	selectBySlope(min: number, max: number, kind: Kind | null, scope: "selection" | "view" | "map"): number {
		const st = this.store;
		const ids = scope === "selection" ? [...this.selection] : scope === "view" ? this.viewer.objectsIn(new THREE.Vector2(-1, -1), new THREE.Vector2(1, 1)) : [...st.ids()];
		const ok = new Map<number, boolean>();
		const kindOk = (m: number) => ok.get(m) ?? ok.set(m, !kind || this.kindOf(m) === kind).get(m)!;
		this.select(ids.filter((id) => {
			if (!st.editable(id) || !kindOk(st.model[id])) return false;
			const a = this.slopeAt(st.t[id * 12 + 9], st.t[id * 12 + 11]);
			return a >= min && a <= max;
		}));
		return this.selection.size;
	}

	// Move the selected objects down by d meters (negative: up). For example tree roots that stick out on steep ground. One undo step.
	sink(d: number): number {
		const st = this.store;
		const changes: Change[] = [];
		for (const id of this.selection) {
			if (!st.editable(id)) continue;
			const before = st.snapshot(id)!;
			const t = before.t.slice();
			t[10] -= d;
			changes.push({ id, before, after: { ...before, t, raw: undefined } });
		}
		this.commit(changes);
		return changes.length;
	}

	// The model names of the selected objects, each one time, in the order of the selection.
	selectedModels(): string[] {
		return [...new Set([...this.selection].map((id) => this.store.model[id]))].map((m) => this.store.models[m]);
	}

	// Select all objects (that can be selected) of the models of the selection: in the view, in the layers of the selection, or on the map.
	selectSame(scope: "view" | "layer" | "map"): number {
		const st = this.store;
		const models = new Set([...this.selection].map((id) => st.model[id]));
		// A model can have two names on a map: its file name (from the model list) and its game path (from a WRP). Two different paths with
		// the same file name are different models.
		const path = (n: string) => /[\\/]/.test(n);
		const names = [...models].map((m) => st.models[m]);
		const [short, all] = [new Set(names.filter((n) => !path(n)).map(stem)), new Set(names.map(stem))];
		st.models.forEach((n, m) => (path(n) ? short : all).has(stem(n)) && models.add(m));
		const layers = new Set([...this.selection].map((id) => st.layer[id]));
		const ids = scope === "view" ? this.viewer.objectsIn(new THREE.Vector2(-1, -1), new THREE.Vector2(1, 1)) : [...st.ids()];
		this.select(ids.filter((id) => models.has(st.model[id]) && (scope !== "layer" || layers.has(st.layer[id]))));
		return this.selection.size;
	}

	// Hide the selected objects (H) or show all hidden objects (Alt+H). Lock the selected objects, or unlock all. Not in the undo list.
	hideSelection() {
		const ids = [...this.selection];
		for (const id of ids) this.store.hidden.add(id);
		this.select([]);
		this.viewer.refresh(ids);
	}

	unhideAll() {
		const ids = [...this.store.hidden];
		this.store.hidden.clear();
		this.viewer.refresh(ids);
		this.changed();
	}

	lockSelection() {
		for (const id of this.selection) this.store.locked.add(id);
		this.version++;
		this.select([]);
	}

	unlockAll() {
		this.store.locked.clear();
		this.version++;
		this.changed();
	}

	// Move the selected objects into one layer (one undo step). Returns the number of objects that moved.
	moveToLayer(layer: number): number {
		const st = this.store;
		const changes: Change[] = [];
		for (const id of this.selection) {
			if (!st.editable(id) || st.layer[id] === layer) continue;
			const before = st.snapshot(id)!;
			changes.push({ id, before, after: { ...before, layer } });
		}
		this.commit(changes);
		return changes.length;
	}

	// Delete objects as one undo step, with a switch of other state.
	private deleteWhere(keep: (id: number) => boolean, flip: () => void) {
		const changes: Change[] = [];
		for (const id of this.store.ids()) if (!keep(id)) changes.push({ id, before: this.store.snapshot(id), after: null });
		this.select([...this.selection].filter(keep));
		this.commit(changes, flip);
	}

	// Delete the editable objects (visible layer, not locked) whose center is inside a polygon (local meters), but not the objects in
	// `keep`. One undo step. Returns the number of deleted objects.
	deleteInside(ring: number[][], keep?: Set<number>): number {
		const st = this.store;
		const xs = ring.map((p) => p[0]);
		const ys = ring.map((p) => p[1]);
		const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
		const changes: Change[] = [];
		for (const id of st.ids()) {
			const [x, y] = [st.t[id * 12 + 9], st.t[id * 12 + 11]];
			if (x < x0 || x > x1 || y < y0 || y > y1 || keep?.has(id) || !st.editable(id) || !inside(ring, x, y)) continue;
			changes.push({ id, before: st.snapshot(id), after: null });
		}
		const gone = new Set(changes.map((c) => c.id));
		this.select([...this.selection].filter((id) => !gone.has(id)));
		this.commit(changes);
		return changes.length;
	}

	// Delete the editable objects near shapes as one undo step: within `dist` meters of a line (its points), or inside a polygon
	// (`ring`) or within `dist` of its edge (`dist` below 0: only inside). The segments go into a grid, so each object checks only the segments near it.
	// Returns the number of deleted objects.
	deleteNear(items: { points: number[][]; dist: number; ring: boolean }[]): number {
		const st = this.store;
		const G = Math.max(25, ...items.map((x) => x.dist * 2));
		const grid = new Map<number, { a: number[]; b: number[]; dist: number }[]>();
		const key = (cx: number, cy: number) => cx * 100003 + cy;
		for (const it of items) {
			if (it.dist < 0) continue;
			const p = it.ring ? [...it.points, it.points[0]] : it.points.length === 1 ? [it.points[0], it.points[0]] : it.points;
			for (let i = 0; i + 1 < p.length; i++) {
				const [a, b] = [p[i], p[i + 1]];
				const [x0, x1, y0, y1] = [Math.min(a[0], b[0]) - it.dist, Math.max(a[0], b[0]) + it.dist, Math.min(a[1], b[1]) - it.dist, Math.max(a[1], b[1]) + it.dist];
				for (let cx = Math.floor(x0 / G); cx <= Math.floor(x1 / G); cx++)
					for (let cy = Math.floor(y0 / G); cy <= Math.floor(y1 / G); cy++) (grid.get(key(cx, cy)) ?? grid.set(key(cx, cy), []).get(key(cx, cy))!).push({ a, b, dist: it.dist });
			}
		}
		const rings = items
			.filter((x) => x.ring && x.points.length > 2)
			.map((x) => ({ r: x.points, box: x.points.reduce((b, p) => [Math.min(b[0], p[0]), Math.min(b[1], p[1]), Math.max(b[2], p[0]), Math.max(b[3], p[1])], [Infinity, Infinity, -Infinity, -Infinity]) }));
		const changes: Change[] = [];
		for (const id of st.ids()) {
			const [x, y] = [st.t[id * 12 + 9], st.t[id * 12 + 11]];
			const segs = grid.get(key(Math.floor(x / G), Math.floor(y / G)));
			const near = segs?.some((s) => segDist(x, y, s.a, s.b) <= s.dist) || rings.some(({ r, box }) => x >= box[0] && y >= box[1] && x <= box[2] && y <= box[3] && inside(r, x, y));
			if (near && st.editable(id)) changes.push({ id, before: st.snapshot(id), after: null });
		}
		const gone = new Set(changes.map((c) => c.id));
		this.select([...this.selection].filter((id) => !gone.has(id)));
		this.commit(changes);
		return changes.length;
	}

	// Delete the editable objects near the bounding boxes of the selected objects (one undo step): their base point (the bottom center
	// of their box) or a part of their box within `dist` meters of a selected box, or their base point under the faces of a selected
	// model (see clearbox.ts). otherLayers: only the objects in other layers than the selected objects. Returns the number of deleted objects.
	async clearAround(dist: number, test: ClearTest, otherLayers: boolean): Promise<number> {
		const st = this.store;
		const sel = [...this.selection].filter((id) => st.alive(id));
		if (!sel.length) return 0;
		const boxes = new Map<number, THREE.Box3>();
		const load = (models: number[]) => this.modelBoxes(models, boxes);
		const placed = (id: number): Placed => ({ box: boxes.get(st.model[id])!, m: matrixOf(st.t, id * 12) });
		await load(sel.map((id) => st.model[id]));
		const near = sel.map((id) => grow(placed(id), dist));
		// First pass: the object positions within `rough` meters (horizontal) of the grown world boxes, from a grid of 64 m cells.
		// shortcut: an object with its position more than 30 m from the box is not checked. Make it larger for very large objects.
		const [G, rough] = [64, dist + 30];
		const flat = sel.map((id) => worldBox(placed(id), rough));
		const grid = new Map<number, number[]>();
		const key = (cx: number, cz: number) => cx * 100003 + cz;
		flat.forEach((b, k) => {
			for (let cx = Math.floor(b.min.x / G); cx <= Math.floor(b.max.x / G); cx++)
				for (let cz = Math.floor(b.min.z / G); cz <= Math.floor(b.max.z / G); cz++) (grid.get(key(cx, cz)) ?? grid.set(key(cx, cz), []).get(key(cx, cz))!).push(k);
		});
		const skip = new Set(sel);
		const layers = new Set(sel.map((id) => st.layer[id]));
		const found: [number, number[]][] = [];
		for (const id of st.ids()) {
			if (skip.has(id) || !st.editable(id) || (otherLayers && layers.has(st.layer[id]))) continue;
			// Three.js frame: x east, z south.
			const [x, z] = [st.t[id * 12 + 9], -st.t[id * 12 + 11]];
			const ks = grid.get(key(Math.floor(x / G), Math.floor(z / G)))?.filter((k) => x >= flat[k].min.x && x <= flat[k].max.x && z >= flat[k].min.z && z <= flat[k].max.z);
			if (ks?.length) found.push([id, ks]);
		}
		await load(found.map(([id]) => st.model[id]));
		const changes: Change[] = [];
		// The "under" test: the tops of a selected object are made when an object is in its box (a model that does not load: the box).
		const faces = new Map<number, THREE.BufferGeometry | null>();
		const made = new Map<number, Tops | null>();
		if (test === "under") await Promise.all([...new Set(sel.map((id) => st.model[id]))].map(async (m) => faces.set(m, await this.facesOf(st.models[m]))));
		let work = 0;
		for (const [id, ks] of found) {
			const p = placed(id);
			const inBox = ks.filter((k) => hits(p, near[k], test));
			if (test !== "under") {
				if (inBox.length) changes.push({ id, before: st.snapshot(id), after: null });
				continue;
			}
			const q = basePoint(p);
			for (const k of inBox) {
				if (!made.has(k)) {
					const g = faces.get(st.model[sel[k]]);
					made.set(k, g ? tops(placed(sel[k]), g, dist) : null);
					// Let the view draw between large rocks.
					if (++work % 200 === 0) await new Promise((r) => setTimeout(r));
				}
				const t = made.get(k);
				if (!t || under(t, q, dist)) {
					changes.push({ id, before: st.snapshot(id), after: null });
					break;
				}
			}
		}
		this.commit(changes);
		return changes.length;
	}

	// The faces of a model (model space) from the model library, or null when it does not load.
	async facesOf(name: string): Promise<THREE.BufferGeometry | null> {
		const m = await this.lib?.model(name).catch(() => undefined);
		return m && !m.error && !m.empty ? m.geometry : null;
	}

	// Delete a fill and its objects. Other objects in the layer stay.
	deleteFill(k: number) {
		const f = this.store.fills[k];
		this.deleteWhere((id) => this.store.fill[id] !== k, () => (f.deleted = !f.deleted));
	}

	// Delete a layer and its objects. The last layer cannot be deleted.
	deleteLayer(l: number) {
		const st = this.store;
		if (st.shown().length < 2) return;
		this.deleteWhere((id) => st.layer[id] !== l, () => {
			const layer = st.layers[l];
			layer.deleted = !layer.deleted;
			if (st.layers[this.activeLayer]?.deleted) this.activeLayer = st.shown()[0];
		});
	}

	// The bounding box of a model (model space) from the model library. The view has only the models near the camera, so the view box
	// is the fallback (a 2 m box for a model that did not load).
	private async boxOf(name: string): Promise<THREE.Box3 | undefined> {
		const m = await this.lib?.model(name).catch(() => undefined);
		if (!m || m.error || m.empty) return undefined;
		if (!m.geometry.boundingBox) m.geometry.computeBoundingBox();
		const b = m.geometry.boundingBox;
		return b && !b.isEmpty() ? b : undefined;
	}

	// Put the boxes of the models (store model indices) that are not in `out` into it.
	async modelBoxes(models: Iterable<number>, out = new Map<number, THREE.Box3>()): Promise<Map<number, THREE.Box3>> {
		const st = this.store;
		await Promise.all([...new Set(models)].filter((m) => !out.has(m)).map(async (model) => out.set(model, (await this.boxOf(st.models[model])) ?? this.viewer.modelBox(model))));
		return out;
	}

	// The crown radius (largest horizontal distance of the box from the origin) and the height of each model, at scale 1.
	// A model that did not load gets radius 1 and height 2.
	async modelSizes(names: string[]): Promise<number[][]> {
		return Promise.all(names.map(async (n) => {
			const b = (await this.boxOf(n)) ?? new THREE.Box3(new THREE.Vector3(-1, -1, -1), new THREE.Vector3(1, 1, 1));
			return [Math.max(-b.min.x, b.max.x, -b.min.z, b.max.z, 0), Math.max(0, b.max.y - b.min.y)];
		}));
	}

	// The crown radius of each model at scale 1: half of the mean width of its box. A model that did not load gets 1.
	async crownRadii(names: string[]): Promise<number[]> {
		return Promise.all(names.map(async (n) => {
			const b = await this.boxOf(n);
			return b ? Math.max(0.1, (b.max.x - b.min.x + b.max.z - b.min.z) / 4) : 1;
		}));
	}

	// The tier of each model for the crown spacing of the fill (see fillTier).
	async fillTiers(names: string[], scales: number[] = []): Promise<number[]> {
		return (await this.modelSizes(names)).map(([, h], i) => fillTier(this.kindOfName(names[i]), h * (scales[i] ?? 1)));
	}

	// The ground rectangle of each object in the visible layers, for the fill (see fill::Settings avoid and groundRect).
	// only: the objects to give (default: all). from: the objects to look at (default: all).
	async footprints(only?: (id: number) => boolean, from?: number[]): Promise<number[][]> {
		const st = this.store;
		const ids = [...(from ?? st.ids())].filter((id) => st.inShownLayer(id) && (!only || only(id)));
		const boxes = await this.modelBoxes(ids.map((id) => st.model[id]));
		return ids.map((id) => groundRect({ box: boxes.get(st.model[id])!, m: matrixOf(st.t, id * 12) }));
	}

	// TB object text of the objects in the layers. An imported object that is not changed keeps its original line,
	// when the export uses the same z mode as the import.
	async exportText(layers: number[], relative: boolean): Promise<string> {
		const t0 = this.viewer.terrain;
		const [xll, yll] = [t0?.xll ?? 0, t0?.yll ?? 0];
		const mode = relative ? "relative" : "absolute";
		const lines: string[] = [];
		const want = new Set(layers);
		const offs = new Map<number, ArrayLike<number>>();
		for (const id of this.store.ids()) {
			const layer = this.store.layer[id];
			if (!want.has(layer)) continue;
			const m = this.store.model[id];
			if (!offs.has(m)) offs.set(m, await this.offset(m));
			const [cx, cy] = this.store.layers[layer].textCorner ?? [xll, yll];
			const v = toText(this.store.t, id * 12, offs.get(m)!, cx, cy, relative, (x, y) => this.ground(x, y));
			// The original line, but not when a change of the terrain without the object changed the height above the terrain.
			const raw = this.store.raw[id];
			if (raw !== undefined && this.store.layers[layer].textMode === mode && Math.abs(Number(raw.split(";")[7]) - toTb(v).z) < RAW_Z) {
				lines.push(raw);
				continue;
			}
			lines.push(formatLine(this.store.models[m], toTb(v)));
		}
		return joinLines(lines);
	}

	// Use a new model library. The objects in the layers of an object text import stay at their text position:
	// the import used the model offsets that were known at that time (zero without a library, or for a model that did not load).
	// Objects in other layers do not move, because a WRP gives the centered origin.
	// shortcut: an object placed in a WRP layer does not move when a new scan changes its model offset. Keep the origin type for each object when this is a problem.
	// The view keeps the old meshes until the new ones are ready (see Viewer.setLibrary). The undo list and the selection stay, unless
	// objects moved to new offsets (an undo step would then put them back with the old offset).
	async setLibrary(lib: ModelLibrary) {
		if (lib === this.lib) return;
		this.lib = lib;
		// A model info that was not readable can be readable with the new library (for example from the glTF export): read it again.
		this.forgetFailed();
		if (await this.migrateOffsets()) {
			this.undoStack = [];
			this.redoStack = [];
		}
		await this.viewer.setLibrary(lib);
		this.changed();
	}

	// Use a model library without new meshes: the next setStore makes them (a project load).
	useLibrary(lib: ModelLibrary) {
		this.lib = lib;
		this.forgetFailed();
	}

	// Move the objects of the text layers from the offsets in `used` to the offsets of the library (see setLibrary). Returns true
	// when an object moved. An old offset with the height 0 is the center of TB for a model that did not load (see setTbLayers). When the
	// model then has autocenter = 0 (offset 0), its objects go back to the position in the TB layer.
	async migrateOffsets(): Promise<boolean> {
		const old = new Map(this.used);
		const text = new Set(this.store.layers.flatMap((l, i) => (l.textMode ? [i] : [])));
		const next = new Map<number, number[]>();
		const moved: number[] = [];
		for (const id of this.store.ids()) {
			if (!text.has(this.store.layer[id])) continue;
			const m = this.store.model[id];
			if (!next.has(m)) next.set(m, await this.offset(m));
			// An unknown old offset (a project file without offsets): the objects stay where they are.
			const [a, b] = [old.get(m) ?? next.get(m)!, next.get(m)!];
			if (a.some((v, k) => v !== b[k])) {
				const [t, i] = [this.store.t, id * 12];
				moveOrigin(t, i, a, b);
				if (!a[1] && !b.some(Boolean)) {
					const r = tbAngles(t, i);
					const d = centerShift([a[0], a[2]], r.yaw, r.pitch, r.roll, r.scale);
					const [x, y] = [t[i + 9] - d[0], t[i + 11] - d[1]];
					t[i + 10] += this.ground(x, y) - this.ground(t[i + 9], t[i + 11]);
					t[i + 9] = x;
					t[i + 11] = y;
				}
				moved.push(id);
			}
		}
		if (moved.length) this.store.onChange?.(moved);
		return moved.length > 0;
	}

	// Model offset of the binarizer (original origin = centered origin + offset). A model that did not load keeps the offset that its
	// objects use, else zero.
	async offset(model: number): Promise<number[]> {
		const m = await this.lib?.model(this.store.models[model]);
		const off = m && !m.error ? m.offset : (this.used.get(model) ?? [0, 0, 0]);
		this.used.set(model, off);
		return off;
	}

	// The skew of the model to the terrain (see skew.ts). Null when the game does not skew it, and without a model library.
	async skewOf(model: number): Promise<Skew | null> {
		return (this.lib && (await this.lib.model(this.store.models[model])).skew) ?? null;
	}

	// Length of a model along its long horizontal axis, and true when that axis is the model x axis. 4 m without a model library.
	async modelSize(name: string): Promise<{ length: number; width: number; xLong: boolean }> {
		if (!this.lib) return { length: 4, width: 1, xLong: true };
		const g = (await this.lib.model(name)).geometry;
		if (!g.boundingBox) g.computeBoundingBox();
		const b = g.boundingBox!;
		const [sx, sz] = [b.max.x - b.min.x, b.max.z - b.min.z];
		return Number.isFinite(sx) && Number.isFinite(sz) ? { length: Math.max(sx, sz), width: Math.min(sx, sz), xLong: sx >= sz } : { length: 4, width: 1, xLong: true };
	}

	ground(x: number, y: number): number {
		return this.viewer.heightAt(x, y) ?? 0;
	}

	setLayerOnly(on: boolean) {
		this.layerOnly = on;
		this.changed();
	}

	private changed() {
		this.onState?.();
	}

	// The gizmo sits at the center of the selection. In local space, the gizmo has the rotation of the last selected object.
	private updateGizmo() {
		const ids = [...this.selection].filter((id) => this.store.editable(id));
		if (!ids.length || !this.on) {
			this.gizmo.detach();
			return;
		}
		const c = new THREE.Vector3();
		for (const id of ids) c.add(new THREE.Vector3(this.store.t[id * 12 + 9], this.store.t[id * 12 + 10], -this.store.t[id * 12 + 11]));
		this.pivot.position.copy(c.divideScalar(ids.length));
		this.pivot.rotation.set(0, 0, 0);
		if (this.space === "local") {
			const q = new THREE.Quaternion();
			matrixOf(this.store.t, ids[ids.length - 1] * 12).decompose(new THREE.Vector3(), q, new THREE.Vector3());
			this.pivot.quaternion.copy(q);
		}
		this.pivot.scale.set(1, 1, 1);
		this.pivot.updateMatrixWorld();
		this.gizmo.attach(this.pivot);
		this.gizmo.setMode(this.mode);
		this.gizmo.setSpace(this.space);
	}

	private beginDrag() {
		this.pivot.updateMatrixWorld();
		const items = [...this.selection].filter((id) => this.store.editable(id)).map((id) => ({ id, m: matrixOf(this.store.t, id * 12), before: this.store.snapshot(id)! }));
		this.dragStart = { pivot: this.pivot.matrixWorld.clone().invert(), items, copy: this.shiftDown };
		this.moving = new Set(items.map((it) => it.id));
		this.collectFixed([...new Set(items.map((it) => this.store.models[this.store.model[it.id]]))]);
	}

	// Shift drag: make copies at the same place. They become the selection and move; the originals stay. The end of the drag is one
	// undo step. The copies come only when the mouse moves dragPx, so a Shift click on the gizmo does not make copies.
	private makeCopies(d: NonNullable<typeof this.dragStart>) {
		d.copy = false;
		const copies: Change[] = [];
		for (const it of d.items) {
			copies.push({ id: NEW, before: null, after: { ...it.before!, raw: undefined, fill: undefined } });
		}
		this.store.apply(copies, true);
		this.selection.clear();
		for (const c of copies) this.selection.add(c.id);
		d.items = copies.map((c, k) => ({ id: c.id, m: matrixOf(c.after!.t, 0), before: null, src: d.items[k].id }));
		this.moving = new Set(d.items.map((it) => it.id));
	}

	// Stop the gizmo drag and put everything back: the objects go back, the copies are deleted. No undo step.
	cancelDrag() {
		const d = this.dragStart;
		if (!d) return;
		this.dragStart = null;
		this.moving.clear();
		this.showReadout(null);
		// The gizmo stops its drag (this calls endDrag, which does nothing now).
		this.gizmo.dragging = false;
		this.gizmo.axis = null;
		this.revert(d);
	}

	// Put the objects of a drag back where they were before it, and delete its copies (the originals become the selection again).
	private revert(d: NonNullable<typeof this.dragStart>) {
		const copies = d.items.filter((it) => it.src !== undefined);
		for (const it of d.items) this.store.restore(it.id, it.before);
		if (copies.length) {
			this.selection.clear();
			for (const it of copies) this.selection.add(it.src!);
		}
		this.store.onChange?.(d.items.map((it) => it.id));
		this.updateGizmo();
		this.changed();
	}

	// While the gizmo moves: apply the change of the pivot to each selected object.
	private drag() {
		const d = this.dragStart;
		if (!d) return;
		if (d.copy) {
			if (Math.hypot(this.pointer.x - this.press.x, this.pointer.y - this.press.y) < dragPx()) return;
			this.makeCopies(d);
		}
		// Arma objects have one scale for all axes. Each scale handle scales all axes by the value of the axis that changed most.
		if (this.mode === "scale") {
			const v = this.pivot.scale.toArray();
			this.pivot.scale.setScalar(v.reduce((a, b) => (Math.abs(b - 1) > Math.abs(a - 1) ? b : a), 1));
		}
		this.pivot.updateMatrixWorld();
		const delta = this.pivot.matrixWorld.clone().multiply(d.pivot);
		// Each object around its own center: the turn and the scale of the pivot, without its move.
		const each = this.pivotEach && this.mode !== "translate";
		const lin = delta.clone().setPosition(0, 0, 0);
		const p = new THREE.Vector3();
		const ids: number[] = [];
		for (const it of d.items) {
			p.setFromMatrixPosition(it.m);
			const m = each ? new THREE.Matrix4().makeTranslation(p.x, p.y, p.z).multiply(lin).multiply(new THREE.Matrix4().makeTranslation(-p.x, -p.y, -p.z)).multiply(it.m) : delta.clone().multiply(it.m);
			const t = fromThree(m);
			if (this.snapGround && this.mode === "translate") this.snapToGround(this.store.model[it.id], t);
			this.store.t.set(t, it.id * 12);
			ids.push(it.id);
		}
		if (this.mode === "translate") this.snapStored(ids);
		this.viewer.refresh(ids);
		const q = new THREE.Quaternion();
		const s = new THREE.Vector3();
		delta.decompose(p, q, s);
		const start = new THREE.Vector3().setFromMatrixPosition(d.pivot.clone().invert());
		this.showReadout(this.mode === "translate" ? `${this.pivot.position.distanceTo(start).toFixed(2)} m` : this.mode === "rotate" ? `${((2 * Math.acos(Math.min(1, Math.abs(q.w))) * 180) / Math.PI).toFixed(1)}°` : `×${s.x.toFixed(2)}`, this.pivot.position);
	}

	// Show a text next to a point of the view (Three.js space), or hide it (null).
	private showReadout(text: string | null, at?: THREE.Vector3) {
		const v = at?.clone().project(this.viewer.view);
		if (!text || !v || v.z > 1) return void (this.readout.style.display = "none");
		const r = this.canvas.getBoundingClientRect();
		Object.assign(this.readout.style, { display: "block", left: `${((v.x + 1) / 2) * r.width + 16}px`, top: `${((1 - v.y) / 2) * r.height - 28}px` });
		this.readout.textContent = text;
	}

	// Snap the stored transforms of these objects (see snapTs).
	private snapStored(ids: number[]) {
		const st = this.store;
		const items = ids.map((id) => ({ id, t: st.t.slice(id * 12, id * 12 + 12), model: st.models[st.model[id]] }));
		if (this.snapTs(items)) for (const it of items) st.t.set(it.t, it.id * 12);
	}

	private endDrag() {
		const d = this.dragStart;
		this.dragStart = null;
		this.moving.clear();
		this.showReadout(null);
		if (!d) return;
		const same = (a: ArrayLike<number>, b: ArrayLike<number>) => Array.from(a).every((v, k) => v === b[k]);
		// The source transform of each item: the object before the drag, or the original of a copy.
		const from = (it: (typeof d.items)[number]) => (it.before ?? this.store.snapshot(it.src!))?.t;
		const moved = d.items.filter((it) => {
			const t = from(it);
			return !t || !same(t, this.store.t.subarray(it.id * 12, it.id * 12 + 12));
		});
		// Nothing moved (a click on the gizmo, or a drag back to the start): no undo step, and no copies on top of the originals.
		if (!moved.length) return this.revert(d);
		const changes = d.items.map((it) => {
			const after = this.store.snapshot(it.id)!;
			after.raw = undefined;
			return { id: it.id, before: it.before, after };
		});
		this.commit(changes);
	}

	// Set the height to relative z 0 (see shift in transform.ts) on the terrain or a surface. Uses the cached model offset.
	private snapToGround(model: number, t: Float32Array) {
		const off = this.viewer.modelOffset(model);
		t[10] = this.stand(t[9], t[11]) + t[1] * off[0] + t[4] * off[1] + t[7] * off[2];
	}

	// The height where an object stands: the terrain, or the highest roadway surface of another object (Snap to surfaces).
	stand(x: number, y: number): number {
		const g = this.ground(x, y);
		const s = this.snapSurface ? this.viewer.surfaceAt(x, y, this.moving) : null;
		return s !== null && s > g ? s : g;
	}

	// Forget the model infos that did not read, so that the next loadInfos reads them again.
	forgetFailed() {
		for (const [k, v] of this.infos) if (v === null) this.infos.delete(k);
	}

	// Read the model infos (roadway, snap points) that are not known yet. Trees and bushes have none.
	async loadInfos(names: string[]) {
		const read = [...new Set(names)].filter((n) => !this.infos.has(n) && !/^[tb]_/i.test(n.split(/[\\/]/).pop()!));
		// A few files at a time: a map with thousands of mod models reads thousands of P3D files.
		await Promise.all(Array.from({ length: Math.min(16, read.length) }, async () => {
			for (let n = read.pop(); n !== undefined; n = read.pop()) this.infos.set(n, await buildingInfo(n).catch(() => null));
		}));
	}

	// The outlines on the ground of the buildings with their center less than `reach` meters from the lines (local meters). A building
	// is a model with the `map` property of a building (house, church, ...).
	async buildingsNear(lines: number[][][], reach: number): Promise<number[][][]> {
		const st = this.store;
		const grid = new Grid<number[][]>(32);
		for (const l of lines) for (let i = 0; i + 1 < l.length; i++) {
			const b = boxOf([l[i], l[i + 1]]);
			grid.add([b[0] - reach, b[1] - reach, b[2] + reach, b[3] + reach], [l[i], l[i + 1]]);
		}
		const ids = [...st.ids()].filter((id) => {
			const [x, y] = [st.t[id * 12 + 9], st.t[id * 12 + 11]];
			for (const [a, b] of grid.near([x, y, x, y])) if (segDist(x, y, a, b) < reach) return true;
			return false;
		});
		await this.loadInfos([...new Set(ids.map((id) => st.model[id]))].map((m) => st.models[m]));
		return ids.flatMap((id) => {
			const info = this.infos.get(st.models[st.model[id]]);
			if (!info || hideBit(info.map ?? null) !== 1) return [];
			const o = id * 12;
			return [outlineOf(info).map(([x, z]) => [st.t[o] * x + st.t[o + 6] * z + st.t[o + 9], st.t[o + 2] * x + st.t[o + 8] * z + st.t[o + 11]])];
		});
	}

	// The snap points of the placed pieces (visible, not moving) of the kits of these models.
	private collectFixed(models: string[]) {
		const st = this.store;
		const kits = new Set(models.filter((m) => this.infos.get(m)?.snaps.length).map(kit));
		this.fixed = [];
		if (!this.snapPoints || !kits.size) return;
		const of = st.models.map((m) => (kits.has(kit(m)) ? this.infos.get(m)?.snaps : undefined));
		for (const id of st.ids()) {
			const sn = of[st.model[id]];
			if (!sn?.length || this.moving.has(id) || !st.inShownLayer(id) || st.hidden.has(id)) continue;
			for (const p of sn) this.fixed.push({ p: snapWorld(st.t, id * 12, p), kit: kit(st.models[st.model[id]]) });
		}
	}

	// Move transforms (each with its model name) so that a snap point meets a fixed point. Returns true when it snapped.
	private snapTs(items: { t: Float32Array; model: string }[]): boolean {
		if (!this.snapPoints || !this.fixed.length) return false;
		const pts = items.flatMap(({ t, model }) => (this.infos.get(model)?.snaps ?? []).map((p) => ({ p: snapWorld(t, 0, p), kit: kit(model) })));
		const m = snapMove(pts, this.fixed, SNAP_DIST);
		if (!m) return false;
		for (const { t } of items) [t[9], t[11], t[10]] = [t[9] + m[0], t[11] + m[1], t[10] + m[2]];
		return true;
	}

	private ndc(e: { clientX: number; clientY: number }): THREE.Vector2 {
		const r = this.canvas.getBoundingClientRect();
		return new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
	}

	private pointerDown(e: PointerEvent) {
		// The gizmo handles its own drags.
		if (!this.enabled || e.button !== 0 || this.gizmo.axis !== null) return;
		const ndc = this.ndc(e);
		const how = e.shiftKey ? "add" : e.ctrlKey ? "toggle" : "set";
		// A press on a selected object (no Shift or Ctrl): a drag moves the selection, a click selects as usual.
		const hit = !this.placing && !this.measuring && how === "set" && this.selection.size ? this.viewer.objectAt(ndc, this.pickable) : null;
		const ground = hit !== null && this.selection.has(hit) ? this.viewer.pick(ndc) : null;
		if (ground) {
			const items = [...this.selection].filter((id) => this.store.editable(id)).map((id) => ({ id, before: this.store.snapshot(id)! }));
			this.carry = { x: e.clientX, y: e.clientY, ground, items, moved: false, click: { ndc, how }, alt: e.altKey };
			this.moving = new Set(items.map((it) => it.id));
			this.collectFixed([...new Set(items.map((it) => this.store.models[it.before.model]))]);
			return;
		}
		// Alt+drag away from the selection turns the camera (see Viewer.orbitCenter), not a box selection.
		if (e.altKey && !this.measuring) return;
		this.down = { x: e.clientX, y: e.clientY, ndc };
	}

	// Stop the drag of the selected objects on the terrain and put them back. No undo step.
	private cancelCarry() {
		const c = this.carry;
		if (!c) return;
		this.carry = null;
		this.moving.clear();
		this.showReadout(null);
		for (const it of c.items) this.store.restore(it.id, it.before);
		this.store.onChange?.(c.items.map((it) => it.id));
		this.updateGizmo();
	}

	private moveCarry(e: PointerEvent) {
		const c = this.carry!;
		if (!c.moved && Math.hypot(e.clientX - c.x, e.clientY - c.y) < dragPx()) return;
		const at = new THREE.Vector3(c.ground.x, c.ground.h, -c.ground.y);
		if (c.alt) {
			// Alt+drag: up and down. One pixel is the size of a pixel at the distance of the pressed point.
			c.moved = true;
			const cam = this.viewer.camera;
			const px = this.viewer.ortho ? 0.5 : (2 * Math.tan((cam.fov * Math.PI) / 360) * cam.position.distanceTo(at)) / Math.max(1, this.canvas.clientHeight);
			const dz = (c.y - e.clientY) * px;
			for (const it of c.items) {
				const t = it.before.t.slice();
				t[10] += dz;
				this.store.t.set(t, it.id * 12);
			}
			this.viewer.refresh(c.items.map((it) => it.id));
			this.updateGizmo();
			return this.showReadout(`${dz >= 0 ? "+" : ""}${dz.toFixed(2)} m`, at);
		}
		const g = this.viewer.pick(this.ndc(e));
		if (!g) return;
		c.moved = true;
		let [dx, dy] = [g.x - c.ground.x, g.y - c.ground.y];
		this.showReadout(`${Math.hypot(dx, dy).toFixed(2)} m`, new THREE.Vector3(g.x, g.h, -g.y));
		if (this.gridSnap > 0) [dx, dy] = [dx, dy].map((v) => Math.round(v / this.gridSnap) * this.gridSnap);
		for (const it of c.items) {
			const t = it.before.t.slice();
			t[9] += dx;
			t[11] += dy;
			// The object keeps its height above the terrain, or goes to the ground (Snap to ground).
			if (this.snapGround) this.snapToGround(it.before.model, t);
			else t[10] += this.ground(t[9], t[11]) - this.ground(it.before.t[9], it.before.t[11]);
			this.store.t.set(t, it.id * 12);
		}
		this.snapStored(c.items.map((it) => it.id));
		this.viewer.refresh(c.items.map((it) => it.id));
		this.updateGizmo();
	}

	private pointerMove(e: PointerEvent) {
		if (this.carry) return this.moveCarry(e);
		if (this.placing && this.enabled) {
			this.ghostAt = this.viewer.pick(this.ndc(e)) ?? undefined;
			this.moveGhost();
		}
		const d = this.down;
		if (!d || Math.hypot(e.clientX - d.x, e.clientY - d.y) < dragPx()) return;
		const r = this.canvas.getBoundingClientRect();
		Object.assign(this.rect.style, {
			display: "block",
			left: `${Math.min(d.x, e.clientX) - r.left}px`,
			top: `${Math.min(d.y, e.clientY) - r.top}px`,
			width: `${Math.abs(e.clientX - d.x)}px`,
			height: `${Math.abs(e.clientY - d.y)}px`,
		});
	}

	private pointerUp(e: PointerEvent) {
		const c = this.carry;
		this.carry = null;
		this.moving.clear();
		this.showReadout(null);
		if (c?.moved) {
			this.commit(c.items.map((it) => ({ id: it.id, before: it.before, after: { ...this.store.snapshot(it.id)!, raw: undefined } })));
			return;
		}
		if (c) {
			const id = this.viewer.objectAt(c.click.ndc, this.pickable);
			this.select(id === null ? [] : [id], c.click.how);
			return;
		}
		const d = this.down;
		this.down = null;
		this.rect.style.display = "none";
		if (!d || e.button !== 0) return;
		const how = e.shiftKey ? "add" : e.ctrlKey ? "toggle" : "set";
		if (Math.hypot(e.clientX - d.x, e.clientY - d.y) >= dragPx()) {
			this.select(this.viewer.objectsIn(d.ndc, this.ndc(e)).filter(this.pickable), how);
			return;
		}
		if (this.measuring) {
			const g = this.viewer.pick(d.ndc);
			if (!g) return;
			if (this.measurePts.length >= 2) this.measurePts = [];
			this.measurePts.push(g);
			return this.drawMeasure();
		}
		if (this.placing) {
			const g = this.viewer.pick(d.ndc);
			if (g) this.place(g, e.shiftKey);
			return;
		}
		const id = this.viewer.objectAt(d.ndc, this.pickable);
		this.select(id === null ? [] : [id], how);
	}

	private key(e: KeyboardEvent) {
		const cursor = () => (this.viewer.lastCursor ? { x: this.viewer.lastCursor.x, y: this.viewer.lastCursor.y } : undefined);
		// The actions by their id in keys.ts. The user can change their keys (Settings tab).
		const run: Record<string, () => void> = {
			"obj.copy": () => this.copy(),
			"obj.paste": () => this.paste(cursor()),
			"obj.pasteSame": () => this.paste(undefined),
			"obj.duplicate": () => this.duplicate(),
			"obj.move": () => this.setMode("translate"),
			"obj.rotate": () => this.setMode("rotate"),
			"obj.scale": () => this.setMode("scale"),
			"obj.axes": () => this.setSpace(this.space === "world" ? "local" : "world"),
			"tool.delete": () => this.deleteSelection(),
			"tool.cancel": () => (this.dragStart ? this.cancelDrag() : this.carry ? this.cancelCarry() : this.measuring ? this.setMeasure(false) : this.placing ? this.startPlace(null) : this.select([])),
			"tool.turn": () => this.placing && this.turnGhost(turnStep(this.rotateSnap)),
			"obj.hide": () => this.hideSelection(),
			"obj.showAll": () => this.unhideAll(),
		};
		const id = actionFor(e, ["common", "objects"]);
		const f = id && run[id];
		if (!f) return;
		// Another tool uses the keys: Delete in the Config tab deletes a name, not the selected objects.
		if (!this.on) return;
		e.preventDefault();
		// During a drag, only the cancel key works: the other keys change or delete the objects that move.
		if (this.dragging && id !== "tool.cancel") return;
		f();
	}
}
