// Shapes panel (property panel of the Shapes tab): the shape list, the selected shape (name, group, properties, spline), the shape actions,
// and the SHP file actions of the ribbon (shapeFiles). Positions are local meters; the SHP files use TB coordinates (local meters plus the map offset).
import { Icon, num } from "./ui";
import { Field } from "./fields";
import { keyText } from "./keys";
import { useState } from "react";
import { useToolState } from "./toolstate";
import { ask, open } from "@tauri-apps/plugin-dialog";
import { heightFlattenPolygons, heightRoad, maskBand, maskPolygon, shpRead, shpWrite, textureMean, type MaskInfo, type ShpKind, type ShpShape, type Terrain } from "./data";
import type { Editor } from "./editor";
import { missedText, runFill, type Recipe } from "./FillPanel";
import type { HeightBrush } from "./heightbrush";
import type { MaskView } from "./maskview";
import type { ShapeEditor } from "./shapeview";
import { newPower, polePlaces, POWER_SETS, spans } from "./powerline";
import { curve, newSpline, PRESETS, prop, roadId, shpPoints, toPixel, type Shape, type ShapeKind } from "./shapes";
import type { Say } from "./messages";

const KIND_SHP: Record<ShapeKind, ShpKind> = { line: "line", polygon: "polygon", point: "point" };

interface Props {
	// "list": the shape list (browser). "props": the selected shape (property panel).
	part: "list" | "props";
	se: ShapeEditor;
	ed: Editor;
	hb: HeightBrush;
	mv: MaskView;
	mask?: MaskInfo;
	terrain?: Terrain;
	// The model in the preview of the model panel.
	shown?: string;
	recipe: { current: () => Recipe };
	onError: Say;
	onBusy: (label: string) => void;
	// The mask changed (for the 3D overlay).
}

export function ShapesPanel({ part, se, ed, hb, mv, mask, terrain, shown, recipe, onError, onBusy }: Props) {
	const [, setTick] = useState(0);
	// Layer list: closed groups, the group being renamed, the last clicked shape (Shift+click range).
	const [closed, setClosed] = useState<Set<string>>(new Set());
	const [renaming, setRenaming] = useState<string | null>(null);
	const [lastPick, setLastPick] = useState<number | null>(null);
	// Order of the shapes in each layer: as made or imported, by name (numbers in the name count as numbers), or by point count (most first).
	const [sort, setSort] = useState<"list" | "name" | "points">("list");
	const offMap = se.offMap;
	const setOffMap = (m: typeof offMap) => ((se.offMap = m), redraw());
	// Road terrain: range from the centre (half the flat width), feather, smooth along, the grade limit and the cross slope (percent),
	// and `keepBuildings`: the ground under the buildings does not change.
	// Paint along a line: also the satellite image (`sat`), with the mean color of the road texture (`satRoad`) or with `satColor`.
	const [act, setAct] = useToolState("shapes.actions", { range: 5, feather: 6, smooth: 15, slope: 30, tilt: 5, keepBuildings: true, flatten: "", maskWidth: 6, maskFeather: 2, sat: false, satRoad: true, satColor: "#808080" });
	const s = se.shape(se.selected);
	// The list and the properties are two parts of this panel (left and right); the editor change makes both draw again.
	const redraw = () => (setTick((n) => n + 1), se.onChange?.());
	// Change the selected shape as one undo step. `objects`: its spline objects change too.
	const change = (f: (s: Shape) => void, objects = true) => {
		if (!s) return;
		se.edit((all) => {
			const x = all.find((x) => x.id === s.id);
			if (!x) return [];
			f(x);
			return objects ? [s.id] : [];
		});
	};
	// Bulk edit (more than one shape selected): the selected shapes, the property keys of all of them (first spelling, the case does not
	// count), and the new property row.
	const many = se.selectedShapes();
	const bulkKeys = [...new Map(many.flatMap((x) => x.props.map(([k]) => [k.toLowerCase(), k] as const))).values()];
	const [newProp, setNewProp] = useState({ k: "", v: "" });
	// The value of all selected shapes, or null when they do not have the same value.
	const common = (f: (x: Shape) => string | undefined): string | null => (many.every((x) => f(x) === f(many[0])) ? (f(many[0]) ?? "") : null);
	// Change all selected shapes as one undo step.
	const bulk = (f: (x: Shape) => void) => {
		const ids = new Set(many.map((x) => x.id));
		se.edit((all) => {
			for (const x of all) if (ids.has(x.id)) f(x);
			return [];
		});
	};
	const setProp = (x: Shape, k: string, v: string) => {
		const p = x.props.find((q) => q[0].toLowerCase() === k.toLowerCase());
		if (p) p[1] = v;
		else x.props.push([k, v]);
	};
	// A field that changes all selected shapes when it loses the focus or with Enter. `value` null: the values are mixed.
	const bulkInput = (id: string, value: string | null, set: (v: string) => void) => (
		<input key={`${id}|${many.map((x) => x.id).join(",")}|${ed.version}`} className="name" defaultValue={value ?? ""} placeholder={value === null ? "(mixed)" : ""} onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()} onBlur={(e) => {
			const v = e.target.value;
			if (v !== (value ?? "") && !(value === null && v === "")) set(v);
		}} />
	);
	const job = async (label: string, f: () => Promise<void>) => {
		onBusy(label);
		onError("");
		try {
			await f();
		} catch (e) {
			onError(String(e), "error");
		} finally {
			onBusy("");
			redraw();
		}
	};
	const pts = (x: Shape) => curve(x, 2);
	// The size of the map in meters.
	const mapSize = (): [number, number] => [terrain!.ncols * terrain!.cell, terrain!.nrows * terrain!.cell];
	// Paint the satellite image inside the selected polygon with the ground textures of the mask layers (Paint tab, texture size).
	const satInside = () =>
		job("Painting the satellite image", async () => {
			const z = mv.sat;
			if (!z || !terrain || !mask) throw "open a heightmap, a mask, and a satellite image first";
			await mv.satFromMask([pts(s!).map((p) => toPixel(p, mapSize(), z))]);
			await mv.idle();
		});
	// Lines: all selected lines (list selection and the selected shape), as one undo step with the satellite paint.
	const paintMask = () =>
		job("Painting the mask", async () => {
			if (!mask || !terrain) throw "open a mask and a heightmap first";
			const size = mapSize();
			const k = mask.width / size[0];
			const shapes = s!.kind === "polygon" ? [s!] : se.selectedShapes().filter((x) => x.kind === "line" && x.points.length > 1);
			// The satellite color of each line, before any paint (a line without a road type stops the action).
			const sat = act.sat && s!.kind === "line" ? mv.sat : undefined;
			const fixed = [1, 3, 5].map((i) => parseInt(act.satColor.slice(i, i + 2), 16));
			const means = new Map<string, number[]>();
			const colors: number[][] = [];
			for (const x of sat ? shapes : []) {
				if (!act.satRoad) {
					colors.push(fixed);
					continue;
				}
				const road = se.roads.get(roadId(x) ?? -1);
				if (!road?.texture) throw `${x.name} is not a road type of RoadsLib.cfg (property ID). Select a color for the satellite image.`;
				if (!means.has(road.texture)) means.set(road.texture, await textureMean(road.texture));
				colors.push(means.get(road.texture)!);
			}
			const depth = ed.depth;
			// In meters. The mask and the satellite image can have different sizes, so each image has its own pixel positions and scale.
			const [half, feather] = [act.maskWidth / 2, act.maskFeather];
			for (const [i, x] of shapes.entries()) {
				const line = pts(x);
				const p = line.map((q) => toPixel(q, size, mask));
				const r = x.kind === "polygon" ? await maskPolygon(p, mv.color) : await maskBand(p, half * k, feather * k, mv.color, (Math.random() * 2 ** 32) >>> 0);
				if (r) mv.maskChanged(r);
				if (sat) await mv.satBand(line.map((q) => toPixel(q, size, sat)), ((half + feather) * sat.width) / size[0], half + feather > 0 ? half / (half + feather) : 1, colors[i], false);
			}
			await mv.idle();
			ed.merge(depth);
		});
	const terrainAction = () =>
		job("Changing the terrain", async () => {
			const t = act.flatten.trim() === "" ? null : Number(act.flatten);
			// All selected shapes of the kind (list selection and the selected shape), as one undo step. One call for all of them: the core
			// makes the ground smooth between near shapes.
			const paths = se.selectedShapes().filter((x) => x.kind === s!.kind && x.points.length > 1).map(pts);
			// Keep the ground under the buildings near the roads. A road can change the ground up to 1.4 x the feather from it (a bend).
			const keep = s!.kind === "polygon" || !act.keepBuildings ? [] : await ed.buildingsNear(paths, (act.range + act.feather) * 1.4 + 20);
			const r = s!.kind === "polygon" ? await heightFlattenPolygons(paths, t, act.feather) : await heightRoad(paths, act.range * 2, act.feather, act.smooth, act.slope / 100, act.tilt / 100, keep);
			if (r) await hb.finish(r);
		});
	const scatter = () =>
		job("Filling", async () => {
			const rc = recipe.current();
			if (!rc.models.length) throw "add models to the recipe in the Object fill panel first";
			const r = await runFill(ed, se, rc.settings, rc.models, { objects: rc.avoid, shapes: rc.avoidShapes }, pts(s!), s!.id);
			if (!r) return;
			if (!ed.store.layers[ed.activeLayer] || ed.store.layers[ed.activeLayer].deleted) throw "select a layer first";
			await ed.applyFill(r, { name: `scatter: ${s!.name}`, layer: ed.activeLayer, settings: rc.settings, models: rc.models, avoid: rc.avoid, avoidShapes: rc.avoidShapes });
			const missed = missedText(r);
			if (missed) onError(`${r.count.toLocaleString()} objects placed. ${missed}`, "warning");
		});
	const moveOffMap = () => {
		const offMap = se.offMap;
		if (!offMap) return;
		const ids = new Set(offMap.ids);
		se.edit((all) => {
			for (const x of all) if (ids.has(x.id)) x.points = x.points.map((p) => [p[0] + offMap.dx, p[1] + offMap.dy]);
			return [...ids];
		});
		se.offMap = null;
		redraw();
	};
	const live = se.shapes.filter((x) => !x.deleted);
	const groups = [...new Set(live.map((x) => x.group))];
	const inGroup = (g: string) => {
		const items = live.filter((x) => x.group === g);
		if (sort === "name") items.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
		if (sort === "points") items.sort((a, b) => b.points.length - a.points.length);
		return items;
	};
	const flipSet = <T,>(set: Set<T>, k: T) => {
		const n = new Set(set);
		if (!n.delete(k)) n.add(k);
		return n;
	};
	const flipIn = <T,>(set: Set<T>, k: T) => {
		if (!set.delete(k)) set.add(k);
	};
	const rename = (from: string, to: string) => {
		setRenaming(null);
		se.renameGroup(from, to.trim());
		redraw();
	};
	const deleteGroup = async (g: string, items: Shape[]) => {
		if (!(await ask(`Delete the layer ${g} and its ${items.length} shapes? ${keyText("edit.undo")} gives them back.`, { title: "Delete layer", kind: "warning" }))) return;
		se.removeMany(items.map((x) => x.id));
		if (se.activeGroup === g) se.activeGroup = null;
		redraw();
	};
	// Click: select one shape. Ctrl+click: add or remove. Shift+click: the range in the list from the last clicked shape.
	const pickShape = (x: Shape, e: { ctrlKey: boolean; shiftKey: boolean }) => {
		const flat = groups.flatMap((g) => (closed.has(g) ? [] : inGroup(g).map((y) => y.id)));
		if (e.shiftKey && lastPick !== null && flat.includes(lastPick)) {
			const [a, b] = [flat.indexOf(lastPick), flat.indexOf(x.id)].sort((p, q) => p - q);
			for (const id of flat.slice(a, b + 1)) se.picked.add(id);
		} else if (e.ctrlKey) {
			flipIn(se.picked, x.id);
		} else {
			se.picked.clear();
			se.picked.add(x.id);
		}
		// Ctrl+click on a selected shape removes it from the selection.
		if (se.picked.has(x.id)) se.selected = x.id;
		else if (se.selected === x.id) se.selected = [...se.picked].pop() ?? null;
		se.point = null;
		setLastPick(x.id);
		se.draw();
		redraw();
	};
	return (
		<div className="shapes">
			{part === "list" && <>
			{se.roadsPath && <div className="muted" title={se.roadsPath}>Roads: {se.roadsPath.split(/[\\/]/).pop()} ({se.roads.size} types)</div>}
			{offMap && (
				<div className="offmap">
					<b>Imported shapes are off the map</b>
					<div className="muted">Box {offMap.box.map((v) => Math.round(v)).join(", ")} m (local). The map is 0 to {terrain ? terrain.ncols * terrain.cell : 0} m. Proposed move: the center of the box to the map center, in whole kilometers.</div>
					<label className="field-row">Move X m {num(offMap.dx, (v) => setOffMap({ ...offMap, dx: v }), 1000)}</label>
					<label className="field-row">Move Y m {num(offMap.dy, (v) => setOffMap({ ...offMap, dy: v }), 1000)}</label>
					<div className="row wrap">
						<button onClick={moveOffMap} title="Move the imported shapes (one undo step)"><Icon name="drag-move-line" /> Move</button>
						<button onClick={() => setOffMap(null)} title="Keep the shapes where they are">Keep</button>
					</div>
				</div>
			)}
			<div className="row">
				<b>Layers</b>
				<label className="muted" title="The order of the shapes in each layer">Sort <select value={sort} onChange={(e) => setSort(e.target.value as typeof sort)}>
					<option value="list">As made</option>
					<option value="name">Name</option>
					<option value="points">Points</option>
				</select></label>
			</div>
			<div className="list shape-list">
				{groups.flatMap((g) => {
					const items = inGroup(g);
					const isOpen = !closed.has(g);
					const hidden = se.hidden.has(g);
					const locked = se.locked.has(g);
					return [
						<div key={`g:${g}`} className={`row${se.activeGroup === g ? " active" : ""}`}>
							<button className="icon" title={isOpen ? "Hide the shape list" : "Show the shapes"} onClick={() => setClosed(flipSet(closed, g))}><Icon name={isOpen ? "arrow-down-s-line" : "arrow-right-s-line"} /></button>
							<button className="icon" title={hidden ? "Hidden (click to show)" : "Visible (click to hide)"} onClick={() => (flipIn(se.hidden, g), se.draw(), redraw())}><Icon name={hidden ? "eye-off-line" : "eye-line"} /></button>
							<button className="icon" title={locked ? "Locked (click to unlock)" : "Not locked (click to lock)"} onClick={() => (flipIn(se.locked, g), redraw())}><Icon name={locked ? "lock-line" : "lock-unlock-line"} /></button>
							{renaming === g ? (
								<input className="name" autoFocus defaultValue={g} onBlur={(e) => rename(g, e.target.value)} onKeyDown={(e) => {
									if (e.key === "Enter") rename(g, e.currentTarget.value);
									if (e.key === "Escape") setRenaming(null);
								}} />
							) : (
								<span className="name" title="Click: make this the active layer (new shapes go into it; click again for the default). Double-click: rename." onClick={() => ((se.activeGroup = se.activeGroup === g ? null : g), redraw())} onDoubleClick={() => setRenaming(g)}>{g}</span>
							)}
							<span className="muted">({items.length})</span>
							<button className="icon" title={`Delete the layer and all its shapes (${keyText("edit.undo")} gives them back)`} onClick={() => deleteGroup(g, items)}><Icon name="delete-bin-line" /></button>
						</div>,
						...(isOpen
							? items.map((x) => (
									<div key={x.id} className={`row shape-row${x.id === se.selected || se.picked.has(x.id) ? " active" : ""}`} onClick={(e) => pickShape(x, e)} title="Click: select. Ctrl+click: add or remove. Shift+click: select the range.">
										<span className="name">{x.name}</span>
										<span className="muted">{x.kind}, {x.points.length} pt</span>
									</div>
								))
							: []),
					];
				})}
			</div>
			<div className="row wrap">
				<button disabled={!se.picked.size} onClick={() => (se.removeMany([...se.picked]), redraw())} title={`Delete the selected shapes (${keyText("edit.undo")} gives them back)`}><Icon name="delete-bin-line" /> Delete selected ({se.picked.size})</button>
			</div>
			</>}
			{part === "props" && !s && <div className="muted">Select a shape in the list on the left, or draw one with the ribbon (New line, New polygon, New point).</div>}
			{part === "props" && s && (
				<>
					{many.length > 1 ? (
						<>
							<b>{many.length} shapes selected</b>
							<div className="muted">A change goes to all selected shapes (one undo step). An empty field with "(mixed)" has more than one value: it changes only when you type a value.</div>
							<label className="field-row" title="The layer of the shapes. The SHP export writes one file for each layer.">Layer {bulkInput("group", common((x) => x.group), (v) => v && bulk((x) => (x.group = v)))}</label>
							<div className="muted">Properties (DBF fields, for example ID for roads):</div>
							{bulkKeys.map((k) => (
								<div key={k} className="row">
									<span className="key" title={`${many.filter((x) => prop(x, k) !== undefined).length} of ${many.length} shapes have this property`}>{k}</span>
									{bulkInput(`p:${k}`, common((x) => prop(x, k)), (v) => bulk((x) => setProp(x, k, v)))}
									<button onClick={() => bulk((x) => (x.props = x.props.filter((p) => p[0].toLowerCase() !== k.toLowerCase())))} title="Remove this property from all selected shapes">✕</button>
								</div>
							))}
							<div className="row">
								<input className="key" placeholder="Property" value={newProp.k} onChange={(e) => setNewProp({ ...newProp, k: e.target.value })} />
								<input className="name" placeholder="Value" value={newProp.v} onChange={(e) => setNewProp({ ...newProp, v: e.target.value })} />
								<button disabled={!newProp.k.trim()} onClick={() => (bulk((x) => setProp(x, newProp.k.trim(), newProp.v)), setNewProp({ k: "", v: "" }))} title="Add the property (or set its value) on all selected shapes"><Icon name="add-line" /></button>
							</div>
						</>
					) : (
						<>
					<label className="field-row">Name <Field key={s.id} value={s.name} onCommit={(v) => change((x) => (x.name = v), false)} /></label>
					<label className="field-row" title="The layer of the shape. The SHP export writes one file for each layer.">Layer <Field key={s.id} value={s.group} onCommit={(v) => v.trim() && change((x) => (x.group = v.trim()), false)} /></label>
					{s.kind !== "point" && <label title="A smooth curve through the points"><input type="checkbox" checked={s.smooth} onChange={(e) => change((x) => (x.smooth = e.target.checked))} />Smooth curve</label>}
					{s.kind === "line" && <label><input type="checkbox" checked={s.closed} onChange={(e) => change((x) => (x.closed = e.target.checked))} />Closed loop</label>}
					<div className="muted">Properties (DBF fields, for example ID for roads):</div>
					{s.props.map(([k, v], i) => (
						<div key={`${s.id} ${i}`} className="row">
							<Field className="key" value={k} onCommit={(t) => change((x) => (x.props[i] = [t, x.props[i][1]]), false)} />
							<Field className="name" value={v} onCommit={(t) => change((x) => (x.props[i] = [x.props[i][0], t]), false)} />
							<button onClick={() => change((x) => x.props.splice(i, 1), false)}>✕</button>
						</div>
					))}
					<button onClick={() => change((x) => x.props.push([["ID", "ORDER"].find((k) => !x.props.some((p) => p[0].toUpperCase() === k)) ?? "", ""]), false)}><Icon name="add-line" /> Add property</button>
						</>
					)}
					{s.kind === "line" && many.length < 2 && (
						<>
							<b className="sub" title="Rows of objects along the line, for example street lights and mile markers. Each row has its own model and settings.">Objects along the line</b>
							{(s.splines ?? []).map((sp, i) => {
								const set = (c: Partial<typeof sp>) => change((x) => void Object.assign(x.splines![i], c));
								return (
									<div key={i} className="feature">
										<div className="row"><span className="name" title={sp.model}>Row {i + 1}: {sp.model || "no model"}</span><button onClick={() => change((x) => void x.splines!.splice(i, 1))} title="Remove this row and its objects"><Icon name="delete-bin-line" /></button></div>
										<label className="field-row">Preset <select value={sp.preset} onChange={(e) => set({ preset: e.target.value, ...PRESETS[e.target.value] })}>{Object.keys(PRESETS).map((p) => <option key={p}>{p}</option>)}</select></label>
										<div className="row"><button disabled={!shown || shown === sp.model} onClick={() => set({ model: shown })} title="Use the model of the preview in the model list">Use {shown ?? "model"}</button></div>
										<label title="The spacing is the model length (fences, walls)"><input type="checkbox" checked={sp.useLength} onChange={(e) => set({ useLength: e.target.checked })} />Spacing = model length</label>
										{!sp.useLength && <label className="field-row">Spacing m {num(sp.spacing, (v) => set({ spacing: Math.max(0.1, v) }), 0.5)}</label>}
										<label className="field-row">Yaw offset ° {num(sp.yaw, (v) => set({ yaw: v }), 15)}</label>
										<label className="field-row" title="Distance from the line to the right side, in meters (a negative value is the left side)">Side offset m {num(sp.side, (v) => set({ side: v }), 0.5)}</label>
										<label title="A second row on the other side"><input type="checkbox" checked={sp.twoRows} onChange={(e) => set({ twoRows: e.target.checked })} />Two rows</label>
										<label className="field-row">Jitter m {num(sp.jitter, (v) => set({ jitter: Math.max(0, v) }), 0.1)}</label>
										<label title="The objects tilt with the terrain along the line"><input type="checkbox" checked={sp.conform} onChange={(e) => set({ conform: e.target.checked })} />Conform to terrain</label>
										<label className="field-row">Seed {num(sp.seed, (v) => set({ seed: Math.max(0, Math.round(v)) }))}</label>
									</div>
								);
							})}
							<button onClick={() => change((x) => void (x.splines = [...(x.splines ?? []), newSpline("Fence", shown ?? "")]))} title="Add a row of objects along the line"><Icon name="add-line" /> Add object row</button>
							<b className="sub" title="Power poles along the line, with the wires between them. The poles and wires change when the line changes.">Power lines</b>
							{(s.powers ?? []).map((pw, i) => {
								const set = POWER_SETS[pw.set];
								const put = (c: Partial<typeof pw>) => change((x) => void Object.assign(x.powers![i], c));
								const { poles, closed } = polePlaces(s, pw);
								const sp = spans(poles, closed);
								return (
									<div key={i} className="feature">
										<div className="row"><span className="name">Power line {i + 1}</span><button onClick={() => change((x) => void x.powers!.splice(i, 1))} title="Remove this power line and its poles and wires"><Icon name="delete-bin-line" /></button></div>
										<label className="field-row">Set <select value={pw.set} onChange={(e) => put({ set: e.target.value, spacing: POWER_SETS[e.target.value].spacing })}>{Object.entries(POWER_SETS).map(([k, v]) => <option key={k} value={k}>{v.label}</option>)}</select></label>
										<label className="field-row" title="The largest distance between two poles. Each part of the line gets equal spans that are not longer. A sharp line has a pole at each point.">Max span m {num(pw.spacing, (v) => put({ spacing: Math.max(5, v) }), 5)}</label>
										{!s.closed && (
											<div className="row">
												<label className="field-row" title="The first pole is this distance (meters, along the line) from the start of the line">Start gap m {num(pw.trimStart ?? 0, (v) => put({ trimStart: Math.max(0, v) }), 1)}</label>
												<label className="field-row" title="The last pole is this distance (meters, along the line) from the end of the line">End gap m {num(pw.trimEnd ?? 0, (v) => put({ trimEnd: Math.max(0, v) }), 1)}</label>
											</div>
										)}
										<label className="field-row" title="Distance from the line to the right side, in meters (a negative value is the left side)">Side offset m {num(pw.side, (v) => put({ side: v }), 0.5)}</label>
										<label title="Turn all poles 180 degrees (the arms go to the other side)"><input type="checkbox" checked={pw.flip} onChange={(e) => put({ flip: e.target.checked })} />Turn poles</label>
										{set?.end && <label title={`End poles (${set.end.model}) at the two ends of the line`}><input type="checkbox" checked={pw.ends} onChange={(e) => put({ ends: e.target.checked })} />End poles</label>}
										{set?.alt && <label className="field-row" title={`Each Nth pole is a ${set.altLabel} (${set.alt.model}), from the first pole. 1: all poles. 0: none.`}>Each Nth pole: {set.altLabel} {num(pw.altEvery, (v) => put({ altEvery: Math.max(0, Math.round(v)) }))}</label>}
										<div className="muted">{poles.length} poles{sp.length ? `, spans ${Math.min(...sp).toFixed(1)} to ${Math.max(...sp).toFixed(1)} m` : ""}</div>
									</div>
								);
							})}
							<button onClick={() => change((x) => void (x.powers = [...(x.powers ?? []), newPower()]))} title="Add a power line along the line"><Icon name="add-line" /> Add power line</button>
						</>
					)}
					{s.kind !== "point" && (
						<>
							<b className="sub">Actions</b>
							{s.kind === "polygon" && <button onClick={scatter} title="Fill the polygon with objects: the recipe and the rules of the object fill (Objects tab, Object fill). The objects go into the active layer.">Fill with objects</button>}
							{s.kind === "line" && (
								<div className="row">
									<label className="field-row">Width m {num(act.maskWidth, (v) => setAct({ ...act, maskWidth: Math.max(0.5, v) }), 0.5)}</label>
									<label className="field-row">Feather {num(act.maskFeather, (v) => setAct({ ...act, maskFeather: Math.max(0, v) }), 0.5)}</label>
								</div>
							)}
							{s.kind === "line" && (
								<>
									<label title={mv.sat ? "Paint the same band on the satellite image too, with one color. One undo step with the mask change. Near the camera, the 3D view shows the colors of the ground textures: to see this color there, set Satellite color to on in the viewport panel (Ground detail)." : "Open a satellite image first"}><input type="checkbox" checked={act.sat} disabled={!mv.sat} onChange={(e) => setAct({ ...act, sat: e.target.checked })} />Paint the satellite image too</label>
									{act.sat && (
										<div className="row">
											<label title="The mean color of the road texture (mainStrTex in RoadsLib.cfg) of the road type of the line"><input type="radio" checked={act.satRoad} onChange={() => setAct({ ...act, satRoad: true })} />Road color</label>
											<label title="A color that you select"><input type="radio" checked={!act.satRoad} onChange={() => setAct({ ...act, satRoad: false })} />Color <input type="color" value={act.satColor} onChange={(e) => setAct({ ...act, satColor: e.target.value, satRoad: false })} /></label>
										</div>
									)}
								</>
							)}
							{/* The mask layer and the paint command in one row. The layer is the paint color of the Paint tab: a change here changes it there too. */}
							<div className="split-btn">
								{mask && <span className="swatch" style={{ background: `rgb(${mask.colors[mv.color].join(",")})` }} />}
								<select disabled={!mask} value={mask ? mv.color : ""} onChange={(e) => ((mv.color = Number(e.target.value)), redraw())} title="The mask layer to paint. It is the same as the selected layer of the Paint tab.">
									{!mask && <option value="">No mask</option>}
									{mask?.names.map((n, i) => <option key={i} value={i}>{n}</option>)}
								</select>
								<button disabled={!mask} onClick={paintMask} title={`${s.kind === "polygon" ? "Paint the mask layer inside the polygon" : `Paint the mask layer along the ${se.selectedShapes().filter((x) => x.kind === "line").length} selected line(s)`}. One undo step (${keyText("edit.undo")}).`}>
									<Icon name="brush-line" /> {s.kind === "polygon" ? "Paint inside" : `Paint along ${se.selectedShapes().filter((x) => x.kind === "line").length}`}
								</button>
							</div>
							{s.kind === "polygon" && <button disabled={!mask || !mv.sat} onClick={satInside} title={`Paint the satellite image inside the polygon with the ground texture of the mask layer of each pixel (texture size: Paint tab, Satellite image). Layers without a ground texture do not change. One undo step (${keyText("edit.undo")}).`}>Satellite from mask inside</button>}
							{s.kind === "polygon" ? (
								<label className="field-row" title="Empty: the mean height inside each polygon">Height m <input type="number" placeholder="mean" value={act.flatten} onChange={(e) => setAct({ ...act, flatten: e.target.value })} /></label>
							) : (
								<>
									<label className="field-row" title="Full change up to this distance from the center line">Range from center m {num(act.range, (v) => setAct({ ...act, range: Math.max(0, v) }), 0.5)}</label>
									<label className="field-row" title="The height of the center line is the mean over this distance">Smooth along m {num(act.smooth, (v) => setAct({ ...act, smooth: Math.max(0, v) }), 5)}</label>
									<label className="field-row" title="The steepest grade along the road in percent. 0: no limit.">Max slope % {num(act.slope, (v) => setAct({ ...act, slope: Math.max(0, v) }), 1)}</label>
									<label className="field-row" title="The cross slope that stays, in percent. 0: flat across the road. Higher values keep more of the terrain slope across the road.">Max tilt % {num(act.tilt, (v) => setAct({ ...act, tilt: Math.max(0, v) }), 1)}</label>
									<label title="On: the ground under the buildings (models with the map property of a building) does not change. Off: the smooth ground of the road goes under the buildings too."><input type="checkbox" checked={act.keepBuildings} onChange={(e) => setAct({ ...act, keepBuildings: e.target.checked })} />Keep the ground under buildings</label>
								</>
							)}
							<label className="field-row" title="The change falls to 0 across this distance">Feather m {num(act.feather, (v) => setAct({ ...act, feather: Math.max(0, v) }), 1)}</label>
							<button disabled={!terrain} onClick={terrainAction} title={`One undo step (${keyText("edit.undo")})`}>{s.kind === "polygon" ? `Flatten inside ${se.selectedShapes().filter((x) => x.kind === "polygon").length} polygon(s)` : `Smooth terrain under ${se.selectedShapes().filter((x) => x.kind === "line").length} road(s)`}</button>
						</>
					)}
					<button onClick={() => (se.removeMany(many.map((x) => x.id)), redraw())} title={`Delete the selected shapes and their spline objects (${keyText("edit.undo")} gives them back)`}><Icon name="delete-bin-line" /> Delete {many.length > 1 ? `${many.length} shapes` : "shape"}</button>
				</>
			)}
		</div>
	);
}

// The SHP files and RoadsLib.cfg (the buttons are in the Map tab and the Export tab). `done` makes the panels draw again.
export function shapeFiles(se: ShapeEditor, terrain: Terrain | undefined, onError: Say, onBusy: (label: string) => void, done: () => void) {
	const job = async (label: string, f: () => Promise<void>) => {
		onBusy(label);
		onError("");
		try {
			await f();
		} catch (e) {
			onError(String(e), "error");
		} finally {
			onBusy("");
			se.onChange?.();
			done();
		}
	};
	// One file set for each group (and type, when a group has more than one type), in a folder.
	const exportShp = () =>
		job("Writing SHP", async () => {
			const dir = await open({ title: "Select the folder for the SHP files", directory: true, multiple: false });
			if (typeof dir !== "string") return;
			const [xll, yll] = [terrain?.xll ?? 0, terrain?.yll ?? 0];
			const sets = new Map<string, Shape[]>();
			for (const x of se.shapes) if (!x.deleted && x.points.length) (sets.get(`${x.group}\n${x.kind}`) ?? sets.set(`${x.group}\n${x.kind}`, []).get(`${x.group}\n${x.kind}`)!).push(x);
			const groups = new Map<string, number>();
			for (const k of sets.keys()) groups.set(k.split("\n")[0], (groups.get(k.split("\n")[0]) ?? 0) + 1);
			const written: string[] = [];
			for (const [k, list] of sets) {
				const [group, kind] = k.split("\n") as [string, ShapeKind];
				const name = (groups.get(group)! > 1 ? `${group}_${kind}` : group).replace(/[\\/:*?"<>|]/g, "_");
				const shapes: ShpShape[] = list.map((x) => ({ parts: [shpPoints(x, xll, yll)], props: x.props }));
				await shpWrite(`${dir}\\${name}.shp`, KIND_SHP[kind], shapes);
				written.push(`${name}.shp (${list.length})`);
			}
			onError(written.length ? `Written: ${written.join(", ")}` : "No shapes to write.", written.length ? "result" : "warning");
		});
	// `then` runs after an import (not after a cancel).
	const importShp = (then: () => void) =>
		job("Reading SHP", async () => {
			const files = await open({ title: "Select SHP files", multiple: true, directory: false, filters: [{ name: "Shapefile", extensions: ["shp"] }] });
			const list = Array.isArray(files) ? files : typeof files === "string" ? [files] : [];
			if (!list.length) return;
			const { notes, first } = await importShpFiles(se, terrain, list);
			onError(`Imported: ${notes.join(", ")}`);
			checkOffMap(se.shapes.filter((x) => x.id >= first && !x.deleted));
			then();
		});
	// When most points of the imported shapes are outside the map, propose a move: the center of their box to the map center, rounded
	// to whole kilometers (so that a grid of the source data stays on whole numbers).
	const checkOffMap = (list: Shape[]) => {
		if (!terrain || !list.length) return;
		const [w, h] = [terrain.ncols * terrain.cell, terrain.nrows * terrain.cell];
		const pts = list.flatMap((x) => x.points);
		const outside = pts.filter((p) => p[0] < 0 || p[1] < 0 || p[0] > w || p[1] > h).length;
		if (outside * 2 <= pts.length) return;
		// A loop, not Math.min(...): a spread of many points overflows the call stack.
		const box = pts.reduce((b, p) => [Math.min(b[0], p[0]), Math.min(b[1], p[1]), Math.max(b[2], p[0]), Math.max(b[3], p[1])], [Infinity, Infinity, -Infinity, -Infinity]);
		const round = (v: number) => Math.round(v / 1000) * 1000;
		se.offMap = { ids: list.map((x) => x.id), box, dx: round(w / 2 - (box[0] + box[2]) / 2), dy: round(h / 2 - (box[1] + box[3]) / 2) };
	};
	// Building footprints (polygons; a new import of the same file replaces its shapes). `onFoot` shows the building preview of the group.
	const importFootprints = (onFoot: (group: string) => void) =>
		job("Reading the footprints", async () => {
			const f = await open({ title: "Select the building footprints (SHP with polygons)", multiple: false, directory: false, filters: [{ name: "Shapefile", extensions: ["shp"] }] });
			if (typeof f !== "string") return;
			const { notes } = await importShpFiles(se, terrain, [f], true);
			const group = f.split(/[\\/]/).pop()!.replace(/\.shp$/i, "");
			const n = se.shapes.filter((x) => !x.deleted && x.group === group && x.kind === "polygon").length;
			if (!n) return onError(`${group}.shp has no polygons.`, "warning");
			onFoot(group);
			onError(`${n} footprints imported into the group "${group}" (${notes.join("; ")}). The preview shows the buildings: set the models and the fit in the property panel, then Commit.`);
		});
	return { exportShp, importShp, importFootprints };
}

// Read SHP files into shapes (one undo step). The group of each shape is the file name. `replace`: the shapes of the same group go
// first (for a new import of the same file). Returns a note for each file and the first new shape ID.
export async function importShpFiles(se: ShapeEditor, terrain: Terrain | undefined, list: string[], replace = false): Promise<{ notes: string[]; first: number }> {
	const read = await Promise.all(list.map(async (f) => ({ f, r: await shpRead(f) })));
	// Without road types, look for a RoadsLib.cfg next to the SHP files.
	if (!se.roads.size) await se.loadRoads(list[0].replace(/[^\\/]*$/, "RoadsLib.cfg")).catch(() => {});
	return addShapeFiles(se, terrain, read, replace);
}

// Put the shapes of read shape files (SHP, or the shape layers of a TB project) into the shapes (one undo step). The group of a shape
// is the file name without .shp.
export async function addShapeFiles(se: ShapeEditor, terrain: Terrain | undefined, read: { f: string; r: { kind: ShpKind; shapes: ShpShape[] } }[], replace = false): Promise<{ notes: string[]; first: number }> {
	const [xll, yll] = [terrain?.xll ?? 0, terrain?.yll ?? 0];
	const notes: string[] = [];
	const first = se.shapes.reduce((m, x) => Math.max(m, x.id), 0) + 1;
	await se.edit((all) => {
		let id = all.reduce((m, x) => Math.max(m, x.id), 0);
		const names = new Set(read.map(({ f }) => f.split(/[\\/]/).pop()!.replace(/\.shp$/i, "")));
		if (replace) for (const x of all) if (names.has(x.group)) x.deleted = true;
		for (const { f, r } of read) {
			// A file from TB (or GTT) has TB coordinates (with the map offset). A roads.shp of the game (for example from a packed map) has
			// map coordinates (0 to the map size). A project from a WRP has no offset, but a TB file has 200000 easting. The offset with the
			// most points on the map is the correct one (the project offset when two are equal).
			const [w, h] = [(terrain?.ncols ?? 0) * (terrain?.cell ?? 0), (terrain?.nrows ?? 0) * (terrain?.cell ?? 0)];
			const all2 = r.shapes.flatMap((x) => x.parts.flat());
			const on = ([dx, dy]: number[]) => all2.reduce((n, p) => n + (p[0] - dx >= -1 && p[0] - dx <= w + 1 && p[1] - dy >= -1 && p[1] - dy <= h + 1 ? 1 : 0), 0);
			const cands = [[xll, yll], [200000, 0], [0, 0]];
			const counts = cands.map(on);
			const k = counts.indexOf(Math.max(...counts));
			const [ox, oy] = cands[k];
			const off = all2.length - counts[k];
			notes.push(`${f.split(/[\\/]/).pop()}: ${ox === 0 && oy === 0 ? "map coordinates" : `TB coordinates (offset ${ox}, ${oy})`}${off ? `, ${off} of ${all2.length} points outside the map` : ""}`);
			const group = f.split(/[\\/]/).pop()!.replace(/\.shp$/i, "");
			const kind: ShapeKind = r.kind;
			r.shapes.forEach((x, i) => {
				// Each part of a multi-part shape becomes one shape.
				for (const part of x.parts) {
					if (part.length < (kind === "polygon" ? 3 : kind === "line" ? 2 : 1)) continue;
					const shape: Shape = { id: ++id, kind, name: `${group} ${i + 1}`, group, points: part.map((p) => [p[0] - ox, p[1] - oy]), props: x.props, smooth: false, closed: false };
					// A road (a line with an ID) is a smooth curve, as in TB.
					shape.smooth = kind === "line" && roadId(shape) !== undefined;
					all.push(shape);
				}
			});
		}
		return [];
	});
	return { notes, first };
}
