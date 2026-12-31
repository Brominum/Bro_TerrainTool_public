// Map check panel (Objects tab, property panel): the problems of checkMap in groups. A click on a row selects the object (or the
// objects) and moves the camera there. Ctrl+click adds or removes a row, Shift+click adds the rows from the last clicked row: the
// objects of all picked rows are selected (the camera stays). "Select all" selects all objects of a group, for example to delete them with Delete.
// "Group by model" shows one row for each model; its arrow shows the rows of the model.
// The results stay when the panel closes (another tab), until the next check or another project (see results).
// "Delete duplicates" deletes the copies of the Duplicates group in one undo step. "Make upright" turns the objects of the Tilted
// LandContact group straight up in one undo step. "Move inside" moves the road points outside the map inside the edge in one undo step.
import { useEffect, useMemo, useRef, useState } from "react";
import { useToolState } from "./toolstate";
import { modelsOtherPath, type Terrain } from "./data";
import type { Editor } from "./editor";
import { byModel, checkMap, facePoints, floorPoints, liveGroups, markNew, modelRole, ROAD_PAD, type CheckGroup, type Issue } from "./mapchecks";
import { clipModel } from "./clipping";
import { skewMatrix } from "./skew";
import { moveInside, pointsOutside, roadId } from "./shapes";
import type { ShapeEditor } from "./shapeview";
import type { ObjectStore } from "./store";
import { Icon, NumInput } from "./ui";
import type { Viewer } from "./viewer";
import type { Say } from "./messages";

// The number of new objects of these issues (see markNew).
const fresh = (items: Issue[]) => items.reduce((n, i) => n + (i.fresh ?? 0), 0);

// Rows that show in each group (Group by model: in each model).
const ROWS = 200;

// The last check of each object store. The panel closes with its tab, so the results are not in the state of the panel. A new project has
// a new store, so it starts without results.
interface Result {
	groups: CheckGroup[] | null;
	// Editor.version at the check.
	version: number;
	// The open group.
	open: string | null;
	// Group by model: the model of the open group whose rows show.
	model: string | null;
	// The picked rows of the open group (row numbers), and the last clicked row (for Shift+click). `count`: the items of the group at the
	// click. With another count, the row numbers are not correct any more.
	picked: { group: string; rows: Set<number>; last: number; count: number } | null;
	// The models whose building data did not read: they are not in all groups.
	unread: string[];
}
const EMPTY: Result = { groups: null, version: 0, open: null, model: null, picked: null, unread: [] };
const results = new WeakMap<ObjectStore, Result>();

export function MapCheck({ ed, viewer, shapes, terrain, onError, onBusy }: { ed: Editor; viewer: Viewer; shapes: ShapeEditor | null; terrain?: Terrain; onError: Say; onBusy: (label: string) => void }) {
	const [tolerance, setTolerance] = useToolState("mapCheck.tolerance", 0.5);
	// Buried: the part (%) of the face area above the ground that an object can have and still be in the group.
	const [buriedPct, setBuriedPct] = useToolState("mapCheck.buried", 0);
	// Ground in buildings: the part (%) of the floor under the ground that a building can have and not be in the group.
	const [floorPct, setFloorPct] = useToolState("mapCheck.floor", 5);
	// Clipping: the part (%) of an object that can be inside another object and not be in the group.
	const [clipPct, setClipPct] = useToolState("mapCheck.clipping", 25);
	const [grouped, setGrouped] = useToolState("mapCheck.byModel", false);
	const [, redraw] = useState(0);
	const { groups: found, version, open, model, picked, unread } = results.get(ed.store) ?? EMPTY;
	const set = (c: Partial<Result>, st = ed.store) => {
		results.set(st, { ...(results.get(st) ?? EMPTY), ...c });
		redraw((n) => n + 1);
	};
	const groups = useMemo(() => found && liveGroups(found, ed.store), [found, ed.store, ed.version]);
	const stale = !!groups && version !== ed.version;
	// The panel opens again: show the picked row.
	const list = useRef<HTMLUListElement>(null);
	useEffect(() => {
		// No return value: scrollIntoView gives a promise in new WebView2 versions, and React calls the return value as a cleanup function.
		list.current?.querySelector(".picked")?.scrollIntoView({ block: "nearest" });
	}, []);
	const run = async () => {
		if (!terrain) return onError("Open a heightmap first.", "warning");
		onBusy("Checking the map");
		try {
			const st = ed.store;
			const used = [...new Set([...st.ids()].map((id) => st.model[id]))];
			const offsets = new Map(await Promise.all(used.map(async (m) => [m, await ed.offset(m)] as const)));
			const skews = new Map(await Promise.all(used.map(async (m) => [m, await ed.skewOf(m)] as const)));
			// The face points of each model, for the Buried group (the model library keeps the loaded models).
			const points = new Map(await Promise.all(used.map(async (m) => {
				const g = await ed.facesOf(st.models[m]);
				return [m, g ? facePoints(g) : undefined] as const;
			})));
			const names = used.map((m) => st.models[m]);
			const other = await modelsOtherPath(names);
			// The floor points of the buildings, for the Ground in buildings group. A model that did not read before gets one more try.
			ed.forgetFailed();
			await ed.loadInfos(names);
			const floors = new Map(used.map((m) => {
				const i = ed.infos.get(st.models[m]);
				return [m, i ? floorPoints(i) : undefined] as const;
			}));
			// The points and the solid parts of each model, for the Clipping group.
			const clips = new Map(used.map((m) => {
				const [n, f] = [st.models[m], points.get(m)];
				const role = modelRole(n);
				return [m, f && role !== "wire" ? clipModel(n, f, ed.infos.get(n), offsets.get(m)!, ed.kindOf(m) ?? (role === "rock" ? "rock" : undefined)) : undefined] as const;
			}));
			st.freed = new Set();
			const version = ed.version;
			const g = checkMap(st, {
				width: terrain.ncols * terrain.cell,
				height: terrain.nrows * terrain.cell,
				ground: (x, y) => ed.ground(x, y),
				offset: (m) => offsets.get(m) ?? [0, 0, 0],
				failed: new Set(viewer.failed.map((m) => m.name)),
				reasons: new Map(viewer.failed.map((m) => [m.name, m.error ?? ""])),
				otherPath: new Map(names.flatMap((n, i) => (other[i] ? [[n, other[i]!] as const] : []))),
				tolerance,
				contact: (m) => !!skews.get(m),
				points: (m) => points.get(m),
				buriedTolerance: buriedPct / 100,
				floor: (m) => floors.get(m),
				floorTolerance: floorPct / 100,
				mesh: (x, y) => viewer.meshHeightAt(x, y),
				clip: (m) => clips.get(m),
				clipTolerance: clipPct / 100,
				skew: (m, matrix) => {
					const s = skews.get(m);
					if (s) skewMatrix(matrix, s, (x, y) => viewer.meshHeightAt(x, y), (x, y) => viewer.meshSlopeAt(x, y));
				},
			});
			// The same group stays open when it still has rows.
			const old = results.get(st)?.open;
			const red = new Set(viewer.failed.map((m) => m.name));
			const unread = names.filter((n) => ed.infos.get(n) === null && !red.has(n));
			set({ groups: markNew(g, results.get(st)?.groups ?? null), unread, version, open: (g.find((x) => x.key === old && x.items.length) ?? g.find((x) => x.items.length))?.key ?? null, picked: null }, st);
		} catch (e) {
			onError(String(e), "error");
		} finally {
			onBusy("");
		}
	};
	// The rows of a group, as the list shows them.
	const rowsOf = (g: CheckGroup): (Issue & { items?: Issue[] })[] => (grouped ? byModel(g.items).flatMap((i) => (i.items && i.model === model ? [i, ...i.items.slice(0, ROWS)] : [i])) : g.items.slice(0, ROWS));
	const openRows = groups?.find((g) => g.key === open);
	const rows = useMemo(() => (openRows ? rowsOf(openRows) : []), [openRows, grouped, model]);
	const isPicked = (g: CheckGroup) => picked?.group === g.key && picked.count === g.items.length;
	const go = (i: Issue) => {
		ed.select(i.ids);
		// An object in a locked layer cannot be selected: the camera goes to its place.
		if (ed.selection.size) ed.focus();
		else viewer.teleport(i.x, i.y);
	};
	// A click on row k of group g (the open group). Plain: go to that row. Ctrl: add or remove the row. Shift: add the rows from the last clicked row.
	const click = (g: CheckGroup, k: number, e: { ctrlKey: boolean; shiftKey: boolean; metaKey: boolean }) => {
		const old = isPicked(g) ? picked : null;
		if (!e.ctrlKey && !e.shiftKey && !e.metaKey) {
			set({ picked: { group: g.key, rows: new Set([k]), last: k, count: g.items.length } });
			return go(rows[k]);
		}
		const pick = new Set(old?.rows ?? []);
		if (e.shiftKey && old) {
			const [a, b] = [Math.min(old.last, k), Math.max(old.last, k)];
			for (let r = a; r <= b; r++) pick.add(r);
		} else if (!pick.delete(k)) pick.add(k);
		set({ picked: { group: g.key, rows: pick, last: k, count: g.items.length } });
		ed.select([...pick].flatMap((r) => rows[r].ids));
		onError(`${ed.selection.size.toLocaleString()} object(s) selected from ${pick.size} row(s).`);
	};
	const fixDelete = (g: CheckGroup) => {
		// The first object of a copy can be gone now: then the copy is the only one.
		if (stale) return onError("The map changed after the check. Click Check again, then Delete duplicates.", "warning");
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
			<label className="field-row" title="Ground in buildings: a building with more than this part of its floor under the ground is in the group. The small parts at the doors and the edges of the floor are normal.">Floor tolerance % <NumInput value={floorPct} onChange={(v) => setFloorPct(Math.min(100, Math.max(0, v)))} step={1} min={0} /></label>
			<label className="field-row" title="Clipping: an object with more than this part inside another object is in the group. A smaller number also finds the objects that only touch, for example a bush at a wall.">Clipping tolerance % <NumInput value={clipPct} onChange={(v) => setClipPct(Math.min(99, Math.max(0, v)))} step={5} min={0} /></label>
			<label title="One row for each model in each group. Click the row to select all its objects. The arrow shows them."><input type="checkbox" checked={grouped} onChange={(e) => (setGrouped(e.target.checked), set({ picked: null }))} />Group by model</label>
			<button onClick={run} title="Check the objects again"><Icon name="search-eye-line" /> {groups ? "Check again" : "Check the map"}</button>
			{groups && <div className="muted">{total ? `${total} problem(s).` : "No problems."}</div>}
			{groups && !!unread.length && <div className="muted" title={unread.join("\n")}>The building data of {unread.length} model(s) did not read. Their objects are not in Ground in buildings, and Clipping has only a part of them: {unread.slice(0, 5).map((n) => n.split(/[\\/]/).pop()).join(", ")}{unread.length > 5 ? ", ..." : ""}</div>}
			{stale && <div className="muted">The map changed after this check. Deleted objects are not in the list, but new problems show only after Check again.</div>}
			{groups?.map((g) => (
				<div key={g.key} className="check-group">
					<div className="row">
						<button className={`name ${open === g.key ? "on" : ""}`} disabled={!g.items.length} onClick={() => set({ open: open === g.key ? null : g.key })} title={g.help}><Icon name={open === g.key ? "arrow-down-s-line" : "arrow-right-s-line"} /> {g.title} ({g.items.length}{fresh(g.items) ? `, ${fresh(g.items)} new` : ""})</button>
						{g.items.some((i) => i.ids.length) && <button onClick={() => (ed.select(g.items.flatMap((i) => i.ids)), set({ picked: { group: g.key, rows: new Set(rowsOf(g).map((_, k) => k)), last: 0, count: g.items.length } }), ed.focus())} title="Select all objects of this group (Delete deletes them)">Select all</button>}
						{!!g.items.length && g.fix === "delete" && <button onClick={() => fixDelete(g)} title="Delete the copies in this group (one undo step). One object of each stays. Objects in locked layers stay."><Icon name="delete-bin-line" /> Delete duplicates</button>}
						{!!g.items.length && g.fix === "upright" && <button onClick={() => fixUpright(g)} title="Set the pitch and roll of the objects in this group to 0 (one undo step). The yaw, the scale, and the height above the ground stay. Objects in locked layers stay."><Icon name="ruler-line" /> Make upright</button>}
						{!!g.items.length && g.fix === "inside" && <button disabled={!shapes} onClick={fixInside} title={`Move the road points outside the map to ${ROAD_PAD} m inside the edge (one undo step). Roads in hidden or locked shape layers stay.`}><Icon name="contract-left-right-line" /> Move inside</button>}
					</div>
					{open === g.key && <>
						<div className="muted">{g.help}</div>
						<ul className="list" ref={list}>
							{rows.map((i, k) => (
								<li key={k} className={isPicked(g) && picked!.rows.has(k) ? "picked" : ""} style={grouped && model && i.model === model && !i.items ? { paddingLeft: 24 } : undefined} onClick={(e) => click(g, k, e)} title="Click: go to the object (or the objects) and select it. Ctrl+click: add or remove the row. Shift+click: add the rows from the last clicked row.">
									{i.items && <button onClick={(e) => (e.stopPropagation(), set({ model: i.model === model ? null : i.model!, picked: null }))} title="Show or hide the objects of this model"><Icon name={i.model === model ? "arrow-down-s-line" : "arrow-right-s-line"} /></button>}
									{i.text}{!!i.fresh && <b title="Not in this group in the last check"> {i.ids.length > 1 ? `${i.fresh} new` : "new"}</b>}
								</li>
							))}
						</ul>
						{!grouped && g.items.length > ROWS && <div className="muted">And {g.items.length - ROWS} more (Select all selects them all).</div>}
						{rows.some((i) => i.model === model && i.items && i.items.length > ROWS) && <div className="muted">The open model shows its first {ROWS} objects (a click on its row selects them all).</div>}
					</>}
				</div>
			))}
		</>
	);
}
