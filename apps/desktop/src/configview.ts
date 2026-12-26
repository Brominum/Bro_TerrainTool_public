// Config tab in the 3D view: the location names (a point, the name, and the ellipse of radiusA and radiusB) and the airports (the
// touchdown point, the runway area with the arrow in the landing direction, the glide path, and the taxi paths with the taxiway width).
// See mapconfig.ts and airport.ts. Mouse: drag a point to move it. The end point of a runway turns the runway and sets its length. The selected name has a gizmo:
// the end points of its A and B axes set radiusA and radiusB, and the point past the A axis turns the area (angle). Delete removes the selected name or
// taxi point. Tools: "Name" adds a name at each click. "Runway": click the touchdown point, then a point down the runway (the landing
// direction). "Taxi in" and "Taxi off": each click adds a point at the end of the path of the selected airport. Escape stops the tool.
// Each change is one edit of the config text (one undo step, see ConfigTab.tsx).
import * as THREE from "three";
import { bandSides, defaultDims, landing, runwayLine, runwayRing, type AirportDims } from "./airport";
import { addLocs, editAirport, editLoc, removeLocs, uniqueClass, type Airport, type Loc, type MapConfig } from "./mapconfig";
import type { Viewer } from "./viewer";
import { is } from "./keys";
import type { Say } from "./messages";

export type ConfigTool = "select" | "name" | "runway" | "taxiIn" | "taxiOff";
export type ConfigSel = { kind: "name"; cls: string } | { kind: "airport"; key: string; part: "pos" | "dir" | "in" | "off"; i: number } | null;

// Pick distance in CSS pixels.
const PICK_PX = 12;
// The length of the glide path line (meters).
const GLIDE = 3000;
// Colors of the name types (others: white).
const TYPE_COLORS: [RegExp, number][] = [
	[/^NameCity/i, 0xffd040],
	[/^NameVillage/i, 0xffa040],
	[/^NameMarine/i, 0x40a0ff],
	[/^NameLocal/i, 0xc0b080],
	[/^(Hill|Mount|ViewPoint|RockArea)/i, 0xa0ff80],
	[/^Vegetation/i, 0x40d060],
	[/^Airport/i, 0xff60ff],
];
const typeColor = (t: string) => TYPE_COLORS.find(([r]) => r.test(t))?.[1] ?? 0xffffff;
const IN_COLOR = 0x40e070;
const OFF_COLOR = 0xff9030;
const RUNWAY_COLOR = 0xff40ff;
// The gizmo of the selected name: the A axis, the B axis, and the turn point.
const A_COLOR = 0xff6060;
const B_COLOR = 0x60c0ff;
const ROT_COLOR = 0xffff60;

// A gizmo part of the selected name.
type NamePart = "a" | "b" | "rot";
type Handle = { sel: NonNullable<ConfigSel>; p: number[]; part?: NamePart };

// The unit vectors of the A and B axes of a name (map x and y). The angle turns clockwise from the x axis.
function axes(n: Loc): [number[], number[]] {
	const r = (n.angle * Math.PI) / 180;
	return [
		[Math.cos(r), -Math.sin(r)],
		[Math.sin(r), Math.cos(r)],
	];
}

// The gizmo points of a name: the ends of the A and B axes, and the turn point past the A axis.
function gizmo(n: Loc): Record<NamePart, number[]> {
	const [ua, ub] = axes(n);
	const at = (u: number[], d: number) => [n.pos[0] + u[0] * d, n.pos[1] + u[1] * d];
	return { a: at(ua, n.radiusA), b: at(ub, n.radiusB), rot: at(ua, n.radiusA + Math.max(20, n.radiusA * 0.25)) };
}

export interface ConfigEdit {
	label: string;
	f: (text: string) => string;
	// The selection after the edit.
	sel?: ConfigSel;
}

export class ConfigView {
	enabled = false;
	tool: ConfigTool = "select";
	sel: ConfigSel = null;
	cfg?: MapConfig;
	// The type and the radius of new names.
	newType = "NameVillage";
	newRadius = 200;
	show = { names: true, radii: true, airports: true };
	// The glide slope of a new runway.
	slope = 0.08;
	// Returns true when the text changed.
	onEdit?: (e: ConfigEdit) => boolean;
	// The runway and taxiway sizes of each airport (by key; the project file keeps them). See airport.ts.
	dims: Record<string, AirportDims> = {};
	// A change of the sizes. `join`: one undo step with the config edit before it.
	onDims?: (key: string, d: AirportDims, label: string, join: boolean) => void;
	onChange?: () => void;
	onError?: Say;
	private group = new THREE.Group();
	private labels: HTMLDivElement;
	private labelEls: { el: HTMLDivElement; p: number[]; lift: number }[] = [];
	private lastView = new THREE.Matrix4();
	private lastProj = new THREE.Matrix4();
	// The names and the airports while a point moves (the text changes at the end of the drag).
	private live?: { names: Loc[]; airports: Airport[]; dims: Record<string, AirportDims> };
	private drag?: { sel: NonNullable<ConfigSel>; part?: NamePart; moved: boolean; x: number; y: number };
	// The first click of the runway tool.
	runwayStart?: number[];

	constructor(private viewer: Viewer, private canvas: HTMLCanvasElement) {
		viewer.scene.add(this.group);
		this.group.userData.noReflect = true;
		this.labels = document.createElement("div");
		this.labels.className = "config-labels";
		canvas.parentElement!.appendChild(this.labels);
		const prev = viewer.onFrame;
		viewer.onFrame = () => {
			prev?.();
			this.placeLabels();
		};
		canvas.addEventListener("pointerdown", (e) => this.down(e));
		canvas.addEventListener("pointermove", (e) => this.move(e));
		window.addEventListener("pointerup", () => this.up());
		canvas.addEventListener("keydown", (e) => this.key(e));
	}

	setEnabled(on: boolean) {
		this.enabled = on;
		if (!on) {
			this.tool = "select";
			this.runwayStart = undefined;
			this.drag = this.live = undefined;
		}
		this.draw();
	}

	setConfig(cfg: MapConfig | undefined) {
		this.cfg = cfg;
		this.live = undefined;
		// The selection goes when its name or airport is not there now.
		const s = this.sel;
		if (s?.kind === "name" && !cfg?.names.some((n) => n.cls === s.cls)) this.sel = null;
		if (s?.kind === "airport" && !cfg?.airports.some((a) => a.key === s.key)) this.sel = null;
		this.draw();
	}

	setTool(t: ConfigTool) {
		this.tool = this.tool === t ? "select" : t;
		this.runwayStart = undefined;
		if ((this.tool === "taxiIn" || this.tool === "taxiOff") && this.selAirport() === undefined) {
			this.onError?.("Select an airport first (in the list, or click its touchdown point).", "warning");
			this.tool = "select";
		}
		this.draw();
		this.onChange?.();
	}

	private get names(): Loc[] {
		return this.live?.names ?? this.cfg?.names ?? [];
	}

	private get airports(): Airport[] {
		return this.live?.airports ?? this.cfg?.airports ?? [];
	}

	// The sizes of an airport: the saved sizes, else the defaults.
	dimsOf(a: Airport): AirportDims {
		return (this.live?.dims ?? this.dims)[a.key] ?? defaultDims(a);
	}

	selAirport(): Airport | undefined {
		const s = this.sel;
		return s?.kind === "airport" ? this.airports.find((a) => a.key === s.key) : undefined;
	}

	select(s: ConfigSel, focus = false) {
		this.sel = s;
		this.draw();
		this.onChange?.();
		if (!focus || !s) return;
		const p = s.kind === "name" ? this.names.find((n) => n.cls === s.cls)?.pos : this.airports.find((a) => a.key === s.key)?.pos;
		if (p) this.viewer.focus(p[0], p[1], this.viewer.heightAt(p[0], p[1]) ?? 0, s.kind === "name" ? Math.max(150, this.names.find((n) => n.cls === s.cls)!.radiusA) : 600);
	}

	goTo(p: number[]) {
		this.viewer.focus(p[0], p[1], this.viewer.heightAt(p[0], p[1]) ?? 0, 200);
	}

	private ground(p: number[], lift = 1.5): number[] {
		return [p[0], (this.viewer.heightAt(p[0], p[1]) ?? 0) + lift, -p[1]];
	}

	// The handle points that can be clicked, with their screen positions.
	private handles(): Handle[] {
		const out: Handle[] = [];
		if (this.show.airports) {
			for (const a of this.airports) {
				if (!a.pos) continue;
				const sel = this.sel?.kind === "airport" && this.sel.key === a.key;
				// The taxi points of the selected airport first: they are often near the touchdown point.
				if (sel) {
					a.taxiIn.forEach((p, i) => out.push({ sel: { kind: "airport", key: a.key, part: "in", i }, p }));
					a.taxiOff.forEach((p, i) => out.push({ sel: { kind: "airport", key: a.key, part: "off", i }, p }));
				}
				out.push({ sel: { kind: "airport", key: a.key, part: "pos", i: 0 }, p: a.pos });
				const end = runwayLine(a, this.dimsOf(a))?.[1];
				if (end) out.push({ sel: { kind: "airport", key: a.key, part: "dir", i: 0 }, p: end });
			}
		}
		if (this.show.names) {
			for (const n of this.names) out.push({ sel: { kind: "name", cls: n.cls }, p: n.pos });
			// The gizmo after the points: a point wins a tie (a name with radius 0).
			const n = this.selName();
			if (n) for (const [part, p] of Object.entries(gizmo(n)) as [NamePart, number[]][]) out.push({ sel: { kind: "name", cls: n.cls }, p, part });
		}
		return out;
	}

	private screen(p: number[], lift = 1.5): THREE.Vector2 | null {
		const v = new THREE.Vector3(...this.ground(p, lift)).project(this.viewer.view);
		if (v.z > 1 || v.z < -1) return null;
		const r = this.canvas.getBoundingClientRect();
		return new THREE.Vector2(((v.x + 1) / 2) * r.width, ((1 - v.y) / 2) * r.height);
	}

	private selName(): Loc | undefined {
		const s = this.sel;
		return s?.kind === "name" ? this.names.find((n) => n.cls === s.cls) : undefined;
	}

	private hit(e: PointerEvent): Handle | null {
		const r = this.canvas.getBoundingClientRect();
		const m = new THREE.Vector2(e.clientX - r.left, e.clientY - r.top);
		let best: { h: Handle; d: number } | null = null;
		for (const h of this.handles()) {
			const q = this.screen(h.p);
			const d = q ? q.distanceTo(m) : Infinity;
			if (d < PICK_PX && (!best || d < best.d - 0.5)) best = { h, d };
		}
		return best?.h ?? null;
	}

	// A click on the ground without a tool. True: the click is used (the Ground page selects the layer of the point).
	onGround?: (p: number[]) => boolean;

	private down(e: PointerEvent) {
		if (!this.enabled || e.button !== 0 || e.altKey) return;
		const g = this.viewer.groundAt(e);
		if (g && this.tool === "select" && this.onGround?.(g)) return;
		if (!this.cfg) return;
		const h = this.tool === "select" || e.shiftKey ? this.hit(e) : null;
		if (h) {
			this.sel = h.sel;
			this.live = structuredClone({ names: this.cfg.names, airports: this.cfg.airports, dims: Object.fromEntries(this.cfg.airports.map((a) => [a.key, this.dimsOf(a)])) });
			this.drag = { sel: h.sel, part: h.part, moved: false, x: e.clientX, y: e.clientY };
			this.draw();
			this.onChange?.();
			return;
		}
		if (!g) return;
		const p = g.map((v) => Math.round(v * 100) / 100);
		if (this.tool === "name") {
			const cls = uniqueClass(this.newType.replace(/^Name/, "") || "name", this.cfg.names.map((n) => n.cls));
			const loc: Loc = { cls, name: "", type: this.newType, pos: p, radiusA: this.newRadius, radiusB: this.newRadius, angle: 0 };
			this.onEdit?.({ label: "Add name", f: (t) => addLocs(t, [loc]), sel: { kind: "name", cls } });
			return;
		}
		if (this.tool === "runway") {
			if (!this.runwayStart) {
				this.runwayStart = p;
				this.draw();
				this.onChange?.();
				return;
			}
			const s = this.runwayStart;
			const [dx, dy] = [p[0] - s[0], p[1] - s[1]];
			const len = Math.hypot(dx, dy);
			this.runwayStart = undefined;
			if (len < 5) return this.onError?.("Click a point down the runway, more than 5 m from the touchdown point.", "warning");
			const a = this.selAirport();
			const slope = a?.dir?.[1] ?? this.slope;
			const dir = [-dx / len, slope, -dy / len];
			this.onRunway?.(s, dir);
			this.tool = "select";
			this.onChange?.();
			return;
		}
		if (this.tool === "taxiIn" || this.tool === "taxiOff") {
			const a = this.selAirport();
			if (!a) return;
			const part = this.tool === "taxiIn" ? "taxiIn" : "taxiOff";
			const list = [...a[part], p];
			this.onEdit?.({ label: `Add ${part === "taxiIn" ? "taxi in" : "taxi off"} point`, f: (t) => editAirport(t, a.key, { [part]: list }), sel: { kind: "airport", key: a.key, part: part === "taxiIn" ? "in" : "off", i: list.length - 1 } });
			return;
		}
		this.select(null);
	}

	// The runway tool gives the touchdown point and the ILS vector. The tab sets them on the selected airport or makes a new airport.
	onRunway?: (pos: number[], dir: number[]) => void;

	private move(e: PointerEvent) {
		const d = this.drag;
		if (this.enabled && this.runwayStart && this.tool === "runway") this.drawRubber(this.viewer.groundAt(e));
		if (!d || !this.live) return;
		if (!d.moved && Math.hypot(e.clientX - d.x, e.clientY - d.y) < 3) return;
		const g = this.viewer.groundAt(e);
		if (!g) return;
		d.moved = true;
		const p = g.map((v) => Math.round(v * 100) / 100);
		const s = d.sel;
		if (s.kind === "name") {
			const n = this.live.names.find((x) => x.cls === s.cls);
			if (!n) return;
			const [ua, ub] = axes(n);
			const [dx, dy] = [p[0] - n.pos[0], p[1] - n.pos[1]];
			if (!d.part) n.pos = p;
			else if (d.part === "a") n.radiusA = Math.round(Math.abs(dx * ua[0] + dy * ua[1]));
			else if (d.part === "b") n.radiusB = Math.round(Math.abs(dx * ub[0] + dy * ub[1]));
			else if (Math.hypot(dx, dy) > 1) n.angle = Math.round(((((Math.atan2(-dy, dx) * 180) / Math.PI) % 360) + 360) % 360 * 10) / 10;
		} else {
			const a = this.live.airports.find((x) => x.key === s.key);
			if (!a) return;
			if (s.part === "pos") a.pos = p;
			else if (s.part === "dir" && a.pos && a.dir) {
				// The end point of the runway: the direction from the touchdown point, and the length from the start of the runway.
				const [dx, dy] = [p[0] - a.pos[0], p[1] - a.pos[1]];
				const len = Math.hypot(dx, dy);
				const d = this.live.dims[a.key];
				if (len > 1) {
					a.dir = [-dx / len, a.dir[1], -dy / len];
					d.length = Math.max(10, Math.round(len + d.before));
				}
			} else if (s.part === "in") a.taxiIn[s.i] = p;
			else if (s.part === "off") a.taxiOff[s.i] = p;
		}
		this.draw();
	}

	private up() {
		const d = this.drag;
		this.drag = undefined;
		if (!d) return;
		const live = this.live;
		if (!d.moved || !live) {
			this.live = undefined;
			this.draw();
			return;
		}
		const s = d.sel;
		if (s.kind === "name") {
			const n = live.names.find((x) => x.cls === s.cls)!;
			const [label, patch]: [string, Partial<Loc>] = d.part === "a" ? ["Name radius A", { radiusA: n.radiusA }] : d.part === "b" ? ["Name radius B", { radiusB: n.radiusB }] : d.part === "rot" ? ["Turn name", { angle: n.angle }] : ["Move name", { pos: n.pos }];
			this.onEdit?.({ label, f: (t) => editLoc(t, s.cls, patch), sel: s });
		} else {
			const a = live.airports.find((x) => x.key === s.key)!;
			const patch: Partial<Airport> = s.part === "pos" ? { pos: a.pos } : s.part === "dir" ? { dir: a.dir } : s.part === "in" ? { taxiIn: a.taxiIn } : { taxiOff: a.taxiOff };
			const d = live.dims[s.key];
			const changed = this.onEdit?.({ label: s.part === "dir" ? "Turn runway" : "Move airport point", f: (t) => editAirport(t, s.key, patch), sel: s });
			if (s.part === "dir" && d) this.onDims?.(s.key, d, "Runway length", !!changed);
		}
	}

	private key(e: KeyboardEvent) {
		if (!this.enabled) return;
		if (is(e, "tool.cancel")) {
			this.tool = "select";
			this.runwayStart = undefined;
			this.draw();
			this.onChange?.();
			return;
		}
		if (!is(e, "tool.delete") && !is(e, "tool.backPoint")) return;
		const s = this.sel;
		if (s?.kind === "name") {
			this.onEdit?.({ label: "Delete name", f: (t) => removeLocs(t, [s.cls]), sel: null });
		} else if (s?.kind === "airport" && (s.part === "in" || s.part === "off")) {
			const a = this.selAirport();
			if (!a) return;
			const part = s.part === "in" ? "taxiIn" : "taxiOff";
			const list = a[part].filter((_, i) => i !== s.i);
			this.onEdit?.({ label: "Delete taxi point", f: (t) => editAirport(t, a.key, { [part]: list }), sel: { ...s, i: Math.min(s.i, list.length - 1) } });
		}
	}

	private rubber?: THREE.Line;

	private drawRubber(g: number[] | null) {
		if (this.rubber) {
			this.group.remove(this.rubber);
			this.rubber.geometry.dispose();
			this.rubber = undefined;
		}
		const s = this.runwayStart;
		if (s && g) {
			this.rubber = line([this.ground(s, 2), this.ground(g, 2)], RUNWAY_COLOR, 0.8);
			this.group.add(this.rubber);
		}
		this.viewer.redraw();
	}

	draw() {
		for (const c of [...this.group.children]) {
			this.group.remove(c);
			(c as THREE.Line).geometry.dispose();
		}
		this.rubber = undefined;
		this.labels.replaceChildren();
		this.labelEls = [];
		this.lastView.identity();
		this.labels.style.display = this.enabled ? "block" : "none";
		if (!this.enabled || !this.cfg) return this.viewer.redraw();
		const s = this.sel;
		if (this.show.names) {
			const pts: number[] = [];
			const cols: number[] = [];
			for (const n of this.names) {
				const on = s?.kind === "name" && s.cls === n.cls;
				const col = new THREE.Color(on ? 0xffffff : typeColor(n.type));
				pts.push(...this.ground(n.pos));
				cols.push(...col.toArray());
				if (this.show.radii && (n.radiusA > 0 || n.radiusB > 0)) this.group.add(line(this.ellipse(n), on ? 0xffffff : typeColor(n.type), on ? 1 : 0.55, true));
				this.label(n.name || `(${n.cls})`, n.type, n.pos, on, typeColor(n.type));
			}
			if (pts.length) this.group.add(points(pts, cols, 9 * this.viewer.renderer.getPixelRatio()));
			const n = this.selName();
			if (n) this.drawGizmo(n);
		}
		if (this.show.airports) {
			for (const a of this.airports) this.drawAirport(a, s?.kind === "airport" && s.key === a.key ? s : null);
		}
		if (this.runwayStart) this.group.add(points(this.ground(this.runwayStart), new THREE.Color(RUNWAY_COLOR).toArray(), 14 * this.viewer.renderer.getPixelRatio()));
		this.viewer.redraw();
	}

	private drawGizmo(n: Loc) {
		const g = gizmo(n);
		const c = this.ground(n.pos, 2);
		const part = this.drag?.part;
		// The ellipse shows while the names areas are off too.
		if (!this.show.radii) this.group.add(line(this.ellipse(n), 0xffffff, 0.8, true));
		this.group.add(line([c, this.ground(g.a, 2)], A_COLOR, 0.9));
		this.group.add(line([c, this.ground(g.b, 2)], B_COLOR, 0.9));
		this.group.add(line([this.ground(g.a, 2), this.ground(g.rot, 2)], ROT_COLOR, 0.6, false, true));
		const cols = ([["a", A_COLOR], ["b", B_COLOR], ["rot", ROT_COLOR]] as const).flatMap(([k, col]) => new THREE.Color(part === k ? 0xffffff : col).toArray());
		this.group.add(points([g.a, g.b, g.rot].flatMap((p) => this.ground(p)), cols, 10 * this.viewer.renderer.getPixelRatio()));
	}

	private drawAirport(a: Airport, s: Extract<ConfigSel, { kind: "airport" }> | null) {
		if (!a.pos) return;
		const px = this.viewer.renderer.getPixelRatio();
		const on = !!s;
		const title = a.key || "Main airport";
		const dims = this.dimsOf(a);
		const land = landing(a);
		const rl = runwayLine(a, dims);
		if (a.dir && land && rl) {
			const end = rl[1];
			this.group.add(line([this.ground(rl[0], 2), this.ground(end, 2)], RUNWAY_COLOR, on ? 1 : 0.7));
			// The runway area, on the terrain (points every 20 m).
			const ring = runwayRing(a, dims)!;
			this.group.add(line(this.along([...ring, ring[0]], 20), RUNWAY_COLOR, on ? 0.9 : 0.5));
			// The arrow head at the end.
			const side = [-land[1], land[0]];
			const back = (k: number) => [end[0] - land[0] * 40 + side[0] * k, end[1] - land[1] * 40 + side[1] * k];
			this.group.add(line([this.ground(back(15), 2), this.ground(end, 2), this.ground(back(-15), 2)], RUNWAY_COLOR, on ? 1 : 0.7));
			// The glide path: from the touchdown point back to the side of the approach, up with the glide slope.
			const h0 = (this.viewer.heightAt(a.pos[0], a.pos[1]) ?? 0) + 2;
			const glide: number[][] = [];
			for (let d = 0; d <= GLIDE; d += 250) glide.push([a.pos[0] - land[0] * d, h0 + d * a.dir[1], -(a.pos[1] - land[1] * d)]);
			this.group.add(line(glide, RUNWAY_COLOR, on ? 0.8 : 0.4, false, true));
			this.group.add(points(this.ground(end), new THREE.Color(s?.part === "dir" ? 0xffffff : RUNWAY_COLOR).toArray(), 10 * px));
		}
		this.group.add(points(this.ground(a.pos), new THREE.Color(s?.part === "pos" ? 0xffffff : on ? 0xffff60 : RUNWAY_COLOR).toArray(), 13 * px));
		this.label(title, "airport", a.pos, on, RUNWAY_COLOR);
		for (const [list, color, part, name] of [
			[a.taxiIn, IN_COLOR, "in", "Taxi in"],
			[a.taxiOff, OFF_COLOR, "off", "Taxi off"],
		] as const) {
			if (!list.length) continue;
			const pts = list.map((p) => this.ground(p));
			if (pts.length > 1) this.group.add(line(pts, color, on ? 1 : 0.6));
			// The sides of the taxiway.
			if (pts.length > 1 && dims.taxi > 0) for (const side of bandSides(list, dims.taxi)) this.group.add(line(this.along(side, 15), color, on ? 0.6 : 0.3));
			// Arrow heads at the middle of each part of the path.
			const heads: number[][] = [];
			for (let i = 0; i + 1 < list.length; i++) {
				const [p, q] = [list[i], list[i + 1]];
				const L = Math.hypot(q[0] - p[0], q[1] - p[1]);
				if (L < 1) continue;
				const f = [(q[0] - p[0]) / L, (q[1] - p[1]) / L];
				const m = [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2];
				const k = Math.min(10, L / 4);
				heads.push(this.ground([m[0] - f[0] * k - f[1] * k * 0.6, m[1] - f[1] * k + f[0] * k * 0.6]), this.ground(m), this.ground(m), this.ground([m[0] - f[0] * k + f[1] * k * 0.6, m[1] - f[1] * k - f[0] * k * 0.6]));
			}
			if (heads.length) this.group.add(segments(heads, color, on ? 1 : 0.6));
			if (on) {
				const cols = list.flatMap((_, i) => new THREE.Color(s?.part === part && s.i === i ? 0xffffff : color).toArray());
				this.group.add(points(pts.flat(), cols, 9 * px));
				list.forEach((p, i) => this.label(`${i + 1}`, "", p, s?.part === part && s.i === i, color, true));
			} else this.label(`${title}: ${name}`, "", list[0], false, color, true);
		}
	}

	// Points on the terrain along a path, with more points on long parts (so that the line follows the ground).
	private along(path: number[][], step: number): number[][] {
		const out: number[][] = [];
		for (let i = 0; i < path.length; i++) {
			const p = path[i];
			out.push(this.ground(p, 1));
			const q = path[i + 1];
			if (!q) break;
			const n = Math.floor(Math.hypot(q[0] - p[0], q[1] - p[1]) / step);
			for (let k = 1; k < n; k++) out.push(this.ground([p[0] + ((q[0] - p[0]) * k) / n, p[1] + ((q[1] - p[1]) * k) / n], 1));
		}
		return out;
	}

	private ellipse(n: Loc): number[][] {
		const r = (n.angle * Math.PI) / 180;
		const out: number[][] = [];
		for (let i = 0; i < 64; i++) {
			const t = (i / 64) * Math.PI * 2;
			const [lx, ly] = [n.radiusA * Math.cos(t), n.radiusB * Math.sin(t)];
			// The angle turns clockwise from the x axis (as a compass direction).
			out.push(this.ground([n.pos[0] + lx * Math.cos(r) + ly * Math.sin(r), n.pos[1] - lx * Math.sin(r) + ly * Math.cos(r)], 1));
		}
		return out;
	}

	private label(text: string, sub: string, p: number[], on: boolean, color: number, small = false) {
		const el = document.createElement("div");
		el.className = `config-label${on ? " on" : ""}${small ? " small" : ""}`;
		el.style.setProperty("--c", `#${color.toString(16).padStart(6, "0")}`);
		el.textContent = text;
		if (sub && !small) {
			const s = document.createElement("span");
			s.textContent = sub;
			el.appendChild(s);
		}
		this.labels.appendChild(el);
		this.labelEls.push({ el, p, lift: 1.5 });
	}

	// Move the labels to their points (only after a camera change).
	private placeLabels() {
		if (!this.enabled || !this.labelEls.length) return;
		const v = this.viewer.view;
		if (v.matrixWorld.equals(this.lastView) && v.projectionMatrix.equals(this.lastProj)) return;
		this.lastView.copy(v.matrixWorld);
		this.lastProj.copy(v.projectionMatrix);
		const r = this.canvas.getBoundingClientRect();
		const cam = v.position;
		for (const l of this.labelEls) {
			const w = new THREE.Vector3(...this.ground(l.p, l.lift));
			const q = w.clone().project(v);
			// Far labels go away (except in the map from above): 8 km.
			const far = !this.viewer.ortho && w.distanceTo(cam) > 8000;
			if (q.z > 1 || q.z < -1 || far || Math.abs(q.x) > 1.2 || Math.abs(q.y) > 1.2) {
				l.el.style.display = "none";
				continue;
			}
			l.el.style.display = "";
			l.el.style.transform = `translate(${((q.x + 1) / 2) * r.width}px, ${((1 - q.y) / 2) * r.height}px)`;
		}
	}
}

function line(pts: number[][], color: number, opacity: number, loop = false, dashed = false): THREE.Line {
	const g = new THREE.BufferGeometry().setAttribute("position", new THREE.Float32BufferAttribute(pts.flat(), 3));
	const m = dashed ? new THREE.LineDashedMaterial({ color, dashSize: 40, gapSize: 25, depthTest: false, transparent: true, opacity }) : new THREE.LineBasicMaterial({ color, depthTest: false, transparent: true, opacity });
	const l = loop ? new THREE.LineLoop(g, m) : new THREE.Line(g, m);
	if (dashed) l.computeLineDistances();
	l.renderOrder = 990;
	l.frustumCulled = false;
	return l;
}

function segments(pts: number[][], color: number, opacity: number): THREE.LineSegments {
	const g = new THREE.BufferGeometry().setAttribute("position", new THREE.Float32BufferAttribute(pts.flat(), 3));
	const l = new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color, depthTest: false, transparent: true, opacity }));
	l.renderOrder = 990;
	l.frustumCulled = false;
	return l;
}

function points(pos: number[], colors: number[], size: number): THREE.Points {
	const g = new THREE.BufferGeometry().setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
	g.setAttribute("color", new THREE.Float32BufferAttribute(colors, 3));
	const m = new THREE.Points(g, new THREE.PointsMaterial({ size, sizeAttenuation: false, vertexColors: true, depthTest: false, transparent: true }));
	m.renderOrder = 1000;
	m.frustumCulled = false;
	return m;
}
