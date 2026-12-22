// Cliff panel (property panel of the Populate tab while the cliff tool or the ridge tool is on): the rock type, the weight of each rock
// kind, the zone, the rock and scree settings, the mask layers, and the actions. Only the zone settings and the help are different for
// the ridge tool.
import { Fragment, useState } from "react";
import type { MaskInfo } from "./data";
import { CLIFF_KINDS, KIND_LABEL, type CliffSettings } from "./cliff";
import { WHOLE_LIMIT, type CliffTool } from "./clifftool";
import type { RidgeSettings } from "./ridge";
import { RidgeTool } from "./ridgetool";
import { Icon } from "./ui";
import type { Say } from "./messages";

export function CliffPanel({ ct, mask, hasSat, redraw, onError }: { ct: CliffTool; mask?: MaskInfo; hasSat: boolean; redraw: () => void; onError: Say }) {
	const [busy, setBusy] = useState(false);
	const s = ct.settings;
	const ridge = ct instanceof RidgeTool;
	// A change of a setting makes the plan again (same point or the whole map, same seed).
	const set = (c: Partial<CliffSettings>) => {
		Object.assign(ct.settings, c);
		if (ct.point || (s.whole && ct.result)) ct.generate().catch((e) => onError(String(e), "error"));
		redraw();
	};
	// A change between a point and the whole map removes the plan: a whole map plan starts only with "Generate".
	const setWhole = (whole: boolean) => {
		ct.settings.whole = whole;
		ct.point = ct.result = undefined;
		ct.onChange?.();
		redraw();
	};
	const run = async (f: () => Promise<unknown>) => {
		setBusy(true);
		try {
			await f();
		} catch (e) {
			onError(String(e), "error");
		} finally {
			setBusy(false);
			redraw();
		}
	};
	const field = (label: string, value: number, put: (v: number) => void, title: string, step = 1, min = 0) => (
		<label className="field-row" title={title}>
			{label}
			<input type="number" step={step} min={min} value={value} onChange={(e) => put(Math.max(min, Number(e.target.value) || 0))} />
		</label>
	);
	const num = (label: string, k: keyof CliffSettings, title: string, step = 1, min = 0) => field(label, s[k] as number, (v) => set({ [k]: v }), title, step, min);
	const rnum = (label: string, k: keyof RidgeSettings, title: string, step = 1, min = 0) => field(label, (s as RidgeSettings)[k] as number, (v) => set({ [k]: v } as Partial<CliffSettings>), title, step, min);
	const pct = (label: string, k: keyof CliffSettings, title: string, max = 100) => field(label, Math.round((s[k] as number) * 100), (v) => set({ [k]: Math.min(max, v) / 100 }), title, 5);
	// The low value stays at or below the high value.
	const range = (label: string, k: "scale" | "screeScale", title: string) => {
		const v = (e: React.ChangeEvent<HTMLInputElement>) => Math.max(0.1, Number(e.target.value) || 0.1);
		return (
			<label className="field-row" title={title}>
				{label}
				<span className="row">
					<input type="number" step={0.05} min={0.1} value={s[k][0]} onChange={(e) => set({ [k]: [v(e), Math.max(s[k][1], v(e))] })} />
					<input type="number" step={0.05} min={0.1} value={s[k][1]} onChange={(e) => set({ [k]: [Math.min(s[k][0], v(e)), v(e)] })} />
				</span>
			</label>
		);
	};
	const layer = (label: string, k: "cliffColor" | "screeColor", title: string) => (
		<label className="field-row" title={title}>
			{label}
			<select value={s[k]} disabled={!mask} onChange={(e) => set({ [k]: Number(e.target.value) })}>
				<option value={-1}>No paint</option>
				{mask?.names.map((n, i) => <option key={i} value={i}>{n}</option>)}
			</select>
		</label>
	);
	const kinds = ct.kinds();
	const r = ct.result;
	return (
		<>
			<b>{ridge ? "Ridges" : "Cliffs"}</b>
			{ridge
				? <div className="muted">Select the rock type, then click near a steep ridge in the view (or use "Whole map" and "Generate"). Cyan outline: the crest line. Red: the zone around it. Yellow: the rocks. Orange: the scree area. Magenta: the scree stones.</div>
				: <div className="muted">Select the rock type, then click steep ground in the view (or use "Whole map" and "Generate"). Red outline: the steep zone. Yellow: the rocks. Orange: the scree area. Magenta: the scree stones. The slope overlay (Viewport) shows the steep ground.</div>}
			<label className="field-row" title="The rocks with the display names Long Rock, Tall Rock, Rock, and Flat Rock of this type, and the stones of this type for the scree">Rock type
				<select value={s.type} onChange={(e) => set({ type: e.target.value })}>
					{!ct.sets.has(s.type) && <option value={s.type}>{s.type} (no rocks)</option>}
					{ct.types().map((t) => <option key={t} value={t}>{t}</option>)}
				</select>
			</label>
			<b className="sub">Rock kinds (weight)</b>
			{CLIFF_KINDS.filter((k) => kinds.includes(k)).map((k) => <Fragment key={k}>{field(KIND_LABEL[k], s.weights[k], (v) => set({ weights: { ...s.weights, [k]: v } }), `Weight of ${KIND_LABEL[k]} (${s.type}). A kind with weight 2 is used two times as often as a kind with weight 1. 0: not used.`)}</Fragment>)}
			<b className="sub">Zone</b>
			<label title={ridge ? "On: all the steep ridges of the map get rocks. Click Generate. Off: click a point in the view." : "On: all the steep ground of the map gets rocks. Click Generate. Off: click a point in the view."}><input type="checkbox" checked={s.whole} onChange={(e) => setWhole(e.target.checked)} />Whole map</label>
			{ridge ? <>
				{!s.whole && num("Radius m", "radius", "The crest lines within this distance of the point", 10, 10)}
				{num("Min flank slope °", "minSlope", "The ground on the two sides of the crest must go down by this slope or more (measured at the flank distance)", 1)}
				{rnum("Flank distance m", "reach", "The distance from the crest at which the tool measures the flank slope. Larger: only the large ridges (the tool ignores small bumps). Smaller: also small, sharp ridges.", 1, 1)}
				{rnum("Ridge width m", "width", "The width of the zone around the crest line that gets rocks", 1)}
				{rnum("Min length m", "minLength", "A ridge with a crest line shorter than this gets no rocks (and no scree)", 5)}
				{!s.whole && <label title="On: only the ridge nearest to the point. Off: all the ridges in the radius."><input type="checkbox" checked={s.connected} onChange={(e) => set({ connected: e.target.checked })} />Only the ridge at the point</label>}
			</> : <>
				{!s.whole && num("Radius m", "radius", "The steep ground within this distance of the point", 10, 10)}
				{num("Min slope °", "minSlope", "The ground with this slope or more gets rocks", 1)}
				{num("Min area m²", "minArea", "A steep area smaller than this gets no rocks (and no scree). Use it to ignore small bumps, mostly with Whole map.", 10)}
				{!s.whole && <label title="On: only the steep area at the point. Off: all the steep ground in the radius."><input type="checkbox" checked={s.connected} onChange={(e) => set({ connected: e.target.checked })} />Only the steep area at the point</label>}
			</>}
			<b className="sub">Rocks</b>
			{pct("Spacing %", "spacing", "A rock covers its footprint times this value. Less than 100: the rocks overlap more (and there are more rocks).", 200)}
			{range("Scale min, max", "scale", "Random scale of each rock")}
			{num("Random turn ± °", "turn", ridge ? "A random turn of each rock. The long side of a rock goes along the ridge, the front looks to the lower side." : "A random turn of each rock. The long side of a rock goes along the slope, the front looks down the slope.", 1)}
			<label title={ridge ? "Turn the front of the rocks by 180 degrees (to the crest)" : "Turn the front of the rocks by 180 degrees (to the slope)"}><input type="checkbox" checked={s.flip} onChange={(e) => set({ flip: e.target.checked })} />Turn the front 180°</label>
			<label title="Turn each rock by 180 degrees at random"><input type="checkbox" checked={s.randomFlip} onChange={(e) => set({ randomFlip: e.target.checked })} />Random 180° turn</label>
			{pct("Sink %", "sink", "The bottom of each rock goes below the lowest ground under it by this part of its height")}
			{pct("Sink random ± %", "sinkVary", "A random change of the sink")}
			{pct("Lean with slope %", "tilt", "The rocks lean with this part of the terrain slope (the top goes down the slope). 0: upright.")}
			{pct("Lean back %", "lean", "The rocks lean back into the slope by this part of the way (the top goes up the slope). 100: the uphill side of the rock is on the ground. Good for small rocks. 0: upright.")}
			{pct("Lean random ± %", "leanVary", "A random change of the lean back for each rock")}
			{num("Roll °", "roll", "Turn each rock around its front axis by this angle, after the lean (positive lowers the right side). For example 30: the rocks lie at an angle on the face, with sharper edges.", 5, -90)}
			{num("Roll random ± °", "rollVary", "A random change of the roll for each rock", 1)}
			<b className="sub">Scree</b>
			<label title={ridge ? "Stones of the rock type on the lower ground on the two sides of the ridge" : "Stones of the rock type on the lower ground below the zone"}><input type="checkbox" checked={s.scree} onChange={(e) => set({ scree: e.target.checked })} />Scree stones</label>
			{s.scree && <>
				{num("Width m", "screeWidth", "The scree goes this far from the zone, down the slope", 1)}
				{num("Stones / 100 m²", "screeDensity", "The mean number of stones on each 100 m² of the scree area (more at the zone, fewer at the far edge)", 0.5)}
				{range("Scale min, max", "screeScale", "Random scale of each stone")}
				{pct("Sink %", "screeSink", "The bottom of each stone goes below the lowest ground under it by this part of its height")}
			</>}
			<b className="sub">Mask and satellite</b>
			{layer("Zone layer", "cliffColor", ridge ? "Mask layer under the zone around the crest (a rock surface)" : "Mask layer under the zone (a rock surface)")}
			{layer("Scree layer", "screeColor", "Mask layer under the scree area")}
			{num("Margin m", "margin", "The painted area is larger than the zone and the scree area by this distance", 0.5)}
			<label title={hasSat ? "Paint the satellite image with the ground texture of the mask layers under the painted area (as 'Paint the satellite image too' in the Paint tab does)" : "Open a satellite image first"}><input type="checkbox" disabled={!hasSat} checked={s.sat} onChange={(e) => set({ sat: e.target.checked })} />Satellite image from the mask</label>
			<b className="sub">Actions</b>
			{!!ct.failed.length && <div className="muted">These models do not load: {ct.failed.join(", ")}</div>}
			<div className="muted">{r ? `${r.rocks.length} rocks, ${r.stones.length} scree stones${r.truncated ? (s.whole ? ` (stopped at the limit of ${WHOLE_LIMIT} rocks: use a larger ${ridge ? "min flank slope, min length" : "min slope, min area"}, or spacing)` : " (stopped at the limit: use a smaller radius)") : ""}` : s.whole ? "Click Generate." : ridge ? "Click near a steep ridge in the view." : "Click steep ground in the view."}</div>
			<div className="row wrap">
				{s.whole && <button disabled={busy} onClick={() => run(() => ct.generate(undefined, s.seed))} title="Make the plan for all the steep ground of the map (this can take some seconds on a large map)"><Icon name="play-line" /> Generate</button>}
				<button disabled={busy || !(ct.point || (s.whole && r))} onClick={() => run(() => ct.generate(ct.point, (Math.random() * 2 ** 31) >>> 0))} title="A new plan at the same point with a new seed"><Icon name="refresh-line" /> Generate again</button>
				<button disabled={busy || !(r?.rocks.length || r?.stones.length)} onClick={() => run(async () => onError(await ct.commit()))} title="Put the rocks on the map, and paint the mask (one undo step; a new layer)"><Icon name="check-line" /> Commit</button>
			</div>
		</>
	);
}
