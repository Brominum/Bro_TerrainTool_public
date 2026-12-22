// Map check panel (Objects tab, property panel): the problems of checkMap in groups. A click on a row selects the object (or the
// objects) and moves the camera there. Ctrl+click adds or removes a row, Shift+click adds the rows from the last clicked row: the
// objects of all picked rows are selected (the camera stays). "Select all" selects all objects of a group, for example to delete them with Delete.
// "Delete duplicates" deletes the copies of the Duplicates group in one undo step. "Make upright" turns the objects of the Tilted
// LandContact group straight up in one undo step. "Move inside" moves the road points outside the map inside the edge in one undo step.
import { useState } from "react";
import { useToolState } from "./toolstate";
import { modelsOtherPath, type Terrain } from "./data";
import type { Editor } from "./editor";
import { checkMap, facePoints, ROAD_PAD, type CheckGroup, type Issue } from "./mapchecks";
import { moveInside, pointsOutside, roadId } from "./shapes";
import type { ShapeEditor } from "./shapeview";
import { Icon, NumInput } from "./ui";
import type { Viewer } from "./viewer";
import type { Say } from "./messages";

// Rows that show in each group.
const ROWS = 200;

export function MapCheck({ ed, viewer, shapes, terrain, onError, onBusy }: { ed: Editor; viewer: Viewer; shapes: ShapeEditor | null; terrain?: Terrain; onError: Say; onBusy: (label: string) => void }) {
	const [tolerance, setTolerance] = useToolState("mapCheck.tolerance", 0.5);
	// Buried: the part (%) of the face area above the ground that an object can have and still be in the group.
	const [buriedPct, setBuriedPct] = useState(0);
	const [groups, setGroups] = useState<CheckGroup[] | null>(null);
	const [open, setOpen] = useState<string | null>(null);
	// The picked rows of the open group (row numbers), and the last clicked row (for Shift+click).
	const [picked, setPicked] = useState<{ group: string; rows: Set<number>; last: number } | null>(null);
	const run = async () => {
		if (!terrain) return onError("Open a heightmap first.", "warning");
		onBusy("Checking the map");
		try {
			const st = ed.store;
			const used = [...new Set([...st.ids()].map((id) => st.model[id]))];
			const offsets = new Map(await Promise.all(used.map(async (m) => [m, await ed.offset(m)] as const)));
			const contact = new Set((await Promise.all(used.map(async (m) => ((await ed.landContact(m)) ? m : -1)))).filter((m) => m >= 0));
			// The face points of each model, for the Buried group (the model library keeps the loaded models).
			const points = new Map(await Promise.all(used.map(async (m) => {
				const g = await ed.facesOf(st.models[m]);
				return [m, g ? facePoints(g) : undefined] as const;
			})));
			const names = used.map((m) => st.models[m]);
			const other = await modelsOtherPath(names);
			const g = checkMap(st, {
				width: terrain.ncols * terrain.cell,
				height: terrain.nrows * terrain.cell,
				ground: (x, y) => ed.ground(x, y),
				offset: (m) => offsets.get(m) ?? [0, 0, 0],
				failed: new Set(viewer.failed.map((m) => m.name)),
				otherPath: new Map(names.flatMap((n, i) => (other[i] ? [[n, other[i]!] as const] : []))),
				tolerance,
				contact: (m) => contact.has(m),
				points: (m) => points.get(m),
				buriedTolerance: buriedPct / 100,
			});
			setGroups(g);
			setOpen(g.find((x) => x.items.length)?.key ?? null);
			setPicked(null);
		} catch (e) {
			onError(String(e), "error");
		} finally {
			onBusy("");
		}
	};
	const go = (i: Issue) => {
		ed.select(i.ids);
		// An object in a locked layer cannot be selected: the camera goes to its place.
		if (ed.selection.size) ed.focus();
		else viewer.teleport(i.x, i.y);
	};
	// A click on row k of group g. Plain: go to that row. Ctrl: add or remove the row. Shift: add the rows from the last clicked row.
	const click = (g: CheckGroup, k: number, e: { ctrlKey: boolean; shiftKey: boolean; metaKey: boolean }) => {
		const old = picked?.group === g.key ? picked : null;
		if (!e.ctrlKey && !e.shiftKey && !e.metaKey) {
			setPicked({ group: g.key, rows: new Set([k]), last: k });
			return go(g.items[k]);
		}
		const rows = new Set(old?.rows ?? []);
		if (e.shiftKey && old) {
			const [a, b] = [Math.min(old.last, k), Math.max(old.last, k)];
			for (let r = a; r <= b; r++) rows.add(r);
		} else if (!rows.delete(k)) rows.add(k);
		setPicked({ group: g.key, rows, last: k });
		ed.select([...rows].flatMap((r) => g.items[r].ids));
		onError(`${ed.selection.size.toLocaleString()} object(s) selected from ${rows.size} row(s).`);
	};
	const fixDelete = (g: CheckGroup) => {
		const ids = g.items.flatMap((i) => i.ids);
		const done = ed.deleteObjects(ids);
		onError(`Deleted ${done} duplicate(s).${done < ids.length ? ` ${ids.length - done} are in locked layers or hidden, and stay.` : ""}`);
		void run();
	};
	const fixUpright = (g: CheckGroup) => {
		const ids = g.items.flatMap((i) => i.ids);
		const done = ed.upright(ids);
		onError(`Made ${done} object(s) upright.${done < ids.length ? ` ${ids.length - done} are in locked layers or hidden, and stay.` : ""}`);
		void run();
	};
	const fixInside = async () => {
		if (!terrain || !shapes) return;
		const [w, h] = [terrain.ncols * terrain.cell, terrain.nrows * terrain.cell];
		let [moved, stay] = [0, 0];
		// The changed roads make their generated objects again (for example street lights).
		await shapes.edit((all) =>
			all.flatMap((s) => {
				if (s.deleted || s.kind !== "line" || roadId(s) === undefined || !pointsOutside(s, w, h).length) return [];
				if (!shapes.usable(s)) return (stay++, []);
				moved += moveInside(s, w, h, ROAD_PAD);
				return [s.id];
			}),
		);
		onError(`Moved ${moved} road point(s) to ${ROAD_PAD} m inside the edge.${stay ? ` ${stay} road(s) are in hidden or locked shape layers, and stay.` : ""}`);
		void run();
	};
	const total = groups?.reduce((s, g) => s + g.items.length, 0) ?? 0;
	return (
		<>
			<b>Map check</b>
			<div className="muted">The objects of the shown layers (the objects that the export writes), and the road lines. Click a row to go to the object and select it. Ctrl+click and Shift+click select more rows.</div>
			<label className="field-row" title="An object is floating or sunk when its TB relative height is more than this above or below the ground">Height tolerance m <NumInput value={tolerance} onChange={(v) => setTolerance(Math.max(0, v))} step={0.25} min={0} /></label>
			<label className="field-row" title="Buried: an object with this part of its face area or less above the ground is in the group. 0: only objects with no part above the ground. For example 5: also the objects with 95 % or more under the ground.">Buried tolerance % <NumInput value={buriedPct} onChange={(v) => setBuriedPct(Math.min(100, Math.max(0, v)))} step={1} min={0} /></label>
			<button onClick={run} title="Check the objects again"><Icon name="search-eye-line" /> {groups ? "Check again" : "Check the map"}</button>
			{groups && <div className="muted">{total ? `${total} problem(s).` : "No problems."}</div>}
			{groups?.map((g) => (
				<div key={g.key} className="check-group">
					<div className="row">
						<button className={`name ${open === g.key ? "on" : ""}`} disabled={!g.items.length} onClick={() => setOpen(open === g.key ? null : g.key)} title={g.help}><Icon name={open === g.key ? "arrow-down-s-line" : "arrow-right-s-line"} /> {g.title} ({g.items.length})</button>
						{g.items.some((i) => i.ids.length) && <button onClick={() => (ed.select(g.items.flatMap((i) => i.ids)), setPicked({ group: g.key, rows: new Set(g.items.slice(0, ROWS).map((_, k) => k)), last: 0 }), ed.focus())} title="Select all objects of this group (Delete deletes them)">Select all</button>}
						{!!g.items.length && g.fix === "delete" && <button onClick={() => fixDelete(g)} title="Delete the copies in this group (one undo step). One object of each stays. Objects in locked layers stay."><Icon name="delete-bin-line" /> Delete duplicates</button>}
						{!!g.items.length && g.fix === "upright" && <button onClick={() => fixUpright(g)} title="Set the pitch and roll of the objects in this group to 0 (one undo step). The yaw, the scale, and the height above the ground stay. Objects in locked layers stay."><Icon name="ruler-line" /> Make upright</button>}
						{!!g.items.length && g.fix === "inside" && <button disabled={!shapes} onClick={fixInside} title={`Move the road points outside the map to ${ROAD_PAD} m inside the edge (one undo step). Roads in hidden or locked shape layers stay.`}><Icon name="contract-left-right-line" /> Move inside</button>}
					</div>
					{open === g.key && <>
						<div className="muted">{g.help}</div>
						<ul className="list">
							{g.items.slice(0, ROWS).map((i, k) => <li key={k} className={picked?.group === g.key && picked.rows.has(k) ? "picked" : ""} onClick={(e) => click(g, k, e)} title="Click: go to the object and select it. Ctrl+click: add or remove the row. Shift+click: add the rows from the last clicked row.">{i.text}</li>)}
						</ul>
						{g.items.length > ROWS && <div className="muted">And {g.items.length - ROWS} more (Select all selects them all).</div>}
					</>}
				</div>
			))}
		</>
	);
}
