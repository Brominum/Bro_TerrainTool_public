// Object fill panel: the recipe (models and weights), the mask layers, and the rules. The live preview shows
// a part of the fill near the camera, Preview all shows the full fill (see fillpreview.ts), and Place makes a fill layer.
import { useEffect, useMemo, useRef, useState } from "react";
import { useToolState } from "./toolstate";
import { OLD_RULES, speciesList } from "./fillrules";
import { PRESET_MAPS, presetLabel, presetModels, presetOf, presetRules, VEG_PRESETS } from "./vegpresets";
import { stem, vanillaKeys } from "./modeltree";
import { areaOutline, crownCircles, liveArea, modelCounts, recipeColors } from "./fillpreview";
import { Fold, Icon, NumInput, Slide } from "./ui";
import { ask, open, save } from "@tauri-apps/plugin-dialog";
import { fillEstimate, fillRun, readText, writeText, type FillResult, type FillSettings, type MaskInfo } from "./data";
import { sameModel, type Editor } from "./editor";
import { pickClick } from "./ModelPanel";
import { Obstacles } from "./obstacles";
import type { ShapeEditor } from "./shapeview";
import type { Viewer } from "./viewer";
import type { Say } from "./messages";

// Largest object count without a question to the user.
const LIMIT = 2_000_000;

export type Rules = Omit<FillSettings, "weights" | "scales" | "colors" | "avoid" | "lines" | "rings" | "sizes" | "crowns" | "tiers" | "species">;

export const DEFAULTS: Rules = { density: 100, spacing: 3, randomYaw: true, scale: [1, 1], tilt: false, lean: 0, seed: 1, inset: 0, feather: 0, noiseScale: 50, noise: 0, maxSlope: 90, minHeight: -1000, maxHeight: 10000, noWater: true, gap: 1, shapeGap: 2, ownSize: true, crownSpacing: true, overlap: 0.35, patches: 0.8, patchSize: 50, edgeBushes: 2, edgeWidth: 15 };

// One model of the recipe. Without `scale`, its scale is 1.
export interface RecipeModel {
	name: string;
	weight: number;
	scale?: number;
}

// What a fill keeps away from: the objects in the visible layers, and the shapes in the visible shape groups.
export interface Avoid {
	objects: boolean;
	shapes: boolean;
}

// Run a fill: estimate the count, ask above the limit, then place the objects. Returns null when the user stops it.
// models: the recipe models (for their sizes). polygon: the area in local meters (a shape) instead of the mask layers.
// skipShape: the shape of the polygon, which is not an obstacle.
// live: only the objects in this rectangle (west, south, east, north), for the live preview. It looks only at the map objects near it.
// Avoid objects: the objects with faces (rocks, buildings) are a filter after the fill: no new object in or under their faces within
// the gap (see obstacles.ts). The trees, bushes, and models that do not load go to the core as rectangles (see Editor.footprints).
export async function runFill(ed: Editor, se: ShapeEditor | null | undefined, settings: FillSettings, models: string[], avoid: Avoid, polygon?: number[][], skipShape?: number, live?: { area: number[]; ids: number[] }): Promise<FillResult | null> {
	const shapes = avoid.shapes && se ? se.avoidShapes(skipShape) : { lines: [], rings: [] };
	const obs = avoid.objects ? await Obstacles.make(ed, { objects: true, plants: false, skip: new Set(), gap: Math.max(0, settings.gap), lines: [], rings: [], shapeGap: 0, ids: live?.ids }) : undefined;
	const rects = obs ? await ed.footprints((id) => !obs.withFaces.has(ed.store.model[id]), live?.ids) : [];
	const s: FillSettings = { ...settings, ...shapes, avoid: rects, sizes: settings.ownSize ? (await ed.modelSizes(models)).map((z, i) => z.map((v) => v * (settings.scales[i] ?? 1))) : [], ...(await crownsOf(ed, settings, models)), window: live?.area };
	let limit = LIMIT;
	const n = live ? 0 : await fillEstimate(s, polygon);
	if (n > LIMIT) {
		if (!(await ask(`The fill can make up to ${Math.round(n).toLocaleString()} objects. The limit is ${LIMIT.toLocaleString()}. Continue without the limit?`, { title: "Object fill", kind: "warning" }))) return null;
		limit = Number.MAX_SAFE_INTEGER;
	}
	const r = await fillRun(s, limit, polygon);
	return obs ? keep(r, (x, y) => !obs.blocked(x, y, ed.ground(x, y))) : r;
}

// The crown radii (with the scale of each model), the tiers, and the species of the recipe models, when the settings use them.
export async function crownsOf(ed: Editor, s: FillSettings, models: string[]): Promise<Pick<FillSettings, "crowns" | "tiers" | "species">> {
	return s.crownSpacing ? { crowns: (await ed.crownRadii(models)).map((r, i) => r * (s.scales[i] ?? 1)), tiers: await ed.fillTiers(models, s.scales), species: speciesList(models) } : { crowns: [], tiers: [], species: [] };
}

// The objects of a fill result at the points that pass the test.
function keep(r: FillResult, ok: (x: number, y: number) => boolean): FillResult {
	const values = new Float32Array(r.count * 7);
	const entries = new Uint32Array(values.buffer);
	let n = 0;
	for (let i = 0; i < r.count; i++) {
		const o = i * 7;
		if (!ok(r.values[o], r.values[o + 1])) continue;
		values.set(r.values.subarray(o, o + 6), n * 7);
		entries[n * 7 + 6] = r.entries[o + 6];
		n++;
	}
	return { count: n, truncated: r.truncated, missed: r.missed, values: values.subarray(0, n * 7), entries: entries.subarray(0, n * 7) };
}

// The text about the objects that found no place, or "" when nearly all of the density is there.
export function missedText(r: FillResult): string {
	const all = r.count + r.missed;
	return r.missed > all * 0.02 ? `${r.missed.toLocaleString()} more objects (${Math.round((r.missed / all) * 100)} % of the density) found no free place. Use a smaller density, a smaller spacing, or more crown overlap.` : "";
}

// The recipe of the fill panel, for the scatter brush and the polygon scatter of a shape.
export interface Recipe {
	settings: FillSettings;
	models: string[];
	avoid: boolean;
	avoidShapes: boolean;
}

// modelKeys: the models of the model list, for the check of a preset.
// active: the panel shows and no tool uses the view, so the live preview can run.
export function FillPanel({ ed, se, viewer, mask, shown, picked = [], active, modelKeys, onError, onDone, recipe }: { ed: Editor; se?: ShapeEditor | null; viewer: Viewer; mask?: MaskInfo; shown?: string; picked?: string[]; active: boolean; modelKeys?: { current: Set<string> }; onError: Say; onDone: () => void; recipe?: { current: () => Recipe } }) {
	// The recipe and the rules stay (also in the project file, see toolstate.ts).
	const [models, setModels] = useToolState<RecipeModel[]>("fill.models", []);
	const [colors, setColors] = useToolState<number[]>("fill.colors", []);
	const [rules, setRules] = useToolState<Rules>("fill.rules", DEFAULTS);
	const [avoid, setAvoid] = useToolState("fill.avoid", true);
	const [avoidShapes, setAvoidShapes] = useToolState("fill.avoidShapes", false);
	const [target, setTarget] = useToolState<"new" | "current">("fill.target", "new");
	// The shown preview. live: the rectangle of the live preview, else it is the full fill.
	const [preview, setPreview] = useState<{ r: FillResult; s: FillSettings; counts: number[]; live?: number[] } | null>(null);
	const [view, setView] = useToolState("fill.view", { models: true, circles: true });
	const [live, setLive] = useToolState("fill.live", { on: true, size: 400 });
	// After Place, the live preview waits for the next change of the user (else it shows more objects between the new ones).
	const [paused, setPaused] = useState(false);
	const [liveError, setLiveError] = useState("");
	const [busy, setBusy] = useState("");
	// Selected rows of the recipe (Shift or Ctrl+click), to remove them together.
	const [sel, setSel] = useState<string[]>([]);
	const [lastSel, setLastSel] = useState<string>();
	// The models to add: the selected models of the model panel, else the model of the preview.
	const toAdd = (picked.length ? picked : shown ? [shown] : []).filter((n) => !models.some((m) => sameModel(m.name, n)));
	// Add models with weight 1. The model that follows the mouse for a look on the terrain goes away.
	const add = (names: string[]) => {
		const all = [...models];
		for (const name of names) if (!all.some((m) => sameModel(m.name, name))) all.push({ name, weight: 1 });
		if (ed.placing) ed.startPlace(null);
		if (all.length === models.length) return onError("The recipe has these models already.");
		setModels(all);
		changed();
	};
	const settings = (): FillSettings => ({ ...rules, weights: models.map((m) => m.weight), scales: models.map((m) => m.scale ?? 1), colors, avoid: [], lines: [], rings: [], sizes: [], crowns: [], tiers: [], species: [] });
	// A file name that is in more than one folder is the vanilla model.
	const names = () => vanillaKeys(models.map((m) => m.name), modelKeys?.current ?? new Set());
	if (recipe) recipe.current = () => ({ settings: settings(), models: names(), avoid, avoidShapes });
	const fill = (s: FillSettings) => runFill(ed, se, s, names(), { objects: avoid, shapes: avoidShapes });
	const set = (change: Partial<Rules>) => {
		setRules({ ...rules, ...change });
		changed();
	};
	const clear = () => {
		setPreview(null);
		viewer.setFillPreview(null);
	};
	// A change of the recipe or the settings: the full preview is not correct now. The live preview stays until the next one is ready.
	const changed = () => {
		setPaused(false);
		if (!preview?.live) clear();
	};
	const show = async (r: FillResult, s: FillSettings, area?: number[]) => {
		const height = (x: number, y: number) => viewer.meshHeightAt(x, y);
		const circles = crownCircles(r, await ed.crownRadii(names()), recipeColors(names()), height, (x, y) => viewer.meshSlopeAt(x, y));
		const store = await ed.fillStore(r, names());
		setPreview({ r, s, counts: modelCounts(r, models.length), live: area });
		await viewer.setFillPreview({ store, circles, outline: area && areaOutline(area, height) });
	};
	// The preview is for the map at its time: a change of the objects, the terrain, the mask, or the model library makes it wrong.
	useEffect(() => {
		if (preview && !preview.live) clear();
	}, [ed.version, ed.store, ed.lib, mask]);
	useEffect(() => viewer.showFillPreview(view.models, view.circles), [view]);
	// The live preview: the fill of a square around the middle of the view, a short time after the last change or camera move.
	const ready = !!mask && models.length > 0 && colors.length > 0;
	const liveOn = active && live.on && ready && !paused && !busy && !(preview && !preview.live);
	const [area, setArea] = useState<number[]>();
	useEffect(() => {
		if (!liveOn) return;
		const look = () => {
			const t = viewer.terrain;
			if (!t) return;
			const size = Math.min(2000, Math.max(100, live.size));
			const a = liveArea(viewer.lookPoint(size / 2), size, [t.ncols * t.cell, t.nrows * t.cell]);
			setArea((old) => (old?.join() === a.join() ? old : a));
		};
		look();
		const timer = window.setInterval(look, 300);
		return () => window.clearInterval(timer);
	}, [liveOn, live.size]);
	const liveKey = JSON.stringify([rules, models, colors, avoid, avoidShapes, area]);
	// One live fill at a time. A change during a fill starts one more fill after it, with the last settings. So the preview follows a
	// slider while the user drags it.
	const liveFill = useRef<() => Promise<void>>(undefined);
	const isOn = useRef(false);
	isOn.current = liveOn;
	liveFill.current = async () => {
		if (!liveOn || !area) return;
		try {
			const s = settings();
			// The objects up to 60 m outside the square can still be in it with a part.
			const ids = avoid ? viewer.idsNear([area[0] - 60, area[1] - 60, area[2] + 60, area[3] + 60]) : [];
			const r = await runFill(ed, se, s, names(), { objects: avoid, shapes: avoidShapes }, undefined, undefined, { area, ids });
			if (r && isOn.current) await show(r, s, area);
			setLiveError("");
		} catch (e) {
			setLiveError(String(e));
		}
	};
	const running = useRef(false);
	const again = useRef(false);
	useEffect(() => {
		if (!liveOn) return;
		again.current = true;
		if (running.current) return;
		running.current = true;
		(async () => {
			while (again.current) {
				again.current = false;
				await liveFill.current!();
				// Let the panel draw, so that the next fill has the last settings.
				await new Promise((r) => setTimeout(r, 10));
			}
			running.current = false;
		})();
	}, [liveOn, liveKey, ed.version, ed.store, ed.lib, mask]);
	useEffect(() => {
		if (!liveOn && preview?.live) clear();
	}, [liveOn, preview]);
	const job = async (label: string, f: () => Promise<void>) => {
		setBusy(label);
		onError("");
		try {
			await f();
		} catch (e) {
			onError(String(e), "error");
		} finally {
			setBusy("");
		}
	};
	const doPreview = () =>
		job("Filling", async () => {
			const s = settings();
			const r = await fill(s);
			if (r) await show(r, s);
		});
	const commit = () =>
		job("Placing objects", async () => {
			// The live preview is only a part of the fill.
			let p = preview?.live ? null : preview;
			if (!p) {
				const s = settings();
				const r = await fill(s);
				if (!r) return;
				p = { r, s, counts: [] };
			}
			const st = ed.store;
			if (target === "current" && !st.layers[ed.activeLayer]) throw "select a layer first";
			const added = target === "new" ? ed.newLayer(st.newLayerName()) : undefined;
			const layer = added?.layer ?? ed.activeLayer;
			await ed.applyFill(p.r, { name: `fill ${st.fills.length + 1}`, layer, settings: p.s, models: names(), avoid, avoidShapes }, added?.flip);
			clear();
			setPaused(true);
			onDone();
			const missed = missedText(p.r);
			if (missed) onError(`${p.r.count.toLocaleString()} objects placed. ${missed}`, "warning");
		});
	// The recipe file keeps the layer names, not the palette indices, so that it works with another mask.
	const saveRecipe = async () => {
		const path = await save({ defaultPath: "recipe.json", filters: [{ name: "Recipe", extensions: ["json"] }] });
		if (!path) return;
		const layers = colors.map((c) => mask?.names[c] ?? "");
		await writeText(path, JSON.stringify({ models, layers, avoidObjects: avoid, avoidShapes, ...rules }, null, "\t")).catch((e) => onError(String(e), "error"));
	};
	// Vegetation presets: the models and the rules of a preset replace the recipe. The recipe before it can come back.
	const modelColors = useMemo(() => recipeColors(models.map((m) => m.name)), [models]);
	const [before, setBefore] = useState<{ models: RecipeModel[]; rules: Rules } | null>(null);
	const preset = useMemo(() => presetOf(models, rules), [models, rules]);
	const usePreset = (i: number) => {
		const p = VEG_PRESETS[i];
		if (!p) return;
		// Only a recipe of the user is kept, not another preset.
		if (models.length && preset < 0) setBefore({ models, rules });
		if (ed.placing) ed.startPlace(null);
		setModels(presetModels(p));
		setRules(presetRules(p, rules));
		setSel([]);
		changed();
		const known = new Set([...(modelKeys?.current ?? [])].map(stem));
		const missing = p.models.filter(([n]) => !known.has(stem(n)));
		if (modelKeys && missing.length) onError(`${presetLabel(p)}: ${missing.length} of ${p.models.length} models are not in the model list. Add P:\\a3 to the asset folders (Assets).`, "warning");
	};
	const loadRecipe = async () => {
		const path = await open({ multiple: false, directory: false, filters: [{ name: "Recipe", extensions: ["json"] }] });
		if (typeof path !== "string") return;
		try {
			const j = JSON.parse(await readText(path));
			const { models: m, layers, avoidObjects, avoidShapes: shapes, ...r } = j;
			setModels(m ?? []);
			setAvoid(avoidObjects ?? true);
			setAvoidShapes(shapes ?? false);
			// An old recipe file does not have the new rules: they are off.
			setRules({ ...DEFAULTS, ...OLD_RULES, ...r });
			const found = (layers ?? []).map((n: string) => mask?.names.indexOf(n) ?? -1);
			setColors(found.filter((i: number) => i >= 0));
			if (found.includes(-1)) onError(`Recipe layers not in the open mask: ${(layers as string[]).filter((_, i) => found[i] < 0).join(", ")}`, "warning");
			changed();
		} catch (e) {
			onError(`${path}: ${e}`, "error");
		}
	};
	const num = (label: string, key: keyof Rules, title: string) => (
		<label className="field-row" title={title}>
			{label}
			<NumInput value={rules[key] as number} onChange={(v) => set({ [key]: v })} />
		</label>
	);
	const slide = (label: string, key: keyof Rules, title: string, o: Omit<Parameters<typeof Slide>[0], "label" | "title" | "value" | "onChange">, k = 1) => <Slide label={label} title={title} {...o} value={+((rules[key] as number) * k).toFixed(4)} onChange={(v) => set({ [key]: v / k })} />;
	// A value that the settings keep as a fraction.
	const percent = (label: string, key: keyof Rules, title: string, to = 100, max = to) => slide(label, key, title, { to, step: 5, min: 0, max }, 100);
	const check = (label: string, key: keyof Rules, title: string) => (
		<label title={title}><input type="checkbox" checked={rules[key] as boolean} onChange={(e) => set({ [key]: e.target.checked })} />{label}</label>
	);
	return (
		<div className="fill">
			<Fold id="fill.layers" label="Mask layers to fill" open>
				{!mask && <div className="muted">Open a mask first (Map tab, Mask).</div>}
				{mask?.colors.map((c, i) => (
					<label key={i} className="row">
						<input type="checkbox" checked={colors.includes(i)} onChange={(e) => {
							setColors(e.target.checked ? [...colors, i] : colors.filter((x) => x !== i));
							changed();
						}} />
						<span className="swatch" style={{ background: `rgb(${c.join(",")})` }} />
						<span className="name">{mask.names[i]}</span>
					</label>
				))}
			</Fold>
			<Fold id="fill.models" label="Models" open>
				<div className="row">
					<select aria-label="Vegetation preset" value={preset < 0 ? "" : preset} title="The plants of a vanilla map or of a region of the world, with the density, the spacing, the patches, and the clumps. It replaces the models and the settings of the recipe. The mask layers, the limits of the area, and the distances to objects stay. Change all values after that as you like." onChange={(e) => usePreset(Number(e.target.value))}>
						<option value="" disabled>Vegetation preset...</option>
						{PRESET_MAPS.map((m) => (
							<optgroup key={m} label={m}>
								{VEG_PRESETS.map((p, i) => p.map === m && <option key={i} value={i}>{presetLabel(p)}</option>)}
							</optgroup>
						))}
					</select>
					{before && preset >= 0 && <button title="Put back the recipe that you had before the preset" onClick={() => {
						setModels(before.models);
						setRules(before.rules);
						setBefore(null);
						changed();
					}}><Icon name="arrow-go-back-line" /> My recipe</button>}
				</div>
				{preset >= 0 && <div className="muted">{`About ${VEG_PRESETS[preset].plants} plants for each hectare${VEG_PRESETS[preset].region ? "" : `, as on ${VEG_PRESETS[preset].map}`}. The density is larger because the clumps remove some of the plants.`}</div>}
				<div className="muted">Click a model in the model list to see it on the terrain (without an active tool). A click in the view places it.</div>
				{models.length > 0 && <div className="row fill-head muted"><span className="name" /><span>Weight</span><span>Scale</span><span /></div>}
				{models.map((m, i) => (
					<div key={m.name} className={`row fill-model${sel.includes(m.name) ? " active" : ""}`}>
						<span className="swatch" style={{ background: modelColors[i] }} title="The color of the crown circles in the preview. The versions of a species have the same color." />
						<span className="name" title={`${m.name}. Click selects, Ctrl+click and Shift+click select more.`} onClick={(e) => {
							setSel(pickClick(models.map((x) => x.name), sel, lastSel, m.name, e));
							setLastSel(m.name);
						}}>{m.name}</span>
						{preview && <span className="muted" title={preview.live ? "Objects of this model in the live area" : "Objects of this model in the preview"}>{(preview.counts[i] ?? 0).toLocaleString()}</span>}
						<NumInput min={0} step={1} value={m.weight} title="Weight. A model with weight 2 is used two times as often as a model with weight 1." onChange={(v) => {
							setModels(models.map((x, k) => (k === i ? { ...x, weight: v } : x)));
							changed();
						}} />
						<NumInput min={0.05} max={20} step={0.05} value={m.scale ?? 1} title="Scale of this model. It multiplies the random scale (Scale and rotation)." onChange={(v) => {
							setModels(models.map((x, k) => (k === i ? { ...x, scale: v === 1 ? undefined : v } : x)));
							changed();
						}} />
						<button title="Remove" onClick={() => {
							setModels(models.filter((_, k) => k !== i));
							changed();
						}}>x</button>
					</div>
				))}
				<div className="row wrap">
					<button disabled={!toAdd.length} title="Add the models that you picked in the model list (Ctrl+click or Shift+click there picks more)" onClick={() => add(toAdd)}>{toAdd.length > 1 ? `Add ${toAdd.length} models` : toAdd.length ? `Add ${toAdd[0]}` : "Pick models in the model list"}</button>
					<button disabled={!ed.selection.size} title="Add the models of the objects that you selected in the view. For example: place some trees, look at them, delete the ones that you do not want, then select the others and click here." onClick={() => add(ed.selectedModels())}>Add selected objects</button>
					{sel.length > 0 && (
						<button title="Remove the selected models from the recipe" onClick={() => {
							setModels(models.filter((m) => !sel.includes(m.name)));
							setSel([]);
							changed();
						}}>{`Remove ${sel.length}`}</button>
					)}
				</div>
				<div className="row">
					<button onClick={saveRecipe}><Icon name="save-line" /> Save recipe</button>
					<button onClick={loadRecipe}><Icon name="folder-open-line" /> Load recipe</button>
				</div>
			</Fold>
			<Fold id="fill.density" label="Density and spacing" open>
				{slide("Density /ha", "density", "Objects for each hectare (100 x 100 m)", { to: 2000, step: 5, min: 0, curve: 2 })}
				{check("Spacing from the crown size", "crownSpacing", "The distance between two objects comes from their crowns, so large trees get more space than small trees and bushes. The large trees go first, then the small trees, then the bushes. The smaller plants can stand under the crowns of the larger trees. Off: one spacing for all models.")}
				{rules.crownSpacing ? percent("Crown overlap %", "overlap", "How much the crowns of two trees can overlap: 0: the crowns only touch, 50: the distance is half of the two crown radii together. Bushes and small trees under a large tree keep only a small distance from its trunk.") : slide("Spacing m", "spacing", "Smallest distance between two objects of the fill", { to: 30, step: 0.5, min: 0, curve: 2 })}
			</Fold>
			<Fold id="fill.natural" label="Natural look">
				{rules.crownSpacing ? <>
					{percent("Patches %", "patches", "Each species grows in areas of its own, as in a natural forest. 0: the species mix at random. 100: only patches. The weights stay correct. The versions of a tree (for example t_piceaabies_2f and t_piceaabies_3s) are one species. The patches are among the plants of the same group: large trees, small trees, or bushes.")}
					{slide("Patch size m", "patchSize", "Size of the patches", { from: 10, to: 300, step: 5, min: 1, curve: 2 })}
					{percent("Edge bushes %", "edgeBushes", "More bushes at the edge of the mask layers or the polygon: 0 is off, 200 is three times the usual density at the edge. The large trees are fewer at the edge. The recipe must have bushes. Not for the scatter brush.", 500, 1000)}
					{slide("Edge width m", "edgeWidth", "The bushes fall to their usual density across this width", { from: 1, to: 60, step: 1, min: 1 })}
				</> : <div className="muted">For patches and edge bushes, select Spacing from the crown size.</div>}
				{percent("Clumps %", "noise", "Strength of the clump noise in percent: 0 is off (even spread), 100 is the strongest (dense clumps with gaps between them).")}
				{slide("Clump size m", "noiseScale", "Size of the clumps", { from: 5, to: 500, step: 5, min: 1, curve: 2 })}
				<label className="field-row" title="The same seed gives the same result">
					Seed
					<NumInput min={0} value={rules.seed} onChange={(v) => set({ seed: Math.floor(v) })} />
					<button onClick={() => set({ seed: Math.floor(Math.random() * 1e9) })}>New</button>
				</label>
			</Fold>
			<Fold id="fill.scale" label="Scale and rotation">
				<Slide label="Smallest scale" title="Each object gets a random scale from the smallest to the largest value" value={rules.scale[0]} from={0.5} to={2} step={0.05} min={0.01} onChange={(v) => set({ scale: [v, Math.max(v, rules.scale[1])] })} />
				<Slide label="Largest scale" title="Each object gets a random scale from the smallest to the largest value" value={rules.scale[1]} from={0.5} to={2} step={0.05} min={0.01} onChange={(v) => set({ scale: [Math.min(v, rules.scale[0]), v] })} />
				{check("Random yaw", "randomYaw", "Yaw from 0 to 360. Off: yaw 0.")}
				{check("Tilt to terrain", "tilt", "Pitch and roll follow the terrain slope.")}
				{slide("Lean °", "lean", "Each object leans in a random direction, from 0 to this angle (added to the terrain tilt). 0: upright. For example 3 to 5 for a forest.", { to: 20, step: 0.5, min: 0, max: 90 })}
			</Fold>
			<Fold id="fill.limits" label="Limits of the area">
				{slide("Inset m", "inset", "No objects nearer than this to the edge of the selected layers", { to: 50, step: 0.5, min: 0, curve: 2 })}
				{slide("Feather m", "feather", "The density falls to 0 across this width at the edge", { to: 100, step: 0.5, min: 0, curve: 2 })}
				{slide("Max slope °", "maxSlope", "No objects on a steeper terrain", { to: 90, step: 1, min: 0, max: 90 })}
				{num("Min height m", "minHeight", "No objects below this height")}
				{num("Max height m", "maxHeight", "No objects above this height")}
				{check("Not in water", "noWater", "No objects below sea level (0 m)")}
			</Fold>
			<Fold id="fill.avoid" label="Keep away from">
				<label title="Keep away from the objects in the visible layers. Rocks and buildings: their faces (not their box), so new objects go up to rock faces. Trees and bushes: a rectangle from their box (object fill), or their trunk (scatter brush)."><input type="checkbox" checked={avoid} onChange={(e) => {
					setAvoid(e.target.checked);
					changed();
				}} />Avoid objects</label>
				{slide("Gap m", "gap", "Extra distance to the existing objects", { to: 20, step: 0.5, min: 0 })}
				<label title="Keep away from the shapes in the visible shape groups: lines, roads (half the road width is added), points, and polygon edges. No objects inside polygons. The polygon of a polygon scatter is not an obstacle."><input type="checkbox" checked={avoidShapes} onChange={(e) => {
					setAvoidShapes(e.target.checked);
					changed();
				}} />Avoid shapes</label>
				{slide("Shape gap m", "shapeGap", "Distance to the shape lines (to the road edge for a road)", { to: 30, step: 0.5, min: 0 })}
				{check("Own size", "ownSize", "Add the size of each new object to the distances to the objects and the shapes: its crown radius, and the side movement of its top when it leans or tilts. So no crown goes into a building. Off: only the position of the new object keeps the distance.")}
			</Fold>
			<div className="fill-foot">
				<div className="row">
					<label title="Show the fill in the view while you change the settings: only in a square around the middle of the view (yellow outline). The square follows the camera."><input type="checkbox" checked={live.on} onChange={(e) => (setPaused(false), setLive({ ...live, on: e.target.checked }))} />Live preview</label>
					<label title="The preview shows the models near the camera, up to the draw distance"><input type="checkbox" checked={view.models} onChange={(e) => setView({ ...view, models: e.target.checked })} />Models</label>
					<label title="The preview shows a circle on the ground for each object, as large as its crown, in the color of its species. The map from above shows them best."><input type="checkbox" checked={view.circles} onChange={(e) => setView({ ...view, circles: e.target.checked })} />Crown circles</label>
				</div>
				{live.on && <Slide label="Live area m" title="Side of the square of the live preview. A larger square takes more time." value={live.size} from={100} to={2000} step={50} min={100} max={2000} curve={2} onChange={(v) => setLive({ ...live, size: v })} />}
				<div className="row">
					<label title="Place makes a new layer New Layer <n>"><input type="radio" checked={target === "new"} onChange={() => setTarget("new")} />New layer</label>
					<label title="Place puts the objects into the active layer (Layers list)"><input type="radio" checked={target === "current"} onChange={() => setTarget("current")} />Active layer</label>
				</div>
				<div className="row">
					<button disabled={!!busy || !ready} onClick={doPreview} title="Show the result of the full fill before you place it: the models near the camera, and a circle as large as the crown for each object"><Icon name="eye-line" /> Preview all</button>
					<button disabled={!!busy || !ready} onClick={commit} title="Put the objects of the full fill into the layer that is set above. One undo step."><Icon name="check-line" /> Place</button>
					<button disabled={!preview} onClick={() => (clear(), setPaused(true))} title="Remove the preview. The live preview comes back with the next change."><Icon name="close-line" /> Clear</button>
				</div>
				<div className="muted">{busy ? `${busy}...` : preview ? `${preview.r.count.toLocaleString()} objects ${preview.live ? "in the live area" : "in the preview"}` : live.on && paused && ready ? "The live preview starts again when you change a setting." : ""}</div>
				{preview && missedText(preview.r) && <div className="warn-text">{missedText(preview.r)}</div>}
				{liveOn && liveError && <div className="error">{liveError}</div>}
			</div>
		</div>
	);
}
