// The paint tools of the mask and the satellite image. The image data stays in the Rust core. The paint target selects the image that
// the tools change. The 3D view and the map from above (paint3d.ts) give the image points of the mouse.
// Ctrl+click picks the mask layer or the color of the satellite image. Mask: Shift+paint erases. Satellite: Alt+click sets the clone source.
import { maskByRules, maskEndStroke, maskFill, maskPaint, maskPolygon, maskRefused, maskRegion, maskUndo, satEndStroke, satPaint, satPick, satUndo, type MaskInfo, type Rect, type SatTool } from "./data";
import { setting } from "./settings";
import { tileName } from "./tilegrid";
import type { Say } from "./messages";

export type MaskTool = "brush" | "erase" | "fill" | "polygon" | "lasso";
type Target = "mask" | "sat";

// The brush radius (meters) one step larger or smaller.
export function stepRadius(r: number, larger: boolean, min: number): number {
	const k = setting("brushStep");
	const v = r * (larger ? k : 1 / k);
	return Math.max(min, Math.min(2000, Number(v.toPrecision(3))));
}

interface Stroke {
	target: Target;
	send: (pts: number[][]) => Promise<Rect | null>;
	end: () => Promise<void>;
	// The last point that was sent, and the points that wait.
	last?: number[];
	pending: number[][];
	busy: boolean;
	// A request changed pixels. Then the stroke is one undo step.
	changed?: boolean;
	// The mouse button is up. The stroke ends after the last points.
	done: boolean;
	// The stroke is closed in the core, and its undo step is made.
	close: () => void;
	// The limits of the stroke are necessary (a mask layer, not an erase).
	limited?: boolean;
}

export class MaskView {
	info?: MaskInfo;
	// Size of the open satellite image.
	sat?: { width: number; height: number };
	// The image that the tools change.
	target: "mask" | "sat" = "mask";
	tool: MaskTool = "brush";
	satTool: SatTool = "color";
	color = 0;
	// Polygon and lasso: restore the imported mask inside the shape (erase) instead of the paint color.
	polyErase = false;
	// Color of the satellite color brush (RGB).
	rgb = [120, 110, 80];
	// Clone source point, and the offset (source minus destination) after the first stroke.
	cloneSrc?: number[];
	cloneOff?: number[];
	// Brush radius in meters: the mask and the satellite image can have different sizes in pixels.
	radius = 8;
	hardness = 1;
	opacity = 1;
	// Opacity of the mask over the satellite image.
	overlay = 0.6;
	// The width of the map in meters (0: no map).
	mapWidth: () => number = () => 0;
	onError?: Say;
	// Called after a key or a click changes a setting, so that the UI can show it.
	onKey?: () => void;
	// Goes up with each change of the mask or the satellite image (for the project file). onChange is called after it.
	version = 0;
	onChange?: () => void;
	// Called after each change of an image (paint, fill, undo) with the changed area in pixels. The 3D view updates its drape with it.
	onPainted?: (target: "mask" | "sat", r: Rect) => void;
	// Called after each change that is one undo step in the core (stroke, fill, polygon, color change, shape action).
	// The editor puts it on its undo list, so that one Ctrl+Z works for all changes (see undoIn).
	// `join`: the step belongs to the step before it (the satellite paint after a mask change, see `follow`).
	onStep?: (target: "mask" | "sat", join?: boolean) => void;
	// Goes up when another image comes (open, resize): the undo steps of the image before it do not change the new image. onNewImage is
	// called after it.
	image = { mask: 0, sat: 0 };
	onNewImage?: (target: Target) => void;
	// Send the limits of the next paint step of a mask layer to the core: the paint rules, and the tiles with 6 layers (set by the App).
	limits?: () => Promise<void>;
	// After each mask change: paint the satellite image under it (sat_from_mask). Its undo step joins the mask step.
	follow?: () => Promise<Rect | null>;
	// Paint the satellite image from the mask (the App sets it with the ground textures and their size): inside the polygons (pixels of
	// the satellite image), or the whole image (null).
	fromMask?: (rings: number[][][] | null) => Promise<Rect | null>;
	// Paint jobs run one after the other.
	private queue: Promise<unknown> = Promise.resolve();
	// The end of the last brush stroke. The next stroke or paint action starts in the core after it, so that each one is its own undo
	// step there, as in the undo list of the editor.
	private strokes: Promise<void> = Promise.resolve();
	// Strokes and paint actions without an undo step yet. Undo waits for them (see Editor.hold).
	private open = 0;
	// The open brush stroke. The mouse points wait in `pending` while a paint request runs. Then they go in one request,
	// so that the requests do not wait in a long queue.
	private stroke?: Stroke;

	setMask(info: MaskInfo) {
		this.info = info;
		this.color = 0;
		// The mask is the default paint target.
		this.target = "mask";
		this.newImage("mask");
	}

	// The open mask has a new size. The layers and the selected layer stay.
	setMaskSize(info: MaskInfo) {
		this.info = info;
		this.newImage("mask");
	}

	private newImage(target: Target) {
		this.image[target]++;
		this.onNewImage?.(target);
	}

	setSatellite(size: { width: number; height: number }) {
		this.sat = size;
		this.cloneSrc = this.cloneOff = undefined;
		if (!this.info) this.target = "sat";
		this.newImage("sat");
	}

	// The size of the image that the tools change. The mask and the satellite image can have different sizes.
	size(): { width: number; height: number } | undefined {
		return this.target === "sat" ? this.sat : this.info;
	}

	// Meters for each pixel of the image that the tools change (0: no map or no image).
	metersPerPx(): number {
		const z = this.size();
		return z ? this.mapWidth() / z.width : 0;
	}

	// An area of the mask (pixels) as an area of the satellite image.
	toSat(r: Rect): Rect {
		const [m, s] = [this.info, this.sat];
		if (!m || !s) return r;
		const [kx, ky] = [s.width / m.width, s.height / m.height];
		return [Math.floor(r[0] * kx), Math.floor(r[1] * ky), Math.min(s.width, Math.ceil(r[2] * kx)), Math.min(s.height, Math.ceil(r[3] * ky))];
	}

	// The mask changed outside the view (a shape action).
	maskChanged(r: Rect) {
		this.maskStep();
		this.onPainted?.("mask", r);
		this.version++;
		this.onChange?.();
	}

	// A change of the satellite image by a job outside the view (for example the imprint of objects): one undo step.
	satStep(f: () => Promise<Rect | null>): Promise<unknown> {
		return this.action(f, "sat");
	}

	// The view of the satellite image changed without an undo step (the preview of the shade layer).
	satRefresh(r: Rect) {
		this.onPainted?.("sat", r);
	}

	// Paint a band of one color on the satellite image along the points (pixels). `join`: the undo step joins the mask step before it
	// (a shape action paints the mask first).
	satBand(points: number[][], radius: number, hardness: number, rgb: number[], join: boolean): Promise<unknown> {
		return this.action(
			async () => {
				const r = await satPaint(points, radius, hardness, 1, "color", rgb, [0, 0]);
				await satEndStroke();
				return r;
			},
			"sat",
			join,
		);
	}

	// Paint the satellite image from the mask, as one undo step (see fromMask).
	satFromMask(rings: number[][][] | null): Promise<unknown> {
		const f = this.fromMask;
		if (!f) return Promise.reject("open a satellite image first");
		return this.action(() => f(rings), "sat");
	}

	// Resolves when all paint jobs that are queued now are done.
	idle(): Promise<unknown> {
		return this.strokes.then(() => this.queue);
	}

	// A mask change is one undo step; then the satellite image follows it (an option).
	private maskStep() {
		this.onStep?.("mask");
		if (!this.follow || !this.sat) return;
		// The step is open until the satellite image has its part, so that an undo cannot come between the two.
		this.open++;
		this.job(this.follow, "sat", true, true).finally(() => this.open--);
	}

	// Undo or redo one step of the core undo list of an image. Only the editor undo list calls this (see onStep).
	undoIn(target: "mask" | "sat", redo: boolean) {
		if (target === "sat") this.job(() => satUndo(redo), "sat");
		else this.job(() => maskUndo(redo), "mask");
	}

	// Run a paint job after the jobs before it. Show its changed area. `step`: a change of pixels is one undo step.
	private job(f: () => Promise<Rect | null | void>, target: Target, step = false, join = false): Promise<Rect | null | void> {
		return (this.queue = this.queue.then(f).then(
			(r) => {
				if (!r) return;
				if (step) {
					if (target === "mask") this.maskStep();
					else this.onStep?.(target, join);
				}
				this.onPainted?.(target, r);
				this.version++;
				this.onChange?.();
				return r;
			},
			(e) => this.onError?.(String(e), "error"),
		));
	}

	// True while a stroke or a paint action has no undo step yet.
	painting(): boolean {
		return this.open > 0;
	}

	// Start a stroke after the end of the stroke before it.
	private start(s: Stroke) {
		const before = this.strokes;
		this.open++;
		s.busy = true;
		this.strokes = new Promise((r) => (s.close = () => (this.open--, r())));
		before.then(async () => {
			if (s.limited) {
				try {
					await this.limits?.();
				} catch (e) {
					// Without its limits, the stroke does not paint.
					this.onError?.(String(e), "error");
					s.send = async () => null;
				}
			}
			s.busy = false;
			this.flush(s);
		});
	}

	// A paint action (one undo step) after the end of the brush strokes.
	private action(f: () => Promise<Rect | null | void>, target: Target, join = false): Promise<unknown> {
		this.open++;
		return this.strokes.then(() => this.job(f, target, true, join)).finally(() => this.open--);
	}

	// A paint step with the limits of now, then the message about the tiles that did not take the layer.
	private async limit(f: () => Promise<Rect | null>): Promise<Rect | null> {
		await this.limits?.();
		const r = await f();
		await this.refused();
		return r;
	}

	// Tell the user which tiles did not take the paint.
	private async refused() {
		if (!this.limits) return;
		const t = await maskRefused();
		if (t.length) this.onError?.(`${t.length === 1 ? "A game tile has" : `${t.length} game tiles have`} 6 layers, so the paint did not go into ${t.length === 1 ? "it" : "them"}: ${t.slice(0, 5).map(([tx, ty]) => tileName({ tx, ty })).join(", ")}${t.length > 5 ? ", ..." : ""}. Use a layer that the tile has, or replace a layer in the tile check (Export tab).`, "warning");
	}

	// Paint a layer where the paint rules agree, on all the mask (one undo step). `limits`: sends the limits.
	paintByRules(color: number, limits: () => Promise<void>): Promise<unknown> {
		return this.action(async () => {
			await limits();
			const r = await maskByRules(color);
			await this.refused();
			return r;
		}, "mask");
	}

	// Send the waiting points of a stroke, or end the stroke when the mouse button is up and all points are sent.
	private flush(s: Stroke) {
		if (s.busy) return;
		if (!s.pending.length) {
			if (s.done) {
				s.done = false;
				this.job(async () => {
					await s.end();
					if (s.limited) await this.refused();
				}, s.target).then(() => {
					if (s.changed) {
						if (s.target === "sat") this.onStep?.("sat");
						else this.maskStep();
					}
					s.close();
				});
			}
			return;
		}
		const pts = s.last ? [s.last, ...s.pending] : s.pending;
		s.last = s.pending[s.pending.length - 1];
		s.pending = [];
		s.busy = true;
		this.job(() => s.send(pts), s.target).then((r) => {
			s.changed ||= !!r;
			s.busy = false;
			this.flush(s);
		});
	}

	private isBrush(): boolean {
		return this.target === "sat" || this.tool === "brush" || this.tool === "erase";
	}

	// A new stroke with the settings of now.
	private newStroke(p: number[], erase: boolean): Stroke {
		const b = [this.radius / this.metersPerPx(), this.hardness, this.opacity] as const;
		const base = { pending: [p], busy: false, done: false, close: () => {} };
		if (this.target === "mask") {
			const [color, seed] = [erase || this.tool === "erase" ? -1 : this.color, (Math.random() * 2 ** 32) >>> 0];
			return { ...base, target: "mask", limited: color >= 0, send: (pts) => maskPaint(pts, ...b, color, seed), end: maskEndStroke };
		}
		const [tool, rgb, off] = [this.satTool, [...this.rgb], this.cloneOff ?? [0, 0]];
		return { ...base, target: "sat", send: (pts) => satPaint(pts, ...b, tool, rgb, off), end: satEndStroke };
	}

	// The tools that the 3D view paints with the brush ring: the brushes and the flood fill (the polygon and the lasso: see areaTool).
	in3d(): boolean {
		return this.isBrush() || (this.target === "mask" && this.tool === "fill");
	}

	// Pick the mask layer or the satellite color at an image point (pixels). Then the brush paints with it.
	pick(p: number[]) {
		const [x, y] = [Math.floor(p[0]), Math.floor(p[1])];
		const z = this.size();
		if (!z || x < 0 || y < 0 || x >= z.width || y >= z.height) return;
		const target = this.target;
		(target === "sat" ? satPick(x, y) : maskRegion(0, x, y, 1, 1)).then((c) => {
			if (target === "sat") [this.rgb, this.satTool] = [[...c], "color"];
			else if (c[0] < (this.info?.colors.length ?? 0)) [this.color, this.tool] = [c[0], this.tool === "erase" ? "brush" : this.tool];
			this.onKey?.();
		}, (err) => this.onError?.(String(err), "error"));
	}

	// Start the tool at an image point (pixels).
	begin(p: number[], e: { ctrlKey: boolean; altKey: boolean; shiftKey?: boolean }) {
		const z = this.size();
		if (!z || !this.metersPerPx()) return;
		const inside = p[0] >= 0 && p[1] >= 0 && p[0] < z.width && p[1] < z.height;
		if (e.ctrlKey) return this.pick(p);
		if (this.target === "sat") {
			if (this.satTool === "clone") {
				if (e.altKey) {
					this.cloneSrc = p;
					this.cloneOff = undefined;
					this.onError?.("");
					return;
				}
				if (!this.cloneSrc) {
					this.onError?.("Alt+click to set the clone source first.", "warning");
					return;
				}
				// The offset stays for the next strokes (aligned clone), until a new Alt+click.
				this.cloneOff ??= [this.cloneSrc[0] - p[0], this.cloneSrc[1] - p[1]];
			}
		}
		if (this.isBrush()) {
			this.endStroke();
			this.stroke = this.newStroke(p, !!e.shiftKey);
			this.start(this.stroke);
		} else if (this.tool === "fill") {
			const color = this.color;
			if (inside) this.action(() => this.limit(() => maskFill(Math.floor(p[0]), Math.floor(p[1]), color)), "mask");
		}
	}

	// The next point of the open brush stroke (image pixels).
	strokeTo(p: number[]) {
		if (!this.stroke) return;
		this.stroke.pending.push(p);
		this.flush(this.stroke);
	}

	// End the open brush stroke after its last points.
	endStroke() {
		if (!this.stroke) return;
		this.stroke.done = true;
		this.flush(this.stroke);
		this.stroke = undefined;
	}

	// Paint the selected layer inside a polygon (image pixels), or restore the imported mask there (polyErase).
	paintPolygon(pts: number[][]) {
		const color = this.polyErase ? -1 : this.color;
		const f = () => maskPolygon(pts, color);
		if (this.info && pts.length >= 3) this.action(() => (color < 0 ? f() : this.limit(f)), "mask");
	}

	// The polygon or the lasso tool of the mask, else null.
	areaTool(): "polygon" | "lasso" | null {
		return this.target === "mask" && (this.tool === "polygon" || this.tool === "lasso") ? this.tool : null;
	}

	// One step of the brush size (keys, Ctrl+wheel).
	resize(larger: boolean) {
		this.radius = stepRadius(this.radius, larger, 0.1);
		this.onKey?.();
	}
}
