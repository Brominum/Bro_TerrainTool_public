// Shapes tab: the ribbon (files, draw, select, roads, footprints, delete objects, show, export), and the dialog of the line join.
import { useState } from "react";
import { useToolState } from "./toolstate";
import { open } from "@tauri-apps/plugin-dialog";
import type { Terrain } from "./data";
import type { PathTool } from "./pathtool";
import type { SettleTool } from "./settletool";
import { importShpFiles, shapeFiles } from "./ShapesPanel";
import type { ShapeEditor } from "./shapeview";
import { Group, NumInput, RBtn, SBtn, Stack } from "./ui";
import { keyText } from "./keys";
import type { Say } from "./messages";

export function ShapesRibbon({ se, stl, pt, onFoot, terrain, hasMask, clearDist, setClearDist, setError, setBusy, redraw, focus }: {
	se: ShapeEditor;
	hasMask: boolean;
	stl: SettleTool | null;
	// The least-cost path tool.
	pt: PathTool | null;
	// Start the building preview for the footprints of a shape group.
	onFoot: (group: string) => void;
	terrain?: Terrain;
	clearDist: number;
	setClearDist: (v: number) => void;
	setError: Say;
	setBusy: (label: string) => void;
	redraw: () => void;
	focus: () => void;
}) {
	const files = shapeFiles(se, terrain, setError, setBusy, redraw);
	// Select by property: the key (ID by default) and the value.
	const [by, setBy] = useToolState("shapes.selectBy", { key: "ID", value: "" });
	// Simplify: the smallest turn (degrees) that a point needs to stay.
	const [simp, setSimp] = useToolState("shapes.simplify", { angle: 5 });
	const nsel = se.selectedShapes().filter((x) => x.kind !== "point").length;
	const doSimplify = () => se.simplify(simp.angle).then((r) => setError(r.points ? `${r.points} point(s) removed from ${r.shapes} shape(s) (${keyText("edit.undo")} gives them back).` : `No point turns less than ${simp.angle}°.`, r.points ? "result" : "warning"), (e) => setError(String(e), "error"));
	// Least-cost path: the selected line to route through its points.
	const routeTarget = se.shape(se.selected);
	const canRoute = routeTarget?.kind === "line" && routeTarget.points.length >= 2 && !se.locked.has(routeTarget.group) && !se.hidden.has(routeTarget.group);
	const togglePath = () => {
		if (!pt) return;
		if (!pt.enabled) {
			se.finish();
			se.setMaskPicking(false);
		}
		pt.setEnabled(!pt.enabled);
		redraw();
		focus();
	};
	const routeLine = () => routeTarget && pt?.routeLine(routeTarget).then(redraw, (e) => setError(String(e), "error"));
	// Join ends: the properties that are not the same, and the value to keep for each (open dialog), or null.
	const [join, setJoin] = useState<{ list: { key: string; a?: string; b?: string }[]; pick: Record<string, string | undefined> } | null>(null);
	const pair = se.joinPair();
	const split = se.splitPoint();
	// The selected points (Ctrl+drag in the view).
	const npts = se.pointCount();
	const doJoin = (pick: Record<string, string | undefined>) => {
		setJoin(null);
		se.joinEnds(pick).then(() => (setError(`The two lines are now one line (${keyText("edit.undo")} gives them back).`), redraw()), (e) => setError(String(e), "error"));
	};
	const startJoin = () => {
		const list = se.joinConflicts();
		if (!list.length) return doJoin({});
		setJoin({ list, pick: Object.fromEntries(list.map((c) => [c.key, c.a ?? c.b])) });
	};
	const value = (v?: string) => (v === undefined ? "(none)" : v === "" ? "(empty)" : v);
	// Import a building SHP (polygons; a new import of the same file replaces its shapes), then show the building preview.
	const importBuildings = async () => {
		const f = await open({ title: "Select the building footprints (SHP with polygons)", multiple: false, directory: false, filters: [{ name: "Shapefile", extensions: ["shp"] }] });
		if (typeof f !== "string") return;
		try {
			const { notes } = await importShpFiles(se, terrain, [f], true);
			const group = f.split(/[\\/]/).pop()!.replace(/\.shp$/i, "");
			const n = se.shapes.filter((x) => !x.deleted && x.group === group && x.kind === "polygon").length;
			if (!n) return setError(`${group}.shp has no polygons.`, "warning");
			onFoot(group);
			setError(`${n} footprints imported into the group "${group}" (${notes.join("; ")}). The preview shows the buildings: set the models and the fit in the property panel, then Commit.`);
		} catch (e) {
			setError(String(e), "error");
		}
		redraw();
	};
	// The group of the selected polygon, else the last footprint group.
	const footGroup = () => {
		const sel = se.selectedShapes().find((x) => x.kind === "polygon");
		return sel?.group ?? stl?.settings.footGroup ?? "buildings";
	};
	return (
		<>
			<Group label="Files">
				<RBtn icon="file-upload-line" label="Import SHP" disabled={!terrain} onClick={files.importShp} title="Read SHP files (TB coordinates). Each file becomes a layer. Without road types, the tool reads the RoadsLib.cfg next to the SHP files." />
			</Group>
			<Group label="Draw">
				{(["line", "polygon", "point"] as const).map((k) => (
					<RBtn key={k} icon={{ line: "route-line", polygon: "shape-line", point: "map-pin-line" }[k]} label={`New ${k}`} on={se.drawing !== null && se.shape(se.drawing)?.kind === k} disabled={!terrain} onClick={() => (pt?.enabled && pt.setEnabled(false), se.drawing !== null && se.shape(se.drawing)?.kind === k ? se.finish() : se.start(k), redraw(), focus())} title={`Click on the terrain to add points. A click on the last point, ${keyText("tool.finish")}, a double-click, or a second click on this button ends the shape. For a power line, draw a line and set its type in the property panel.`} />
				))}
				<RBtn icon="contrast-drop-line" label="From mask" on={se.maskPicking} disabled={!terrain || !hasMask} onClick={() => (pt?.enabled && pt.setEnabled(false), se.setMaskPicking(!se.maskPicking), redraw(), focus())} title={hasMask ? `Click on the terrain: a closed line on the outline of the mask color region there (the pixels of that color that touch at a side, without the holes). For example a field in grass: then set Object along line in the property panel for a fence. ${keyText("tool.cancel")} cancels.` : "Open a mask first (Paint tab)"} />
			</Group>
			<Group label="Path">
				<RBtn icon="signpost-line" label="Least-cost" on={!!pt?.enabled} disabled={!terrain || !pt} onClick={togglePath} title={`Click two or more points on the terrain: the path with the lowest cost goes from point 1 to point 2, then to point 3, and so on. The costs (grade, slope, turns, water, mask layers) are in the property panel. ${keyText("tool.finish")} or Commit makes a new line. ${keyText("tool.cancel")} stops.`} />
				<RBtn icon="guide-line" label="Route line" disabled={!terrain || !pt || !canRoute || !!pt?.busy} onClick={routeLine} title={canRoute ? "Put the selected line on the least-cost path through its points, in order. The line keeps its properties. Uses the settings of the least-cost path tool. One undo step." : "Select a line with two points at least (draw it with New line). Then the line goes on the least-cost path through its points."} />
			</Group>
			<Group label="Select">
				<Stack>
					<label title="The property to compare (the DBF field), for example ID for the road type">Property <input className="short" value={by.key} onChange={(e) => setBy({ ...by, key: e.target.value })} /></label>
					<label title="The value of the property, for example 5. Enter: select. Shift+Enter: add to the selection.">Value <input className="short" value={by.value} onChange={(e) => setBy({ ...by, value: e.target.value })} onKeyDown={(e) => e.key === "Enter" && (setError(`${se.selectBy(by.key, by.value, e.shiftKey)} shape(s) selected.`), redraw())} /></label>
				</Stack>
				<Stack>
					<SBtn icon="filter-line" label="Select" disabled={!by.key.trim()} onClick={() => (setError(`${se.selectBy(by.key, by.value)} shape(s) selected.`), redraw())} title="Select all shapes (in visible layers) that have this property value. You can also drag a box in the view to select shapes (Shift+drag adds)." />
					<SBtn icon="focus-2-line" label="Go to" disabled={se.selected === null} onClick={() => se.focus()} title={`Move the camera to the selected shape (${keyText("view.focus")})`} />
				</Stack>
			</Group>
			<Group label="Roads">
				<RBtn icon="git-merge-line" label="Join ends" disabled={typeof pair === "string"} onClick={startJoin} title={typeof pair === "string" ? pair : "Make one line of the two lines: the two end points go to their middle point. If the properties (for example ID or ORDER) are not the same, the tool asks which values to keep."} />
				<RBtn icon="scissors-cut-line" label="Split" disabled={typeof split === "string"} onClick={() => se.splitAt().then((id) => setError(id === null ? `The closed line is now open at the point (${keyText("edit.undo")} gives it back).` : `The line is now two lines (${keyText("edit.undo")} gives back one line).`), (e) => setError(String(e), "error"))} title={typeof split === "string" ? split : "Split the line at the selected point. The two lines both have the point, and the second line gets the same properties. A closed line opens at the point."} />
				<RBtn icon="scissors-2-line" label="Split off" disabled={!npts} onClick={() => se.splitOff().then((n) => setError(n ? `${n} new line(s). The selected parts are selected (${keyText("edit.undo")} gives back the shapes).` : "No change: select points between the ends of a line, or not all points of a shape."), (e) => setError(String(e), "error"))} title={npts ? `Cut the shapes at the ${npts} selected point(s). Each run of selected points becomes its own line, and each part between the runs too. The parts touch at the cut points. A polygon becomes lines. One undo step. Delete removes the selected points.` : "Ctrl+drag a box in the view to select points (Ctrl+Shift+drag adds). Then cut the shapes at the selected points."} />
				<RBtn icon="links-line" label="Snap ends" disabled={!se.roadLines().length} onClick={() => se.snapRoadEnds().then((n) => setError(n ? `${n} road end(s) moved to an exact point of the other road (${keyText("edit.undo")} gives them back).` : "No gaps."), (e) => setError(String(e), "error"))} title="Move each road end that is 0.01 to 3 m from another road to an exact point of that road. If that road has no point near, it gets a new point. One undo step." />
			</Group>
			<Group label="Simplify">
				<RBtn icon="pencil-ruler-2-line" label="Simplify" disabled={!nsel && !npts} onClick={doSimplify} title={npts ? `Remove the selected points (${npts}) where the line turns less than the angle. One undo step.` : "Remove the points of the selected lines and polygons where the line turns less than the angle (the smallest turn first). The ends of a line stay. With selected points (Ctrl+drag), only those points can go. One undo step."} />
				<Stack>
					<label title="A point stays when the line turns this angle or more at the point (degrees). 0: straight on.">Angle ° <NumInput value={simp.angle} onChange={(v) => setSimp({ angle: Math.max(0, Math.min(180, v)) })} step={1} min={0} /></label>
				</Stack>
			</Group>
			<Group label="Footprints">
				<RBtn icon="building-2-line" label="Import" disabled={!terrain} onClick={importBuildings} title="Import building footprints (a SHP file with polygons, for example from the GTT plugin) and show a preview of a building in each footprint. A new import of the same file replaces its footprints." />
				<RBtn icon="community-line" label="Preview" on={!!stl?.enabled && stl.foot} disabled={!terrain || !stl} onClick={() => (stl?.enabled && stl.foot ? stl.setEnabled(false) : onFoot(footGroup()), redraw())} title="Show the building preview for the footprints that are there (the group of the selected polygon, else the last group). Settings in the property panel. Click again to stop." />
			</Group>
			<Group label="Delete objects">
				<RBtn icon="eraser-line" label="Near shapes" disabled={!se.selectedShapes().length} onClick={() => setError(`${se.clearNear(clearDist)} objects deleted near ${se.selectedShapes().length} shape(s).`)} title="Delete the objects near the selected shapes (visible layers that are not locked; one undo step): within the distance of a line, of a road edge (half the road width is added), of a point, or of a polygon edge, and inside polygons." />
				<Stack>
					<label title="Distance in meters from the line, the road edge, the point, or the polygon edge">Distance m <NumInput value={clearDist} onChange={(v) => setClearDist(Math.max(0, v))} step={1} min={0} /></label>
				</Stack>
			</Group>
			<Group label="Export">
				<RBtn icon="file-download-line" label="SHP" disabled={!se.shapes.some((x) => !x.deleted)} onClick={files.exportShp} title="Write one SHP set for each layer, in TB coordinates. A layer named roads gives roads.shp." />
			</Group>
			{join && (
				<div className="dialog-back" onClick={() => setJoin(null)}>
					<div className="dialog" role="dialog" aria-label="Join lines" onClick={(e) => e.stopPropagation()}>
						<b>The properties of the two lines are not the same</b>
						<div className="muted">Select the value that the joined line keeps.</div>
						{join.list.map((c) => (
							<div key={c.key} className="field-row">
								<span>{c.key}</span>
								{(["a", "b"] as const).map((k) => (
									<label key={k} title={k === "a" ? "The value of the first line (clicked first)" : "The value of the second line"}>
										<input type="radio" name={`join-${c.key}`} checked={join.pick[c.key] === c[k]} onChange={() => setJoin({ ...join, pick: { ...join.pick, [c.key]: c[k] } })} />
										{k === "a" ? "Line 1" : "Line 2"}: {value(c[k])}
									</label>
								))}
							</div>
						))}
						<div className="row">
							<button onClick={() => doJoin(join.pick)}>Join</button>
							<button onClick={() => setJoin(null)}>Cancel</button>
						</div>
					</div>
				</div>
			)}
		</>
	);
}
