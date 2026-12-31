// Objects tab: the ribbon, the object layers (browser), and the settings of the fence tool and the road decal tool.
import { useMemo, useState } from "react";
import { useToolState } from "./toolstate";
import { save } from "@tauri-apps/plugin-dialog";
import { writeText } from "./data";
import type { Mission, Terrain } from "./data";
import type { Editor } from "./editor";
import type { TextValues } from "./transform";
import type { SettleTool } from "./settletool";
import type { CliffTool } from "./clifftool";
import type { CompositionTool } from "./compositiontool";
import { openComposition } from "./CompositionPanel";
import { DEFAULT_FENCE, type FenceTool } from "./fencetool";
import type { ScatterBrush } from "./scatter";
import type { Say } from "./messages";
import type { RoadDecalTool } from "./roaddecaltool";
import { DECAL_SETS } from "./roaddecals";
import { Group, Icon, inTauri, num, RBtn, SBtn, Stack, Tool } from "./ui";
import { keyText } from "./keys";
import { SetNum } from "./SettingsTab";

export type Switch = { enabled: boolean; setEnabled: (on: boolean) => void } | null;

// The page of the property panel of the Objects tab while no tool with its own settings is active (null: the selected objects).
export type ObjectPage = "fill" | "delete" | "check" | "imprint" | "replace" | "composition" | null;

// Objects tab. The groups on the left are the tools, one at a time: select, place a model, fill, scatter, fence, and so on. The property
// panel shows the settings of the active tool. Then the groups that work on the selection.
export function ObjectsRibbon({ ed, ct, sb, ft, stl, cl, rg, rd, toolOn, toolsOff, busy, terrain, page, setPage, onMessage }: {
	ed: Editor;
	sb: ScatterBrush | null;
	ft: FenceTool | null;
	stl: SettleTool | null;
	cl: CliffTool | null;
	rg: CliffTool | null;
	rd: RoadDecalTool | null;
	toolOn: (t: Switch) => void;
	toolsOff: () => void;
	busy: string;
	terrain?: Terrain;
	// The placement of compositions (Compositions > Place).
	ct: CompositionTool | null;
	page: ObjectPage;
	setPage: (p: ObjectPage) => void;
	onMessage: Say;
}) {
	const busyOrNo = !inTauri || !!busy;
	const [same, setSame] = useToolState<"view" | "layer" | "map">("objects.same", "layer");
	const none = !ed.selection.size;
	const anyOn = !ed.enabled;
	// A page button: a second click shows the selected objects again. The active tool stops.
	const show = (p: ObjectPage) => {
		const off = page === p && !anyOn;
		toolsOff();
		setPage(off ? null : p);
	};
	const pageOn = (p: ObjectPage) => page === p && !anyOn;
	return (
		<>
			<Group label="Select and place">
				<RBtn icon="cursor-line" label="Select" on={!anyOn && !ed.placing && page === null} onClick={() => (toolsOff(), ed.startPlace(null), setPage(null))} title="Select, move, and change objects. This stops the active tool. The property panel shows the selected objects." />
				<RBtn icon="add-box-line" label="Place" on={!!ed.placing && page !== "composition"} disabled={!terrain} onClick={() => (ed.placing ? ed.startPlace(null) : (toolsOff(), ed.placeAgain() || onMessage("Click a model in the model list to place it.", "warning")))} title="Place the last model again. To place another model, click it in the model list. Shift+click in the view places more. Click again to stop." />
				<Stack>
					<SBtn icon="stack-line" label="Composition" on={pageOn("composition")} disabled={busyOrNo || !terrain || !ct} onClick={async () => {
						const m = await openComposition(ct!);
						if (m === null) return;
						toolsOff();
						onMessage(m);
						setPage("composition");
					}} title={`Place a composition file: it follows the mouse; click to place it (Shift+click: more), ${keyText("tool.turn")} or Alt+wheel turns it. The property panel shows the options (mirror, terrain fit, delete the objects in it) and the compounds of the file.`} />
					<SBtn icon="save-3-line" label="Save selection" disabled={busyOrNo || none} onClick={async () => {
						const path = await save({ title: "Save the selection as a composition", filters: [{ name: "Terrain Tool composition", extensions: ["ttcomp"] }] });
						if (!path) return;
						const items = ed.composition();
						await writeText(path, JSON.stringify({ format: "terrain-tool-composition", version: 1, objects: items }, null, "\t"));
						onMessage(`Composition saved: ${items.length} object(s) in ${path.split(/[\\/]/).pop()}.`);
					}} title="Save the selected objects as a composition file (.ttcomp), relative to their center, z above the terrain" />
				</Stack>
			</Group>
			<Group label="Fill and paint">
				<RBtn icon="plant-line" label="Object fill" on={pageOn("fill")} onClick={() => show("fill")} title="Fill mask layers with objects, with the settings in the property panel. The scatter brush uses the same recipe." />
				<RBtn icon="brush-line" label="Scatter" on={!!sb?.enabled} disabled={!terrain} onClick={() => toolOn(sb)} title="Paint objects with the recipe of the object fill (property panel). Shift+paint removes them. Click again to stop." />
			</Group>
			<Group label="Generate">
				<RBtn icon="layout-grid-line" label="Fence" on={!!ft?.enabled} disabled={!terrain} onClick={() => toolOn(ft)} title="Drag a rectangle (or a line, see the property panel) on the terrain: it fills with whole fence pieces (the model that you picked in the model list, or the vanilla wire fence). R: turn by 15 degrees. Click again to stop." />
				<RBtn icon="road-map-line" label="Road decals" on={!!rd?.enabled} disabled={!terrain} onClick={() => toolOn(rd)} title="Click near a road: the full road gets decals (cracks, crack seal, patches, oil stains, dirt road sets) along it, at random places inside the road width. Click the road again for new decals. Settings in the property panel. Click again to stop." />
				<RBtn icon="community-line" label="Settlement" on={!!stl?.enabled && !stl.foot} disabled={!terrain} onClick={() => toolOn(stl)} title="Generate a settlement: buildings along the roads near a point or in a shape, compounds with fences, and props. For buildings in footprint polygons (for example OSM buildings), use Footprints in the Shapes tab. Settings in the property panel. Click again to stop." />
				<RBtn icon="landscape-fill" label="Cliffs" on={!!cl?.enabled} disabled={!terrain} onClick={() => toolOn(cl)} title="Put cliff rocks of one rock type on steep ground: click the steep ground. Scree stones go below it, and the mask can be painted. Settings in the property panel. Click again to stop." />
				<RBtn icon="triangle-line" label="Ridges" on={!!rg?.enabled} disabled={!terrain} onClick={() => toolOn(rg)} title="Put rocks of one rock type along the crest of steep ridges: click near a ridge. Scree stones go on the two sides, and the mask can be painted. Settings in the property panel. Click again to stop." />
			</Group>
			<Group label="Delete">
				<RBtn icon="delete-bin-line" label="Delete" on={page === "delete" && (!anyOn || !(sb?.enabled || ft?.enabled || stl?.enabled || cl?.enabled || rg?.enabled || rd?.enabled))} disabled={!terrain} onClick={() => show("delete")} title={`Show all the ways to delete objects in the property panel: the selected objects (${keyText("tool.delete")}), an area that you draw, around the selected objects, and at the selected shapes. Click again to hide it.`} />
			</Group>
			<Group label="Selection">
				<RBtn icon="checkbox-multiple-line" label="Same model" disabled={none} onClick={() => onMessage(`${ed.selectSame(same).toLocaleString()} object(s) selected.`)} title="Select all objects of the models of the selection: in the view, in the same layers, or on the full map" />
				<Stack>
					<label title="Where 'Same model' looks">In <select value={same} onChange={(e) => setSame(e.target.value as typeof same)}>
						<option value="view">View</option>
						<option value="layer">Layer</option>
						<option value="map">Map</option>
					</select></label>
					<SBtn icon="stack-line" label="Layer only" on={ed.layerOnly} onClick={() => ed.setLayerOnly(!ed.layerOnly)} title="Click and box select pick only the objects of the selected layer (Layers page). For example, select the buildings in a forest with the buildings layer selected." />
					<SBtn icon="focus-2-line" label="Go to" disabled={none} onClick={() => ed.focus()} title={`Move the camera to the selected objects (${keyText("view.focus")}). Next or previous object: ${keyText("view.focusNext")}, ${keyText("view.focusPrev")}`} />
				</Stack>
			</Group>
			<Group label="Transform">
				{(["translate", "rotate", "scale"] as const).map((md, i) => (
					<RBtn key={md} icon={["drag-move-2-line", "clockwise-line", "expand-diagonal-line"][i]} label={["Move", "Rotate", "Scale"][i]} on={ed.mode === md} onClick={() => ed.setMode(md)} title={`${["Move", "Rotate", "Scale"][i]} the selection (key ${keyText(["obj.move", "obj.rotate", "obj.scale"][i])})`} />
				))}
				<Stack>
					<SBtn icon="global-line" label="World" on={ed.space === "world"} onClick={() => ed.setSpace("world")} title={`World axes: east, up, north (key ${keyText("obj.axes")})`} />
					<SBtn icon="focus-3-line" label="Local" on={ed.space === "local"} onClick={() => ed.setSpace("local")} title={`Local axes: the axes of the last selected object (key ${keyText("obj.axes")})`} />
					<SBtn icon="focus-line" label="Each center" on={ed.pivotEach} onClick={() => ((ed.pivotEach = !ed.pivotEach), onMessage(ed.pivotEach ? "Rotate and scale: each object around its own center." : "Rotate and scale: around the center of the selection."))} title="On: rotate and scale each object around its own center. Off: around the center of the selection. Move is the same." />
				</Stack>
			</Group>
			<Group label="Snap">
				<Stack>
					<label title="Grid snap for move, in meters. 0 is off."><Icon name="grid-line" /> Grid m {num(ed.gridSnap, (v) => ed.setSnap(Math.max(0, v), ed.rotateSnap, ed.snapGround), 0.5, 0)}</label>
					<label title={`Rotate in steps of this many degrees: the rotate gizmo, and ${keyText("tool.turn")} and Alt+wheel while you place. Type the step (1 to 90) and push Enter.`}><input type="checkbox" checked={ed.rotateSnap} onChange={() => ed.setSnap(ed.gridSnap, !ed.rotateSnap, ed.snapGround)} />Rotate <SetNum k="turnSnap" step={1} /></label>
				</Stack>
				<Stack>
					<label title="Objects stay on the ground when they move"><input type="checkbox" checked={ed.snapGround} onChange={() => ed.setSnap(ed.gridSnap, ed.rotateSnap, !ed.snapGround)} />Ground</label>
					<label title="Snap to ground also stands objects on the roadway LOD of other objects (floors, piers, roofs with a roadway)"><input type="checkbox" checked={ed.snapSurface} onChange={() => ((ed.snapSurface = !ed.snapSurface), ed.setSnap(ed.gridSnap, ed.rotateSnap, ed.snapGround))} />Surfaces</label>
					<label title="Modular pieces: a snap_N point snaps to a snap_N point of a placed piece of the same kit (the model name up to its second _) within 1 m"><input type="checkbox" checked={ed.snapPoints} onChange={() => ((ed.snapPoints = !ed.snapPoints), ed.setSnap(ed.gridSnap, ed.rotateSnap, ed.snapGround))} />Snap points</label>
				</Stack>
			</Group>
			<Group label="Change and check">
				<RBtn icon="footprint-line" label="Imprint" on={pageOn("imprint")} onClick={() => show("imprint")} title="Show the imprint in the property panel: paint the top view of the selected objects on the satellite image (colors, contact darkening) or their outline in a mask layer, or make the ground flat under them. Click again to hide it." />
				<RBtn icon="home-gear-line" label="Replace" on={pageOn("replace")} onClick={() => show("replace")} title="Show the replacement of buildings in the property panel: a random part of the selected buildings gets other models from a list, spread evenly, where they fit. Click again to hide it." />
				<RBtn icon="search-eye-line" label="Map check" on={pageOn("check")} onClick={() => show("check")} title="Show the map check in the property panel: objects outside the map, models that did not load, duplicates (with Delete duplicates), and stacked, floating, sunk, and sea objects. Do this before the export. Click again to hide it." />
				<RBtn icon="ruler-2-line" label="Measure" on={ed.measuring} disabled={!terrain} onClick={() => (toolsOff(), ed.setMeasure(!ed.measuring))} title={`Click two points: the distance, the 3D distance, the height difference, and the slope show in the status line. ${keyText("tool.cancel")} or a click here ends it.`} />
			</Group>
		</>
	);
}

// The object layers of the store, with the models of the open layers and the fills.
export function LayersPanel({ ed, redraw, onEditSettlement }: { ed: Editor; redraw: () => void; onEditSettlement?: (k: number) => void }) {
	const st = ed.store;
	// Layer with an open name field.
	const [renaming, setRenaming] = useState<number | null>(null);
	const pickLayer = (i: number) => {
		ed.activeLayer = i;
		redraw();
	};
	// A change of the layer list (new, rename, move, show, lock) as one undo step: undo and redo swap the list before and after it.
	const layerEdit = (f: () => void) => {
		const snap = () => ({ ...st.layerState(), active: ed.activeLayer });
		const before = snap();
		f();
		const after = snap();
		let now = after;
		const flip = () => {
			const other = now;
			now = now === after ? before : after;
			st.setLayerState(now, other);
			ed.activeLayer = st.layers[now.active]?.deleted ? (st.shown()[0] ?? 0) : now.active;
			// Hidden and locked objects cannot stay selected.
			ed.select([...ed.selection].filter((id) => st.editable(id)));
			redraw();
		};
		ed.pushStep({ label: "Layer change", changes: [], flip });
		ed.select([...ed.selection].filter((id) => st.editable(id)));
		redraw();
	};
	const rename = (i: number, name: string) => {
		if (name.trim() && name.trim() !== st.layers[i].name) layerEdit(() => (st.layers[i].name = name.trim()));
		setRenaming(null);
	};
	const layerChange = (i: number, change: { visible?: boolean; locked?: boolean }) => layerEdit(() => Object.assign(st.layers[i], change));
	// Object list of the open layers: each model once, with the object IDs, sorted by name.
	const [openLayers, setOpenLayers] = useState<Set<number>>(new Set());
	// The last clicked model row (layer and model name): the start of a Shift+click range. Layer -1 is the search list.
	const [anchor, setAnchor] = useState<{ layer: number; name: string }>();
	// Click: select the objects of the row. Ctrl+click: add the row to the selection, or remove it when it is selected.
	// Shift+click: select the rows from the last clicked row to this row (in the same list); Ctrl+Shift+click adds them.
	const clickRow = (e: React.MouseEvent, layer: number, name: string, rows: [string, number[]][]) => {
		const ids = rows.find((r) => r[0] === name)![1];
		const ctrl = e.ctrlKey || e.metaKey;
		const from = anchor?.layer === layer ? rows.findIndex((r) => r[0] === anchor.name) : -1;
		if (e.shiftKey && from >= 0) {
			const to = rows.findIndex((r) => r[0] === name);
			ed.select(rows.slice(Math.min(from, to), Math.max(from, to) + 1).flatMap((r) => r[1]), ctrl ? "add" : "set");
			return;
		}
		if (ctrl && ed.selection.has(ids[0])) {
			const out = new Set(ids);
			ed.select([...ed.selection].filter((id) => !out.has(id)));
		} else ed.select(ids, ctrl ? "add" : "set");
		setAnchor({ layer, name });
	};
	const flip = <T,>(set: Set<T>, k: T) => {
		const n = new Set(set);
		if (!n.delete(k)) n.add(k);
		return n;
	};
	const layerModels = useMemo(() => {
		const out = new Map<number, [string, number[]][]>();
		if (!st || !openLayers.size) return out;
		const by = new Map<number, Map<number, number[]>>();
		for (const l of openLayers) by.set(l, new Map());
		for (const id of st.ids()) {
			const m = by.get(st.layer[id]);
			if (!m) continue;
			const k = st.model[id];
			(m.get(k) ?? m.set(k, []).get(k)!).push(id);
		}
		for (const [l, m] of by) out.set(l, [...m].map(([k, ids]): [string, number[]] => [st.models[k], ids]).sort((a, b) => a[0].localeCompare(b[0])));
		return out;
	}, [st, openLayers, ed?.version, st?.count]);
	// Search of the placed objects: the models whose name has the text, with the objects that can be selected.
	const [find, setFind] = useState("");
	const found = useMemo(() => {
		const q = find.trim().toLowerCase();
		if (!q) return [];
		const hit = st.models.map((m) => m.toLowerCase().includes(q));
		const by = new Map<number, number[]>();
		for (const id of st.ids()) if (hit[st.model[id]] && st.editable(id)) (by.get(st.model[id]) ?? by.set(st.model[id], []).get(st.model[id])!).push(id);
		return [...by].map(([m, ids]): [string, number[]] => [st.models[m], ids]).sort((a, b) => a[0].localeCompare(b[0]));
	}, [st, find, ed.version, st.count]);
	return (
		<>
			<input placeholder="Search placed objects" value={find} onChange={(e) => setFind(e.target.value)} title="Find the placed objects by model name (visible layers that are not locked). Click a row to select its objects. Shift+click and Ctrl+click select more rows." />
			{find.trim() && (
				<div className="model-scroll">
					{found.length ? found.map(([name, ids]) => (
						<div key={name} className={`row model-row${ed.selection.has(ids[0]) ? " active" : ""}`} title="Click: select these objects. Then F goes to them. Shift+click: also the rows between the last clicked row and this row. Ctrl+click: add this row to the selection (or remove it)." onMouseDown={(e) => e.shiftKey && e.preventDefault()} onClick={(e) => clickRow(e, -1, name, found)}>
							<span className="name">{name}</span>
							<span className="muted">({ids.length.toLocaleString()})</span>
						</div>
					)) : <div className="muted">No placed objects match.</div>}
				</div>
			)}
			<b>Layers</b>
			{st.shown().flatMap((i) => {
				const l = st.layers[i];
				return [
					<div key={i} className={`row${ed.activeLayer === i ? " active" : ""}`}>
						<button className="icon" title={openLayers.has(i) ? "Hide the model list" : "Show the models of the layer with their object counts"} onClick={() => setOpenLayers(flip(openLayers, i))}><Icon name={openLayers.has(i) ? "arrow-down-s-line" : "arrow-right-s-line"} /></button>
						<button className="icon" title={l.visible ? "Visible (click to hide)" : "Hidden (click to show)"} onClick={() => layerChange(i, { visible: !l.visible })}><Icon name={l.visible ? "eye-line" : "eye-off-line"} /></button>
						<button className="icon" title={l.locked ? "Locked (click to unlock)" : "Not locked (click to lock)"} onClick={() => layerChange(i, { locked: !l.locked })}><Icon name={l.locked ? "lock-line" : "lock-unlock-line"} /></button>
						{renaming === i ? (
							<input className="name" autoFocus defaultValue={l.name} onBlur={(e) => rename(i, e.target.value)} onKeyDown={(e) => {
								if (e.key === "Enter") rename(i, e.currentTarget.value);
								if (e.key === "Escape") setRenaming(null);
							}} />
						) : (
							<span className="name" title="Click: make this the active layer (new objects go into it). Double-click: rename." onClick={() => pickLayer(i)} onDoubleClick={() => setRenaming(i)}>{l.name}</span>
						)}
					</div>,
					...(layerModels.has(i) ? [
						<div key={`m${i}`} className="model-scroll">
							{layerModels.get(i)!.map(([name, ids], _, rows) => (
								<div key={name} className={`row model-row${ed.selection.has(ids[0]) ? " active" : ""}`} title="Click: select all objects of this model in the layer. Shift+click: also the rows between the last clicked row and this row. Ctrl+click: add this row to the selection (or remove it)." onMouseDown={(e) => e.shiftKey && e.preventDefault()} onClick={(e) => clickRow(e, i, name, rows)}>
									<span className="name">{name}</span>
									<span className="muted">({ids.length.toLocaleString()})</span>
								</div>
							))}
						</div>,
					] : []),
					...st.fills.flatMap((f, k) => (f.layer === i && !f.deleted && f.shape === undefined ? [
						<div key={`f${k}`} className="row fill-row">
							<span className="name" title="Objects of this fill">{f.name}</span>
							{!!f.settle && onEditSettlement && <button className="icon" onClick={() => onEditSettlement(k)} title="Edit this settlement: its settings go into the settlement panel; Commit replaces it"><Icon name="edit-line" /></button>}
							<button className="icon" onClick={() => ed.deleteFill(k)} title={`Delete this fill and its objects. Other objects in the layer stay. ${keyText("edit.undo")} gives them back.`}><Icon name="close-line" /></button>
						</div>,
					] : [])),
				];
			})}
			<div className="row wrap">
				<Tool icon="add-line" onClick={() => layerEdit(() => (ed.activeLayer = st.addLayer(st.newLayerName())))} title="New layer" />
				<Tool icon="arrow-up-s-line" onClick={() => layerEdit(() => st.move(ed.activeLayer, -1))} title="Move the active layer up" />
				<Tool icon="arrow-down-s-line" onClick={() => layerEdit(() => st.move(ed.activeLayer, 1))} title="Move the active layer down" />
				<Tool icon="edit-line" onClick={() => setRenaming(ed.activeLayer)} title="Rename the active layer (or double-click its name)" />
				<Tool icon="delete-bin-line" disabled={st.shown().length < 2} onClick={() => ed.deleteLayer(ed.activeLayer)} title={`Delete the active layer and its objects. ${keyText("edit.undo")} gives them back.`} />
			</div>
		</>
	);
}

// The settings of the road decal tool.
export function RoadDecalPanel({ rd, redraw }: { rd: RoadDecalTool; redraw: () => void }) {
	const s = rd.settings;
	const set = (change: Partial<typeof s>) => (Object.assign(s, change), redraw());
	return (
		<>
			<b>Road decals</b>
			<div className="muted">Click near a road line (a line with a RoadsLib.cfg ID): decals go along the full road, in the layer Road decals. Click the same road again: new decals replace them. {keyText("edit.undo")} removes them.</div>
			<div className="field-row">Decal sets</div>
			{DECAL_SETS.map((d) => (
				<label key={d.id} title={(rd.models.get(d.id) ?? []).map((m) => m.split("\\").pop()).join(", ") || "No models"}><input type="checkbox" checked={!!s.sets[d.id]} onChange={(e) => set({ sets: { ...s.sets, [d.id]: e.target.checked } })} />{d.label} ({rd.models.get(d.id)?.length ?? 0})</label>
			))}
			<label className="field-row" title="The mean distance between two decals along the road. Each step is 0.5 to 1.5 times this distance.">Spacing m {num(s.spacing, (v) => set({ spacing: Math.max(0.5, v) }), 1, 0.5)}</label>
			<label className="field-row" title="How far from the centre line a decal can go. 100: to the road edge (the decal stays inside the road width of RoadsLib.cfg). 0: on the centre line.">Spread % {num(Math.round(s.spread * 100), (v) => set({ spread: Math.min(100, Math.max(0, v)) / 100 }), 10, 0)}</label>
			<label title="Each decal can turn 180 degrees (random), so that the same model looks different"><input type="checkbox" checked={s.flip} onChange={(e) => set({ flip: e.target.checked })} />Random 180° turn</label>
			<label title="The decals turn to the slope of the terrain under them. Clear it to keep them flat."><input type="checkbox" checked={s.conform} onChange={(e) => set({ conform: e.target.checked })} />Follow the slope</label>
		</>
	);
}

export function FencePanel({ ft, redraw }: { ft: FenceTool; redraw: () => void }) {
	return (
		<>
			<b>Fence tool</b>
			<div className="row">
				<label title="Drag a rectangle: its four sides fill with pieces"><input type="radio" checked={ft.mode === "rect"} onChange={() => ((ft.mode = "rect"), redraw())} />Rectangle</label>
				<label title="Drag one line. A line that starts near the end of the last line starts at that end, so that lines join into a shape."><input type="radio" checked={ft.mode === "line"} onChange={() => ((ft.mode = "line"), redraw())} />Line</label>
			</div>
			<div className="muted">Model: {ft.name}{ft.name === DEFAULT_FENCE ? " (default; pick another model in the model list)" : ""}. {ft.mode === "rect" ? "Drag a rectangle on the terrain: its sides snap to whole pieces." : "Drag a line on the terrain: its length snaps to whole pieces, its direction to the angle steps."} {keyText("tool.turn")}: turn by 15 degrees. {keyText("tool.cancel")}: cancel.</div>
			<label className="field-row" title={ft.mode === "rect" ? "The angle of the rectangle sides, clockwise from north" : "The line directions are this angle plus whole angle steps, clockwise from north"}>Angle ° {num(ft.angle, (v) => ((ft.angle = ((v % 180) + 180) % 180), redraw()), 15)}</label>
			<label title="The pieces stand straight up, with no tilt or roll. Clear it to turn the pieces to the slope of the terrain."><input type="checkbox" checked={ft.upright} onChange={(e) => ((ft.upright = e.target.checked), redraw())} />No tilt or roll</label>
			{ft.mode === "line" && <label className="field-row" title="The line direction snaps to steps of this many degrees. 0: no snap.">Angle step ° {num(ft.snap, (v) => ((ft.snap = Math.min(180, Math.max(0, v))), redraw()), 5, 0)}</label>}
			{ft.piece ? <label className="field-row" title={`The sides snap to whole pieces of this length (from the ${ft.piece.from}). Type another length if it is wrong.`}>Piece length m {num(ft.piece.length, (v) => ((ft.piece = { ...ft.piece!, length: Math.max(0.1, v), from: "value you typed" }), redraw()), 0.5, 0.1)}</label> : <div className="muted">Reading the piece length.</div>}
			{ft.piece && <div className="muted">From the {ft.piece.from}.{ft.mode === "rect" ? " A drag along a line (less than half a piece across) gives one fence line." : ""}</div>}
		</>
	);
}

// Z is the height above the terrain, or above sea level: in the property panel, and in the object text import and export.
export const ZMode = ({ relative, setRelative }: { relative: boolean; setRelative: (v: boolean) => void }) => (
	<div className="field-row">
		<span>Z above</span>
		<span>
			<label title="Z is the height above the terrain: in the property panel, and in the object text import and export"><input type="radio" checked={relative} onChange={() => setRelative(true)} />Terrain</label>{" "}
			<label title="Z is the height above sea level: in the property panel, and in the object text import and export"><input type="radio" checked={!relative} onChange={() => setRelative(false)} />Sea level</label>
		</span>
	</div>
);

// The selected objects: TB text values (x and y with the TB offset). With more than one object, a field with different values shows
// "(mixed)" and changes nothing until a value is typed. Enter or a click away applies the value to all objects (one undo step).
export function ObjectProps({ ed, relative, setRelative }: { ed: Editor; relative: boolean; setRelative: (v: boolean) => void }) {
	// The selection changes only with a new key (the app draws again often, for example for the FPS).
	const key = `${[...ed.selection].slice(0, 50).join(",")}|${ed.selection.size}|${ed.version}|${relative}`;
	const vals = useMemo(() => ed.values(relative), [key]);
	if (!vals.length) return null;
	const field = (label: string, k: keyof TextValues, digits: number, help: string) => {
		const v = vals[0][k];
		const same = vals.every((x) => Math.abs(x[k] - v) < 10 ** -digits / 2);
		return (
			<label className="field-row" title={help}>
				{label}
				<input key={`${k}|${key}`} type="number" step={10 ** -digits} defaultValue={same ? +v.toFixed(digits) : ""} placeholder={same ? "" : "(mixed)"} onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()} onBlur={(e) => {
					const n = e.target.value.trim() === "" ? NaN : Number(e.target.value);
					if (Number.isFinite(n) && !(same && Math.abs(n - +v.toFixed(digits)) < 1e-9)) ed.setValues({ [k]: n }, relative);
				}} />
			</label>
		);
	};
	const model = vals.length === 1 ? ed.store.models[ed.store.model[[...ed.selection][0]]] : undefined;
	// The reason of a red box.
	const error = model && ed.loadError(model);
	return (
		<>
			<b>{model ?? `${vals.length.toLocaleString()} objects selected`}</b>
			{error && <div className="error">The model did not load. {error}</div>}
			{field("X", "x", 3, "Easting in TB coordinates (with the map offset)")}
			{field("Y", "y", 3, "Northing in TB coordinates (with the map offset)")}
			{field("Z", "z", 3, "The height of the model origin, as in the object text")}
			<ZMode relative={relative} setRelative={setRelative} />
			{field("Yaw °", "yaw", 2, "Compass direction, clockwise from north")}
			{field("Pitch °", "pitch", 2, "Positive lifts the front")}
			{field("Roll °", "roll", 2, "Positive lowers the right side")}
			{field("Scale", "scale", 3, "One scale for all axes")}
		</>
	);
}

// The undo history: the done steps (oldest first), then the steps that redo can do again. A click goes back or forward to that step.
export function HistoryPanel({ ed }: { ed: Editor }) {
	const h = ed.history();
	const done = h.filter((s) => s.done).length;
	return (
		<>
			<b>Undo history</b>
			<div className="list">
				<div className={`row${done === 0 ? " active" : ""}`} onClick={() => ed.goTo(0)} title="Undo all steps">
					<span className="name muted">Start</span>
				</div>
				{h.map((s, i) => (
					<div key={i} className={`row${i + 1 === done ? " active" : ""}${s.done ? "" : " muted"}`} onClick={() => ed.goTo(i + 1)} title={s.done ? "Undo the steps after this one" : "Redo up to this step"}>
						<span className="name">{s.label}</span>
					</div>
				))}
			</div>
		</>
	);
}

export interface MissionOptions {
	deformer: boolean;
	hide: boolean;
	objects: boolean;
	// All objects into one layer, else one layer for each Eden layer with objects.
	single: boolean;
}

// The choices of a mission import (Map tab, Mission). The last choices stay (project file).
export function MissionDialog({ m, name, onImport, onCancel }: { m: Mission; name: string; onImport: (o: MissionOptions) => void; onCancel: () => void }) {
	const [o, setO] = useToolState<MissionOptions>("objects.mission", { deformer: true, hide: true, objects: true, single: false });
	const set = (v: Partial<MissionOptions>) => setO({ ...o, ...v });
	// A part that the mission does not have is off.
	const use = { ...o, deformer: o.deformer && m.deformer, hide: o.hide && m.hides.length > 0, objects: o.objects && m.objects.length > 0 };
	const layers = new Set(m.objects.map((x) => x.layer || name)).size;
	return (
		<div className="dialog-back" onClick={onCancel}>
			<div className="dialog" role="dialog" aria-label="Import mission" onClick={(e) => e.stopPropagation()}>
				<b>Import mission: {name}</b>
				<label title="Set the terrain heights of the Deformer mod (one undo step in the Terrain tab)">
					<input type="checkbox" disabled={!m.deformer} checked={use.deformer} onChange={(e) => set({ deformer: e.target.checked })} /> Deformer heights{m.deformer ? "" : " (the mission has none)"}
				</label>
				<label title="Delete the map objects in the area of each module, only the categories of the module (buildings, walls, vegetation, other). Locked and hidden objects stay.">
					<input type="checkbox" disabled={!m.hides.length} checked={use.hide} onChange={(e) => set({ hide: e.target.checked })} /> Hide Terrain Objects modules: delete the map objects in their areas ({m.hides.length})
				</label>
				<label title="Add the objects of the mission (units, markers, triggers, and modules are not objects)">
					<input type="checkbox" disabled={!m.objects.length} checked={use.objects} onChange={(e) => set({ objects: e.target.checked })} /> Objects ({m.objects.length.toLocaleString()})
				</label>
				<div className="row">
					<label title={`All objects into one layer "${name}"`}><input type="radio" disabled={!use.objects} checked={o.single} onChange={() => set({ single: true })} /> One layer</label>
					<label title="One layer for each Eden layer with objects. Objects that are not in an Eden layer go into the layer with the mission name."><input type="radio" disabled={!use.objects} checked={!o.single} onChange={() => set({ single: false })} /> Eden layers ({layers})</label>
				</div>
				<div className="muted">The objects and the hidden map objects are one undo step. A class that is not in the model list gets its model after a model scan of its mod folder.</div>
				<div className="row">
					<button disabled={!use.deformer && !use.hide && !use.objects} onClick={() => onImport(use)}>Import</button>
					<button onClick={onCancel}>Cancel</button>
				</div>
			</div>
		</div>
	);
}
