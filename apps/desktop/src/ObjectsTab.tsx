// Objects and Populate tabs: the ribbons, the object layers (browser), and the settings of the fence tool and the road decal tool.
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
import type { EraseArea } from "./area";
import type { ClearTest } from "./clearbox";
import type { Kind } from "./modeltree";
import type { RoadDecalTool } from "./roaddecaltool";
import { DECAL_SETS } from "./roaddecals";
import { Group, Icon, inTauri, num, RBtn, SBtn, Stack, Tool } from "./ui";
import { keyText } from "./keys";
import { setting } from "./settings";

type Switch = { enabled: boolean; setEnabled: (on: boolean) => void } | null;

// Objects tab: import, select, transform, snap, random, edit, show and lock, compositions, and check.
// The page of the property panel of the Objects tab (null: the selected objects).
export type ObjectPage = "check" | "export" | "imprint" | "composition" | null;

export function ObjectsRibbon({ ed, ct, busy, terrain, relative, setRelative, importText, importMission, page, setPage, onMessage, shown }: {
	ed: Editor;
	busy: string;
	terrain?: Terrain;
	relative: boolean;
	setRelative: (v: boolean) => void;
	importText: () => void;
	importMission: () => void;
	// The placement of compositions (Compositions > Place).
	ct: CompositionTool | null;
	// The page of the property panel: the map check, the object export, the imprint, the composition, or (null) the selected objects.
	page: ObjectPage;
	setPage: (p: ObjectPage) => void;
	onMessage: (m: string) => void;
	// The model in the preview of the model list (for Replace).
	shown?: string;
}) {
	const busyOrNo = !inTauri || !!busy;
	// The layer for "Move to layer": the active layer until the user selects another one.
	const [pick, setTarget] = useState<number | null>(null);
	const [same, setSame] = useToolState<"view" | "layer" | "map">("objects.same", "layer");
	const [turn, setTurn] = useState(false);
	// Select by slope: the slope range (degrees), the kind ("": all), and where it looks. Sink: meters down.
	const [slope, setSlope] = useToolState<{ min: number; max: number; kind: "" | Kind; scope: "selection" | "view" | "map" }>("objects.slope", { min: 30, max: 90, kind: "tree", scope: "view" });
	const [sinkBy, setSinkBy] = useToolState("objects.sinkBy", 1.5);
	// Clear around: the distance (meters), the test, and only the other layers.
	const [clear, setClear] = useToolState<{ dist: number; test: ClearTest; other: boolean }>("objects.clear", { dist: 1, test: "under", other: true });
	const target = pick !== null && ed.store.layers[pick] && !ed.store.layers[pick].deleted ? pick : ed.activeLayer;
	const none = !ed.selection.size;
	return (
		<>
			<Group label="Import">
				<RBtn icon="file-upload-line" label="Object text" disabled={busyOrNo || !terrain} onClick={importText} title="Read object text (the layer export of TB) into a new layer. When the Z values show clearly that they are relative or absolute, the import uses that and changes the choice here." />
				<Stack>
					<label title="Z of the object text: relative (above the terrain)"><input type="radio" checked={relative} onChange={() => setRelative(true)} />Relative z</label>
					<label title="Z of the object text: absolute (above sea level)"><input type="radio" checked={!relative} onChange={() => setRelative(false)} />Absolute z</label>
				</Stack>
				<RBtn icon="file-code-line" label="Mission" disabled={busyOrNo || !terrain} onClick={importMission} title="Read an Eden mission (mission.sqm): its objects, its Hide Terrain Objects modules, and its Deformer heights. A dialog shows the choices." />
			</Group>
			<Group label="Export">
				<RBtn icon="file-download-line" label="Object text" on={page === "export"} disabled={!inTauri} onClick={() => setPage(page === "export" ? null : "export")} title="Show the object export in the property panel: all objects on the map, or the layers that you check, as object text (one file, or one file for each layer). Click again to hide it." />
			</Group>
			<Group label="Select">
				<RBtn icon="checkbox-multiple-line" label="Same model" disabled={none} onClick={() => onMessage(`${ed.selectSame(same).toLocaleString()} object(s) selected.`)} title="Select all objects of the models of the selection: in the view, in the same layers, or on the full map" />
				<Stack>
					<label title="Where 'Same model' looks">In <select value={same} onChange={(e) => setSame(e.target.value as typeof same)}>
						<option value="view">View</option>
						<option value="layer">Layer</option>
						<option value="map">Map</option>
					</select></label>
					<SBtn icon="stack-line" label="Layer only" on={ed.layerOnly} onClick={() => ed.setLayerOnly(!ed.layerOnly)} title="Click and box select pick only the objects of the selected layer (Layers page). For example, select the buildings in a forest with the buildings layer selected." />
				</Stack>
				<RBtn icon="filter-3-line" label="By slope" disabled={!terrain || (none && slope.scope === "selection")} onClick={() => {
					const n = ed.selectBySlope(Math.min(slope.min, slope.max), Math.max(slope.min, slope.max), slope.kind || null, slope.scope);
					onMessage(n || !slope.kind || ed.kinds.size ? `${n.toLocaleString()} object(s) selected.` : "0 objects selected: the kinds come from the model scan. Scan the model folders (Models page) first.");
				}} title="Select the objects on terrain with a slope in the range, of one kind (trees, bushes, or rocks): in the selection, in the view, or on the map. For example, select the trees on steep ground, then Sink them (Edit) so that their roots do not stick out." />
				<Stack>
					<label title="The terrain slope under the object position, from to (degrees)">Slope ° {num(slope.min, (v) => setSlope({ ...slope, min: Math.max(0, Math.min(90, v)) }), 5, 0)} to {num(slope.max, (v) => setSlope({ ...slope, max: Math.max(0, Math.min(90, v)) }), 5, 0)}</label>
					<label title="Only objects of this kind (from the model scan: the model property, the editor subcategory, or the t_ and b_ name prefixes of mod models)">Kind <select value={slope.kind} onChange={(e) => setSlope({ ...slope, kind: e.target.value as "" | Kind })}>
						<option value="">All</option>
						<option value="tree">Trees</option>
						<option value="bush">Bushes</option>
						<option value="rock">Rocks</option>
					</select></label>
					<label title="Where 'By slope' looks: the objects of the selection (filter it), the objects in the view, or all objects of the map">In <select value={slope.scope} onChange={(e) => setSlope({ ...slope, scope: e.target.value as typeof slope.scope })}>
						<option value="selection">Selection</option>
						<option value="view">View</option>
						<option value="map">Map</option>
					</select></label>
				</Stack>
				<Stack>
					<SBtn icon="focus-2-line" label="Go to" disabled={none} onClick={() => ed.focus()} title={`Move the camera to the selected objects (${keyText("view.focus")}). Next or previous object: ${keyText("view.focusNext")}, ${keyText("view.focusPrev")}`} />
					<SBtn icon="delete-bin-line" label="Delete" disabled={none} onClick={() => ed.deleteSelection()} title={`Delete the selected objects (${keyText("tool.delete")})`} />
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
					<label title={`Rotate in steps of ${setting("turnSnap")} degrees (Settings tab, Editing)`}><input type="checkbox" checked={ed.rotateSnap} onChange={() => ed.setSnap(ed.gridSnap, !ed.rotateSnap, ed.snapGround)} />{setting("turnSnap")}° steps</label>
				</Stack>
				<Stack>
					<label title="Objects stay on the ground when they move"><input type="checkbox" checked={ed.snapGround} onChange={() => ed.setSnap(ed.gridSnap, ed.rotateSnap, !ed.snapGround)} />Ground</label>
					<label title="Snap to ground also stands objects on the roadway LOD of other objects (floors, piers, roofs with a roadway)"><input type="checkbox" checked={ed.snapSurface} onChange={() => ((ed.snapSurface = !ed.snapSurface), ed.setSnap(ed.gridSnap, ed.rotateSnap, ed.snapGround))} />Surfaces</label>
					<label title="Modular pieces: a snap_N point snaps to a snap_N point of a placed piece of the same kit (the model name up to its second _) within 1 m"><input type="checkbox" checked={ed.snapPoints} onChange={() => ((ed.snapPoints = !ed.snapPoints), ed.setSnap(ed.gridSnap, ed.rotateSnap, ed.snapGround))} />Snap points</label>
				</Stack>
			</Group>
			<Group label="Random">
				<Stack>
					<label title="Each placed object gets a random yaw"><input type="checkbox" checked={ed.randomYaw} onChange={() => ((ed.randomYaw = !ed.randomYaw), ed.reroll())} />Yaw</label>
					<label title="Each placed object gets a random scale in this range"><input type="checkbox" checked={ed.randomScale} onChange={() => ((ed.randomScale = !ed.randomScale), ed.reroll())} />Scale</label>
					{ed.randomScale && <label title="The scale range">{num(ed.scaleRange[0], (v) => ((ed.scaleRange = [Math.max(0.01, v), ed.scaleRange[1]]), ed.reroll()), 0.05, 0.01)} to {num(ed.scaleRange[1], (v) => ((ed.scaleRange = [ed.scaleRange[0], Math.max(0.01, v)]), ed.reroll()), 0.05, 0.01)}</label>}
				</Stack>
				<RBtn icon="shuffle-line" label="Randomize" disabled={none || (!ed.randomYaw && !ed.randomScale)} onClick={() => onMessage(`${ed.randomize(ed.randomYaw, ed.randomScale)} object(s) changed.`)} title="Give the selected objects a random yaw and/or scale, with the options at the left (one undo step). The options also apply to the objects that you place from the model list." />
			</Group>
			<Group label="Edit">
				<Stack>
					<label title="The layer for 'Move to layer'. The default is the active layer.">Layer <select value={target} onChange={(e) => setTarget(Number(e.target.value))}>{ed.store.shown().map((l) => <option key={l} value={l}>{ed.store.layers[l].name}</option>)}</select></label>
					<SBtn icon="folder-transfer-line" label="Move to layer" disabled={none || !ed.store.layers[target] || ed.store.layers[target].deleted} onClick={() => {
						const n = ed.moveToLayer(target);
						onMessage(n ? `${n.toLocaleString()} object(s) moved to the layer ${ed.store.layers[target].name}.` : `No objects moved: the selected objects are already in the layer ${ed.store.layers[target].name}, or their layers are locked or hidden.`);
					}} title="Move all selected objects (also from more than one layer) into the layer above. One undo step." />
					<SBtn icon="exchange-line" label="Replace model" disabled={none || !shown} onClick={async () => {
						const n = await ed.replaceModel(shown!);
						onMessage(`${n.toLocaleString()} object(s) now use ${shown}.`);
					}} title={shown ? `Change the model of the selected objects to ${shown} (the model in the preview). The positions stay. One undo step.` : "Click a model in the model list first"} />
				</Stack>
				<Stack>
					<SBtn icon="landscape-line" label="To terrain" disabled={none} onClick={() => ed.align(true)} title="Turn the selected objects to the slope of the terrain under them. The yaw and the height above the terrain stay. One undo step." />
					<SBtn icon="ruler-line" label="Upright" disabled={none} onClick={() => ed.align(false)} title="Turn the selected objects upright (flat, as the sea surface). The yaw and the height above the terrain stay. One undo step." />
				</Stack>
				<Stack>
					<SBtn icon="arrow-down-line" label="Sink" disabled={none || !sinkBy} onClick={() => onMessage(`${ed.sink(sinkBy).toLocaleString()} object(s) moved ${Math.abs(sinkBy)} m ${sinkBy > 0 ? "down" : "up"}.`)} title="Move the selected objects down by this distance (negative: up). For example tree roots that stick out on steep ground. One undo step." />
					<label title="The distance for Sink in meters (negative: up)">m {num(sinkBy, setSinkBy, 0.25)}</label>
				</Stack>
				<Stack>
					<SBtn icon="more-line" label="Distribute" disabled={ed.selection.size < 2} onClick={() => onMessage(`${ed.distribute(turn)} object(s) spread evenly.`)} title="Spread the selected objects evenly on the line between the two end objects (one undo step)" />
					<label title="Distribute also turns each object along the line"><input type="checkbox" checked={turn} onChange={(e) => setTurn(e.target.checked)} />Turn to line</label>
				</Stack>
			</Group>
			<Group label="Clear around">
				<RBtn icon="eraser-line" label="Clear around" disabled={!ed.selection.size || !!busy} onClick={async () => {
					const n = await ed.clearAround(clear.dist, clear.test, clear.other);
					onMessage(`${n.toLocaleString()} object(s) near the selected objects deleted.`);
				}} title="Delete the objects near the bounding boxes of the selected objects (for example trees that clip into cliff rocks). The selected objects stay. One undo step." />
				<Stack>
					<label title="The distance from each selected object: from its faces (Under the model) or from its bounding box (0: in the model or the box only)">Within m {num(clear.dist, (v) => setClear({ ...clear, dist: Math.max(0, v) }), 0.5, 0)}</label>
					<label title="Under the model: the bottom center of an object (the foot of a tree trunk) must be in or under the faces of a selected model, not only in its box. Use it for large rocks: their boxes are much larger than the rocks. Base point: the bottom center must be near the box. Some trees can stay with their crowns over the box. Any part: a part of the object box must be near the box (more objects).">Test <select value={clear.test} onChange={(e) => setClear({ ...clear, test: e.target.value as ClearTest })}>
						<option value="under">Under the model</option>
						<option value="base">Base point</option>
						<option value="box">Any part</option>
					</select></label>
					<label title="On: the objects in the layers of the selected objects stay (for example the scree stones of the cliff layer)"><input type="checkbox" checked={clear.other} onChange={(e) => setClear({ ...clear, other: e.target.checked })} />Other layers only</label>
				</Stack>
			</Group>
			<Group label="Imprint">
				<RBtn icon="stamp-line" label="Imprint" on={page === "imprint"} onClick={() => setPage(page === "imprint" ? null : "imprint")} title="Show the imprint in the property panel: paint the top view of the selected objects on the satellite image (colors, contact darkening) or their outline in a mask layer. Click again to hide it." />
			</Group>
			<Group label="Hide and lock">
				<Stack>
					<SBtn icon="eye-off-line" label="Hide" disabled={none} onClick={() => ed.hideSelection()} title={`Hide the selected objects (${keyText("obj.hide")}). They stay in the project and the export.`} />
					<SBtn icon="eye-line" label={`Show all${ed.store.hidden.size ? ` (${ed.store.hidden.size})` : ""}`} disabled={!ed.store.hidden.size} onClick={() => ed.unhideAll()} title={`Show all hidden objects again (${keyText("obj.showAll")})`} />
				</Stack>
				<Stack>
					<SBtn icon="lock-line" label="Lock" disabled={none} onClick={() => ed.lockSelection()} title="Lock the selected objects: they cannot be selected or changed. The project file keeps the lock." />
					<SBtn icon="lock-unlock-line" label={`Unlock all${ed.store.locked.size ? ` (${ed.store.locked.size})` : ""}`} disabled={!ed.store.locked.size} onClick={() => ed.unlockAll()} title="Unlock all locked objects" />
				</Stack>
			</Group>
			<Group label="Compositions">
				<Stack>
					<SBtn icon="save-3-line" label="Save" disabled={busyOrNo || none} onClick={async () => {
						const path = await save({ title: "Save the selection as a composition", filters: [{ name: "Terrain Tool composition", extensions: ["ttcomp"] }] });
						if (!path) return;
						const items = ed.composition();
						await writeText(path, JSON.stringify({ format: "terrain-tool-composition", version: 1, objects: items }, null, "\t"));
						onMessage(`Composition saved: ${items.length} object(s) in ${path.split(/[\\/]/).pop()}.`);
					}} title="Save the selected objects as a composition file (.ttcomp), relative to their center, z above the terrain" />
					<SBtn icon="stack-line" label="Place" on={page === "composition"} disabled={busyOrNo || !terrain || !ct} onClick={async () => {
						const m = await openComposition(ct!);
						if (m === null) return;
						onMessage(m);
						setPage("composition");
					}} title={`Place a composition file: it follows the mouse; click to place it (Shift+click: more), ${keyText("tool.turn")} or Alt+wheel turns it. The property panel shows the options (mirror, terrain fit, delete the objects in it) and the compounds of the file.`} />
				</Stack>
			</Group>
			<Group label="Check">
				<RBtn icon="ruler-2-line" label="Measure" on={ed.measuring} disabled={!terrain} onClick={() => ed.setMeasure(!ed.measuring)} title={`Click two points: the distance, the 3D distance, the height difference, and the slope show in the status line. ${keyText("tool.cancel")} or a click here ends it.`} />
				<RBtn icon="search-eye-line" label="Map check" on={page === "check"} onClick={() => setPage(page === "check" ? null : "check")} title="Show the map check in the property panel: objects outside the map, models that did not load, duplicates (with Delete duplicates), and stacked, floating, sunk, and sea objects. Do this before the export. Click again to hide it." />
			</Group>
		</>
	);
}

// Populate tab: the tools that add objects in areas or along roads and lines, and the tools that delete objects in an area that you draw.
// Without an active tool, the property panel shows the object fill.
export function PopulateRibbon({ terrain, sb, ft, stl, cl, rg, rd, erase, toolOn, toolsOff, focus }: {
	terrain?: Terrain;
	sb: ScatterBrush | null;
	ft: FenceTool | null;
	stl: SettleTool | null;
	cl: CliffTool | null;
	rg: CliffTool | null;
	rd: RoadDecalTool | null;
	// The polygon and the lasso erase tools.
	erase: (EraseArea | null)[];
	toolOn: (t: Switch) => void;
	toolsOff: () => void;
	focus: () => void;
}) {
	const anyOn = [sb, ft, stl, cl, rg, rd, ...erase].some((x) => x?.enabled);
	return (
		<>
			<Group label="Fill">
				<RBtn icon="plant-line" label="Object fill" on={!anyOn} onClick={toolsOff} title="Fill mask layers with objects, with the settings in the property panel. The scatter brush uses the same recipe. This stops the active tool." />
				<RBtn icon="brush-line" label="Scatter brush" on={!!sb?.enabled} disabled={!terrain} onClick={() => toolOn(sb)} title="Paint objects with the recipe of the object fill (property panel). Shift+paint removes them. Click again to stop." />
			</Group>
			<Group label="Place">
				<RBtn icon="road-map-line" label="Road decals" on={!!rd?.enabled} disabled={!terrain} onClick={() => toolOn(rd)} title="Click near a road: the full road gets decals (cracks, crack seal, patches, oil stains, dirt road sets) along it, at random places inside the road width. Click the road again for new decals. Settings in the property panel. Click again to stop." />
				<RBtn icon="layout-grid-line" label="Fence tool" on={!!ft?.enabled} disabled={!terrain} onClick={() => toolOn(ft)} title="Drag a rectangle (or a line, see the property panel) on the terrain: it fills with whole fence pieces (the model that you picked in the model list, or the vanilla wire fence). R: turn by 15 degrees. Click again to stop." />
			</Group>
			<Group label="Generate">
				<RBtn icon="community-line" label="Settlement" on={!!stl?.enabled && !stl.foot} disabled={!terrain} onClick={() => toolOn(stl)} title="Generate a settlement: buildings along the roads near a point, compounds with fences, and props. For buildings in footprint polygons (for example OSM buildings), use Footprints in the Shapes tab. Settings in the property panel. Click again to stop." />
				<RBtn icon="landscape-fill" label="Cliffs" on={!!cl?.enabled} disabled={!terrain} onClick={() => toolOn(cl)} title="Put cliff rocks of one rock type on steep ground: click the steep ground. Scree stones go below it, and the mask can be painted. Settings in the property panel. Click again to stop." />
				<RBtn icon="triangle-line" label="Ridges" on={!!rg?.enabled} disabled={!terrain} onClick={() => toolOn(rg)} title="Put rocks of one rock type along the crest of steep ridges: click near a ridge. Scree stones go on the two sides, and the mask can be painted. Settings in the property panel. Click again to stop." />
			</Group>
			<Group label="Delete objects">
				{erase.map((x, i) => (
					<RBtn key={i} icon={i === 0 ? "shape-line" : "pen-nib-line"} label={i === 0 ? "Polygon" : "Lasso"} on={!!x?.enabled} disabled={!terrain} onClick={() => (toolOn(x), focus())} title={`Delete the objects inside an area that you draw (visible layers that are not locked; one undo step). ${i === 0 ? `Click the points; ${keyText("tool.finish")} or double-click ends the area. ${keyText("tool.backPoint")} removes the last point.` : "Drag on the terrain."} ${keyText("tool.cancel")} cancels the area. Click again to stop.`} />
				))}
			</Group>
		</>
	);
}

// The object layers of the store, with the models of the open layers and the fills.
export function LayersPanel({ ed, redraw, exportText, onEditSettlement }: { ed: Editor; redraw: () => void; exportText: (layer: number) => void; onEditSettlement?: (k: number) => void }) {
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
						<button className="icon" disabled={!inTauri} onClick={() => exportText(i)} title="Export the layer as object text"><Icon name="file-download-line" /></button>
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
	return (
		<>
			<b>{vals.length === 1 ? ed.store.models[ed.store.model[[...ed.selection][0]]] : `${vals.length.toLocaleString()} objects selected`}</b>
			{field("X", "x", 3, "Easting in TB coordinates (with the map offset)")}
			{field("Y", "y", 3, "Northing in TB coordinates (with the map offset)")}
			<div className="row">
				{field(relative ? "Z (above terrain)" : "Z (above sea)", "z", 3, "The height of the model origin, as in the object text")}
				<button className={relative ? "on" : ""} onClick={() => setRelative(!relative)} title="Z above the terrain (relative) or above sea level (absolute). The same choice as the object text import.">{relative ? "Rel" : "ASL"}</button>
			</div>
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

// The choices of a mission import (Objects > Import > Mission). The last choices stay (project file).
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
