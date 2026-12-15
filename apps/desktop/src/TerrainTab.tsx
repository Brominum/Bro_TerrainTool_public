// Map and Terrain tabs: the ribbons, the project panel (map folder, new map), the brush settings, and the heightmap panel (height offset, ASC export).
import { useMemo } from "react";
import type { MaskInfo, Terrain } from "./data";
import type { HeightBrush, TerrainTool } from "./heightbrush";
import type { ObjectStore } from "./store";
import { Btn, Group, inTauri, num, RBtn } from "./ui";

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

// Map tab: a new map, the files that make a map (DEM, TB project, WRP, satellite image, mask, Deformer edits), and the export of
// the mask and the satellite image. The map files are in the property panel.
export function MapRibbon({
	busy,
	terrain,
	hasMask,
	sat,
	startOver,
	openAsc,
	openTv4p,
	openSat,
	openMaskImage,
	importDeformer,
	exportMask,
	exportSat,
}: {
	busy: string;
	terrain?: Terrain;
	// A mask or a source mask image is open.
	hasMask: boolean;
	sat: boolean;
	startOver: Job;
	openAsc: Job;
	openTv4p: Job;
	openSat: Job;
	openMaskImage: Job;
	importDeformer: Job;
	exportMask: Job;
	exportSat: Job;
}) {
	const busyOrNo = !inTauri || !!busy;
	return (
		<>
			<Group label="Map">
				<RBtn icon="file-add-line" label="New map" disabled={busyOrNo} onClick={startOver} title="Close the open map and start again (the tool asks first when a map is open). Then set the grid, the cell size, and the corner in the property panel, and click 'Make the map'." />
			</Group>
			<Group label="Open">
				<RBtn icon="landscape-line" label="DEM" disabled={busyOrNo} onClick={openAsc} title="Read a heightmap: ESRI ASCII grid (.asc) or Terragen (.ter, corner 200000, 0). Then open the satellite image and the mask." />
				<RBtn icon="folder-open-line" label="TB project" disabled={busyOrNo} onClick={openTv4p} title="Read a TB project (TV4P): its heightmap, satellite image, and the objects of its exported WRP" />
				<RBtn icon="image-add-line" label="Satellite" disabled={busyOrNo} onClick={openSat} title="Read the satellite image (PNG or BMP)" />
				<RBtn icon="stack-line" label="Mask" disabled={busyOrNo} onClick={openMaskImage} title="Read the source mask image (PNG or BMP). With layers.cfg (Map files), the tool then compares the colors." />
				<RBtn icon="file-upload-line" label="Deformer" disabled={busyOrNo || !terrain} onClick={importDeformer} title="Read the terrain edits of the Deformer mod from a mission.sqm (text or binarized). Only the points that Deformer changed get new heights. One undo step." />
			</Group>
			<Group label="Export">
				<RBtn icon="file-download-line" label="Mask PNG" disabled={!hasMask || !!busy} onClick={exportMask} title="Write the mask as one RGB PNG with the palette colors. Without layers.cfg: write the mask image (for example after Clean)." />
				<RBtn icon="file-download-line" label="Satellite PNG" disabled={!sat || !!busy} onClick={exportSat} title="Write the satellite image as one 8-bit RGB PNG" />
			</Group>
		</>
	);
}

// Terrain tab: the heightmap brushes, the Deformer import, and the ASC export.
export function TerrainRibbon({ busy, terrain, hb, hasAsc, pickBrush, exportAsc }: {
	busy: string;
	terrain?: Terrain;
	hb: HeightBrush | null;
	hasAsc: boolean;
	pickBrush: (t: TerrainTool | null) => void;
	exportAsc: Job;
}) {
	const busyOrNo = !inTauri || !!busy;
	return (
		<>
			{hb && <Group label="Sculpt">
				{(["raise", "lower", "smooth", "flatten", "plane", "noise", "stamp", "blend"] as TerrainTool[]).map((t) => (
					<RBtn key={t} icon={TERRAIN_ICON[t]} label={t[0].toUpperCase() + t.slice(1)} on={hb.tool === t} disabled={!terrain} onClick={() => pickBrush(hb.tool === t ? null : t)} title={`${TERRAIN_HELP[t]} Click again to stop.`} />
				))}
			</Group>}
			<Group label="Export">
				<RBtn icon="file-download-line" label="ASC" disabled={busyOrNo || !hasAsc} onClick={exportAsc} title="Write the heightmap as an ASC with the header of the source. The decimals are in the property panel." />
			</Group>
		</>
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
	recent: string[];
	terrain?: Terrain;
	mask?: MaskInfo;
	sat?: { width: number; height: number };
	st?: ObjectStore;
	offMap: string;
	setOffMap: (v: string) => void;
	createMap: Job;
	openProjectFile: (path?: string) => void;
}) {
	const { busy, newMap, setNewMap, recent, terrain, mask, sat, st, offMap, setOffMap, createMap, openProjectFile } = p;
	const busyOrNo = !inTauri || !!busy;
	const m = newMap;
	return (
		<>
			<b className="sub">New map</b>
			<div className="muted">A flat terrain. TB needs the map corner at 200000, 0.</div>
			<label className="field-row" title="Cells on each side (the map is square)">Grid cells {num(m.cells, (v) => setNewMap({ ...m, cells: Math.max(2, Math.round(v)) }), 256, 2)}</label>
			<label className="field-row" title="Size of one cell in meters">Cell size m {num(m.cell, (v) => setNewMap({ ...m, cell: Math.max(0.01, v) }), 0.5)}</label>
			<label className="field-row" title="Easting of the south-west corner (TB: 200000)">Corner X {num(m.x, (v) => setNewMap({ ...m, x: v }), 1000)}</label>
			<label className="field-row" title="Northing of the south-west corner (TB: 0)">Corner Y {num(m.y, (v) => setNewMap({ ...m, y: v }), 1000)}</label>
			<label className="field-row" title="Height of the flat terrain in meters">Height m {num(m.height, (v) => setNewMap({ ...m, height: v }))}</label>
			<div className="muted">Map size {(m.cells * m.cell).toLocaleString()} m</div>
			<Btn icon="file-add-line" disabled={!inTauri || !!busy} onClick={createMap}>Make the map</Btn>
			{!!recent.length && <>
				<b className="sub">Recent projects</b>
				{recent.map((p) => (
					<Btn key={p} icon="history-line" disabled={busyOrNo} onClick={() => openProjectFile(p)} title={p}>{p.split(/[\\/]/).pop()}</Btn>
				))}
			</>}
			<b className="sub">This map</b>
			<div className="muted">
				{terrain ? `Grid ${terrain.ncols} x ${terrain.nrows}, cell ${terrain.cell} m, size ${terrain.ncols * terrain.cell} m, corner ${terrain.xll}, ${terrain.yll}` : "No heightmap"}
				<br />
				{mask ? `Mask ${mask.width} x ${mask.height} px` : "No mask"}, {sat ? `satellite ${sat.width} x ${sat.height} px` : "no satellite"}
				<br />
				{st?.count ? `${st.count.toLocaleString()} objects in ${st.shown().length} layers` : "No objects"}
			</div>
			<label className="field-row" title="The ground outside the map in the 3D view when config.cpp has no class OutsideTerrain: the texture of this mask layer (no satellite image, no clutter). With class OutsideTerrain, the Config tab (Outside) sets the ground. Only for the view, the export does not use it.">Outside Terrain
				<select value={offMap} disabled={!mask} onChange={(e) => setOffMap(e.target.value)}>
					<option value="">None</option>
					{[...new Set(mask?.names ?? [])].map((n) => <option key={n} value={n}>{n}</option>)}
				</select>
			</label>
		</>
	);
}

// The heightmap panel (Terrain tab, below the brush settings): the height offset and the ASC export settings.
export function HeightPanel({ busy, terrain, version, offsetDh, setOffsetDh, decimals, setDecimals, applyOffset }: {
	busy: string;
	terrain?: Terrain;
	version?: number;
	offsetDh: number;
	setOffsetDh: (v: number) => void;
	decimals: string;
	setDecimals: (v: string) => void;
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
			<b className="sub">Height offset</b>
			<div className="muted">{heightRange ? `Lowest ${heightRange[0].toFixed(2)} m, highest ${heightRange[1].toFixed(2)} m. Sea level is 0 m.` : "No heightmap"}</div>
			<label className="field-row" title="Meters to add to all heights. A negative value lowers the terrain.">Offset m {num(offsetDh, setOffsetDh, 1)}</label>
			<Btn icon="arrow-up-down-line" disabled={!inTauri || !!busy || !terrain || !offsetDh} onClick={applyOffset} title="Raise or lower the whole heightmap. This is one undo step. The objects follow when 'Objects follow the terrain' is on (brush settings).">Apply offset</Btn>
			<b className="sub">ASC export</b>
			<label className="field-row" title="Decimal places of the changed rows. Empty: as in the source ASC. Rows without a change keep their original text. Export ASC is in the ribbon.">Decimals <input type="number" min={0} max={9} placeholder="auto" value={decimals} onChange={(e) => setDecimals(e.target.value)} /></label>
		</>
	);
}
