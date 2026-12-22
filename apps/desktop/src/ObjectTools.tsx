// Objects tab, property panel: the tools for the selected objects that have settings (below the position, the angles, and the scale),
// and the selection by slope. The settings stay with the project (see toolstate.ts).
import { useState } from "react";
import type { ClearTest } from "./clearbox";
import type { Terrain } from "./data";
import type { Editor } from "./editor";
import type { Say } from "./messages";
import type { Kind } from "./modeltree";
import { useToolState } from "./toolstate";
import { Btn, num } from "./ui";

export function ObjectTools({ ed, busy, terrain, shown, onMessage }: {
	ed: Editor;
	busy: string;
	terrain?: Terrain;
	// The model in the preview of the model list (for Replace model).
	shown?: string;
	onMessage: Say;
}) {
	// The layer for "Move to layer": the active layer until the user selects another one.
	const [pick, setTarget] = useState<number | null>(null);
	const [turn, setTurn] = useState(false);
	const [slope, setSlope] = useToolState<{ min: number; max: number; kind: "" | Kind; scope: "selection" | "view" | "map" }>("objects.slope", { min: 30, max: 90, kind: "tree", scope: "view" });
	const [sinkBy, setSinkBy] = useToolState("objects.sinkBy", 1.5);
	const [clear, setClear] = useToolState<{ dist: number; test: ClearTest; other: boolean }>("objects.clear", { dist: 1, test: "under", other: true });
	const st = ed.store;
	const target = pick !== null && st.layers[pick] && !st.layers[pick].deleted ? pick : ed.activeLayer;
	const none = !ed.selection.size;
	const count = (n: number, text: string) => onMessage(`${n.toLocaleString()} object(s) ${text}`);
	return (
		<>
			<b className="sub">Edit</b>
			<label className="field-row" title="The layer for 'Move to layer'. The default is the active layer.">Layer <select value={target} onChange={(e) => setTarget(Number(e.target.value))}>{st.shown().map((l) => <option key={l} value={l}>{st.layers[l].name}</option>)}</select></label>
			<div className="row wrap">
				<Btn icon="folder-transfer-line" disabled={none || !st.layers[target] || st.layers[target].deleted} onClick={() => {
					const n = ed.moveToLayer(target);
					if (n) count(n, `moved to the layer ${st.layers[target].name}.`);
					else onMessage(`No objects moved: the selected objects are already in the layer ${st.layers[target].name}, or their layers are locked or hidden.`, "warning");
				}} title="Move all selected objects (also from more than one layer) into the layer above. One undo step.">Move to layer</Btn>
				<Btn icon="exchange-line" disabled={none || !shown} onClick={async () => count(await ed.replaceModel(shown!), `now use ${shown}.`)} title={shown ? `Change the model of the selected objects to ${shown} (the model in the preview). The positions stay. One undo step.` : "Click a model in the model list first"}>Replace model</Btn>
				<Btn icon="landscape-line" disabled={none} onClick={() => ed.align(true)} title="Turn the selected objects to the slope of the terrain under them. The yaw and the height above the terrain stay. One undo step.">To terrain</Btn>
				<Btn icon="ruler-line" disabled={none} onClick={() => ed.align(false)} title="Turn the selected objects upright (flat, as the sea surface). The yaw and the height above the terrain stay. One undo step.">Upright</Btn>
			</div>
			<b className="sub">Random</b>
			<label title="Each placed object gets a random yaw"><input type="checkbox" checked={ed.randomYaw} onChange={() => ((ed.randomYaw = !ed.randomYaw), ed.reroll())} />Yaw</label>
			<label title="Each placed object gets a random scale in the range"><input type="checkbox" checked={ed.randomScale} onChange={() => ((ed.randomScale = !ed.randomScale), ed.reroll())} />Scale</label>
			{ed.randomScale && <label className="field-row" title="The scale range, from and to">Range {num(ed.scaleRange[0], (v) => ((ed.scaleRange = [Math.max(0.01, v), ed.scaleRange[1]]), ed.reroll()), 0.05, 0.01)} {num(ed.scaleRange[1], (v) => ((ed.scaleRange = [ed.scaleRange[0], Math.max(0.01, v)]), ed.reroll()), 0.05, 0.01)}</label>}
			<div className="row wrap">
				<Btn icon="shuffle-line" disabled={none || (!ed.randomYaw && !ed.randomScale)} onClick={() => count(ed.randomize(ed.randomYaw, ed.randomScale), "changed.")} title="Give the selected objects a random yaw and/or scale, with the options above (one undo step). The options also apply to the objects that you place from the model list.">Randomize</Btn>
			</div>
			<b className="sub">Sink</b>
			<label className="field-row" title="The distance for Sink in meters (negative: up)">Distance m {num(sinkBy, setSinkBy, 0.25)}</label>
			<div className="row wrap">
				<Btn icon="arrow-down-line" disabled={none || !sinkBy} onClick={() => count(ed.sink(sinkBy), `moved ${Math.abs(sinkBy)} m ${sinkBy > 0 ? "down" : "up"}.`)} title="Move the selected objects down by this distance (negative: up). For example tree roots that stick out on steep ground. One undo step.">Sink</Btn>
			</div>
			<b className="sub">Distribute</b>
			<label title="Distribute also turns each object along the line"><input type="checkbox" checked={turn} onChange={(e) => setTurn(e.target.checked)} />Turn to line</label>
			<div className="row wrap">
				<Btn icon="more-line" disabled={ed.selection.size < 2} onClick={() => count(ed.distribute(turn), "spread evenly.")} title="Spread the selected objects evenly on the line between the two end objects (one undo step)">Distribute</Btn>
			</div>
			<b className="sub">Clear around</b>
			<label className="field-row" title="The distance from each selected object: from its faces (Under the model) or from its bounding box (0: in the model or the box only)">Within m {num(clear.dist, (v) => setClear({ ...clear, dist: Math.max(0, v) }), 0.5, 0)}</label>
			<label className="field-row" title="Under the model: the bottom center of an object (the foot of a tree trunk) must be in or under the faces of a selected model, not only in its box. Use it for large rocks: their boxes are much larger than the rocks. Base point: the bottom center must be near the box. Some trees can stay with their crowns over the box. Any part: a part of the object box must be near the box (more objects).">Test <select value={clear.test} onChange={(e) => setClear({ ...clear, test: e.target.value as ClearTest })}>
				<option value="under">Under the model</option>
				<option value="base">Base point</option>
				<option value="box">Any part</option>
			</select></label>
			<label title="On: the objects in the layers of the selected objects stay (for example the scree stones of the cliff layer)"><input type="checkbox" checked={clear.other} onChange={(e) => setClear({ ...clear, other: e.target.checked })} />Other layers only</label>
			<div className="row wrap">
				<Btn icon="eraser-line" disabled={none || !!busy} onClick={async () => count(await ed.clearAround(clear.dist, clear.test, clear.other), "near the selected objects deleted.")} title="Delete the objects near the bounding boxes of the selected objects (for example trees that clip into cliff rocks). The selected objects stay. One undo step.">Clear around</Btn>
			</div>
			<b className="sub">Select by slope</b>
			<label className="field-row" title="The terrain slope under the object position, from and to (degrees)">Slope ° {num(slope.min, (v) => setSlope({ ...slope, min: Math.max(0, Math.min(90, v)) }), 5, 0)} {num(slope.max, (v) => setSlope({ ...slope, max: Math.max(0, Math.min(90, v)) }), 5, 0)}</label>
			<label className="field-row" title="Only objects of this kind (from the model scan: the model property, the editor subcategory, or the t_ and b_ name prefixes of mod models)">Kind <select value={slope.kind} onChange={(e) => setSlope({ ...slope, kind: e.target.value as "" | Kind })}>
				<option value="">All</option>
				<option value="tree">Trees</option>
				<option value="bush">Bushes</option>
				<option value="rock">Rocks</option>
			</select></label>
			<label className="field-row" title="Where 'By slope' looks: the objects of the selection (filter it), the objects in the view, or all objects of the map">In <select value={slope.scope} onChange={(e) => setSlope({ ...slope, scope: e.target.value as typeof slope.scope })}>
				<option value="selection">Selection</option>
				<option value="view">View</option>
				<option value="map">Map</option>
			</select></label>
			<div className="row wrap">
				<Btn icon="filter-3-line" disabled={!terrain || (none && slope.scope === "selection")} onClick={() => {
					const n = ed.selectBySlope(Math.min(slope.min, slope.max), Math.max(slope.min, slope.max), slope.kind || null, slope.scope);
					if (n || !slope.kind || ed.kinds.size) count(n, "selected.");
					else onMessage("0 objects selected: the kinds come from the model scan. Scan the asset folders (Models page) first.", "warning");
				}} title="Select the objects on terrain with a slope in the range, of one kind (trees, bushes, or rocks): in the selection, in the view, or on the map. For example, select the trees on steep ground, then Sink them so that their roots do not stick out.">By slope</Btn>
			</div>
		</>
	);
}
