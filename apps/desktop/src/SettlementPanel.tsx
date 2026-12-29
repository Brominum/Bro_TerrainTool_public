// Settlement panel (property panel of the Objects tab while the settlement tool is on): the main settings (style, type, size, density,
// wealth, condition, seed) and the four switches, the advanced settings (own houses and props, a recipe file, the road tiers of the
// project, plots, terrain and mask), and the actions. The footprint panel of the Shapes tab is here too.
import { useState } from "react";
import { open, save } from "@tauri-apps/plugin-dialog";
import { readText, writeText, type MaskInfo } from "./data";
import { KIND_PRESETS, openSettings, type Kind, type SettleSettings, type Tier } from "./settlement";
import { STYLES } from "./settlestyles";
import { newSeed, type SettleModel, type SettleTool } from "./settletool";
import { Fold, Icon, NumInput } from "./ui";
import type { Say } from "./messages";

// The name of the automatic mask layer in a recipe file.
const AUTO = "(automatic)";

export function SettlementPanel({ st, mask, picked, shown, redraw, onError }: { st: SettleTool; mask?: MaskInfo; picked: string[]; shown?: string; redraw: () => void; onError: Say }) {
	const [busy, setBusy] = useState(false);
	const s = st.settings;
	const toAdd = (picked.length ? picked : shown ? [shown] : []);
	// A change of a setting makes the plan again (same point, same seed).
	const set = (c: Partial<SettleSettings>) => {
		Object.assign(st.settings, c);
		if (st.point) st.generate().catch((e) => onError(String(e), "error"));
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
	const list = (title: string, items: SettleModel[], put: (l: SettleModel[]) => void) => (
		<>
			<b className="sub">{title}</b>
			{items.map((m, i) => (
				<div key={m.model} className="row">
					<span className="name" title={m.model}>{m.model}</span>
					<NumInput min={0} step={1} value={m.weight} title="Weight. A model with weight 2 is used two times as often as a model with weight 1." onChange={(v) => put(items.map((x, k) => (k === i ? { ...x, weight: v } : x)))} />
					<button title="Remove" onClick={() => put(items.filter((_, k) => k !== i))}>x</button>
				</div>
			))}
			<button disabled={!toAdd.some((n) => !items.some((m) => m.model === n))} onClick={() => put([...items, ...toAdd.filter((n) => !items.some((m) => m.model === n)).map((model) => ({ model, weight: 1 }))])} title="Add the models that you picked in the model list (Ctrl+click or Shift+click there picks more)"><Icon name="add-line" /> Add picked models</button>
		</>
	);
	const setList = (k: "houses" | "props") => (l: SettleModel[]) => {
		st[k] = l;
		if (st.point) st.generate().catch((e) => onError(String(e), "error"));
		redraw();
	};
	const num = (label: string, k: keyof SettleSettings, title: string, step = 1, min = 0) => (
		<label className="field-row" title={title}>
			{label}
			<NumInput step={step} min={min} value={s[k] as number} onChange={(v) => set({ [k]: v })} />
		</label>
	);
	const pct = (label: string, k: keyof SettleSettings, title: string, max = 100, min = 0) => (
		<label className="field-row" title={title}>
			{label}
			<NumInput step={5} min={min} max={max} value={Math.round((s[k] as number) * 100)} onChange={(v) => set({ [k]: v / 100 })} />
		</label>
	);
	// A mask layer. -2: the layer with a fitting name (the settlement only).
	const layer = (label: string, k: "yardColor" | "wornColor" | "roadColor" | "fieldColor", title: string) => (
		<label className="field-row" title={title}>
			{label}
			<select value={s[k]} disabled={!mask} onChange={(e) => set({ [k]: Number(e.target.value) })}>
				{!st.foot && <option value={-2}>Automatic ({mask?.names[st.layerOf(k)] ?? "no layer fits"})</option>}
				<option value={-1}>No paint</option>
				{mask?.names.map((n, i) => <option key={i} value={i}>{n}</option>)}
			</select>
		</label>
	);
	const check = (label: string, k: "flatten" | "paint" | "decals" | "lanes" | "keepRoads" | "connect" | "both" | "lamps" | "fenceUpright", title: string) => (
		<label title={title}><input type="checkbox" checked={s[k]} onChange={(e) => set({ [k]: e.target.checked })} />{label}</label>
	);
	const keepRoads = check("Keep the ground on roads", "keepRoads", "On: the ground on the roads (the lines with an ID, in the shape layers that show) does not change. Off: the flat ground and its feather go over the roads too.");
	// The recipe file keeps the model lists and the settings; the mask layers go by name, so that it works with another mask.
	const saveRecipe = () =>
		run(async () => {
			const path = await save({ defaultPath: "settlement.ttset", filters: [{ name: "Settlement recipe", extensions: ["ttset"] }] });
			if (!path) return;
			const { seed: _, yardColor, wornColor, roadColor, fieldColor, ...rest } = s;
			const name = (c: number) => (c === -2 ? AUTO : (mask?.names[c] ?? ""));
			await writeText(path, JSON.stringify({ format: "terrain-tool-settlement", houses: st.houses, props: st.props, settings: rest, yardLayer: name(yardColor), wornLayer: name(wornColor), roadLayer: name(roadColor), fieldLayer: name(fieldColor) }, null, "\t"));
		});
	const loadRecipe = () =>
		run(async () => {
			const path = await open({ multiple: false, directory: false, filters: [{ name: "Settlement recipe", extensions: ["ttset"] }] });
			if (typeof path !== "string") return;
			const j = JSON.parse(await readText(path));
			if (j?.format !== "terrain-tool-settlement") throw `${path} is not a settlement recipe`;
			const ok = (l: unknown): l is SettleModel[] => Array.isArray(l) && l.every((m) => typeof m?.model === "string" && Number.isFinite(m?.weight));
			if (!ok(j.houses) || !ok(j.props)) throw `${path}: the model lists are not complete`;
			st.houses = j.houses;
			st.props = j.props;
			const color = (n = "") => (n === AUTO ? -2 : (mask?.names.indexOf(n) ?? -1));
			set({ ...openSettings(j.settings ?? {}), seed: s.seed, yardColor: color(j.yardLayer), wornColor: color(j.wornLayer), roadColor: color(j.roadLayer), fieldColor: color(j.fieldLayer ?? AUTO) });
		});
	const ids = [...st.roadIds()].sort((a, b) => a - b);
	if (st.foot) return <FootprintPanel st={st} busy={busy} redraw={redraw} onError={onError} run={run} set={set} list={list} setList={setList} num={num} pct={pct} layer={layer} keepRoads={keepRoads} />;
	const style = STYLES.find((x) => x.id === s.style);
	const r = st.result;
	return (
		<>
			<b>Settlement</b>
			<div className="muted">Click a point near a road in the view. The outlines show the plan. Commit puts it on the map.</div>
			<label className="field-row" title="The region: its houses, fences, props, and plants. A style shows only when its models are in the model folders.">Style
				<select value={s.style} onChange={(e) => set({ style: e.target.value })}>
					{STYLES.map((x) => <option key={x.id} value={x.id} disabled={!st.hasStyle(x)}>{x.label}{st.hasStyle(x) ? "" : ` (${x.needs ? `needs ${x.needs}` : "no models"})`}</option>)}
				</select>
			</label>
			<label className="field-row" title="Village: homes with yards, a shop and a church near the point, farms at the edge. Town: town houses at the street in the center, homes around them. Farms: farms, homes, and orchards with land between them. Industrial: halls with work yards. A type also sets the size and the density.">Type
				<select value={s.kind} onChange={(e) => set({ kind: e.target.value as Kind, ...KIND_PRESETS[e.target.value as Kind] })}>
					<option value="village">Village</option>
					<option value="town">Town</option>
					<option value="farms">Farms</option>
					<option value="industrial">Industrial</option>
				</select>
			</label>
			{num("Size m", "radius", "The radius. The roads within this distance of the point get plots", 10, 10)}
			{pct("Density %", "density", "The part of the road sides with a plot. There are more plots near the point than at the edge. Takistan: also the number of alleys")}
			{pct("Wealth %", "wealth", "Low: old wooden fences, firewood, and junk. High: walls, garages, stone paths, and garden furniture. Each household is a little different")}
			{pct("Condition %", "condition", "Low: poor but lived in, with damaged fences, scrap, and wild bushes (no ruins). High: clean yards")}
			<label className="field-row" title="The same seed with the same settings gives the same settlement">Seed
				<NumInput step={1} min={0} value={s.seed} onChange={(v) => set({ seed: v })} />
			</label>
			{check("Flatten under the buildings", "flatten", "The ground under each building is flat. The margin and the feather are in Terrain and mask")}
			{check("Paint yards and drives on the mask", "paint", "Also the new roads. The layers are in Terrain and mask. Automatic selects the layers by their names")}
			<label title="Fruit trees, trees, and bushes in the yards. The number is in Plots"><input type="checkbox" checked={s.plants > 0} onChange={(e) => set({ plants: e.target.checked ? 1 : 0 })} />Trees and bushes in the yards</label>
			{check("Decals on drives and paths", "decals", "Worn ground on the drives, and stones on the paths of homes with money")}
			{check("Side roads", "lanes", "Make new roads from the roads that are there into the land, with plots along them. They become road shapes with cut and fill")}
			<b className="sub">Advanced</b>
			<Fold id="settle.own" label={`Own houses and props${st.houses.length + st.props.length ? ` (${st.houses.length + st.props.length})` : ""}`}>
				<div className="muted">The houses of this list replace the houses of the style {style?.label}. The props come in addition. Pick them in the model list, then add them.</div>
				{list("Houses (weight)", st.houses, setList("houses"))}
				{list("Extra props (weight)", st.props, setList("props"))}
				<div className="row wrap">
					<button onClick={saveRecipe} disabled={busy} title="Keep all the settings and the lists in a file"><Icon name="save-line" /> Save recipe</button>
					<button onClick={loadRecipe} disabled={busy}><Icon name="folder-open-line" /> Load recipe</button>
				</div>
			</Fold>
			<Fold id="settle.roads" label="Roads">
				<div className="muted">Tier of each road type (the project keeps it). Plots go along the tiers that are on.</div>
				{ids.map((id) => (
					<label key={id} className="field-row" title={`Road ID ${id}, ${st.roadWidth(id)} m`}>ID {id}
						<select value={st.tierOf(id)} onChange={(e) => ((st.tiers[id] = e.target.value as Tier), set({}))}>
							<option value="main">Main</option>
							<option value="side">Side</option>
							<option value="track">Track</option>
							<option value="none">Not used</option>
						</select>
					</label>
				))}
				{!ids.length && <div className="muted">No road types: set the roads folder on the Map tab (Map files).</div>}
				<div className="row wrap">
					{(["main", "side", "track"] as Tier[]).map((t) => (
						<label key={t}><input type="checkbox" checked={s.tiers.includes(t)} onChange={(e) => set({ tiers: e.target.checked ? [...s.tiers, t] : s.tiers.filter((x) => x !== t) })} />{t[0].toUpperCase() + t.slice(1)}</label>
					))}
				</div>
				{check("Both sides of the road", "both", "Off: plots only on the left side of each road line")}
				{check("Connect to the nearest road", "connect", "When no road is near the point, make a road from the point to the nearest road (a road shape with cut and fill)")}
				<label className="field-row" title="The road type of the side roads and of the connection. Automatic: the narrowest road type">New roads
					<select value={ids.includes(s.connectId) ? s.connectId : -1} onChange={(e) => set({ connectId: Number(e.target.value) })}>
						<option value={-1}>Automatic</option>
						{ids.map((id) => <option key={id} value={id}>ID {id}</option>)}
					</select>
				</label>
			</Fold>
			<Fold id="settle.plots" label="Plots">
				{pct("Plot size %", "plotSize", "100: the usual size", 300, 25)}
				{pct("Homes with a fence %", "fences", "The part of the homes with a fence around the yard")}
				{pct("Props %", "props", "100: the usual number of props. 0: no props", 300)}
				{pct("Plants %", "plants", "100: the usual number of trees and bushes. 0: none", 300)}
				{check("Street lamps", "lamps", "Lamps along the roads with plots")}
				{num("Random turn ± °", "turn", "Most houses are parallel to the road. The others turn by this angle at most", 1)}
				{num("Max slope °", "maxSlope", "No building on steeper ground", 1)}
				{check("Fences: no tilt or roll", "fenceUpright", "The fence pieces stand straight up. Clear it to turn the pieces to the slope of the terrain along their length. Models that the game skews to the terrain (LandContact, slope) always stay upright.")}
			</Fold>
			<Fold id="settle.ground" label="Terrain and mask">
				{num("Flat margin m", "margin", "The ground is nearly flat up to this distance from the footprint. Between near buildings it is a slope", 0.5)}
				{num("Feather m", "feather", "The flat pad falls to the terrain across this distance (also for the new roads)", 1)}
				{keepRoads}
				{layer("Yard layer", "yardColor", "Mask layer for the yards")}
				{layer("Worn ground layer", "wornColor", "Mask layer for the drives, the paths, the ground in front of the sheds, and the industrial yards")}
				{layer("Field layer", "fieldColor", "Mask layer for the fields and the gardens (Takistan)")}
				{layer("Road layer", "roadColor", "Mask layer for the new roads")}
				{num("Clear m", "clear", "Delete the objects that are there within this distance of each new object, on the drives, and on the new roads (visible layers that are not locked)", 0.5)}
			</Fold>
			<div className="foot">
				{st.editing !== undefined && <div className="muted">Editing {st.ed.store.fills[st.editing]?.name}: Commit replaces it. {st.done ? "A click on the terrain starts a new settlement." : "A click on the terrain moves it."}</div>}
				<div className="muted">{r ? `${r.yards.length} plots, ${r.houses.length + r.sheds.length} buildings, ${r.fences.length} fence pieces, ${r.props.length} props, ${r.plants.length} plants${r.fields ? `, ${r.fields} fields` : ""}${r.roads.length ? `, ${r.roads.length} new roads` : ""}` : "No plan."}</div>
				<div className="row wrap">
					<button disabled={busy || !st.point} onClick={() => run(() => st.generate(st.point, newSeed()))} title="A new plan at the same point with a new seed"><Icon name="refresh-line" /> Generate again</button>
					<button disabled={busy || !st.result?.houses.length} onClick={() => run(async () => onError(await st.commit()))} title="Put the settlement on the map (one undo step)"><Icon name="check-line" /> Commit</button>
				</div>
			</div>
		</>
	);
}

// The footprint mode (Shapes tab, Buildings): a building of the nearest size in each polygon of a shape group, with a preview.
function FootprintPanel({ st, busy, redraw, onError, run, set, list, setList, num, pct, layer, keepRoads }: {
	st: SettleTool;
	busy: boolean;
	redraw: () => void;
	onError: Say;
	run: (f: () => Promise<unknown>) => Promise<void>;
	set: (c: Partial<SettleSettings>) => void;
	list: (title: string, items: SettleModel[], put: (l: SettleModel[]) => void) => React.ReactNode;
	setList: (k: "houses" | "props") => (l: SettleModel[]) => void;
	num: (label: string, k: keyof SettleSettings, title: string, step?: number, min?: number) => React.ReactNode;
	pct: (label: string, k: keyof SettleSettings, title: string) => React.ReactNode;
	layer: (label: string, k: "yardColor", title: string) => React.ReactNode;
	keepRoads: React.ReactNode;
}) {
	const s = st.settings;
	const groups = st.polygonGroups();
	const r = st.result;
	return (
		<>
			<b>Buildings in footprints</b>
			<div className="muted">Each polygon of the group gets a building model of the nearest size from the list. Pick the models in the model list (Models page of the left panel), then add them. Outlines: yellow is a building (red line to its front), orange is a random model (no model in the tolerance), red is no building.</div>
			<label className="field-row" title="The shape group with the footprint polygons (Import SHP: the group is the file name)">Group
				<select value={s.footGroup} onChange={(e) => set({ footGroup: e.target.value })}>
					{!groups.some(([g]) => g === s.footGroup) && <option value={s.footGroup}>{s.footGroup} (no polygons)</option>}
					{groups.map(([g, n]) => <option key={g} value={g}>{g} ({n})</option>)}
				</select>
			</label>
			{list("Buildings (weight)", st.houses, setList("houses"))}
			<Fold id="foot.fit" label="Fit" open>
				<label title="On: each footprint gets a weighted random model of the list, the size is not compared. Off: only the models within the size tolerance (a larger tolerance gives more different models)."><input type="checkbox" checked={s.footByWeight} onChange={(e) => set({ footByWeight: e.target.checked })} />Pick by weight only (no size match)</label>
				{!s.footByWeight && <>
					{pct("Size tolerance %", "footTol", "The largest difference between the model size and the footprint size (length and width). All the models within the tolerance can be picked (by weight): a larger tolerance gives more different models.")}
					<label title="Divide a long footprint (a row of houses in one polygon) into parts along its long side"><input type="checkbox" checked={s.footSplit} onChange={(e) => set({ footSplit: e.target.checked })} />Divide long footprints</label>
					<label title="A footprint without a model in the tolerance gets a random model of the list (orange outline)"><input type="checkbox" checked={s.footFallback} onChange={(e) => set({ footFallback: e.target.checked })} />Random model when no model fits</label>
				</>}
			</Fold>
			<Fold id="foot.turn" label="Rotation and spacing">
				<label title="On: each building turns freely, so that its Y- side (Blender axes) points at the nearest road line (up to 500 m). Off: the building keeps the angle of the footprint, and the side with the door goes to the road when it can."><input type="checkbox" checked={s.footRoad} onChange={(e) => set({ footRoad: e.target.checked })} />Turn Y- to the nearest road</label>
				{num("Random turn ± °", "footTurn", "A random turn of each building, plus or minus this angle", 1)}
				{num("Min spacing m", "footGap", "Move each new building away from the others until this distance is between them (it moves 2 times this distance at most). Buildings that are on the map do not move. 0: the buildings do not overlap, but they can touch.", 0.5)}
			</Fold>
			<Fold id="foot.ground" label="Terrain and mask">
				<label><input type="checkbox" checked={s.flatten} onChange={(e) => set({ flatten: e.target.checked })} />Flatten under the buildings</label>
				{num("Flat margin m", "margin", "The ground is nearly flat up to this distance from the footprint. Between near buildings it is a slope", 0.5)}
				{num("Feather m", "feather", "The flat pad falls to the terrain across this distance", 1)}
				{keepRoads}
				{layer("Pad layer", "yardColor", "Mask layer under each building")}
				{num("Clear m", "clear", "Delete the objects that are there within this distance of each new building (visible layers that are not locked)", 0.5)}
			</Fold>
			<div className="foot">
				{st.editing !== undefined && <div className="muted">Editing {st.ed.store.fills[st.editing]?.name}: Commit replaces it.</div>}
				<div className="muted">{r ? `${r.houses.length} buildings, ${r.poor?.length ?? 0} random models, ${r.missed?.length ?? 0} footprints without a building, ${r.skipped ?? 0} parts without space` : "No plan."}</div>
				<div className="row wrap">
					<button disabled={busy} onClick={() => run(() => st.generate(st.point ?? [0, 0], newSeed()))} title="A new plan with a new seed (other models of a near size)"><Icon name="refresh-line" /> Generate again</button>
					<button disabled={busy || !r?.houses.length} onClick={() => run(async () => onError(await st.commit()))} title="Put the buildings on the map (one undo step; a new layer)"><Icon name="check-line" /> Commit</button>
					<button disabled={busy} onClick={() => (st.setEnabled(false), redraw())} title="Stop: remove the preview"><Icon name="close-line" /> Stop</button>
				</div>
			</div>
		</>
	);
}
