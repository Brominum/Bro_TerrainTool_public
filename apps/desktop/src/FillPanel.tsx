// Object fill panel: the recipe (models and weights), the mask layers, and the rules. Preview shows points, Place makes a fill layer.
import { useEffect, useState } from "react";
import { useToolState } from "./toolstate";
import { Icon } from "./ui";
import { ask, open, save } from "@tauri-apps/plugin-dialog";
import { fillEstimate, fillRun, readText, writeText, type FillResult, type FillSettings, type MaskInfo } from "./data";
import type { Editor } from "./editor";
import { pickClick } from "./ModelPanel";
import { Obstacles } from "./obstacles";
import type { ShapeEditor } from "./shapeview";
import type { Viewer } from "./viewer";
import type { Say } from "./messages";

// Largest object count without a question to the user.
const LIMIT = 2_000_000;

type Rules = Omit<FillSettings, "weights" | "colors" | "avoid" | "lines" | "rings" | "sizes">;

const DEFAULTS: Rules = { density: 100, spacing: 3, randomYaw: true, scale: [0.9, 1.1], tilt: false, lean: 0, seed: 1, inset: 0, feather: 0, noiseScale: 50, noise: 0, maxSlope: 90, minHeight: -1000, maxHeight: 10000, noWater: true, gap: 1, shapeGap: 2, ownSize: true };

// What a fill keeps away from: the objects in the visible layers, and the shapes in the visible shape groups.
export interface Avoid {
	objects: boolean;
	shapes: boolean;
}

// Run a fill: estimate the count, ask above the limit, then place the objects. Returns null when the user stops it.
// models: the recipe models (for their sizes). polygon: the area in local meters (a shape) instead of the mask layers.
// skipShape: the shape of the polygon, which is not an obstacle.
// Avoid objects: the objects with faces (rocks, buildings) are a filter after the fill: no new object in or under their faces within
// the gap (see obstacles.ts). The trees, bushes, and models that do not load go to the core as rectangles (see Editor.footprints).
export async function runFill(ed: Editor, se: ShapeEditor | null | undefined, settings: FillSettings, models: string[], avoid: Avoid, polygon?: number[][], skipShape?: number): Promise<FillResult | null> {
	const shapes = avoid.shapes && se ? se.avoidShapes(skipShape) : { lines: [], rings: [] };
	const obs = avoid.objects ? await Obstacles.make(ed, { objects: true, plants: false, skip: new Set(), gap: Math.max(0, settings.gap), lines: [], rings: [], shapeGap: 0 }) : undefined;
	const rects = obs ? await ed.footprints((id) => !obs.withFaces.has(ed.store.model[id])) : [];
	const s: FillSettings = { ...settings, ...shapes, avoid: rects, sizes: settings.ownSize ? await ed.modelSizes(models) : [] };
	const n = await fillEstimate(s, polygon);
	let limit = LIMIT;
	if (n > LIMIT) {
		if (!(await ask(`The fill can make up to ${Math.round(n).toLocaleString()} objects. The limit is ${LIMIT.toLocaleString()}. Continue without the limit?`, { title: "Object fill", kind: "warning" }))) return null;
		limit = Number.MAX_SAFE_INTEGER;
	}
	const r = await fillRun(s, limit, polygon);
	return obs ? keep(r, (x, y) => !obs.blocked(x, y, ed.ground(x, y))) : r;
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
	return { count: n, truncated: r.truncated, values: values.subarray(0, n * 7), entries: entries.subarray(0, n * 7) };
}

// The recipe of the fill panel, for the scatter brush and the polygon scatter of a shape.
export interface Recipe {
	settings: FillSettings;
	models: string[];
	avoid: boolean;
	avoidShapes: boolean;
}

export function FillPanel({ ed, se, viewer, mask, shown, picked = [], onError, onDone, recipe }: { ed: Editor; se?: ShapeEditor | null; viewer: Viewer; mask?: MaskInfo; shown?: string; picked?: string[]; onError: Say; onDone: () => void; recipe?: { current: () => Recipe } }) {
	// The recipe and the rules stay (also in the project file, see toolstate.ts).
	const [models, setModels] = useToolState<{ name: string; weight: number }[]>("fill.models", []);
	const [colors, setColors] = useToolState<number[]>("fill.colors", []);
	const [rules, setRules] = useToolState<Rules>("fill.rules", DEFAULTS);
	const [avoid, setAvoid] = useToolState("fill.avoid", true);
	const [avoidShapes, setAvoidShapes] = useToolState("fill.avoidShapes", false);
	const [target, setTarget] = useToolState<"new" | "current">("fill.target", "new");
	const [preview, setPreview] = useState<{ r: FillResult; s: FillSettings } | null>(null);
	const [busy, setBusy] = useState("");
	// Selected rows of the recipe (Shift or Ctrl+click), to remove them together.
	const [sel, setSel] = useState<string[]>([]);
	const [lastSel, setLastSel] = useState<string>();
	// The models to add: the selected models of the model panel, else the model of the preview.
	const toAdd = (picked.length ? picked : shown ? [shown] : []).filter((n) => !models.some((m) => m.name === n));
	const settings = (): FillSettings => ({ ...rules, weights: models.map((m) => m.weight), colors, avoid: [], lines: [], rings: [], sizes: [] });
	if (recipe) recipe.current = () => ({ settings: settings(), models: models.map((m) => m.name), avoid, avoidShapes });
	const names = () => models.map((m) => m.name);
	const fill = (s: FillSettings) => runFill(ed, se, s, names(), { objects: avoid, shapes: avoidShapes });
	const set = (change: Partial<Rules>) => {
		setRules({ ...rules, ...change });
		clear();
	};
	const clear = () => {
		setPreview(null);
		viewer.setPreview(null);
	};
	// The preview is for the map at its time: a change of the objects, the terrain, or the mask makes it wrong.
	useEffect(() => {
		if (preview) clear();
	}, [ed.version, ed.store, mask]);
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
			if (!r) return;
			viewer.setPreview(r.values, 7);
			setPreview({ r, s });
		});
	const commit = () =>
		job("Placing objects", async () => {
			let p = preview;
			if (!p) {
				const s = settings();
				const r = await fill(s);
				if (!r) return;
				p = { r, s };
			}
			const st = ed.store;
			if (target === "current" && !st.layers[ed.activeLayer]) throw "select a layer first";
			const added = target === "new" ? ed.newLayer(st.newLayerName()) : undefined;
			const layer = added?.layer ?? ed.activeLayer;
			await ed.applyFill(p.r, { name: `fill ${st.fills.length + 1}`, layer, settings: p.s, models: names(), avoid, avoidShapes }, added?.flip);
			clear();
			onDone();
		});
	// The recipe file keeps the layer names, not the palette indices, so that it works with another mask.
	const saveRecipe = async () => {
		const path = await save({ defaultPath: "recipe.json", filters: [{ name: "Recipe", extensions: ["json"] }] });
		if (!path) return;
		const layers = colors.map((c) => mask?.names[c] ?? "");
		await writeText(path, JSON.stringify({ models, layers, avoidObjects: avoid, avoidShapes, ...rules }, null, "\t")).catch((e) => onError(String(e), "error"));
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
			setRules({ ...DEFAULTS, ...r });
			const found = (layers ?? []).map((n: string) => mask?.names.indexOf(n) ?? -1);
			setColors(found.filter((i: number) => i >= 0));
			if (found.includes(-1)) onError(`Recipe layers not in the open mask: ${(layers as string[]).filter((_, i) => found[i] < 0).join(", ")}`, "warning");
			clear();
		} catch (e) {
			onError(`${path}: ${e}`, "error");
		}
	};
	const num = (label: string, key: keyof Rules, title: string, step = 1) => (
		<label className="field-row" title={title}>
			{label}
			<input type="number" step={step} value={rules[key] as number} onChange={(e) => set({ [key]: Number(e.target.value) || 0 })} />
		</label>
	);
	const check = (label: string, key: keyof Rules, title: string) => (
		<label title={title}><input type="checkbox" checked={rules[key] as boolean} onChange={(e) => set({ [key]: e.target.checked })} />{label}</label>
	);
	return (
		<div className="fill">
			{!mask && <div className="muted">Open a mask first (Map tab, Mask).</div>}
			{mask && <div className="muted">Mask layers to fill:</div>}
			{mask?.colors.map((c, i) => (
				<label key={i} className="row">
					<input type="checkbox" checked={colors.includes(i)} onChange={(e) => {
						setColors(e.target.checked ? [...colors, i] : colors.filter((x) => x !== i));
						clear();
					}} />
					<span className="swatch" style={{ background: `rgb(${c.join(",")})` }} />
					<span className="name">{mask.names[i]}</span>
				</label>
			))}
			<div className="muted">Models (weight):</div>
			{models.map((m, i) => (
				<div key={m.name} className={`row${sel.includes(m.name) ? " active" : ""}`}>
					<span className="name" title={`${m.name}. Click selects, Ctrl+click and Shift+click select more.`} onClick={(e) => {
						setSel(pickClick(models.map((x) => x.name), sel, lastSel, m.name, e));
						setLastSel(m.name);
					}}>{m.name}</span>
					<input type="number" min={0} step={1} value={m.weight} title="Weight. A model with weight 2 is used two times as often as a model with weight 1." onChange={(e) => {
						setModels(models.map((x, k) => (k === i ? { ...x, weight: Math.max(0, Number(e.target.value) || 0) } : x)));
						clear();
					}} />
					<button title="Remove" onClick={() => {
						setModels(models.filter((_, k) => k !== i));
						clear();
					}}>x</button>
				</div>
			))}
			<div className="row">
				<button disabled={!toAdd.length} title="Add the models that you picked in the model list (Ctrl+click or Shift+click there picks more)" onClick={() => {
					setModels([...models, ...toAdd.map((name) => ({ name, weight: 1 }))]);
					clear();
				}}>{toAdd.length > 1 ? `Add ${toAdd.length} models` : toAdd.length ? `Add ${toAdd[0]}` : "Pick models in the model list"}</button>
				{sel.length > 0 && (
					<button title="Remove the selected models from the recipe" onClick={() => {
						setModels(models.filter((m) => !sel.includes(m.name)));
						setSel([]);
						clear();
					}}>{`Remove ${sel.length}`}</button>
				)}
			</div>
			{num("Density /ha", "density", "Objects for each hectare (100 x 100 m)")}
			{num("Spacing m", "spacing", "Smallest distance between two objects of the fill", 0.5)}
			<label className="field-row" title="Random scale from the first to the second value">
				Scale
				<input type="number" step={0.05} value={rules.scale[0]} onChange={(e) => set({ scale: [Number(e.target.value) || 0, rules.scale[1]] })} />
				<input type="number" step={0.05} value={rules.scale[1]} onChange={(e) => set({ scale: [rules.scale[0], Number(e.target.value) || 0] })} />
			</label>
			{check("Random yaw", "randomYaw", "Yaw from 0 to 360. Off: yaw 0.")}
			{check("Tilt to terrain", "tilt", "Pitch and roll follow the terrain slope.")}
			{num("Lean °", "lean", "Each object leans in a random direction, from 0 to this angle (added to the terrain tilt). 0: upright. For example 3 to 5 for a forest.", 0.5)}
			{num("Inset m", "inset", "No objects nearer than this to the edge of the selected layers", 0.5)}
			{num("Feather m", "feather", "The density falls to 0 across this width at the edge", 0.5)}
			<label className="field-row" title="Strength of the clump noise in percent: 0 is off (even spread), 100 is the strongest (dense clumps with gaps between them).">
				Clumps %
				<input type="number" step={5} min={0} max={100} value={Math.round(rules.noise * 100)} onChange={(e) => set({ noise: Math.min(100, Math.max(0, Number(e.target.value) || 0)) / 100 })} />
			</label>
			{num("Clump size m", "noiseScale", "Size of the clumps", 5)}
			{num("Max slope °", "maxSlope", "No objects on a steeper terrain")}
			{num("Min height m", "minHeight", "No objects below this height")}
			{num("Max height m", "maxHeight", "No objects above this height")}
			{check("Not in water", "noWater", "No objects below sea level (0 m)")}
			<label title="Keep away from the objects in the visible layers. Rocks and buildings: their faces (not their box), so new objects go up to rock faces. Trees and bushes: a rectangle from their box (object fill), or their trunk (scatter brush)."><input type="checkbox" checked={avoid} onChange={(e) => {
				setAvoid(e.target.checked);
				clear();
			}} />Avoid objects</label>
			{num("Gap m", "gap", "Extra distance to the existing objects", 0.5)}
			<label title="Keep away from the shapes in the visible shape groups: lines, roads (half the road width is added), points, and polygon edges. No objects inside polygons. The polygon of a polygon scatter is not an obstacle."><input type="checkbox" checked={avoidShapes} onChange={(e) => {
				setAvoidShapes(e.target.checked);
				clear();
			}} />Avoid shapes</label>
			{num("Shape gap m", "shapeGap", "Distance to the shape lines (to the road edge for a road)", 0.5)}
			{check("Own size", "ownSize", "Add the size of each new object to the distances to the objects and the shapes: its crown radius, and the side movement of its top when it leans or tilts. So no crown goes into a building. Off: only the position of the new object keeps the distance.")}
			<label className="field-row" title="The same seed gives the same result">
				Seed
				<input type="number" value={rules.seed} onChange={(e) => set({ seed: Math.max(0, Math.floor(Number(e.target.value) || 0)) })} />
				<button onClick={() => set({ seed: Math.floor(Math.random() * 1e9) })}>New</button>
			</label>
			<label title="Place makes a new layer New Layer <n>"><input type="radio" checked={target === "new"} onChange={() => setTarget("new")} />Into a new layer</label>
			<label title="Place puts the objects into the active layer (Layers list)"><input type="radio" checked={target === "current"} onChange={() => setTarget("current")} />Into the active layer</label>
			<div className="row">
				<button disabled={!!busy || !mask || !models.length || !colors.length} onClick={doPreview} title="Show the objects as points"><Icon name="eye-line" /> Preview</button>
				<button disabled={!!busy || !mask || !models.length || !colors.length} onClick={commit} title="Put the objects into the layer that is set above. One undo step."><Icon name="check-line" /> Place</button>
				<button disabled={!preview} onClick={clear} title="Remove the preview points"><Icon name="close-line" /> Clear</button>
			</div>
			<div className="muted">{busy ? `${busy}...` : preview ? `${preview.r.count.toLocaleString()} objects in the preview` : ""}</div>
			<div className="row">
				<button onClick={saveRecipe}><Icon name="save-line" /> Save recipe</button>
				<button onClick={loadRecipe}><Icon name="folder-open-line" /> Load recipe</button>
			</div>
		</div>
	);
}
