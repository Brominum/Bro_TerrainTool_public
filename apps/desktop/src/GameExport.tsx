// Export for the game (M9): the satellite and mask tiles, the tile RVMAT files, the editable WRP (heights, layer materials, the objects
// of the shown layers), and roads.shp. The settings come from the TB project when one is open, and the project file keeps them.
import { open } from "@tauri-apps/plugin-dialog";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { gameExport, layersPaa, satoutPreview, maskTileCheck, maskTileFix, readBytes, shpWrite, writeBytes, type GameReport, type Project, type Rect, type Terrain, type TileCheck, type TileLayers } from "./data";
import { tileName, type TileGridData } from "./tilegrid";
import type { ObjectStore } from "./store";
import { roadId, shpPoints, type Shape } from "./shapes";
import { keyText } from "./keys";
import { NumInput } from "./ui";

// The WRP, the layers folder, and the roads folder come from the map files (Map tab, see mapfiles.ts), not from these settings.
export interface GameSettings {
	tilePx: number;
	overlapPx: number;
	layerSize: number;
	satellite: boolean;
	// The satellite tile border outside the map gets the satout color, not the nearest edge pixel.
	satoutBorder: boolean;
	// The fade from the satellite image to the satout inside the map edge, in meters. 0: a hard edge.
	satoutFade: number;
	roads: boolean;
	paa: boolean;
	// Convert with the writer of the tool (paawrite.rs), not with a program.
	paaOwn: boolean;
	// The converter program: Pal2PacE.exe (TexView2) or ImageToPAA.exe of the Arma 3 Tools. The key name stays for old project files.
	imageToPaa: string;
	// Convert all tile PNG files again. Off: only the PNG files without a PAA or with an older PAA.
	paaForce: boolean;
	skipOutside: boolean;
	// Use the lowest overlap that fits the tile size.
	autoOverlap: boolean;
}

// Default settings: from the TB project, else the TB defaults.
export function defaultSettings(tb: Project | null): GameSettings {
	return {
		tilePx: tb?.tilePx || 2048,
		overlapPx: tb?.overlapPx || 512,
		layerSize: tb?.textureLayer || 64,
		satellite: true,
		satoutBorder: false,
		satoutFade: 0,
		roads: false,
		paa: false,
		skipOutside: true,
		autoOverlap: true,
		paaOwn: true,
		imageToPaa: "C:\\Program Files (x86)\\Steam\\steamapps\\common\\Arma 3 Tools\\TexView2\\Pal2PacE.exe",
		paaForce: false,
	};
}

// The settings of a project file. Older files have the WRP, layers, and roads paths too: the map files have them now.
export function settingsOf(g: Partial<GameSettings>): GameSettings {
	// A project from before the built-in converter keeps its program.
	const s: Record<string, unknown> = { ...defaultSettings(null), paaOwn: false, ...g };
	for (const k of ["wrp", "layersDir", "prefix", "roadsDir"]) delete s[k];
	return s as unknown as GameSettings;
}

// The converter for the core: the path of the program, or an empty text for the writer of the tool. Null: the program has no path.
export const paaConverter = (s: GameSettings): string | null => (s.paaOwn ? "" : s.imageToPaa.trim() || null);

// The objects of the shown layers, and the ones of them outside the map (w x h meters). Binarize stops on an object outside the map.
export function exportIds(st: ObjectStore, w: number, h: number): { ids: number[]; outside: number[] } {
	const ids = [...st.ids()].filter((id) => {
		const l = st.layers[st.layer[id]];
		return l && l.visible && !l.deleted;
	});
	const out = (id: number) => {
		const [x, y] = [st.t[id * 12 + 9], st.t[id * 12 + 11]];
		return !(x >= 0 && x < w && y >= 0 && y < h);
	};
	return { ids, outside: ids.filter(out) };
}

// The lowest even overlap (2 px or more, as in TB) at which each texture layer cell lies inside the tile of its first pixel.
// The same rule as Layout::cells_fit in tiles.rs. Null: no overlap fits (or the cell does not divide the image).
export function lowestOverlap(image: number, tile: number, cell: number): number | null {
	if (!(cell > 0) || image % cell !== 0) return null;
	for (let o = 2; o < tile; o += 2) {
		const step = tile - o;
		const n = Math.ceil(image / step);
		let fit = true;
		for (let c = 0; fit && c < image / cell; c++) {
			const start = c * cell - (Math.min(Math.floor((c * cell) / step), n - 1) * step - o / 2);
			fit = start >= 0 && start + cell <= tile;
		}
		if (fit) return o;
	}
	return null;
}

// The size of a texture layer cell in pixels of the tiles. `mpp`: meters for each pixel.
const cellPixels = (layerSize: number, mpp: number) => Math.round((layerSize / mpp) * 1e6) / 1e6;

// True when the texture layer size is the terrain cell times 1, 2, 4, 8, ... A WRP with a different size does not binarize.
// The same rule as layer_fits in game.rs.
export function layerFits(layer: number, cell: number): boolean {
	const k = Math.log2(layer / cell);
	return k > -1e-6 && Math.abs(k - Math.round(k)) < 1e-6;
}

// The texture layer sizes of the list (16 m to 128 m) that fit the terrain grid and are whole pixels of the tiles.
// `mpp`: meters for each pixel, 0 without a mask. Without a heightmap (`cell` 0): the sizes that TB offers for most maps.
export function layerSizes(cell: number, mpp: number): number[] {
	if (!(cell > 0)) return [40, 64];
	const out: number[] = [];
	for (let v = cell; v <= 128; v *= 2) if (v >= 16 && (!mpp || Number.isInteger(cellPixels(v, mpp)))) out.push(v);
	return out;
}

// The tile size and the overlap of the export, for an image of `px` pixels on a map of `size` meters. Null: no overlap fits.
export function exportTiles(s: GameSettings, px: number, size: number): { tilePx: number; overlapPx: number } | null {
	const o = s.autoOverlap ? lowestOverlap(px, s.tilePx, cellPixels(s.layerSize, size / px)) : s.overlapPx;
	return o === null || o >= s.tilePx ? null : { tilePx: s.tilePx, overlapPx: o };
}

// The size of the satout border preview in pixels.
const PREVIEW_PX = 256;

// Tile sizes of TB, largest first. 2048 px is the largest that TB allows.
export const TILE_SIZES = [2048, 1024, 512, 256];

// Object data for game_export (see main.rs).
export function objectBytes(st: ObjectStore, ids: number[]): Uint8Array {
	const names = new TextEncoder().encode(st.models.join("\n"));
	const b = new Uint8Array(4 + ids.length * 52 + names.length);
	const d = new DataView(b.buffer);
	d.setUint32(0, ids.length, true);
	ids.forEach((id, i) => {
		for (let k = 0; k < 12; k++) d.setFloat32(4 + i * 48 + k * 4, st.t[id * 12 + k], true);
		d.setUint32(4 + ids.length * 48 + i * 4, st.model[id], true);
	});
	b.set(names, 4 + ids.length * 52);
	return b;
}

// The roads: all lines with a numeric ID, moved by xll and yll.
export const roadShapes = (shapes: Shape[], xll: number, yll: number) =>
	shapes.filter((s) => !s.deleted && s.kind === "line" && s.points.length > 1 && roadId(s) !== undefined).map((s) => ({ parts: [shpPoints(s, xll, yll)], props: s.props }));

// The tile check uses the view of the Paint tab: it shows the tiles (see TileGrid), goes to one tile, and takes the mask changes (undo).
export interface TileView {
	setGrid: (g: TileGridData) => void;
	show: (t: TileLayers, all: TileLayers[]) => void;
	changed: (r: Rect) => void;
}

// The output paths from the map files. prefix: the game path of the layers folder, for the RVMAT files and the WRP.
export interface ExportPaths {
	wrp: string;
	layersDir: string;
	prefix: string;
	roadsDir: string;
	// The satout PAA (disk path).
	satout: string;
}

export interface ExportResult {
	ok: boolean;
	lines: string[];
}

interface Props {
	// The page buttons of the Export tab.
	head: ReactNode;
	settings: GameSettings;
	paths: ExportPaths;
	onChange: (s: GameSettings) => void;
	store: ObjectStore;
	shapes: Shape[];
	terrain?: Terrain;
	layersCfg: string | null;
	searchRoots: string[];
	mask?: { width: number; height: number };
	// The satellite image (its size), undefined without one.
	sat?: { width: number; height: number };
	// Map frame of the TB project (x min, y min, x max, y max, TB coordinates).
	frame?: number[];
	tileView: TileView;
	// The change count of the objects (Editor.version).
	version: number;
	// The job that runs, and the result of the last export. The app keeps them, because the page goes when the tab changes.
	busy: string;
	onBusy: (label: string) => void;
	result: ExportResult | null;
	setResult: (r: ExportResult | null) => void;
}

export function GameExport({ head, settings: s, paths, onChange, store, shapes, terrain, layersCfg, searchRoots, mask, sat, frame, tileView, version, busy, onBusy, result, setResult }: Props) {
	// Tile check: the layers of each tile, and for each tile with too many layers, the layers to replace (the fewest pixels first checked).
	const [check, setCheck] = useState<TileCheck | null>(null);
	const [drop, setDrop] = useState<Record<string, number[]>>({});
	const [grid, setGrid] = useState(true);
	const [note, setNote] = useState("");
	// The user selected Custom for the texture layer size.
	const [custom, setCustom] = useState(false);
	const set = (c: Partial<GameSettings>) => onChange({ ...s, ...c });
	const size = terrain ? terrain.ncols * terrain.cell : 0;
	const hasSat = !!sat;
	// The tiles have the pixel size of the satellite image: the export scales a mask of another size to it.
	const px = mask ? (sat ?? mask).width : 0;
	const mpp = px && size ? size / px : 0;
	const border = s.satoutBorder && s.satellite && hasSat && !!paths.satout;
	// The preview of the satout border: made again 0.3 s after the last change of the fade.
	const preview = useRef<HTMLCanvasElement>(null);
	const [previewError, setPreviewError] = useState("");
	useEffect(() => {
		if (!border || !mpp) return;
		const id = setTimeout(() => {
			satoutPreview(paths.satout, Math.max(0, s.satoutFade) / mpp, PREVIEW_PX).then(
				(px) => {
					preview.current?.getContext("2d")?.putImageData(new ImageData(new Uint8ClampedArray(px), PREVIEW_PX, PREVIEW_PX), 0, 0);
					setPreviewError("");
				},
				(e) => setPreviewError(String(e)),
			);
		}, 300);
		return () => clearTimeout(id);
	}, [border, mpp, paths.satout, s.satoutFade]);
	const cellPx = mpp ? cellPixels(s.layerSize, mpp) : 0;
	const sizes = layerSizes(terrain?.cell ?? 0, mpp);
	// A size that is not in the list (from a TB project or an older project file) shows as Custom.
	const customSize = custom || !sizes.includes(s.layerSize);
	const badLayer = !!terrain && !layerFits(s.layerSize, terrain.cell);
	// The lowest overlap of each tile size. Null: no overlap fits.
	const low = (t: number) => (mask && Number.isInteger(cellPx) ? lowestOverlap(px, t, cellPx) : null);
	const tile = s.tilePx;
	const overlap = s.autoOverlap ? low(tile) : s.overlapPx;
	const tileSizes = [...new Set([...TILE_SIZES, tile])].sort((x, y) => y - x);
	const height = terrain ? terrain.nrows * terrain.cell : 0;
	// On a large map this takes some time, so only after a change of the objects or the layers.
	const layers = store.layers.map((l) => (l.visible && !l.deleted ? 1 : 0)).join("");
	const { ids, outside } = useMemo(() => exportIds(store, size, height), [store, version, layers, size, height]);
	const skip = new Set(outside);
	const tb = (id: number) => `${store.models[store.model[id]]} (${store.layers[store.layer[id]].name}) at ${(store.t[id * 12 + 9] + (terrain?.xll ?? 0)).toFixed(1)}, ${(store.t[id * 12 + 11] + (terrain?.yll ?? 0)).toFixed(1)}`;
	// TB places the WRP at the corner of its map frame. A heightmap with another corner moves the map against the TB coordinates.
	const corner = frame && terrain && (Math.abs(frame[0] - terrain.xll) > 0.01 || Math.abs(frame[1] - terrain.yll) > 0.01);
	// The game reads roads.shp in TB coordinates: x + 200000, y + 0 (the TB map frame). Verified with the user's working roads.shp of
	// bro_laguna (x 200680 to 220473). The export without the offset (map coordinates) gave roads that did not work.
	const roads = roadShapes(shapes, 200000, 0);
	const missing = [!terrain && "a heightmap", terrain && terrain.ncols !== terrain.nrows && `a square heightmap (it is ${terrain.ncols} x ${terrain.nrows} cells)`, badLayer && "a texture layer size that fits the terrain grid", !mask && "a mask", !layersCfg && "the layers.cfg of the mask", !paths.wrp && "the WRP file (Map tab)", !paths.layersDir && "the layers folder (Map tab)", s.roads && roads.length && !paths.roadsDir && "the roads folder (Map tab)", mask && s.autoOverlap && overlap === null && `a tile size with an overlap that fits (the texture layer cell of ${+cellPx.toFixed(3)} px must divide the mask of ${mask.width} px)`].filter(Boolean);
	const tooMany = (t: TileLayers) => t.layers.length > 6;
	const bad = check?.tiles.filter(tooMany) ?? [];
	const canCheck = !!mask && !!layersCfg && overlap !== null && tile > overlap;
	const runCheck = async () => {
		const c = await maskTileCheck(tile, overlap!, layersCfg!);
		setCheck(c);
		setDrop(Object.fromEntries(c.tiles.filter(tooMany).map((t) => [tileName(t), t.layers.slice(6).map((v) => v[0])])));
		tileView.setGrid(grid ? { tiles: c.tiles } : null);
		return c;
	};
	const checkTiles = async () => {
		onBusy("Counting the layers of the tiles");
		setNote("");
		try {
			await runCheck();
		} catch (e) {
			setNote(String(e));
		} finally {
			onBusy("");
		}
	};
	// One tile with the checked layers, or all tiles (null) with the layers that have the fewest pixels.
	const fix = async (t: TileLayers | null) => {
		onBusy("Changing the mask");
		setNote("");
		try {
			const r = await maskTileFix(tile, overlap!, layersCfg!, t && [t.tx, t.ty], t && drop[tileName(t)]);
			if (r.rect) tileView.changed(r.rect);
			const c = await runCheck();
			const left = c.tiles.filter(tooMany).length;
			setNote(`${r.rect ? `The mask changed (${keyText("edit.undo")} gives it back).` : "No pixels changed."} ${left ? `${left} tiles still have more than 6 layers.` : "All tiles have 6 layers or less."}`);
		} catch (e) {
			setNote(String(e));
		} finally {
			onBusy("");
		}
	};
	const showGrid = (on: boolean) => {
		setGrid(on);
		tileView.setGrid(on && check ? { tiles: check.tiles } : null);
	};
	const pickExe = async () => {
		const p = await open({ multiple: false, directory: false, defaultPath: s.imageToPaa || undefined, filters: [{ name: "Pal2PacE or ImageToPAA", extensions: ["exe"] }] });
		if (typeof p === "string") set({ imageToPaa: p });
	};
	const run = async () => {
		onBusy("Exporting");
		setResult(null);
		try {
			const r: GameReport = await gameExport(
				{ wrp: paths.wrp, layersDir: paths.layersDir, prefix: paths.prefix, tilePx: tile, overlapPx: overlap!, layerSize: s.layerSize, layersCfg: layersCfg!, searchRoots, satellite: s.satellite && hasSat, satout: border ? paths.satout : null, satoutFade: Math.max(0, s.satoutFade), imageToPaa: s.paa ? paaConverter(s) : null, paaForce: s.paaForce },
				objectBytes(store, s.skipOutside ? ids.filter((id) => !skip.has(id)) : ids),
			);
			const lines = [...r.lines];
			if (s.skipOutside && outside.length) lines.push(`${outside.length} objects outside the map are not in the WRP`);
			if (s.roads && roads.length) {
				const path = `${paths.roadsDir.replace(/[\\/]+$/, "")}\\roads.shp`;
				// Keep the old file set as .bak (one level), so an export never destroys the roads of the user.
				for (const ext of ["shp", "shx", "dbf", "cpg"]) {
					const f = path.replace(/shp$/, ext);
					const old = await readBytes(f).catch(() => null);
					if (old) await writeBytes(`${f}.bak`, old);
				}
				await shpWrite(path, "line", roads);
				lines.push(`${path}: ${roads.length} roads`);
			}
			setResult({ ok: true, lines });
		} catch (e) {
			setResult({ ok: false, lines: String(e).split("\n") });
			// Too many layers in some tiles: show them in the tile check.
			if (String(e).includes("more than 6 layers") && canCheck) await runCheck().catch(() => undefined);
		} finally {
			onBusy("");
		}
	};
	// Convert the tile PNG files of the layers folder to PAA, without an export.
	const runPaa = async () => {
		onBusy("Converting to PAA");
		setResult(null);
		try {
			const r = await layersPaa(paaConverter(s) ?? "", paths.layersDir, s.paaForce);
			const t = `${Math.floor(r.seconds / 60)}:${String(Math.floor(r.seconds % 60)).padStart(2, "0")}`;
			const lines = [`${r.found} tile PNG files: ${r.converted} converted, ${r.skipped} up to date (${t}).`];
			if (r.failed.length) lines.push(`${r.failed.length} PAA files are missing:`, ...r.failed);
			setResult({ ok: !r.failed.length, lines });
		} catch (e) {
			setResult({ ok: false, lines: String(e).split("\n") });
		} finally {
			onBusy("");
		}
	};
	// A path of the map files. Change it on the Map tab.
	const mapPath = (label: string, value: string, title: string) => (
		<div className="field-row muted" title={`${title}. Change it on the Map tab (Map files).`}>
			{label} <span className="path-value" title={value}>{value || "(not set)"}</span>
		</div>
	);
	return (
		<div className="export-page">
			<div className="dialog game-export">
				{head}
				{mapPath("WRP file", paths.wrp, "The editable WRP for the binarizer. An existing file is replaced")}
				{mapPath("Layers folder", paths.layersDir, "The S_ and M_ tiles and the tile RVMAT files go here")}
				{mapPath("Layers game path", paths.prefix, "The game path of the layers folder, in the RVMAT files and the WRP. It comes from the layers folder")}
				<label className="field-row" title="The size in meters of one texture layer cell: each cell uses one tile RVMAT with up to 6 layers. The ground detail textures repeat once in (this size / the repeat of the layer RVMAT) meters, in the game and in the 3D view. The list has the sizes that fit the terrain grid: the terrain cell times 1, 2, 4, 8, ... Select Custom to type a size.">
					Texture layer <select value={customSize ? "custom" : s.layerSize} onChange={(e) => {
						setCustom(e.target.value === "custom");
						if (e.target.value !== "custom") set({ layerSize: Number(e.target.value) });
					}}>
						{sizes.map((v) => <option key={v} value={v}>{v} m{mpp ? ` (${cellPixels(v, mpp)} px)` : ""}</option>)}
						<option value="custom">Custom</option>
					</select>
				</label>
				{customSize && (
					<label className="field-row" title="The texture layer size in meters. It must be the terrain cell times 1, 2, 4, 8, ... and a whole number of mask pixels. Push Enter to use the number.">
						Custom size m <NumInput late min={0.001} value={s.layerSize} onChange={(v) => set({ layerSize: v })} />
					</label>
				)}
				{badLayer && <div className="error">A texture layer of {s.layerSize} m does not fit the terrain grid ({+(size / s.layerSize).toFixed(3)} x {+(size / s.layerSize).toFixed(3)} cells), so the WRP does not binarize. The size must be the terrain cell ({terrain!.cell} m) times 1, 2, 4, 8, ...{sizes.length ? ` Sizes that fit: ${sizes.join(", ")} m.` : ""}</div>}
				<label className="field-row" title="Satellite and mask tile size in pixels. TB allows 2048 px at most. Each size shows its lowest overlap, or no fit when no overlap fits.">
					Tile size <select value={tile} onChange={(e) => set({ tilePx: Number(e.target.value) })}>
						{tileSizes.map((v) => {
							const o = low(v);
							return <option key={v} value={v}>{v} px{mask ? (o === null ? " (no fit)" : ` (overlap ${o} px)`) : ""}</option>;
						})}
					</select>
				</label>
				<label className="field-row" title="Tile overlap in pixels. Each texture layer cell must lie fully inside one tile, so not every overlap fits.">
					Overlap px <NumInput min={0} disabled={s.autoOverlap} value={overlap ?? undefined} onChange={(v) => set({ overlapPx: v })} />
				</label>
				<label title="The lowest overlap (2 px or more) at which each texture layer cell lies inside its tile, for the tile size above. Less overlap gives less edge dilation in the game."><input type="checkbox" checked={s.autoOverlap} onChange={(e) => set({ autoOverlap: e.target.checked })} />Lowest overlap</label>
				<div className="muted">
					{size ? `Map ${size} m` : "No heightmap"}
					{mpp ? `, tiles for ${px} px, ${+mpp.toFixed(4)} m/px${mask!.width !== px ? ` (the export scales the mask from ${mask!.width} px, nearest neighbor)` : ""}` : ""}. Objects in shown layers: {ids.length}. Roads: {roads.length}.
				</div>
				{corner && <div className="error">The heightmap corner ({terrain!.xll}, {terrain!.yll}) is not the corner of the TB map frame ({frame![0]}, {frame![1]}). TB requires the map frame at 200000, 0. Import the heightmap with that corner.</div>}
				{outside.length > 0 && (
					<div className="error" title={outside.slice(0, 20).map(tb).join("\n")}>
						{outside.length} objects are outside the map. Binarize stops on them. First: {tb(outside[0])}.
					</div>
				)}
				{outside.length > 0 && <label><input type="checkbox" checked={s.skipOutside} onChange={(e) => set({ skipOutside: e.target.checked })} />Leave out the objects outside the map</label>}
				<label><input type="checkbox" checked={s.satellite && hasSat} disabled={!hasSat} onChange={(e) => set({ satellite: e.target.checked })} />Satellite tiles</label>
				<label title={`The satellite tiles go past the map at the east and south edges (and some pixels at the west and north edges). Without this option, these pixels repeat the edge pixels of the map. With this option, they get the satout color, as the ground outside the map. Satout: ${paths.satout || "(not set)"}`}><input type="checkbox" checked={border} disabled={!s.satellite || !hasSat || !paths.satout} onChange={(e) => set({ satoutBorder: e.target.checked })} />Satout at the tile border</label>
				{border && (
					<>
						<label className="field-row" title="The distance in meters inside the map edge where the satellite image fades to the satout. The fade has round corners. 0: a hard edge at the map border.">
							Fade m <NumInput min={0} step={10} value={s.satoutFade} onChange={(v) => set({ satoutFade: v })} />
						</label>
						<canvas ref={preview} width={PREVIEW_PX} height={PREVIEW_PX} className="satout-preview" title="The south-east corner of the map with the fade. The view is 3 times the fade distance: 2 parts inside the map and 1 part outside." />
						{previewError && <div className="error">{previewError}</div>}
					</>
				)}
				<label title="Lines with an ID property, as roads.shp with the ID field"><input type="checkbox" checked={s.roads} onChange={(e) => set({ roads: e.target.checked })} />Write roads.shp</label>
				{s.roads && mapPath("Roads folder", paths.roadsDir, "roads.shp, roads.shx, roads.dbf and roads.cpg go here")}
				<label title="After the export, convert the S_, M_, and N_ tile PNG files of the layers folder to PAA. Only the PNG files without a PAA or with an older PAA convert, the largest first, with all CPU threads less 2. The PNG files stay. An export does not change the time of a tile PNG that is the same as before, so only the changed tiles convert again."><input type="checkbox" checked={s.paa} onChange={(e) => set({ paa: e.target.checked })} />Convert tiles to PAA</label>
				<label className="field-row" title="Built-in: the tool writes the PAA files itself (DXT1 for S_ tiles, DXT5 for M_ tiles, with all mipmaps). It does not need the Arma 3 Tools, and it does not make normal maps (N_ tiles). Program: Pal2PacE.exe or ImageToPAA.exe of the Arma 3 Tools. After a change of the converter, use Convert all again.">
					PAA converter <select value={s.paaOwn ? "own" : "exe"} onChange={(e) => set({ paaOwn: e.target.value === "own" })}>
						<option value="own">Built-in</option>
						<option value="exe">Program (Arma 3 Tools)</option>
					</select>
				</label>
				{!s.paaOwn && <label className="field-row" title="Pal2PacE.exe (Arma 3 Tools, TexView2) or ImageToPAA.exe. Pal2PacE gets only the PNG and writes the PAA next to it.">
					Program <input value={s.imageToPaa} onChange={(e) => set({ imageToPaa: e.target.value })} />
					<button onClick={pickExe}>…</button>
				</label>}
				<label title="Convert all tile PNG files again, also the files with an up-to-date PAA"><input type="checkbox" checked={s.paaForce} onChange={(e) => set({ paaForce: e.target.checked })} />Convert all again</label>
				{missing.length > 0 && <div className="muted">Needs: {missing.join(", ")}.</div>}
				<div className="row">
					<button disabled={!!busy || missing.length > 0} onClick={run}>{busy ? "Working…" : "Export"}</button>
					<button disabled={!!busy || !paths.layersDir || paaConverter(s) === null} onClick={runPaa} title="Convert the tile PNG files of the layers folder to PAA now, without an export">Convert to PAA</button>
				</div>
				{result && <pre className={result.ok ? "report" : "report error"}>{result.lines.join("\n")}</pre>}
				<b className="sub">Tile layers</b>
				<div className="muted">Each mask tile can have 6 layers at most. {tileName({ tx: 1, ty: 4 })} is column 1 from the west and row 4 from the north (the first is 0). The tiles overlap, so a layer in the overlap counts in two tiles. The check uses the tile size and the overlap above.</div>
				<div className="row wrap">
					<button disabled={!!busy || !canCheck} onClick={checkTiles} title="Count the layers of each mask tile">{check ? "Check again" : "Check tiles"}</button>
					<button disabled={!!busy || !bad.length} onClick={() => fix(null)} title="In each tile with more than 6 layers, the layers with the fewest pixels get the layer of the nearest other pixel. The check then runs again, because a change in the overlap can add a layer to the next tile. One undo step.">Fix all tiles</button>
					<label title="Show the outline of each tile in the Paint tab, and the tiles with more than 6 layers in red"><input type="checkbox" checked={grid} onChange={(e) => showGrid(e.target.checked)} />Tiles in the Paint tab</label>
				</div>
				{check && <div className="muted">{bad.length ? `${bad.length} of ${check.tiles.length} tiles have more than 6 layers.` : `All ${check.tiles.length} tiles have 6 layers or less.`}</div>}
				{note && <div className="muted">{note}</div>}
				{check && bad.map((t) => {
					const k = tileName(t);
					const set = (layer: number, on: boolean) => setDrop({ ...drop, [k]: on ? [...(drop[k] ?? []), layer] : (drop[k] ?? []).filter((v) => v !== layer) });
					return (
						<div key={k} className="tile-check">
							<div className="row wrap">
								<b>{k}: {t.layers.length} layers</b>
								<button disabled={!!busy} onClick={() => tileView.show(t, check.tiles)} title="Show the tile from above in the Paint tab">Show</button>
								<button disabled={!!busy || !drop[k]?.length} onClick={() => fix(t)} title="The pixels of the checked layers in this tile get the layer of the nearest other pixel. One undo step.">Replace checked</button>
							</div>
							{t.layers.map(([layer, px]) => (
								<label key={layer} title="Check the layers to replace in this tile. The layers with the fewest pixels are checked first.">
									<input type="checkbox" checked={!!drop[k]?.includes(layer)} onChange={(e) => set(layer, e.target.checked)} />
									{check.names[layer] ?? `L${String(layer).padStart(2, "0")}`} <span className="muted">{px.toLocaleString()} px</span>
								</label>
							))}
						</div>
					);
				})}
			</div>
		</div>
	);
}
