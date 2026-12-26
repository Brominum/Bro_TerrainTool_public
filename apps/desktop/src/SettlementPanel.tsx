// Settlement panel (property panel of the Objects tab while the settlement tool is on): the buildings and the props with weights (a
// recipe file can keep them), the type preset and the settings, the road tiers of the project, and the actions.
import { useState } from "react";
import { open, save } from "@tauri-apps/plugin-dialog";
import { readText, writeText, type MaskInfo } from "./data";
import { KIND_PRESETS, type Kind, type SettleSettings, type Tier } from "./settlement";
import type { SettleModel, SettleTool } from "./settletool";
import { Fold, Icon, NumInput } from "./ui";
import type { Say } from "./messages";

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
	const pct = (label: string, k: keyof SettleSettings, title: string) => (
		<label className="field-row" title={title}>
			{label}
			<NumInput step={5} min={0} max={100} value={Math.round((s[k] as number) * 100)} onChange={(v) => set({ [k]: v / 100 })} />
		</label>
	);
	const layer = (label: string, k: "yardColor" | "roadColor", title: string) => (
		<label className="field-row" title={title}>
			{label}
			<select value={s[k]} disabled={!mask} onChange={(e) => set({ [k]: Number(e.target.value) })}>
				<option value={-1}>No paint</option>
				{mask?.names.map((n, i) => <option key={i} value={i}>{n}</option>)}
			</select>
		</label>
	);
	// The recipe file keeps the model lists and the settings; the mask layers go by name, so that it works with another mask.
	const saveRecipe = () =>
		run(async () => {
			const path = await save({ defaultPath: "settlement.ttset", filters: [{ name: "Settlement recipe", extensions: ["ttset"] }] });
			if (!path) return;
			const { seed: _, yardColor, roadColor, ...rest } = s;
			await writeText(path, JSON.stringify({ format: "terrain-tool-settlement", houses: st.houses, props: st.props, settings: rest, yardLayer: mask?.names[yardColor] ?? "", roadLayer: mask?.names[roadColor] ?? "" }, null, "\t"));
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
			const color = (n: string) => mask?.names.indexOf(n) ?? -1;
			set({ ...j.settings, yardColor: color(j.yardLayer ?? ""), roadColor: color(j.roadLayer ?? "") });
		});
	const ids = [...st.roadIds()].sort((a, b) => a - b);
	if (st.foot) return <FootprintPanel st={st} busy={busy} redraw={redraw} onError={onError} run={run} set={set} list={list} setList={setList} num={num} pct={pct} layer={layer} />;
	return (
		<>
			<b>Settlement</b>
			<div className="muted">Pick the buildings (and the props) in the model list and add them. Then click a point in the view: the outlines show the plan. Fences: all models with "fence" in the name ({st.fenceNames.length}).</div>
			<div className="row wrap">
				<button onClick={saveRecipe} disabled={busy}><Icon name="save-line" /> Save recipe</button>
				<button onClick={loadRecipe} disabled={busy}><Icon name="folder-open-line" /> Load recipe</button>
			</div>
			{list("Buildings (weight)", st.houses, setList("houses"))}
			{list("Props (weight)", st.props, setList("props"))}
			<Fold id="settle.area" label="Area" open>
				<label className="field-row" title="A type sets the values below (each one stays editable)">Type
					<select value={s.kind} onChange={(e) => set({ kind: e.target.value as Kind, ...KIND_PRESETS[e.target.value as Kind] })}>
						<option value="village">Village</option>
						<option value="town">Town</option>
						<option value="industrial">Industrial</option>
					</select>
				</label>
				{num("Radius m", "radius", "The roads within this distance of the point get buildings", 10, 10)}
				{pct("Density center %", "densityCenter", "The part of the plots with a building at the point")}
				{pct("Density edge %", "densityEdge", "The part of the plots with a building at the radius (linear between)")}
			</Fold>
			<Fold id="settle.roads" label="Roads" open>
				<div className="muted">Tier of each road type (the project keeps it). Buildings go along the tiers that are on.</div>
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
				<label title="When no road is near the point, make a road from the point to the nearest road (a road shape with cut and fill)"><input type="checkbox" checked={s.connect} onChange={(e) => set({ connect: e.target.checked })} />Connect to the nearest road</label>
				{s.connect && (
					<label className="field-row" title="The road type of the connector road">Road ID
						<select value={s.connectId} onChange={(e) => set({ connectId: Number(e.target.value) })}>
							{!ids.includes(s.connectId) && <option value={s.connectId}>Select</option>}
							{ids.map((id) => <option key={id} value={id}>{id}</option>)}
						</select>
					</label>
				)}
			</Fold>
			<Fold id="settle.plots" label="Plots">
				{num("Gap m", "gap", "The smallest gap between two buildings", 0.5)}
				{num("Gap random + m", "gapVary", "A random part added to the gap", 0.5)}
				{num("Setback m", "setback", "Distance from the road edge to the front of a building", 0.5)}
				{num("Setback random ± m", "setbackVary", "A random change of the setback", 0.5)}
				{num("Random turn ± °", "turn", "A random turn of each building", 1)}
				{num("Max slope °", "maxSlope", "No building on steeper ground", 1)}
				<label><input type="checkbox" checked={s.both} onChange={(e) => set({ both: e.target.checked })} />Both sides of the road</label>
			</Fold>
			<Fold id="settle.yards" label="Compounds and props">
				{pct("Compounds %", "compound", "The part of the buildings with a fenced yard (the gate is on the road side)")}
				{num("Yard back m", "yardBack", "The yard behind the building", 1)}
				{num("Yard side m", "yardSide", "The yard at each side of the building", 1)}
				{num("Gate m", "gate", "The width of the gap in the front fence", 0.5)}
				<label title="The fence pieces stand straight up, with no tilt or roll. Clear it to turn the pieces to the slope of the terrain."><input type="checkbox" checked={s.fenceUpright} onChange={(e) => set({ fenceUpright: e.target.checked })} />Fences: no tilt or roll</label>
				{num("Props min", "propsMin", "Props for each building (in its yard, else near it)")}
				{num("Props max", "propsMax", "Props for each building")}
				{num("Prop distance m", "propDist", "Props of a building without a yard go within this distance", 1)}
			</Fold>
			<Fold id="settle.ground" label="Terrain and mask">
				<label><input type="checkbox" checked={s.flatten} onChange={(e) => set({ flatten: e.target.checked })} />Flatten under the buildings</label>
				{num("Flat margin m", "margin", "The flat pad is larger than the footprint by this distance", 0.5)}
				{num("Feather m", "feather", "The flat pad falls to the terrain across this distance (also for the connector road)", 1)}
				{layer("Yard layer", "yardColor", "Mask layer for the yards (and the pads of the buildings without a yard)")}
				{layer("Road layer", "roadColor", "Mask layer for the connector road")}
				{num("Clear m", "clear", "Delete the objects that are there within this distance of each new object (visible layers that are not locked)", 0.5)}
			</Fold>
			<div className="foot">
				{st.editing !== undefined && <div className="muted">Editing {st.ed.store.fills[st.editing]?.name}: Commit replaces it.</div>}
				<div className="muted">{st.result ? `${st.result.houses.length} buildings, ${st.result.yards.length} compounds, ${st.result.fences.length} fence pieces, ${st.result.props.length} props` : "Click a point in the view."}</div>
				<div className="row wrap">
					<button disabled={busy || !st.point} onClick={() => run(() => st.generate(st.point, (Math.random() * 2 ** 31) >>> 0))} title="A new plan at the same point with a new seed"><Icon name="refresh-line" /> Generate again</button>
					<button disabled={busy || !st.result?.houses.length} onClick={() => run(async () => onError(await st.commit()))} title="Put the settlement on the map (one undo step)"><Icon name="check-line" /> Commit</button>
				</div>
			</div>
		</>
	);
}

// The footprint mode (Shapes tab, Buildings): a building of the nearest size in each polygon of a shape group, with a preview.
function FootprintPanel({ st, busy, redraw, onError, run, set, list, setList, num, pct, layer }: {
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
	layer: (label: string, k: "yardColor" | "roadColor", title: string) => React.ReactNode;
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
				{num("Flat margin m", "margin", "The flat pad is larger than the footprint by this distance", 0.5)}
				{num("Feather m", "feather", "The flat pad falls to the terrain across this distance", 1)}
				{layer("Pad layer", "yardColor", "Mask layer under each building")}
				{num("Clear m", "clear", "Delete the objects that are there within this distance of each new building (visible layers that are not locked)", 0.5)}
			</Fold>
			<div className="foot">
				{st.editing !== undefined && <div className="muted">Editing {st.ed.store.fills[st.editing]?.name}: Commit replaces it.</div>}
				<div className="muted">{r ? `${r.houses.length} buildings, ${r.poor?.length ?? 0} random models, ${r.missed?.length ?? 0} footprints without a building, ${r.skipped ?? 0} parts without space` : "No plan."}</div>
				<div className="row wrap">
					<button disabled={busy} onClick={() => run(() => st.generate(st.point ?? [0, 0], (Math.random() * 2 ** 31) >>> 0))} title="A new plan with a new seed (other models of a near size)"><Icon name="refresh-line" /> Generate again</button>
					<button disabled={busy || !r?.houses.length} onClick={() => run(async () => onError(await st.commit()))} title="Put the buildings on the map (one undo step; a new layer)"><Icon name="check-line" /> Commit</button>
					<button disabled={busy} onClick={() => (st.setEnabled(false), redraw())} title="Stop: remove the preview"><Icon name="close-line" /> Stop</button>
				</div>
			</div>
		</>
	);
}
