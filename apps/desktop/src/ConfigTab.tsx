// Config tab: the map config.cpp (Map tab, map files). Pages: location names, airports (ILS), ground (layers.cfg, surfaces, and clutter, see
// GroundPage.tsx), world values, the outside ground (OutsideTerrain and the satout, see outsidetool.ts), and the check. The tool edits the
// text in place (see cfgtext.ts) and keeps all other text. Save shows the changes first and keeps the old files as .bak files. Until the save,
// the 3D view uses the text of the tool.
import { open } from "@tauri-apps/plugin-dialog";
import { useEffect, useMemo, useState } from "react";
import { child, fmtNum, fmtStr, lineDiff } from "./cfgtext";
import { Field, NumField, Row } from "./fields";
import { GroundBrowser, GroundProps, type GroundLook } from "./GroundPage";
import type { ConfigDoc, ConfigPage, SaveCopy, SaveFile } from "./configdoc";
import type { ConfigView } from "./configview";
import type { MaskInfo, Terrain } from "./data";
import {
	addAirport, addLocs, checkConfig, editAirport, editLoc, findHills, ilsDirection, landingHeading, LOCATION_TYPES, layerClutter, outsideOf, removeAirport, removeLocs, setOutsideValue, setWorldClass, setWorldValue, uniqueClass, WORLD_KEYS, worldValueText,
	type Airport, type LayerFiles, type Loc,
} from "./mapconfig";
import { AMBIENT, ambientText, gridLines } from "./newmap";
import { analysisCells } from "./outside";
import type { OutsideTool } from "./outsidetool";
import { Btn, Group, Icon, NumInput, RBtn, SBtn, Stack } from "./ui";
import type { Viewer } from "./viewer";
import { keyText } from "./keys";

// The options of "Paint" on the airport page: the mask layer (-1: none), the satellite image (none, from the mask textures, or one color),
// and the parts.
export interface AirportPaint {
	layer: number;
	sat: "none" | "mask" | "color";
	color: string;
	runway: boolean;
	taxi: boolean;
}

export function ConfigRibbon({ doc, cv, busy, mapConfig, reload, openSave, redraw }: { doc: ConfigDoc; cv: ConfigView; busy: string; mapConfig: string; reload: () => void; openSave: () => void; redraw: () => void }) {
	const no = !!busy || !doc.path;
	const tool = (t: Parameters<ConfigView["setTool"]>[0]) => (cv.setTool(t), redraw());
	const page = (p: ConfigPage) => ((doc.page = p), redraw());
	return (
		<>
			<Group label="Files">
				<RBtn icon="refresh-line" label="Reload" disabled={!!busy || (!mapConfig && !doc.layersPath)} onClick={reload} title="Read config.cpp and layers.cfg again from the disk (for changes in a different editor). Changes that are not saved go away." />
				<RBtn icon="save-3-line" label="Save" disabled={!!busy || !doc.dirty} onClick={openSave} title="Show the changes, then write config.cpp, layers.cfg, and the new ground textures. The old files stay as .bak files." />
				<div className="rcol muted" title={doc.path ?? ""}>
					<span>{doc.path ? doc.cfg?.world ? `World ${doc.cfg.world.name}` : "No world class" : mapConfig ? "No config.cpp" : "No map config.cpp (Map tab)"}{doc.dirty ? " (changed)" : ""}</span>
					<span>{doc.cfg ? `${doc.cfg.names.length} names, ${doc.cfg.airports.filter((a) => a.pos).length} airports` : ""}</span>
				</div>
			</Group>
			<Group label="Pages">
				{PAGES.map(([p, icon, label, help]) => (
					<RBtn key={p} icon={icon} label={label} on={doc.page === p} disabled={!!busy} onClick={() => page(p)} title={help} />
				))}
			</Group>
			<Group label="Names">
				<RBtn icon="map-pin-add-line" label="Add name" on={cv.tool === "name"} disabled={no} onClick={() => tool("name")} title={`Click on the terrain to add a location name of the type at the right. ${keyText("tool.cancel")} or a second click on the button stops the tool.`} />
				<Stack>
					<label title="The type of new names (CfgLocationTypes). You can type a different type.">
						Type <input className="short-text" list="config-location-types" value={cv.newType} onChange={(e) => ((cv.newType = e.target.value), redraw())} />
					</label>
					<label title="radiusA and radiusB of new names (meters)">
						Radius <NumInput min={0} step={50} value={cv.newRadius} onChange={(v) => ((cv.newRadius = v), redraw())} />
					</label>
					<SBtn icon="landscape-line" label="Find hills" disabled={no} onClick={() => ((doc.page = "names"), cv.select(null), redraw())} title="Find the hill tops of the terrain and add them as names (settings in the property panel)" />
				</Stack>
			</Group>
			<Group label="Airports">
				<RBtn icon="flight-land-line" label="Runway" on={cv.tool === "runway"} disabled={no} onClick={() => (page("airports"), tool("runway"))} title="Click the touchdown point, then a point down the runway in the landing direction. With a selected airport, its runway moves; else the tool makes a new airport." />
				<RBtn icon="arrow-right-down-line" label="Taxi in" on={cv.tool === "taxiIn"} disabled={no} onClick={() => tool("taxiIn")} title="Each click adds a point at the end of the taxi in path of the selected airport: from the parking area to the start of the runway (the last point is near the touchdown point)." />
				<RBtn icon="arrow-left-up-line" label="Taxi off" on={cv.tool === "taxiOff"} disabled={no} onClick={() => tool("taxiOff")} title="Each click adds a point at the end of the taxi off path of the selected airport: from the runway (after the landing, ahead of the touchdown point) to the parking area." />
				<Stack>
					<SBtn icon="add-line" label="New airport" disabled={no} onClick={() => (page("airports"), cv.select(null), cv.tool !== "runway" && cv.setTool("runway"), redraw())} title="Start the runway tool for a new airport (the main airport when the world class has none, else a class in SecondaryAirports)" />
					<label title="The glide slope of a new runway (the sine of the angle: 0.08 is about 4.6 degrees)">
						Slope <NumInput min={0} max={0.3} step={0.01} value={cv.slope} onChange={(v) => ((cv.slope = v || 0.08), redraw())} />
					</label>
				</Stack>
			</Group>
			<Group label="Show">
				<div className="rcol">
					{(["names", "radii", "airports"] as const).map((k) => (
						<label key={k}>
							<input type="checkbox" checked={cv.show[k]} onChange={(e) => ((cv.show[k] = e.target.checked), cv.draw(), redraw())} />
							{{ names: "Names", radii: "Name areas", airports: "Airports" }[k]}
						</label>
					))}
				</div>
			</Group>
			<Group label="Check">
				<RBtn icon="checkbox-circle-line" label="Check" on={doc.page === "check"} disabled={no} onClick={() => page("check")} title="Check the config: mapSize and the map grid, names and airports outside the map, the airport paths, and the clutter of each layer" />
			</Group>
			<datalist id="config-location-types">
				{LOCATION_TYPES.map(([t, help]) => (
					<option key={t} value={t}>{help}</option>
				))}
			</datalist>
		</>
	);
}

// The pages of the Config tab (buttons in the ribbon): the list at the left and the property panel at the right change with the page.
// The check page opens with Check in the ribbon.
const PAGES: [ConfigPage, string, string, string][] = [
	["names", "map-pin-line", "Names", "Location names (class Names of the world)"],
	["airports", "flight-takeoff-line", "Airports", "Airports: ILS values and taxi paths"],
	["ground", "plant-line", "Ground", "The layers of layers.cfg: mask color, texture, surface, and clutter"],
	["world", "global-line", "World", "Values of the world class"],
	["outside", "landscape-line", "Outside", "The ground outside the map (class OutsideTerrain) and the satout"],
];

// The size of the terrain in meters (grid size x cell size, as mapSize).
const mapSize = (t?: Terrain) => (t ? t.ncols * t.cell : undefined);

export function ConfigBrowser({ doc, cv, layers, terrain, mask, redraw }: { doc: ConfigDoc; cv: ConfigView; layers: LayerFiles[]; terrain?: Terrain; mask?: MaskInfo; redraw: () => void }) {
	const [filter, setFilter] = useState("");
	const cfg = doc.cfg;
	const lc = useMemo(() => (cfg ? layerClutter(cfg, layers, doc.vanilla) : []), [cfg, layers, doc.vanilla]);
	const issues = useMemo(() => (cfg && doc.page === "check" ? checkConfig(cfg, mapSize(terrain), lc, doc.vanilla) : []), [cfg, terrain, lc, doc.page, doc.vanilla]);
	const s = cv.sel;
	return (
		<>
			<div className="panel layers page">
				{!doc.path && <div className="muted">Set the map config.cpp on the Map tab (Map files). {doc.page === "ground" ? "Without it, the layers have no surface and no clutter." : "The Config tab edits it."}</div>}
				{doc.path && !cfg?.world && <div className="muted">config.cpp has no world class in CfgWorlds. Add the map class to CfgWorlds (and CfgWorldList), then Reload.</div>}
				{cfg && doc.page === "names" && (
					<>
						<input placeholder="Filter (name, class, or type)" value={filter} onChange={(e) => setFilter(e.target.value)} />
						<ul className="list">
							{cfg.names
								.filter((n) => !filter || `${n.name} ${n.cls} ${n.type}`.toLowerCase().includes(filter.toLowerCase()))
								.map((n) => (
									<li key={n.cls} className={s?.kind === "name" && s.cls === n.cls ? "active" : ""} onClick={() => (cv.select({ kind: "name", cls: n.cls }, true), redraw())} title={`${n.cls}: ${n.type}`}>
										{n.name || <i>({n.cls})</i>} <span className="muted">{n.type}</span>
									</li>
								))}
						</ul>
						<div className="muted">{cfg.names.length} names in class Names.</div>
					</>
				)}
				{cfg?.world && doc.page === "airports" && (
					<>
						<ul className="list">
							{cfg.airports.map((a, i) => (
								<li key={a.key || "(main)"} className={s?.kind === "airport" && s.key === a.key ? "active" : ""} onClick={() => (cv.select({ kind: "airport", key: a.key, part: "pos", i: 0 }, true), redraw())} title={`Airport ID ${i} (for example landAt)`}>
									{a.key || "Main airport"} <span className="muted">{a.inherited ? "from the parent world" : a.dir ? `${Math.round(landingHeading(a.dir))}°` : "no ILS"}</span>
								</li>
							))}
						</ul>
						<div className="muted">The ID of an airport is its place in this list (main airport 0, then the classes of SecondaryAirports).</div>
					</>
				)}
				{doc.page === "ground" && <GroundBrowser doc={doc} layers={layers} mask={mask} redraw={redraw} />}
				{cfg?.world && doc.page === "outside" && <div className="muted">The ground outside the map: class OutsideTerrain of {cfg.world.name}. The 3D view shows it around the map. The settings and the satout tint are in the property panel. The tint is a preview until "Save satout".</div>}
				{cfg?.world && doc.page === "world" && <div className="muted">The values of the world class {cfg.world.name} are in the property panel. A value that the class does not set comes from the parent class ({cfg.world.parent || "none"}).</div>}
				{cfg && doc.page === "check" && (
					<>
						<ul className="list issues">
							{issues.map((i, k) => (
								<li key={k} className={i.level} title={i.text} onClick={() => i.at && cv.goTo(i.at)}>
									<Icon name={i.level === "error" ? "close-circle-line" : "error-warning-line"} /> {i.text}
								</li>
							))}
						</ul>
						<div className="muted">{issues.length ? `${issues.filter((i) => i.level === "error").length} errors, ${issues.filter((i) => i.level === "warn").length} warnings. Click an item with a place to go there.` : "No problems found."}</div>
					</>
				)}
			</div>
		</>
	);
}

export function ConfigProps({ doc, cv, viewer, layers, terrain, shown, mask, ground, clutterModels, hasSat, paint, outside, satout, paaExe, redraw }: { doc: ConfigDoc; cv: ConfigView; viewer: Viewer; layers: LayerFiles[]; terrain?: Terrain; shown?: string; mask?: MaskInfo; ground: GroundLook; clutterModels: string[]; hasSat: boolean; paint: (a: Airport, o: AirportPaint) => Promise<void>; outside: OutsideTool; satout: string; paaExe: string | null; redraw: () => void }) {
	const cfg = doc.cfg;
	if (doc.page === "ground") return <GroundProps doc={doc} layers={layers} mask={mask} shown={shown} look={ground} models={clutterModels} redraw={redraw} />;
	if (!cfg?.world) return <div className="muted">Set the map config.cpp on the Map tab (Map files). It must have the world class of the map.</div>;
	const s = cv.sel;
	const edit = (label: string, f: (t: string) => string, sel?: ConfigView["sel"]) => {
		doc.edit(label, f, sel === undefined ? undefined : () => cv.select(sel));
		redraw();
	};
	if (doc.page === "names") {
		const n = s?.kind === "name" ? cfg.names.find((x) => x.cls === s.cls) : undefined;
		return n ? <NameProps n={n} edit={edit} cv={cv} viewer={viewer} /> : <HillPanel doc={doc} terrain={terrain} edit={edit} />;
	}
	if (doc.page === "airports") {
		const i = s?.kind === "airport" ? cfg.airports.findIndex((x) => x.key === s.key) : -1;
		return i >= 0 ? <AirportProps a={cfg.airports[i]} id={i} doc={doc} cv={cv} edit={edit} mask={mask} hasSat={hasSat} paint={paint} /> : <div className="muted">Select an airport in the list, or use the Runway tool to make one. The touchdown point (yellow) is where the aircraft land and where the take-off starts. The arrow shows the landing direction, the dashed line the glide path. Drag a point to move it.</div>;
	}
	if (doc.page === "world") return <WorldProps doc={doc} viewer={viewer} terrain={terrain} edit={edit} />;
	if (doc.page === "outside") return <OutsideProps doc={doc} ot={outside} satout={satout} paaExe={paaExe} edit={edit} />;
	return <div className="muted">The list at the left shows the problems of the config. Fix them on the other pages, or in config.cpp.</div>;
}

type Edit = (label: string, f: (t: string) => string, sel?: ConfigView["sel"]) => void;

function NameProps({ n, edit, cv, viewer }: { n: Loc; edit: Edit; cv: ConfigView; viewer: Viewer }) {
	const set = (label: string, patch: Partial<Loc>) => edit(label, (t) => editLoc(t, n.cls, patch), patch.cls ? { kind: "name", cls: patch.cls } : undefined);
	const h = viewer.heightAt(n.pos[0], n.pos[1]);
	return (
		<>
			<b>Name {n.cls}</b>
			<Row label="Class" title="The class name in class Names (letters, digits, and _)">
				<Field value={n.cls} onCommit={(v) => set("Rename name class", { cls: v.replace(/[^A-Za-z0-9_]/g, "_") })} />
			</Row>
			<Row label="Name" title="The text on the map: a text, or a $STR_ key of the string table. CityCenter names have no text.">
				<Field value={n.name} onCommit={(v) => set("Name text", { name: v })} />
			</Row>
			<Row label="Type" title="The location type (CfgLocationTypes)">
				<Field value={n.type} list="config-location-types" onCommit={(v) => set("Name type", { type: v })} />
			</Row>
			<Row label="X" title="Position, east (meters)">
				<NumField value={n.pos[0]} step={1} onCommit={(v) => set("Move name", { pos: [v, n.pos[1]] })} />
			</Row>
			<Row label="Y" title="Position, north (meters)">
				<NumField value={n.pos[1]} step={1} onCommit={(v) => set("Move name", { pos: [n.pos[0], v] })} />
			</Row>
			<Row label="Radius A" title="radiusA: the half size of the area along its x axis (meters)">
				<NumField value={n.radiusA} step={10} onCommit={(v) => set("Name size", { radiusA: Math.max(0, v) })} />
			</Row>
			<Row label="Radius B" title="radiusB: the half size of the area along its y axis (meters)">
				<NumField value={n.radiusB} step={10} onCommit={(v) => set("Name size", { radiusB: Math.max(0, v) })} />
			</Row>
			<Row label="Angle" title="The angle of the area (degrees, clockwise)">
				<NumField value={n.angle} step={5} onCommit={(v) => set("Name angle", { angle: v })} />
			</Row>
			{h != null && <div className="muted">Terrain height at the point: {h.toFixed(1)} m.</div>}
			<div className="row wrap">
				<Btn icon="focus-3-line" onClick={() => cv.select({ kind: "name", cls: n.cls }, true)} title="Move the camera to the name">Go to</Btn>
				<Btn icon="delete-bin-line" onClick={() => edit("Delete name", (t) => removeLocs(t, [n.cls]), null)} title="Delete the name (Delete key in the view)">Delete</Btn>
			</div>
		</>
	);
}

function HillPanel({ doc, terrain, edit }: { doc: ConfigDoc; terrain?: Terrain; edit: Edit }) {
	const [o, setO] = useState({ radius: 500, prominence: 40, min: 20, type: "Hill" });
	const [found, setFound] = useState<number[][] | null>(null);
	const cfg = doc.cfg!;
	// Hills that are not near a name of the same type.
	const fresh = (found ?? []).filter((h) => !cfg.names.some((n) => n.type.toLowerCase() === o.type.toLowerCase() && Math.hypot(n.pos[0] - h[0], n.pos[1] - h[1]) < o.radius));
	const add = () => {
		const used = cfg.names.map((n) => n.cls);
		const locs: Loc[] = fresh.map((h) => {
			const cls = uniqueClass(`${o.type}_${Math.round(h[2])}`, used);
			used.push(cls);
			return { cls, name: "", type: o.type, pos: [Math.round(h[0] * 100) / 100, Math.round(h[1] * 100) / 100], radiusA: 100, radiusB: 100, angle: 0 };
		});
		edit(`Add ${locs.length} hills`, (t) => addLocs(t, locs));
		setFound(null);
	};
	return (
		<>
			<div className="muted">Select a name in the list or in the view (click its point) to change it. Use Add name (ribbon) to add names. Drag a point to move a name.</div>
			<b className="sub">Find hills</b>
			<div className="muted">A hill top is the highest point within the radius, and at least the prominence above the lowest point in that circle. The new names have no text: type the names, or delete the ones that you do not want.</div>
			<Row label="Radius m" title="A hill top is the highest point within this distance">
				<NumInput min={50} step={50} value={o.radius} onChange={(v) => setO({ ...o, radius: v })} />
			</Row>
			<Row label="Prominence m" title="The hill top is this much higher than the lowest point within the radius">
				<NumInput min={1} step={5} value={o.prominence} onChange={(v) => setO({ ...o, prominence: v })} />
			</Row>
			<Row label="Lowest top m" title="Hill tops below this height (above sea level) are not used">
				<NumInput step={5} value={o.min} onChange={(v) => setO({ ...o, min: v })} />
			</Row>
			<Row label="Type" title="The location type of the new names">
				<input list="config-location-types" value={o.type} onChange={(e) => setO({ ...o, type: e.target.value })} />
			</Row>
			<div className="row wrap">
				<Btn icon="search-line" disabled={!terrain} onClick={() => setFound(findHills(terrain!, o.radius, o.prominence, o.min))} title="Find the hill tops of the terrain">Find</Btn>
				<Btn icon="add-line" disabled={!fresh.length} onClick={add} title="Add the hill tops as names (one undo step)">Add {fresh.length || ""}</Btn>
			</div>
			{found && <div className="muted">{found.length} hill tops, {fresh.length} without a {o.type} name near them.</div>}
		</>
	);
}

function PointList({ label, points, color, on, sel, set, help }: { label: string; points: number[][]; color: string; on: number | null; sel: (i: number) => void; set: (p: number[][]) => void; help: string }) {
	return (
		<>
			<b className="sub" title={help} style={{ color }}>{label} ({points.length})</b>
			{points.map((p, i) => (
				<div key={i} className={`row point-row${on === i ? " on" : ""}`} onClick={() => sel(i)}>
					<span className="muted">{i + 1}</span>
					<NumField value={p[0]} step={1} onCommit={(v) => set(points.map((q, k) => (k === i ? [v, q[1]] : q)))} />
					<NumField value={p[1]} step={1} onCommit={(v) => set(points.map((q, k) => (k === i ? [q[0], v] : q)))} />
					<button className="icon" title="Delete the point" onClick={(e) => (e.stopPropagation(), set(points.filter((_, k) => k !== i)))}>
						<Icon name="close-line" />
					</button>
				</div>
			))}
			<div className="row wrap">
				<Btn icon="arrow-up-down-line" disabled={points.length < 2} onClick={() => set([...points].reverse())} title="Reverse the order of the points">Reverse</Btn>
				<Btn icon="delete-bin-line" disabled={!points.length} onClick={() => set([])} title="Delete all points of the path">Clear</Btn>
			</div>
		</>
	);
}

// The airport options of "Paint" stay for the next airport (not saved).
const paintOptions: AirportPaint = { layer: -1, sat: "mask", color: "#5a5a58", runway: true, taxi: true };

function AirportProps({ a, id, doc, cv, edit, mask, hasSat, paint }: { a: Airport; id: number; doc: ConfigDoc; cv: ConfigView; edit: Edit; mask?: MaskInfo; hasSat: boolean; paint: (a: Airport, o: AirportPaint) => Promise<void> }) {
	const s = cv.sel?.kind === "airport" ? cv.sel : null;
	const [po, setPo] = useState(paintOptions);
	const setP = (c: Partial<AirportPaint>) => {
		Object.assign(paintOptions, c);
		setPo({ ...paintOptions });
	};
	const [painting, setPainting] = useState(false);
	const set = (label: string, patch: Partial<Airport>, sel?: ConfigView["sel"]) => {
		edit(label, (t) => (a.inherited ? addAirport(t, { ...a, ...patch, key: "" }) : editAirport(t, a.key, patch)), sel ?? (patch.key ? { kind: "airport", key: patch.key, part: "pos", i: 0 } : undefined));
		// The sizes go with the new class name.
		if (patch.key && patch.key !== a.key && cv.dims[a.key]) {
			cv.dims = { ...cv.dims, [patch.key]: cv.dims[a.key] };
			delete cv.dims[a.key];
		}
	};
	const dims = cv.dimsOf(a);
	const setD = (label: string, c: Partial<typeof dims>) => cv.onDims?.(a.key, { ...dims, ...c }, label, false);
	const run = async () => {
		setPainting(true);
		try {
			await paint(a, po);
		} catch (e) {
			doc.onError?.(String(e), "error");
		} finally {
			setPainting(false);
		}
	};
	const heading = a.dir ? landingHeading(a.dir) : 0;
	const slope = a.dir?.[1] ?? cv.slope;
	const w = doc.cfg!.world!;
	return (
		<>
			<b>{a.key ? `Airport ${a.key}` : "Main airport"} (ID {id})</b>
			{a.inherited && <div className="muted">The world class does not set the main airport: it comes from the parent class {w.parent || "(none)"}. Use the Runway tool to set it in this map.</div>}
			{a.key && (
				<Row label="Class" title="The class name in SecondaryAirports">
					<Field value={a.key} onCommit={(v) => set("Rename airport", { key: v.replace(/[^A-Za-z0-9_]/g, "_") })} />
				</Row>
			)}
			<label title="drawTaxiway: the map draws the taxi paths">
				<input type="checkbox" checked={!!a.draw} disabled={a.inherited} onChange={(e) => set("Draw taxiway", { draw: e.target.checked ? 1 : 0 })} /> Draw the taxiway on the map
			</label>
			{a.pos && (
				<>
					<Row label="Touchdown X" title="ilsPosition: the point where the aircraft land and where the take-off starts">
						<NumField value={a.pos[0]} step={1} onCommit={(v) => set("Move touchdown point", { pos: [v, a.pos![1]] })} />
					</Row>
					<Row label="Touchdown Y">
						<NumField value={a.pos[1]} step={1} onCommit={(v) => set("Move touchdown point", { pos: [a.pos![0], v] })} />
					</Row>
				</>
			)}
			{a.dir && (
				<>
					<Row label="Landing heading" title="The compass direction of the landing (degrees). ilsDirection points the other way: to the side from which the aircraft come in.">
						<NumField value={Math.round(heading * 10) / 10} step={1} onCommit={(v) => set("Turn runway", { dir: ilsDirection(v, slope) })} />
					</Row>
					<Row label="Glide slope" title="The y value of ilsDirection: the sine of the glide path angle (0.08 is about 4.6 degrees)">
						<NumField value={slope} step={0.01} onCommit={(v) => set("Glide slope", { dir: ilsDirection(heading, v) })} />
					</Row>
					<div className="muted selectable">ilsDirection[] = {`{${a.dir.map((x) => fmtNum(x, 4)).join(",")}}`}</div>
				</>
			)}
			{a.dir && (
				<>
					<b className="sub" title="The config has no sizes: the project file keeps them. They show in the 3D view, and Paint uses them.">Runway and taxiway</b>
					<Row label="Runway width m">
						<NumField value={dims.width} step={5} onCommit={(v) => setD("Runway width", { width: Math.max(1, v) })} />
					</Row>
					<Row label="Runway length m" title="Also: drag the end point of the runway (it turns the runway too)">
						<NumField value={dims.length} step={50} onCommit={(v) => setD("Runway length", { length: Math.max(10, v) })} />
					</Row>
					<Row label="Start before touchdown m" title="The runway starts this distance before the touchdown point (ilsPosition)">
						<NumField value={dims.before} step={10} onCommit={(v) => setD("Runway start", { before: Math.max(0, v) })} />
					</Row>
					<Row label="Taxiway width m" title="The width of both taxi paths">
						<NumField value={dims.taxi} step={1} onCommit={(v) => setD("Taxiway width", { taxi: Math.max(0, v) })} />
					</Row>
				</>
			)}
			{!a.inherited && <>
				<PointList label="Taxi in" color="#40e070" points={a.taxiIn} on={s?.part === "in" ? s.i : null} sel={(i) => cv.select({ kind: "airport", key: a.key, part: "in", i })} set={(p) => set("Taxi in path", { taxiIn: p })} help="ilsTaxiIn: from the parking area to the start of the runway (the last point near the touchdown point)" />
				<PointList label="Taxi off" color="#ff9030" points={a.taxiOff} on={s?.part === "off" ? s.i : null} sel={(i) => cv.select({ kind: "airport", key: a.key, part: "off", i })} set={(p) => set("Taxi off path", { taxiOff: p })} help="ilsTaxiOff: from the runway (ahead of the touchdown point, where the landing ends) to the parking area" />
			</>}
			<div className="row wrap">
				<Btn icon="link" disabled={a.inherited || !a.taxiIn.length || !a.taxiOff.length} onClick={() => set("Join taxi paths", { taxiIn: [a.taxiOff[a.taxiOff.length - 1], ...a.taxiIn] })} title="Put the last taxi off point at the start of the taxi in path (as the vanilla airports: the paths meet at the parking area)">Join paths</Btn>
				<Btn icon="focus-3-line" onClick={() => cv.select({ kind: "airport", key: a.key, part: "pos", i: 0 }, true)} title="Move the camera to the airport">Go to</Btn>
				<Btn icon="delete-bin-line" disabled={a.inherited} onClick={() => edit("Delete airport", (t) => removeAirport(t, a.key), null)} title={a.key ? "Delete the class of the airport" : "Delete the ILS values of the main airport (the map then gets the main airport of the parent world)"}>Delete</Btn>
			</div>
			{!a.inherited && (
				<>
					<b className="sub">Paint</b>
					<div className="row wrap">
						<label title="Paint the runway area"><input type="checkbox" checked={po.runway} onChange={(e) => setP({ runway: e.target.checked })} /> Runway</label>
						<label title="Paint the bands of both taxi paths"><input type="checkbox" checked={po.taxi} onChange={(e) => setP({ taxi: e.target.checked })} /> Taxiways</label>
					</div>
					<Row label="Mask layer" title="The mask layer under the runway and the taxiways">
						<select value={po.layer} disabled={!mask} onChange={(e) => setP({ layer: Number(e.target.value) })}>
							<option value={-1}>No mask change</option>
							{mask?.names.map((n, i) => (
								<option key={i} value={i}>{n}</option>
							))}
						</select>
					</Row>
					<Row label="Satellite" title="From the mask: the ground textures of the mask layers (as Paint the satellite image too). Color: one color.">
						<select value={po.sat} disabled={!hasSat} onChange={(e) => setP({ sat: e.target.value as AirportPaint["sat"] })}>
							<option value="none">No change</option>
							<option value="mask">From the mask</option>
							<option value="color">Color</option>
						</select>
					</Row>
					{po.sat === "color" && (
						<Row label="Color">
							<input type="color" value={po.color} onChange={(e) => setP({ color: e.target.value })} />
						</Row>
					)}
					<Btn icon="paint-brush-line" disabled={painting || (!po.runway && !po.taxi) || (po.layer < 0 && (po.sat === "none" || !hasSat))} onClick={run} title="Paint the parts on the mask and the satellite image (one undo step)">
						Paint
					</Btn>
				</>
			)}
		</>
	);
}

function WorldProps({ doc, viewer, terrain, edit }: { doc: ConfigDoc; viewer: Viewer; terrain?: Terrain; edit: Edit }) {
	const cfg = doc.cfg!;
	const size = mapSize(terrain);
	const setV = (k: string, v: string | undefined) => edit(`World ${k}`, (t) => setWorldValue(t, k, v));
	// centerPosition is {x, y, z}. The buttons set z to 0.
	const center = () => {
		const p = viewer.pose();
		setV("centerPosition", `{${fmtNum(p.x, 1)},${fmtNum(p.y, 1)},0}`);
	};
	return (
		<>
			<b>World {cfg.world!.name}</b>
			{WORLD_KEYS.map(([k, kind, help]) => {
				if (!help) return <b key={k} className="sub">{k}</b>;
				const raw = worldValueText(cfg, k);
				const shownValue = raw === undefined ? "" : kind === "str" ? raw.replace(/^"|"$/g, "").replace(/""/g, '"') : raw;
				return (
					<div key={k} className="field" title={help}>
						<span>{k}{raw === undefined ? " (not set)" : ""}</span>
						<Field wide value={shownValue} placeholder={raw === undefined ? "from the parent class" : ""} onCommit={(v) => setV(k, v.trim() === "" ? undefined : kind === "str" ? fmtStr(v) : v)} />
					</div>
				);
			})}
			<div className="row wrap">
				<Btn icon="focus-2-line" disabled={!size} onClick={() => setV("centerPosition", `{${fmtNum(size! / 2)},${fmtNum(size! / 2)},0}`)} title="Set centerPosition to the center of the terrain: {mapSize / 2, mapSize / 2, 0}">Map center</Btn>
				<Btn icon="camera-line" onClick={center} title="Set centerPosition to the point below the camera: {x, y, 0}">Center from camera</Btn>
				<Btn icon="ruler-line" disabled={!size} onClick={() => setV("mapSize", fmtNum(size!))} title="Set mapSize to the terrain size">mapSize {size ?? ""}</Btn>
			</div>
			<b className="sub">Map grid and ambient life</b>
			<div className="muted">Class Grid: {child(cfg.world, "Grid", "class") ? "this map" : "from the parent class"}. Class AmbientA3: {child(cfg.world, "AmbientA3", "class") ? "this map" : "from the parent class"}.</div>
			<Btn icon="grid-line" disabled={!size} onClick={() => edit("Map grid", (t) => setWorldClass(t, "Grid", gridLines(size!).join("\n")))} title="Write class Grid for the terrain size: the grid numbers of the map (100 m, 1 km, and 10 km)">Make the map grid</Btn>
			<Row label="Ambient life of" title="Write class AmbientA3 (the animals and the insects) of a vanilla map. It replaces the class of this map.">
				<select value="" onChange={(e) => {
					const w = e.target.value;
					doc.vanillaDocs().then((d) => {
						const src = ambientText(w, d);
						if (src) edit(`Ambient life of ${w}`, (t) => setWorldClass(t, "AmbientA3", src));
						else doc.onError?.(`The vanilla configs have no class AmbientA3 for ${w}.`, "warning");
					});
				}}>
					<option value="">Select a map...</option>
					{AMBIENT.map((w) => <option key={w}>{w}</option>)}
				</select>
			</Row>
		</>
	);
}

// A slider with its value. `log`: the slider moves the logarithm (for gains: 0.5 and 2 are at the same distance from 1).
function Slider({ label, value, min, max, step, log, title, set }: { label: string; value: number; min: number; max: number; step: number; log?: boolean; title?: string; set: (v: number) => void }) {
	const f = log ? Math.log2 : (v: number) => v;
	const g = log ? (v: number) => 2 ** v : (v: number) => v;
	return (
		<label className="field-row" title={title}>
			{label} {fmtNum(value, 2)}
			<input type="range" min={f(min)} max={f(max)} step={step} value={f(value)} onChange={(e) => set(g(Number(e.target.value)))} />
		</label>
	);
}

function OutsideProps({ doc, ot, satout, paaExe, edit }: { doc: ConfigDoc; ot: OutsideTool; satout: string; paaExe: string | null; edit: Edit }) {
	const o = outsideOf(doc.cfg!);
	const [msg, setMsg] = useState("");
	const run = (f: () => Promise<string>) => {
		setMsg("");
		f().then(setMsg, (e) => ot.onError?.(String(e), "error"));
	};
	if (!o) return <div className="muted">The world class has no class OutsideTerrain, so the game uses the one of the parent class. Add class OutsideTerrain to the world class (satellite, enableTerrainSynth, Layers, analysisLength) to see and edit it here.</div>;
	const t = ot.tint;
	const busy = !!ot.busy;
	const setV = (k: string, v: string) => edit(`OutsideTerrain ${k}`, (x) => setOutsideValue(x, k, v));
	const gain = (i: number, v: number) => ot.setTint({ gain: t.gain.map((x, k) => (k === i ? v : x)) as [number, number, number] });
	const pick = async () => {
		const p = await open({ multiple: false, filters: [{ name: "Image", extensions: ["png", "jpg", "jpeg"] }] });
		if (typeof p === "string") run(async () => (await ot.openImage(p), `Opened ${p} as the satout source. Save the satout to use it in the game.`));
	};
	return (
		<>
			<b>OutsideTerrain</b>
			<label className="field-row" title="enableTerrainSynth: the game makes hills outside the map from the heights near the map border. 0: the edge heights continue straight out.">
				<input type="checkbox" checked={o.synth} onChange={(e) => setV("enableTerrainSynth", e.target.checked ? "1" : "0")} />
				enableTerrainSynth
			</label>
			<Row label="analysisLength" title={`How far in from the map border the game reads the heights for the outside hills. ${o.analysisLength} gives rays of ${analysisCells(o.analysisLength)} cells (the rule from 300 to 256 cells is not confirmed).`}>
				<NumField value={o.analysisLength} step={1} onCommit={(v) => setV("analysisLength", fmtNum(Math.max(1, Math.round(v)), 0))} />
			</Row>
			<div className="muted" title="The satout texture (satellite) and the ground texture near the camera (Layers >> Layer0 >> texture)">
				satellite: {o.satellite || "(not set)"}
				<br />
				Layer0: {o.layer0 || "(not set)"}
			</div>
			<details className="section" open>
				<summary>Satout</summary>
				<div className="row">
					{ot.mean && <span className="swatch" style={{ background: `rgb(${ot.mean.join(",")})` }} title={`Mean color with the tint: ${ot.mean.join(", ")}`} />}
					<span className="muted">{ot.src ? `${ot.src.path || "image from a file"}, ${ot.src.w} x ${ot.src.h}` : "No satout image"}</span>
				</div>
				<Btn icon="image-add-line" disabled={busy} onClick={() => void pick()} title="Use a PNG or JPG file as the satout source (for example a vanilla satout as PNG). Save the satout to use it in the game.">Open image...</Btn>
				<b className="sub">Tint</b>
				<Slider label="Red" value={t.gain[0]} min={0.25} max={4} step={0.01} log set={(v) => gain(0, v)} />
				<Slider label="Green" value={t.gain[1]} min={0.25} max={4} step={0.01} log set={(v) => gain(1, v)} />
				<Slider label="Blue" value={t.gain[2]} min={0.25} max={4} step={0.01} log set={(v) => gain(2, v)} />
				<Slider label="Brightness" value={t.bright} min={0.25} max={4} step={0.01} log set={(v) => ot.setTint({ bright: v })} />
				<Slider label="Saturation" value={t.sat} min={0} max={2} step={0.01} set={(v) => ot.setTint({ sat: v })} />
				<Slider label="Hue" value={t.hue} min={-180} max={180} step={1} title="Hue rotation in degrees" set={(v) => ot.setTint({ hue: v })} />
				<div className="row wrap">
					<Btn icon="arrow-go-back-line" disabled={busy} onClick={() => ot.resetTint()} title="No tint (the satout image as it is)">Reset tint</Btn>
					<Btn icon="contrast-drop-2-line" disabled={busy || !ot.src} onClick={() => run(() => ot.match())} title="Set the red, green, and blue gain so that the outside ground in the 3D view has the color of the map ground (with its trees) near the border. First look along the map border from some hundred meters up: the border goes from the bottom of the view to the horizon, with the map at one side and the outside at the other side.">
						{ot.busy === "Matching" ? "Matching..." : "Match the map"}
					</Btn>
				</div>
				<Btn icon="save-3-line" disabled={busy || !ot.src || !satout} onClick={() => run(() => ot.save(satout, paaExe, doc))} title="Write the tinted satout as PNG to the satout path of the Map tab (Map files), convert it to PAA (with the PAA converter of the Export page), and set the satellite path of OutsideTerrain. The first save keeps the old PAA as .paa.bak.">
					{ot.busy === "Saving the satout" ? "Saving..." : "Save satout"}
				</Btn>
			</details>
			{msg && <div className="muted">{msg}</div>}
		</>
	);
}

// The save preview: for each file that changes (config.cpp and its #include files), the changed lines between the file on the disk
// and the text of the tool.
export function ConfigSaveDialog({ doc, onDone, onCancel }: { doc: ConfigDoc; onDone: (msg: string) => void; onCancel: () => void }) {
	const [files, setFiles] = useState<SaveFile[] | undefined>(undefined);
	const [copies, setCopies] = useState<SaveCopy[]>([]);
	const [err, setErr] = useState("");
	useEffect(() => {
		doc.saveFiles().then(setFiles, (e) => setErr(String(e)));
		doc.saveCopies().then(setCopies, (e) => setErr(String(e)));
	}, []);
	const parts = useMemo(() => (files ?? []).map((f) => ({ f, hunks: lineDiff(f.disk ?? "", f.text) })), [files]);
	const outside = (files ?? []).filter((f) => f.disk !== null && f.disk !== f.read);
	const save = async () => {
		try {
			onDone(await doc.save(true));
		} catch (e) {
			setErr(String(e));
		}
	};
	return (
		<div className="dialog-back" onClick={onCancel}>
			<div className="dialog config-diff" role="dialog" aria-label="Save the config" onClick={(e) => e.stopPropagation()}>
				<b>Save {doc.path ?? doc.layersPath}</b>
				{outside.length > 0 && <div className="warn">These files changed on the disk after the tool read them: {outside.map((f) => f.path).join(", ")}. The save writes the text of the tool over those changes (the .bak file keeps the file as it is now). To keep them, cancel, then use Reload (the changes of the tool go away).</div>}
				{files?.length === 0 && !copies.length && <div className="muted">No file changes.</div>}
				{copies.map((c) => <div key={c.to} className="selectable">{c.replaces ? "Replace" : "New"} {c.to} <span className="muted">(copy of {c.from}{c.replaces ? "; the old file stays as .bak" : ""})</span></div>)}
				<div className="diff selectable">
					{parts.map(({ f, hunks }) => (
						<div key={f.path}>
							{(parts.length > 1 || f.path !== doc.path) && <b className="sub">{f.path}</b>}
							<div className="muted">{f.disk === null ? "The file is new." : `${hunks.length} changed parts. Red lines go away, green lines are new.`}</div>
							{hunks.map((h, i) => (
								<div key={i} className="hunk">
									{h.map((l, k) => (
										<div key={k} className={`dl d${l.kind === "+" ? "add" : l.kind === "-" ? "del" : "same"}`}>
											<span className="ln">{l.kind === "+" ? "" : l.a}</span>
											<span className="ln">{l.kind === "-" ? "" : l.b}</span>
											<span className="tx">{l.kind} {l.text}</span>
										</div>
									))}
								</div>
							))}
						</div>
					))}
				</div>
				{err && <div className="warn">{err}</div>}
				<div className="row">
					<Btn icon="save-3-line" disabled={files === undefined} onClick={save}>Save</Btn>
					<Btn icon="close-line" onClick={onCancel}>Cancel</Btn>
				</div>
			</div>
		</div>
	);
}
