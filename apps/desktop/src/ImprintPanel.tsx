// Imprint panel (Objects tab, property panel): paint the top view of the selected objects into the satellite image or the mask
// (see imprint.rs). Each model gets its top view once: the colors of its top faces and its outline (leaves with alpha are holes).
// Satellite image: the texture colors or one mean color for each model, with a strength and a darken value.
// Shade layer: a staging layer of darkness under and around the objects (a halo, not a sun shadow). Objects lower than the minimum
// height get no shade, and the reach grows with the model height. The layer has a blur, an opacity, and mask layers where it does not
// go. The view shows it over the satellite image. Apply paints it into the image (one undo step) and clears it.
// Mask: the outline of the top view or of the geometry LOD, in the selected mask layer.
// Heightmap: the ground goes to the level of each object, flat under its outline, with a feather. The objects do not move.
import { useEffect, useState } from "react";
import { useToolState } from "./toolstate";
import { heightPads, imprint, shadeApply, shadeClear, shadeSet, type Imprinted, type MaskInfo, type Terrain } from "./data";
import type { Editor } from "./editor";
import { padOf } from "./footprints";
import { objectBytes } from "./GameExport";
import type { HeightBrush } from "./heightbrush";
import type { MaskView } from "./maskview";
import { Fold, Icon, num } from "./ui";
import { keyText } from "./keys";
import { inside, roadBeds } from "./shapes";
import type { ShapeEditor } from "./shapeview";
import type { Say } from "./messages";

interface ImprintSettings {
	textured: boolean;
	// Percent values in the panel. The core gets 0 to 1.
	strength: number;
	darken: number;
	grow: number;
	geometry: boolean;
	// The shade layer.
	minHeight: number;
	darkness: number;
	reach: number;
	perMeter: number;
	blur: number;
	opacity: number;
	// Palette indices of the mask layers where the shade does not go.
	exclude: number[];
	// Heightmap: the feather around the flat ground (meters), true when the selected objects can move up and down, and true when the ground
	// on the roads does not change.
	feather: number;
	free: boolean;
	keepRoads: boolean;
}

// The settings stay when the panel closes, and the project file keeps them (see toolstate.ts).
const DEFAULTS: ImprintSettings = { textured: false, strength: 70, darken: 20, grow: 0, geometry: false, minHeight: 3, darkness: 40, reach: 1, perMeter: 0.1, blur: 2, opacity: 100, exclude: [], feather: 10, free: false, keepRoads: true };

export function ImprintPanel({ ed, se, mv, hb, mask, terrain, redraw, onError, onBusy }: { ed: Editor; se: ShapeEditor | null; mv: MaskView; hb: HeightBrush | null; mask?: MaskInfo; terrain?: Terrain; redraw: () => void; onError: Say; onBusy: (label: string) => void }) {
	const [s, setS] = useToolState("imprint", DEFAULTS);
	const set = (v: Partial<ImprintSettings>) => setS({ ...s, ...v });
	// The number of objects in the shade layer.
	const [staged, setStaged] = useState(0);
	const ids = [...ed.selection];
	const size = terrain ? [terrain.ncols * terrain.cell, terrain.nrows * terrain.cell] : null;
	// The blur, the opacity, and the excluded layers of the shade layer. The core keeps them; the views show the change.
	const sync = async () => {
		if (!size || !mv.sat) return;
		const px = Math.round(s.blur / (size[0] / mv.sat.width));
		const exclude = (mask?.names ?? []).map((_, i) => s.exclude.includes(i));
		const r = await shadeSet(Math.max(0, px), s.opacity / 100, exclude);
		if (r.rect) mv.satRefresh(r.rect);
		setStaged(r.objects);
	};
	useEffect(() => {
		const t = setTimeout(() => void sync().catch((e) => onError(String(e), "error")), 250);
		return () => clearTimeout(t);
	}, [s.blur, s.opacity, s.exclude.join(","), mv.sat?.width, mask?.names.length]);
	const run = async (target: "sat" | "mask" | "shade") => {
		if (!size) return onError("Open a heightmap first.", "warning");
		onBusy(target === "mask" ? "Imprinting on the mask" : target === "sat" ? "Imprinting on the satellite image" : "Imprinting the shade");
		try {
			const settings = {
				target,
				size,
				textured: s.textured,
				strength: s.strength / 100,
				darken: s.darken / 100,
				grow: s.grow,
				contact: s.darkness / 100,
				reach: s.reach,
				perMeter: s.perMeter,
				minHeight: s.minHeight,
				color: mv.color,
				geometry: s.geometry,
			};
			const bytes = objectBytes(ed.store, ids);
			let r: Imprinted = { rect: null, failed: [], skipped: 0, objects: 0 };
			if (target === "sat") {
				// A cancel (the Cancel button of the progress bar) gives no undo step.
				let stopped = false;
				await mv.satStep(async () => {
					try {
						r = await imprint(settings, bytes);
					} catch (e) {
						if (String(e) !== "cancelled") throw e;
						stopped = true;
						return null;
					}
					return r.rect;
				});
				if (stopped) throw "cancelled";
			} else {
				r = await imprint(settings, bytes);
				if (target === "mask" && r.rect) mv.maskChanged(r.rect);
				// A new layer has no blur yet: send the settings again.
				if (target === "shade") await sync();
			}
			await mv.idle();
			const bad = r.failed.length ? ` These models did not load or show nothing from above: ${r.failed.slice(0, 5).join(", ")}${r.failed.length > 5 ? ` and ${r.failed.length - 5} more` : ""}.` : "";
			if (target === "shade") onError(`Shade layer: ${(ids.length - r.skipped).toLocaleString()} object(s) added, ${r.objects.toLocaleString()} in total.${r.skipped ? ` ${r.skipped.toLocaleString()} object(s) are lower than ${s.minHeight} m and got no shade.` : ""}${bad} Click Apply to paint it on the satellite image.`, bad ? "warning" : "result");
			else onError(`Imprinted ${ids.length.toLocaleString()} object(s) on ${target === "sat" ? "the satellite image" : `the mask layer ${mask?.names[mv.color] ?? ""}`}.${bad}`, bad ? "warning" : "result");
		} catch (e) {
			onError(String(e) === "cancelled" ? `The imprint is cancelled. The ${target === "shade" ? "shade layer" : target === "sat" ? "satellite image" : "mask"} did not change.` : String(e), String(e) === "cancelled" ? "result" : "error");
		} finally {
			onBusy("");
			redraw();
		}
	};
	const flatten = async () => {
		if (!hb) return;
		onBusy("Flattening the ground");
		try {
			const st = ed.store;
			const models = [...new Set(ids.map((id) => st.model[id]))];
			await ed.loadInfos(models.map((m) => st.models[m]));
			const offsets = new Map(await Promise.all(models.map(async (m) => [m, await ed.offset(m)] as const)));
			const pads = ids.flatMap((id) => {
				const info = ed.infos.get(st.models[st.model[id]]);
				return info ? [{ id, ...padOf(info, offsets.get(st.model[id])!, st.t, id * 12) }] : [];
			});
			const [r, levels] = pads.length ? await heightPads(pads.map(({ ring, level }) => ({ ring, level })), s.grow, s.feather, s.free, se && s.keepRoads ? roadBeds(se.roadLines(), se.roads) : []) : [null, []];
			// How far each selected object moves up (0 when the objects stay), and the outlines in a grid of 32 m, to find the objects in them.
			const moves = new Map(pads.map((p, i) => [p.id, levels[i] - p.level]));
			const selected = new Set(ids);
			const grid = new Map<string, typeof pads>();
			const cell = (v: number) => Math.floor(v / 32);
			for (const p of pads) {
				const [xs, ys] = [p.ring.map((q) => cell(q[0])), p.ring.map((q) => cell(q[1]))];
				for (let a = Math.min(...xs); a <= Math.max(...xs); a++) for (let b = Math.min(...ys); b <= Math.max(...ys); b++) {
					const k = `${a}|${b}`;
					(grid.get(k) ?? grid.set(k, []).get(k)!).push(p);
				}
			}
			// The objects in an outline move with its object: for example the furniture on the floor of a house.
			if (r) await hb.finish(r, false, (id, x, y) => moves.get(id) ?? moves.get(grid.get(`${cell(x)}|${cell(y)}`)?.find((p) => inside(p.ring, x, y))?.id ?? -1) ?? (!s.free && selected.has(id) ? 0 : undefined));
			const most = [...moves.values()].reduce((m, d) => Math.max(m, Math.abs(d)), 0);
			const none = ids.length - pads.length;
			onError(`${r ? `The ground is flat under ${pads.length.toLocaleString()} object(s).${s.free ? ` They moved up or down by ${most.toFixed(1)} m at most.` : ""}` : "The ground did not change."}${none ? ` ${none.toLocaleString()} object(s) have no outline (trees, bushes, and models that did not load).` : ""}`, none && !pads.length ? "warning" : "result");
		} catch (e) {
			onError(String(e), "error");
		} finally {
			onBusy("");
			redraw();
		}
	};
	const apply = async () => {
		await mv.satStep(() => shadeApply());
		await mv.idle();
		setStaged(0);
		onError(`The shade layer is on the satellite image (${keyText("edit.undo")} removes it). The shade layer is empty now.`);
	};
	const clear = async () => {
		const r = await shadeClear();
		if (r) mv.satRefresh(r);
		setStaged(0);
	};
	const toggle = (i: number) => set({ exclude: s.exclude.includes(i) ? s.exclude.filter((x) => x !== i) : [...s.exclude, i] });
	const noSat = !ids.length || !mv.sat || !terrain;
	return (
		<>
			<b>Imprint</b>
			<div className="muted">Paint the top view of the selected objects ({ids.length.toLocaleString()}) on the satellite image or the mask, or make the ground flat under them. For example, trees give the ground under them the color of the crowns, so a forest shows also far away.</div>
			<label className="field-row" title="Make the outline larger by this distance (a negative value makes it smaller). For the satellite image, the shade, the mask, and the heightmap (there, a negative value is 0).">Grow m {num(s.grow, (v) => set({ grow: v }), 0.25)}</label>
			<Fold id="imprint.sat" label="Satellite image" open>
				<label title="The texture colors of the top faces of each model"><input type="radio" checked={s.textured} onChange={() => set({ textured: true })} />Texture colors</label>
				<label title="One color for each model: the mean color of its top view. Less noise at the size of a satellite pixel."><input type="radio" checked={!s.textured} onChange={() => set({ textured: false })} />Mean color</label>
				<label className="field-row" title="The opacity of the color, in percent">Strength % {num(s.strength, (v) => set({ strength: Math.min(100, Math.max(0, v)) }), 5, 0)}</label>
				<label className="field-row" title="Make the color darker, in percent (0: the color of the texture)">Darken % {num(s.darken, (v) => set({ darken: Math.min(100, Math.max(0, v)) }), 5, 0)}</label>
				<button disabled={noSat} onClick={() => run("sat")} title={mv.sat ? `Paint the top view of the selected objects on the satellite image. One undo step (${keyText("edit.undo")}).` : "Open a satellite image first"}><Icon name="footprint-line" /> Imprint on satellite image</button>
			</Fold>
			<Fold id="imprint.shade" label="Shade layer">
				<div className="muted">A staging layer: a dark halo under and around the objects. The views show it on the satellite image, but it is not in the image until you click Apply. Objects in the layer: {staged.toLocaleString()}.</div>
				<label className="field-row" title="Objects lower than this (the model height times the scale) get no shade. For example, bushes and small rocks.">Min height m {num(s.minHeight, (v) => set({ minHeight: Math.max(0, v) }), 0.5, 0)}</label>
				<label className="field-row" title="The darkness under the object, in percent">Darkness % {num(s.darkness, (v) => set({ darkness: Math.min(100, Math.max(0, v)) }), 5, 0)}</label>
				<label className="field-row" title="The distance of the halo around the outline, in meters, for a model of height 0">Reach m {num(s.reach, (v) => set({ reach: Math.max(0, v) }), 0.25, 0)}</label>
				<label className="field-row" title="The reach grows by this distance for each meter of the model height. For example 0.1: a 20 m tree gets 2 m more reach.">Reach per m height {num(s.perMeter, (v) => set({ perMeter: Math.max(0, v) }), 0.05, 0)}</label>
				<button disabled={noSat} onClick={() => run("shade")} title={mv.sat ? "Add the shade of the selected objects to the shade layer. More imprints add up." : "Open a satellite image first"}><Icon name="contrast-drop-2-line" /> Imprint shade</button>
				<label className="field-row" title="The blur of the full shade layer, in meters. The shades of near objects become one soft area.">Blur m {num(s.blur, (v) => set({ blur: Math.max(0, v) }), 0.5, 0)}</label>
				<label className="field-row" title="The opacity of the shade layer, in percent">Opacity % {num(s.opacity, (v) => set({ opacity: Math.min(100, Math.max(0, v)) }), 5, 0)}</label>
				{mask && <div className="muted">Exclude: the shade does not go on these mask layers (for example roads, concrete, and water).</div>}
				{mask && <div className="model-scroll">
					{mask.names.map((n, i) => (
						<label key={i} className="row" title="The shade does not go on this mask layer"><input type="checkbox" checked={s.exclude.includes(i)} onChange={() => toggle(i)} /><span className="swatch" style={{ background: `rgb(${mask.colors[i].join(",")})` }} />{n}</label>
					))}
				</div>}
				<div className="row">
					<button disabled={!staged || !mv.sat} onClick={() => void apply().catch((e) => onError(String(e), "error"))} title="Paint the shade layer on the satellite image (one undo step), then clear the layer"><Icon name="check-line" /> Apply</button>
					<button disabled={!staged} onClick={() => void clear().catch((e) => onError(String(e), "error"))} title="Remove all shades from the shade layer. The satellite image does not change."><Icon name="eraser-line" /> Clear</button>
				</div>
			</Fold>
			<Fold id="imprint.mask" label="Mask">
				<label title="The outline of the top view of the visual LOD: a tree crown gives its full area (for example a forest floor layer)"><input type="radio" checked={!s.geometry} onChange={() => set({ geometry: false })} />Top view outline</label>
				<label title="The outline of the geometry LOD: the walls of a building without the roof overhang. A model without a geometry LOD uses its top view."><input type="radio" checked={s.geometry} onChange={() => set({ geometry: true })} />Geometry LOD outline</label>
				{/* The mask layer is the paint color of the Paint tab: a change here changes it there too. */}
				<div className="split-btn">
					{mask && <span className="swatch" style={{ background: `rgb(${mask.colors[mv.color].join(",")})` }} />}
					<select disabled={!mask} value={mask ? mv.color : ""} onChange={(e) => ((mv.color = Number(e.target.value)), redraw())} title="The mask layer to paint. It is the same as the selected layer of the Paint tab.">
						{!mask && <option value="">No mask</option>}
						{mask?.names.map((n, i) => <option key={i} value={i}>{n}</option>)}
					</select>
					<button disabled={!ids.length || !mask || !terrain} onClick={() => run("mask")} title={mask ? `Paint the outline of the selected objects in the mask layer. One undo step (${keyText("edit.undo")}).` : "Open a mask first"}><Icon name="footprint-line" /> Imprint on mask</button>
				</div>
			</Fold>
			<Fold id="imprint.ground" label="Heightmap">
				<div className="muted">{s.free ? "The selected objects and the ground find their heights together, so that the slopes between the objects are as small as possible. The ground is flat under each outline (and nearly flat in Grow). The objects in the outlines move with their object." : "The ground goes to the level of each object, and is flat under its outline (and nearly flat in Grow). The selected objects and the objects in their outlines do not move."}</div>
				<label title="On: the selected objects can move up and down, so that near objects on a steep hill do not get sharp steps between them. Off: the objects stay, and only the ground changes."><input type="checkbox" checked={s.free} onChange={(e) => set({ free: e.target.checked })} /> Allow selected to change height</label>
				<label title="On: the ground on the roads (the lines with an ID, in the shape layers that show) does not change. Off: the flat ground and its feather go over the roads too."><input type="checkbox" checked={s.keepRoads} onChange={(e) => set({ keepRoads: e.target.checked })} /> Keep the ground on roads</label>
				<label className="field-row" title="The distance around the flat ground where the change falls smoothly to 0">Feather m {num(s.feather, (v) => set({ feather: Math.max(0, v) }), 1, 0)}</label>
				<button disabled={!ids.length || !terrain || !hb} onClick={() => void flatten()} title={`Put the ground at the zero height of each selected object (z = 0 in Terrain Builder), so that it stands correctly. Other objects around it move with the ground when 'Objects follow the terrain' (Terrain tab) is on. One undo step (${keyText("edit.undo")}).`}><Icon name="landscape-line" /> Flatten the ground</button>
			</Fold>
		</>
	);
}
