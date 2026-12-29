// Map and Terrain tabs: the ribbons, the project panel (map folder, new map), the brush settings, and the heightmap panel (height offset).
import { useMemo, useState } from "react";
import type { MaskInfo, Terrain } from "./data";
import type { HeightBrush, TerrainTool } from "./heightbrush";
import type { ObjectStore } from "./store";
import { Btn, Fold, Group, Icon, inTauri, num, RBtn } from "./ui";

const TERRAIN_HELP: Record<TerrainTool, string> = {
	raise: "Raise the terrain. Strength: meters for each brush step at the center.",
	lower: "Lower the terrain. Strength: meters for each brush step at the center.",
	smooth: "Smooth the terrain. Strength: 0 to 1.",
	flatten: "Flatten to a height. Ctrl+click picks the height. Strength: 0 to 1.",
	plane: "Flatten to a slope. Ctrl+click two points, then paint. Strength: 0 to 1.",
	noise: "Add noise. Strength: meters for each brush step.",
	stamp: "Click to put a height image (PNG or BMP) on the terrain.",
	blend: "Blend the terrain to a reference heightmap. Load it and place it first. Ctrl+click sets the offset at that point. Strength: 0 to 1.",
};
const TERRAIN_ICON: Record<TerrainTool, string> = { raise: "arrow-up-line", lower: "arrow-down-line", smooth: "blur-off-line", flatten: "subtract-line", plane: "contrast-2-line", noise: "pulse-line", stamp: "hammer-line", blend: "contrast-drop-2-line" };
type Job = () => void;

// Map tab: all the files that come into the tool: a new map or a full map, the rasters, and the parts that go on the open map. The map files
// are in the property panel.
export function MapRibbon({ busy, terrain, startOver, openAsc, openTv4p, openWrp, openSat, openMaskImage, importText, importMission, importDeformer, importShp, importFootprints }: {
	busy: string;
	terrain?: Terrain;
	startOver: Job;
	openAsc: Job;
	openTv4p: Job;
	openWrp: Job;
	openSat: Job;
	openMaskImage: Job;
	importText: Job;
	importMission: Job;
	importDeformer: Job;
	importShp: Job;
	importFootprints: Job;
}) {
	const busyOrNo = !inTauri || !!busy;
	const noMap = busyOrNo || !terrain;
	return (
		<>
			<Group label="Start a map">
				<RBtn icon="file-add-line" label="New map" disabled={busyOrNo} onClick={startOver} title="Close the open map and start again (the tool asks first when a map is open). Then set the grid, the cell size, and the corner in the property panel, and click 'Make the map'." />
				<RBtn icon="folder-open-line" label="TB project" disabled={busyOrNo} onClick={openTv4p} title="Read a TB project (TV4P): its heightmap, satellite image, mask, object layers, and shape layers. Without objects in the layers, the objects come from the exported WRP. A message then tells what loaded." />
				<RBtn icon="map-2-line" label="WRP" disabled={busyOrNo} onClick={openWrp} title="Read a WRP: the heights and the objects. To write a WRP, use the Export tab." />
			</Group>
			<Group label="Rasters">
				<RBtn icon="landscape-line" label="DEM" disabled={busyOrNo} onClick={openAsc} title="Read a heightmap: ESRI ASCII grid (.asc) or Terragen (.ter, corner 200000, 0). Then open the satellite image and the mask." />
				<RBtn icon="image-add-line" label="Satellite" disabled={busyOrNo} onClick={openSat} title="Read the satellite image (PNG or BMP)" />
				<RBtn icon="stack-line" label="Mask" disabled={busyOrNo} onClick={openMaskImage} title="Read the source mask image (PNG or BMP). With layers.cfg (Map files), the tool then compares the colors." />
			</Group>
			<Group label="Add to the map">
				<RBtn icon="file-upload-line" label="Object text" disabled={noMap} onClick={importText} title="Read object text (the layer export of TB) into a new layer. When the Z values show clearly that they are above the terrain or above sea level, the import uses that and changes the choice in the Objects tab." />
				<RBtn icon="file-code-line" label="Mission" disabled={noMap} onClick={importMission} title="Read an Eden mission (mission.sqm): its objects, its Hide Terrain Objects modules, and its Deformer heights. A dialog shows the choices." />
				<RBtn icon="mist-line" label="Deformer" disabled={noMap} onClick={importDeformer} title="Read only the terrain edits of the Deformer mod from a mission.sqm (text or binarized). Only the points that Deformer changed get new heights. One undo step." />
				<RBtn icon="road-map-line" label="SHP" disabled={noMap} onClick={importShp} title="Read SHP files (TB coordinates): roads, lines, polygons, and points. Each file becomes a shape layer. Without road types, the tool reads the RoadsLib.cfg next to the SHP files. Then the Shapes tab opens." />
				<RBtn icon="building-2-line" label="Footprints" disabled={noMap} onClick={importFootprints} title="Import building footprints (a SHP file with polygons, for example from the GTT plugin). The Shapes tab opens with a preview of a building in each footprint. A new import of the same file replaces its footprints." />
			</Group>
		</>
	);
}

// Terrain tab: the heightmap brushes.
export function TerrainRibbon({ terrain, hb, pickBrush }: { terrain?: Terrain; hb: HeightBrush | null; pickBrush: (t: TerrainTool | null) => void }) {
	if (!hb) return null;
	return (
		<Group label="Sculpt">
			{(["raise", "lower", "smooth", "flatten", "plane", "noise", "stamp", "blend"] as TerrainTool[]).map((t) => (
				<RBtn key={t} icon={TERRAIN_ICON[t]} label={t[0].toUpperCase() + t.slice(1)} on={hb.tool === t} disabled={!terrain} onClick={() => pickBrush(hb.tool === t ? null : t)} title={`${TERRAIN_HELP[t]} Click again to stop.`} />
			))}
		</Group>
	);
}

// The brush settings (when a brush is selected).
export function BrushPanel({ hb, redraw, loadStamp, loadReference }: { hb: HeightBrush; redraw: () => void; loadStamp: Job; loadReference: Job }) {
	const setHb = (change: Partial<HeightBrush>) => {
		Object.assign(hb, change);
		redraw();
	};
	const b = hb.blend;
	// A change of the place or the offset: the preview and the auto offset follow.
	const setBlend = (change: Partial<typeof b>) => {
		Object.assign(b, change);
		hb.placed().catch(() => undefined);
	};
	return (
		<>
			<b>Brush: {hb.tool ? hb.tool[0].toUpperCase() + hb.tool.slice(1) : "none"}</b>
			<div className="muted">{hb.tool ? TERRAIN_HELP[hb.tool] : "Select a brush in the ribbon. The settings of the last brush stay."}</div>
			{hb.tool !== "stamp" && (
				<>
					<label className="field-row" title="Brush radius in meters">Radius m {num(hb.radius, (v) => setHb({ radius: Math.max(1, v) }), 5, 1)}</label>
					<label className="field-row" title={hb.tool ? TERRAIN_HELP[hb.tool] : ""}>Strength {num(hb.strength, (v) => setHb({ strength: Math.max(0, v) }), 0.05, 0)}</label>
					<label className="field-row" title="Part of the radius with full strength. The rest falls smoothly to 0.">Hardness <input type="range" min={0} max={1} step={0.05} value={hb.hardness} onChange={(e) => setHb({ hardness: Number(e.target.value) })} /></label>
				</>
			)}
			{hb.tool === "flatten" && <label className="field-row" title="Ctrl+click on the terrain picks the height">Height m {num(hb.flatten, (v) => setHb({ flatten: v }), 0.5)}</label>}
			{hb.tool === "plane" && <div className="muted">{hb.plane.length === 6 ? `Plane: ${hb.plane[2].toFixed(1)} m to ${hb.plane[5].toFixed(1)} m` : hb.plane.length === 3 ? "Ctrl+click the second point" : "Ctrl+click the first point"}</div>}
			{hb.tool === "noise" && <label className="field-row" title="Size of the noise in meters">Size m {num(hb.noiseSize, (v) => setHb({ noiseSize: Math.max(1, v) }), 5, 1)}</label>}
			{hb.tool === "stamp" && (
				<>
					<Btn icon="folder-open-line" onClick={loadStamp} title={hb.stamp.loaded || "Load a PNG or BMP height image (white is high)"}>{hb.stamp.loaded ? hb.stamp.loaded.split(/[\\/]/).pop() : "Load stamp"}</Btn>
					<label className="field-row" title="The stamp covers this many meters">Size m {num(hb.stamp.size, (v) => setHb({ stamp: { ...hb.stamp, size: Math.max(1, v) } }), 10, 1)}</label>
					<label className="field-row" title="Height in meters of a white pixel">Height m {num(hb.stamp.height, (v) => setHb({ stamp: { ...hb.stamp, height: v } }))}</label>
					<label title="Off: add the stamp to the terrain. On: raise the terrain to the stamp (measured from the height at the click point), never lower it."><input type="checkbox" checked={hb.stamp.max} onChange={(e) => setHb({ stamp: { ...hb.stamp, max: e.target.checked } })} />Raise only</label>
				</>
			)}
			{hb.tool === "blend" && (
				<>
					<Btn icon="folder-open-line" onClick={loadReference} title={b.path || "Load the reference heightmap (ASC, or TER)"}>{hb.ref ? `${hb.ref.path.split(/[\\/]/).pop()} (${hb.ref.info.ncols} x ${hb.ref.info.nrows})` : "Load reference"}</Btn>
					<Btn icon="drag-move-2-line" on={hb.placing} disabled={!hb.ref} onClick={() => setHb({ placing: !hb.placing })} title="On: drag inside the reference to move it, at a corner to scale it, and outside it to turn it (Shift: steps of 15 degrees). Off: the brush paints.">Place</Btn>
					<label className="field-row" title="Middle of the reference, local meters from the west edge">X m {num(b.x, (v) => setBlend({ x: v }), 10)}</label>
					<label className="field-row" title="Middle of the reference, local meters from the south edge">Y m {num(b.y, (v) => setBlend({ y: v }), 10)}</label>
					<label className="field-row" title="Turn in degrees, counterclockwise">Turn ° {num(b.turn, (v) => setBlend({ turn: v }), 1)}</label>
					<label className="field-row" title="Horizontal scale. The heights do not change.">Scale {num(b.scale, (v) => setBlend({ scale: Math.max(0.01, v) }), 0.05, 0.01)}</label>
					<label className="field-row" title="Meters added to the reference. Ctrl+click on the terrain (Place off) sets the offset at that point.">Offset m {num(b.offset, (v) => setBlend({ offset: v, auto: false }), 0.5)}</label>
					<label title="Each new place gets the offset that puts the reference on the terrain (the median height difference)"><input type="checkbox" checked={b.auto} onChange={(e) => setBlend({ auto: e.target.checked })} />Auto offset</label>
				</>
			)}
			<label title="Objects keep their height above the terrain when the terrain under them changes"><input type="checkbox" checked={hb.follow} onChange={(e) => setHb({ follow: e.target.checked })} />Objects follow the terrain</label>
		</>
	);
}

type NewMap = { cells: number; cell: number; x: number; y: number; height: number };

// The project panel (Map tab).
export function ProjectPanel(p: {
	busy: string;
	newMap: NewMap;
	setNewMap: (m: NewMap) => void;
	mask?: MaskInfo;
	st?: ObjectStore;
	offMap: string;
	setOffMap: (v: string) => void;
	createMap: Job;
}) {
	const { busy, newMap, setNewMap, mask, st, offMap, setOffMap, createMap } = p;
	const m = newMap;
	return (
		<>
			<Fold id="map.new" label="New map" open>
				<div className="muted">A flat terrain. TB needs the map corner at 200000, 0.</div>
				<label className="field-row" title="Cells on each side (the map is square)">Grid cells {num(m.cells, (v) => setNewMap({ ...m, cells: Math.max(2, Math.round(v)) }), 256, 2)}</label>
				<label className="field-row" title="Size of one cell in meters">Cell size m {num(m.cell, (v) => setNewMap({ ...m, cell: Math.max(0.01, v) }), 0.5)}</label>
				<label className="field-row" title="Easting of the south-west corner (TB: 200000)">Corner X {num(m.x, (v) => setNewMap({ ...m, x: v }), 1000)}</label>
				<label className="field-row" title="Northing of the south-west corner (TB: 0)">Corner Y {num(m.y, (v) => setNewMap({ ...m, y: v }), 1000)}</label>
				<label className="field-row" title="Height of the flat terrain in meters">Height m {num(m.height, (v) => setNewMap({ ...m, height: v }))}</label>
				<div className="muted">Map size {(m.cells * m.cell).toLocaleString()} m</div>
				<Btn icon="file-add-line" disabled={!inTauri || !!busy} onClick={createMap}>Make the map</Btn>
			</Fold>
			<b className="sub">This map</b>
			<div className="muted">{st?.count ? `${st.count.toLocaleString()} objects in ${st.shown().length} layers` : "No objects"}. The Rasters page (left panel) shows the heightmap, the satellite image, and the mask.</div>
			<label className="field-row" title="The ground outside the map in the 3D view when config.cpp has no class OutsideTerrain: the texture of this mask layer (no satellite image, no clutter). With class OutsideTerrain, the Config tab (Outside) sets the ground. Only for the view, the export does not use it.">Outside Terrain
				<select value={offMap} disabled={!mask} onChange={(e) => setOffMap(e.target.value)}>
					<option value="">None</option>
					{[...new Set(mask?.names ?? [])].map((n) => <option key={n} value={n}>{n}</option>)}
				</select>
			</label>
		</>
	);
}

type Ground = "sat" | "mask" | "both";

// The edge length of a raster in pixels: type a number, then Apply.
function SizeField({ px, help, set, meters, busy }: { px: number; help: string; set: (px: number) => void; meters: number; busy: string }) {
	const [v, setV] = useState(px);
	const ok = Number.isInteger(v) && v >= 16 && v <= 32768;
	return (
		<>
			<div className="row size-row">
				<label title={`The edge length of the image in pixels: 10240 gives 10240 x 10240 px. ${help} The two images can have different sizes.`}>Size px {num(v, setV, 1024, 16)}</label>
				<Btn icon="check-line" disabled={!inTauri || !!busy || !ok || v === px} onClick={() => set(v)} title="Scale the image to this size (the tool asks first)">Apply</Btn>
			</div>
			{v !== px && <div className="muted">{ok ? `New size: ${v} x ${v} px, ${+(meters / v).toFixed(4)} m/px` : "The size is 16 to 32768 px"}</div>}
		</>
	);
}

// The grid of the heightmap: the points on each side, a power of 2 as the game needs it, then Apply.
const GRIDS = [512, 1024, 2048, 4096, 8192];
function GridField({ terrain, set, busy }: { terrain: Terrain; set: (n: number) => void; busy: string }) {
	const [v, setV] = useState(terrain.ncols);
	return (
		<>
			<div className="row size-row">
				<label title="The points of the heightmap on each side. The map size stays, so more points give smaller cells. Larger: the terrain keeps its exact shape. Smaller: it loses detail.">Grid{" "}
					<select value={v} onChange={(e) => setV(Number(e.target.value))}>
						{[...new Set([...GRIDS, terrain.ncols])].sort((a, b) => a - b).map((n) => <option key={n} value={n}>{n} x {n}</option>)}
					</select>
				</label>
				<Btn icon="check-line" disabled={!inTauri || !!busy || v === terrain.ncols} onClick={() => set(v)} title="Scale the heightmap to this grid (the tool asks first)">Apply</Btn>
			</div>
			{v !== terrain.ncols && <div className="muted">New cell size: {+((terrain.ncols * terrain.cell) / v).toFixed(4)} m</div>}
		</>
	);
}

// The Rasters page of the Map tab (left panel), as the raster list of TB: the heightmap, the satellite image, and the mask, with their
// files and sizes. The eyes set the ground of the 3D view, as Ground in the viewport panel. The heightmap always shows. One raster
// always shows (without a satellite image, Satellite shows the height colors).
// The question for a new heightmap under the open objects.
export function GroundDialog({ count, onSelect }: { count: number; onSelect: (how: "move" | "keep" | null) => void }) {
	return (
		<div className="dialog-back" onClick={() => onSelect(null)}>
			<div className="dialog" role="dialog" aria-label="Objects on the new heightmap" onClick={(e) => e.stopPropagation()}>
				<b>The map has {count.toLocaleString()} objects. What do they do on the new heightmap?</b>
				<div className="muted">Move with the ground: each object keeps its height above the ground. Keep the heights: each object keeps its height above the sea, so it can float or be in the ground.</div>
				<div className="row">
					<button autoFocus onClick={() => onSelect("move")}>Move with the ground</button>
					<button onClick={() => onSelect("keep")}>Keep the heights</button>
					<button onClick={() => onSelect(null)}>Cancel</button>
				</div>
			</div>
		</div>
	);
}

export function RasterPanel({ terrain, heightSrc, sat, satSrc, mask, maskSrc, layersCfg, ground, setGround, busy, resize, resizeHeights }: {
	terrain?: Terrain;
	heightSrc: string;
	sat?: { width: number; height: number };
	satSrc: string;
	mask?: MaskInfo;
	maskSrc?: { path: string; width: number; height: number };
	layersCfg?: string;
	ground: Ground;
	setGround: (g: Ground) => void;
	busy: string;
	resize: (which: "sat" | "mask", px: number) => void;
	resizeHeights: (n: number) => void;
}) {
	const size = terrain ? terrain.ncols * terrain.cell : 0;
	const satOn = ground !== "mask";
	const maskOn = ground !== "sat";
	const perPx = (w: number) => (size ? `, ${(size / w).toFixed(2)} m/px` : "");
	const rows: { name: string; on?: boolean; eye?: string; canEye?: boolean; toggle?: () => void; file: string; info: string; warn: string[]; size?: { px: number; help: string; set: (px: number) => void } }[] = [
		{
			name: "Heightmap",
			file: heightSrc,
			info: terrain ? `Grid ${terrain.ncols} x ${terrain.nrows}, cell ${terrain.cell} m, size ${size.toLocaleString()} m, corner ${terrain.xll}, ${terrain.yll}` : "Not loaded",
			warn: terrain && terrain.ncols !== terrain.nrows ? ["The grid is not square. TB and the game need a square map."] : [],
		},
		{
			name: "Satellite image",
			on: satOn,
			eye: sat ? "Show or hide the satellite image in the 3D view" : "Show or hide the height colors in the 3D view (there is no satellite image)",
			canEye: !(satOn && !maskOn),
			toggle: () => setGround(satOn ? "mask" : "both"),
			file: sat ? satSrc : "",
			info: sat ? `${sat.width} x ${sat.height} px${perPx(sat.width)}` : "Not loaded",
			warn: sat && sat.width !== sat.height ? ["The image is not square."] : [],
			size: sat && { px: sat.width, help: "Larger: bilinear. Smaller: the mean of the pixels.", set: (px) => resize("sat", px) },
		},
		{
			name: "Mask",
			on: maskOn,
			eye: "Show or hide the mask in the 3D view",
			canEye: !!mask && !(maskOn && !satOn),
			toggle: () => setGround(maskOn ? "sat" : "both"),
			file: maskSrc?.path ?? "",
			info: mask ? `${mask.width} x ${mask.height} px${perPx(mask.width)}, ${mask.colors.length} layer colors. layers.cfg: ${layersCfg}` : maskSrc ? `${maskSrc.width} x ${maskSrc.height} px` : "Not loaded",
			warn: maskSrc && !mask ? [layersCfg ? "The mask is not made: some colors are not in layers.cfg. Open the mask again to compare the colors." : "The mask is not made: there is no layers.cfg. Set it in Map files."] : [],
			size: mask && { px: mask.width, help: "Nearest neighbor: each pixel keeps an exact color of layers.cfg.", set: (px) => resize("mask", px) },
		},
	];
	return (
		<>
			<b className="sub">Rasters</b>
			{rows.map((r) => (
				<div key={r.name} className="raster">
					<div className="row">
						{r.toggle ? <button className="icon" disabled={!r.canEye} onClick={r.toggle} title={r.canEye ? r.eye : `${r.eye}. One raster always shows.`}><Icon name={r.on ? "eye-line" : "eye-off-line"} /></button> : <button className="icon" disabled title="The heightmap always shows"><Icon name="eye-line" /></button>}
						<b className="name">{r.name}</b>
						{!!r.warn.length && <span className="warn-text" title={r.warn.join("\n")}><Icon name="error-warning-line" /></span>}
					</div>
					{r.file && <div className="muted path-value selectable" title={r.file}>{r.file}</div>}
					<div className="muted">{r.info}</div>
					{r.warn.map((w) => <div key={w} className="warn-text">{w}</div>)}
					{r.name === "Heightmap" && terrain && terrain.ncols === terrain.nrows && <GridField key={terrain.ncols} terrain={terrain} set={resizeHeights} busy={busy} />}
					{r.size && !!size && <SizeField key={r.size.px} {...r.size} meters={size} busy={busy} />}
				</div>
			))}
		</>
	);
}

// The heightmap panel (Terrain tab, below the brush settings): the height offset and the ASC export settings.
export function HeightPanel({ busy, terrain, version, offsetDh, setOffsetDh, applyOffset }: {
	busy: string;
	terrain?: Terrain;
	version?: number;
	offsetDh: number;
	setOffsetDh: (v: number) => void;
	applyOffset: Job;
}) {
	// Lowest and highest height (NODATA -9999 is not counted).
	const heightRange = useMemo(() => {
		if (!terrain) return null;
		let [lo, hi] = [Infinity, -Infinity];
		for (const h of terrain.heights) {
			if (h === -9999) continue;
			if (h < lo) lo = h;
			if (h > hi) hi = h;
		}
		return lo <= hi ? [lo, hi] : null;
	}, [terrain, version]);
	return (
		<>
			<b>Heightmap</b>
			<div className="muted">{terrain && `Grid ${terrain.ncols} x ${terrain.nrows}, cell ${terrain.cell} m. `}{heightRange ? `Lowest ${heightRange[0].toFixed(2)} m, highest ${heightRange[1].toFixed(2)} m. Sea level is 0 m.` : "No heightmap"}</div>
			<b className="sub">Height offset</b>
			<label className="field-row" title="Meters to add to all heights. A negative value lowers the terrain.">Offset m {num(offsetDh, setOffsetDh, 1)}</label>
			<Btn icon="arrow-up-down-line" disabled={!inTauri || !!busy || !terrain || !offsetDh} onClick={applyOffset} title="Raise or lower the whole heightmap. This is one undo step. The objects follow when 'Objects follow the terrain' is on (brush settings).">Apply offset</Btn>
		</>
	);
}
