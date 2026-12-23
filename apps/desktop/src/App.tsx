// Main window: the ribbon (tabs in the order of the work: Map, Terrain, Paint, Shapes, Objects, Populate, Config, Export; each tab has its file, for example TerrainTab.tsx),
// the viewport panel, the 3D view, the property panel on the right (it shows the settings of the tab or the tool), and the status bar.
// The project file saves all work (projectfile.ts). mapimports.ts has the file imports, and maskflow.ts the mask and layers.cfg.
import { useEffect, useRef, useState } from "react";
import * as THREE from "three";
import { ask, open, save } from "@tauri-apps/plugin-dialog";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { listen } from "@tauri-apps/api/event";
import { setGltf, setWorkRoot, setUndoLimits, cancelJob, demoTerrain, layersGameFolder, ipcFast, pathsExist, layerDetail, dirExists, maskByHeight, maskOutline, maskPolygons, satFromMask, satPaintMask, maskRegion, loadDds, parseAsc, parseDds, parseMesh, parseObjects, parsePicture, satExport, satOpen, satResize, heightResize, maskResize, satRegion, satTexture, type MaskInfo, type Mission, type Project, type Terrain } from "./data";
import { HeightBrush, type TerrainTool } from "./heightbrush";
import { Editor } from "./editor";
import { ObjectStore, storeFromWrp } from "./store";
import { ddsTexture, meshGeometry, ModelLibrary } from "./models";
import type { Catalog, Kind } from "./modeltree";
import vanilla from "./vanilla.json";
import { classModels, missionName } from "./mission";
import { ModelPanel, savedRoots } from "./ModelPanel";
import { FillPanel, type Recipe } from "./FillPanel";
import { SettleTool } from "./settletool";
import { SettlementPanel } from "./SettlementPanel";
import { CliffTool } from "./clifftool";
import { CliffPanel } from "./CliffPanel";
import { RidgeTool } from "./ridgetool";
import { CutGrid } from "./cutter";
import { curve, roadId } from "./shapes";
import { ShapeEditor } from "./shapeview";
import { CompositionTool } from "./compositiontool";
import { CompositionPanel } from "./CompositionPanel";
import { FenceTool } from "./fencetool";
import { RoadDecalTool } from "./roaddecaltool";
import { PathTool } from "./pathtool";
import { PathPanel } from "./PathPanel";
import { MapCheck } from "./MapCheck";
import { ScatterBrush } from "./scatter";
import { ShapesPanel } from "./ShapesPanel";
import { GameExport, defaultSettings, type ExportResult, type GameSettings, type TileView } from "./GameExport";
import { MapFilesPanel, pictureSources } from "./MapFilesPanel";
import { checkMapFiles, dirOf, folderChains, gltfFolderOf, joinPath, modFolders, resolveMapFiles, samePath, type MapFiles } from "./mapfiles";
import type { FillSettings } from "./data";
import { Viewer } from "./viewer";
import { MaskView, stepRadius } from "./maskview";
import { Paint3D } from "./paint3d";
import { TileGrid } from "./tilegrid";
import { Btn, Icon, inTauri, num, Ribbon, Sep, STAGES, Tool, type Stage } from "./ui";
import { DEFAULT_ENV, hhmm, type Environment } from "./env";
import { BrushPanel, HeightPanel, MapRibbon, ProjectPanel, RasterPanel, TerrainRibbon } from "./TerrainTab";
import { FencePanel, LayersPanel, RoadDecalPanel, ObjectsRibbon, ObjectProps, HistoryPanel, PopulateRibbon, MissionDialog, type ObjectPage } from "./ObjectsTab";
import { ImprintPanel } from "./ImprintPanel";
import { ReplacePanel } from "./ReplacePanel";
import { ReplaceTool } from "./replacetool";
import { ObjectExport } from "./ObjectExport";
import { ObjectTools } from "./ObjectTools";
import type { Level, Say } from "./messages";
import { ShapesRibbon } from "./ShapesTab";
import { MaskBrowser, NO_ADJUST, PaintPanel, PaintRibbon, type MvChange } from "./PaintTab";
import { EraseArea } from "./area";
import { ViewportGroups } from "./ViewportPanel";
import { useMapImports } from "./mapimports";
import { useMaskFlow } from "./maskflow";
import { pref, setPref } from "./pref";
import { useProjectFile } from "./projectfile";
import { MessageBar, ViewStatus, cursor, stats } from "./StatusBar";
import { CleanDialog, LayerRemapDialog, NewCfgDialog, RemapDialog } from "./MaskImport";
import { nearMove, nearStrips } from "./satnear";
import { ConfigDoc } from "./configdoc";
import { ConfigView } from "./configview";
import { ConfigBrowser, ConfigProps, ConfigRibbon, ConfigSaveDialog, type AirportPaint } from "./ConfigTab";
import { addAirport, editAirport, outsideOf, uniqueClass, worldOf, type Airport, type LayerFiles } from "./mapconfig";
import { OutsideTool } from "./outsidetool";
import { parse as parseCfg } from "./cfgtext";
import { worldLight } from "./lighting";
import { airportRings, runwayLine, type AirportDims } from "./airport";
import { keepFields } from "./toolstate";
import { blendShown } from "./MaskBlendPanel";
import { is, keyText, loadLayout, moveText, tip, useKeys } from "./keys";
import { KeySheet, SettingsPage } from "./SettingsTab";
import { setting, useSettings } from "./settings";

// Short month names for the viewport panel head.
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// Largest satellite texture side in pixels on the 3D terrain. The tool reduces larger images (mean of the pixels).
const SAT_MAX = 4096;
// Side in pixels of the full resolution satellite window around the camera (see satwindow.ts).
const SAT_NEAR = 4096;
// Largest side in pixels of the mask on the 3D terrain (the mask colors, the ground detail, and the clutter). The game uses each mask
// pixel. 16384 is the largest texture of WebView2 (D3D11). shortcut: a larger mask shows each second pixel; load the full resolution
// around the camera (as satwindow.ts) if that is not enough.
const MASK_3D_MAX = 16384;
const levelFor = (z: { width: number; height: number }, max: number) => {
	let l = 0;
	while (Math.max(z.width, z.height) >> l > max) l++;
	return l;
};
export function App() {
	const canvas = useRef<HTMLCanvasElement>(null);
	const viewer = useRef<Viewer>(null);
	const editor = useRef<Editor>(null);
	// The model kinds of the last model scan (the editor can start after the scan).
	const kinds = useRef(new Map<string, Kind>());
	// The model of each class name (vanilla index, then the mod folders of the last model scan), for the mission import.
	const classMap = useRef(classModels([vanilla as Catalog]));
	// The model keys of the last model scan (lower case).
	const modelKeys = useRef(new Set<string>());
	// Counter that makes React draw the editor state again.
	const [, setTick] = useState(0);
	const [relative, setRelative] = useState(true);
	const [terrain, setTerrain] = useState<Terrain>();
	const [busy, setBusy] = useState("");
	const busyOrNo = !inTauri || !!busy;
	// The status message (see messages.ts). Each one also goes into the log (the last 100) of the floating status bar.
	const [shownMessage, setMessage] = useState<{ text: string; level: Level } | null>(null);
	const [log, setLog] = useState<{ time: string; text: string; level: Level }[]>([]);
	const [logOpen, setLogOpen] = useState(false);
	// A line for the log only. The status bar shows the last log line while there is no message.
	const note = (text: string, level: Level = "result") => setLog((l) => [...l.slice(-99), { time: new Date().toLocaleTimeString(), text, level }]);
	// An empty text closes the message.
	const say: Say = (text, level = "result") => {
		setMessage(text ? { text, level } : null);
		if (text) note(text, level);
	};
	// After a save or a large load: tell the user when the IPC is in its slow mode (see ipcFast). Only a restart makes it fast again.
	const checkIpc = async () => {
		if (!(await ipcFast().catch(() => true))) say("The connection between the window and the core is in its slow mode (a large transfer failed before). Save the project, then restart the tool.", "warning");
	};
	// An error of an action: the message in the status bar. A JavaScript error also puts its stack into the log, so a bug report can
	// tell where it failed.
	const fail = (e: unknown) => {
		say(String(e), "error");
		if (e instanceof Error && e.stack) note(e.stack, "error");
	};
	const [showObjects, setShowObjects] = useState(true);
	// Object draw distance in meters (10 to 10000), kept for the next start. All objects show up to it (a hard cut).
	const [drawDist, setDrawDist] = useState(() => Number(localStorage.getItem("terrainTool.drawDistance")) || 2500);
	const setDrawDistance = (v: number) => setDrawDist(Math.min(10000, Math.max(10, Math.round(v))));
	useEffect(() => {
		viewer.current?.setDrawDistance(drawDist);
		localStorage.setItem("terrainTool.drawDistance", String(drawDist));
	}, [drawDist]);
	const [library, setLibrary] = useState<ModelLibrary>();
	const oldLibrary = useRef<ModelLibrary>(undefined);
	// A model scan runs (see ModelPanel onScan), the functions that wait for its end, and the last library of a scan. A project load
	// waits for the scan of its folders, so it makes the objects one time, with the models of all its folders.
	const scanning = useRef(false);
	const scanEnd = useRef<(() => void)[]>([]);
	const lastLibrary = useRef<ModelLibrary>(undefined);
	const onLibrary = (l: ModelLibrary) => {
		l.upload = (t) => viewer.current?.renderer.initTexture(t);
		lastLibrary.current = l;
		setLibrary(l);
	};
	const onScan = (on: boolean) => {
		scanning.current = on;
		if (!on) for (const f of scanEnd.current.splice(0)) f();
	};
	// Model in the preview of the model panel. The fill panel can add it to the recipe.
	const [shown, setShown] = useState<string>();
	// The selected models of the model panel (Shift or Ctrl+click), for the recipe.
	const [picked, setPicked] = useState<string[]>([]);
	const maskView = useRef<MaskView>(null);
	const tbProject = useRef<Project>(null);
	const [stage, setStage] = useState<Stage>("map");
	// The Settings tab shows over the active tab (the tab and its tools stay as they are). The key sheet: the list of all keys.
	const [settingsOn, setSettingsOn] = useState(false);
	const [sheet, setSheet] = useState(false);
	// Draw again after a change of the keys (the tooltips and the help give the keys). The key names use the keyboard layout.
	useKeys();
	useSettings();
	useEffect(() => void loadLayout(), []);
	// Distance of "Remove objects, Near shapes" (Shapes tab).
	const [clearDist, setClearDist] = useState(5);
	// F5 and Ctrl+R load the page again in WebView2, which closes the open map without a question. They do nothing in the tool.
	useEffect(() => {
		const key = (e: KeyboardEvent) => {
			if (e.key === "F5" || ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "r")) e.preventDefault();
		};
		window.addEventListener("keydown", key, true);
		return () => window.removeEventListener("keydown", key, true);
	}, []);
	// The tool needs the work drive (P: by default, Settings tab; Arma 3 Tools: "Mount the Project Drive"): the game paths of models and
	// textures start at its root.
	const work = setting("workDrive");
	useEffect(() => {
		if (!inTauri) return;
		// Textures and materials that no asset folder has come from the work drive (for example ca\data\detail_maps).
		setWorkRoot(work).catch(fail);
		dirExists(work).then((ok) => ok || say(`The work drive ${work.slice(0, 2)} is not mounted. Mount it with the Arma 3 Tools (Mount the Project Drive), or set your work drive in the Settings (Paths). The game paths of models and textures need it.`, "warning"), () => {});
	}, [work]);
	// Height of the viewport panel and the status bar, so that the model preview stays above them.
	const belowView = useRef<HTMLDivElement>(null);
	useEffect(() => {
		const el = belowView.current;
		if (!el) return;
		const set = () => document.documentElement.style.setProperty("--below-view", `${el.offsetHeight + ((el.nextElementSibling as HTMLElement | null)?.offsetHeight ?? 0)}px`);
		const ro = new ResizeObserver(set);
		ro.observe(el);
		if (el.nextElementSibling) ro.observe(el.nextElementSibling);
		return () => ro.disconnect();
	}, []);
	// The viewport panel at the bottom is open or folded (kept for the next start).
	const [vpOpen, setVpOpen] = useState(() => pref("vpOpen", "0") === "1");
	useEffect(() => setPref("vpOpen", vpOpen ? "1" : "0"), [vpOpen]);
	// The paint tools and the outlines of the tile check work in the Paint tab.
	useEffect(() => {
		if (paint3d.current) paint3d.current.enabled = stage === "imagery";
		tileGrid.current?.show(stage === "imagery");
	}, [stage]);
	const [right, setRight] = useState(() => pref("rightPanel", "1") === "1");
	const [left, setLeft] = useState(() => pref("leftPanel", "1") === "1");
	// The page of the browser (left panel) in the Objects and Shapes tabs.
	const [objBrowse, setObjBrowse] = useState<"models" | "layers" | "history">("models");
	const [shapeBrowse, setShapeBrowse] = useState<"shapes" | "models">("shapes");
	const [theme, setTheme] = useState(() => pref("theme", "dark"));
	useEffect(() => {
		document.documentElement.dataset.theme = theme;
		setPref("theme", theme);
	}, [theme]);
	// Viewport: time of day, shadows, and fog. The tool keeps them for the next start.
	const [env, setEnv] = useState<Environment>(() => {
		try {
			// The tool always starts at 9:00. A setting from before 23 Oct 2026 (it has "filmic") had another sunlight scale, so its sunlight goes.
			const saved = JSON.parse(pref("viewport", "{}"));
			if ("filmic" in saved) {
				delete saved.filmic;
				delete saved.sun;
			}
			return { ...DEFAULT_ENV, ...saved, hour: DEFAULT_ENV.hour };
		} catch {
			return DEFAULT_ENV;
		}
	});
	useEffect(() => {
		viewer.current?.setEnvironment(env);
		setPref("viewport", JSON.stringify(env));
	}, [env]);
	// New map: square grid, cell size, the corner (TB needs 200000, 0), and the height.
	const [newMap, setNewMap] = useState({ cells: 4096, cell: 4, x: 200000, y: 0, height: 0 });
	const heights = useRef<HeightBrush>(null);
	const shapeEd = useRef<ShapeEditor>(null);
	const scatter = useRef<ScatterBrush>(null);
	const fence = useRef<FenceTool>(null);
	const settle = useRef<SettleTool>(null);
	const cliff = useRef<CliffTool>(null);
	const ridge = useRef<RidgeTool>(null);
	const decals = useRef<RoadDecalTool>(null);
	const pathTool = useRef<PathTool>(null);
	const composition = useRef<CompositionTool>(null);
	const replace = useRef<ReplaceTool>(null);
	// Object erase tools of the Populate tab: delete the objects inside a polygon or a lasso area.
	const erasePoly = useRef<EraseArea>(null);
	const eraseLasso = useRef<EraseArea>(null);
	const paint3d = useRef<Paint3D>(null);
	const tileGrid = useRef<TileGrid>(null);
	// Config tab: the open config.cpp of the map folder, and its names and airports in the 3D view.
	const configDoc = useRef<ConfigDoc>(null);
	const configView = useRef<ConfigView>(null);
	// Outside page of the Config tab: the outside ground and the satout (see outsidetool.ts).
	const outside = useRef<OutsideTool>(null);
	const [configSave, setConfigSave] = useState(false);
	// The layers of layers.cfg with their texture and RVMAT (for the clutter page of the Config tab).
	const [layerFiles, setLayerFiles] = useState<LayerFiles[]>([]);
	// The recipe of the fill panel (the panel sets the function).
	const recipe = useRef<() => Recipe>(() => ({ settings: {} as FillSettings, models: [], avoid: false, avoidShapes: false }));
	const [lastTool, setLastTool] = useState<TerrainTool>("raise");
	// Decimals of the ASC export. Empty: as in the source.
	const [decimals, setDecimals] = useState("");
	// Off-map ground: the mask layer whose texture shows around the map ("" for none). Kept in the project settings.
	const [offMap, setOffMap] = useState("");
	// Changes outside the editor and the paint tools (opened files).
	const opened = useRef(0);
	// The open files that the project saves.
	const cfgPath = useRef<string>(null);
	// Layer of each palette color for the ground detail textures (255: no texture), or null without ground detail.
	const paletteLayer = useRef<Uint8Array | null>(null);
	// The ground texture (_co, game path) of each palette color, "" for none. For "Paint the satellite image too".
	const paletteCo = useRef<string[] | null>(null);
	const coreHeights = useRef(false);
	// The asset folders of the open project (its project file keeps them), and the open asset folders dialog.
	const [projectRoots, setProjectRoots] = useState<string[]>([]);
	const [foldersOpen, setFoldersOpen] = useState(false);
	// Increments when the user reads layers.cfg and config.cpp again. The ground detail and the clutter then read them again.
	const [cfgRev, setCfgRev] = useState(0);
	const changes = () => (editor.current?.version ?? 0) + (maskView.current?.version ?? 0) + opened.current;
	const [mask, setMask] = useState<MaskInfo>();
	// Size of the open satellite image.
	const [sat, setSat] = useState<{ width: number; height: number }>();
	// The open mission import dialog: the file and its contents.
	const [mission, setMission] = useState<{ path: string; m: Mission }>();
	// Settings of "Export for game" (null: not set yet, the dialog makes them from the TB project). The project file keeps them.
	const [game, setGame] = useState<GameSettings | null>(null);
	// The result of the last export. It stays when the user goes to another tab during the export.
	const [gameResult, setGameResult] = useState<ExportResult | null>(null);
	// The map files that the user set (see mapfiles.ts). An empty path is automatic: from the map config.cpp, else from the standard
	// map folder. The source images (heightmap, satellite image, mask) are not map files, because they are not packed with the map.
	const [mapSet, setMapSet] = useState<Partial<MapFiles>>({});
	const changeMapSet = (m: Partial<MapFiles>) => {
		setMapSet(m);
		opened.current++;
	};
	// The paths of the map. The values of config.cpp count only when the open config is the map config.cpp.
	const mapDoc = configDoc.current;
	// The map config.cpp is read (or there is none). Before that, the automatic paths can be the paths of the standard map folder.
	const mapReady = !mapSet.config || (!!mapDoc?.path && samePath(mapDoc.path, mapSet.config));
	const mapRes = resolveMapFiles(mapSet, mapReady ? mapDoc?.cfg : undefined);
	const mapConfig = mapRes.files.config;
	const mapRoadsLib = mapRes.files.roadsDir && joinPath(mapRes.files.roadsDir, "RoadsLib.cfg");
	// Each path of the map files panel: it exists.
	const [mapExists, setMapExists] = useState<Record<string, boolean>>({});
	const mapPaths = [...Object.values(mapRes.files), mapRoadsLib, ...mapRes.pictures.flatMap((x) => [x.path, ...pictureSources(x.path)])].filter(Boolean);
	const mapKey = mapPaths.join("|");
	useEffect(() => {
		if (!inTauri || !mapPaths.length) return setMapExists({});
		let live = true;
		pathsExist(mapPaths).then((ok) => live && setMapExists(Object.fromEntries(mapPaths.map((x, i) => [x, ok[i]]))), fail);
		return () => {
			live = false;
		};
	}, [mapKey, cfgRev, busy]);
	// The game folder in the tile RVMAT files of the layers folder (a check of the layers game path). Read again after each job (an export).
	const [mapTiles, setMapTiles] = useState<string | null>(null);
	const mapLayersDir = mapRes.files.layersDir;
	useEffect(() => {
		if (!inTauri || busy || !mapLayersDir || !mapExists[mapLayersDir]) return setMapTiles(null);
		let live = true;
		layersGameFolder(mapLayersDir).then((g) => live && setMapTiles(g), () => live && setMapTiles(null));
		return () => {
			live = false;
		};
	}, [mapLayersDir, mapExists, busy]);
	// The mod folders of the map files (the folders with a config.cpp above the map paths). The model list scans them too, only
	// for this project. Not before the map config.cpp is read: the automatic paths can still change.
	const [mapMods, setMapMods] = useState<string[]>([]);
	const mapChains = mapReady ? folderChains(mapRes) : [];
	const mapChainKey = mapChains.map((c) => c.join("|")).join(";");
	useEffect(() => {
		if (!inTauri || !mapReady) return;
		const dirs = [...new Set(mapChains.flat())];
		if (!dirs.length) return setMapMods([]);
		let live = true;
		pathsExist(dirs.map((d) => joinPath(d, "config.cpp"))).then((ok) => {
			if (!live) return;
			const has = new Set(dirs.filter((_, i) => ok[i]));
			const mods = modFolders(mapChains, (d) => has.has(d));
			setMapMods((old) => (old.join(";") === mods.join(";") ? old : mods));
		}, fail);
		return () => {
			live = false;
		};
	}, [mapChainKey, mapReady]);
	const mapNotes = checkMapFiles(mapRes, mapReady ? mapDoc?.cfg : undefined, mapTiles);
	// Progress of a long job in the core (0 to 1). 1: no job.
	const [progress, setProgress] = useState(1);
	// Progress of a step in this window (0 to 1), for example the models of a project that opens. 1: no step. It has no Cancel.
	const [stepProgress, setStepProgress] = useState(1);
	useEffect(() => {
		if (!inTauri) return;
		const off = listen<number>("progress", (e) => setProgress(e.payload));
		return () => void off.then((f) => f());
	}, []);
	// What the 3D terrain shows: the satellite image, the mask, or the mask over the satellite image (with the overlay opacity).
	const [ground, setGround] = useState<"sat" | "mask" | "both">("sat");
	useEffect(() => {
		const mv = new MaskView();
		maskView.current = mv;
		mv.onError = say;
		mv.onKey = () => setTick((n) => n + 1);
		mv.onChange = () => setTick((n) => n + 1);
		// Mask and satellite changes are steps of the editor undo list too, so one Ctrl+Z works for all changes in their order.
		mv.onStep = (t, join) => {
			const ed = editor.current;
			const n = mv.image[t];
			ed?.pushStep({ label: t === "mask" ? "Mask paint" : "Satellite paint", images: [t], changes: [], flip: () => n === mv.image[t] && mv.undoIn(t, false), redo: () => n === mv.image[t] && mv.undoIn(t, true) });
			// The satellite paint of a mask change: one undo step with it.
			if (join && ed) ed.merge(ed.depth - 2);
		};
		mv.onNewImage = (t) => editor.current?.dropImage(t);
	}, []);
	useEffect(() => {
		const v = new Viewer(canvas.current!);
		viewer.current = v;
		v.setDrawDistance(drawDist);
		v.setEnvironment(env);
		v.onCursor = cursor.set;
		v.onStats = (fps, tris, drawn) => stats.set({ fps, tris, drawn });
		v.onMap = () => setTick((n) => n + 1);
		const ed = new Editor(v, canvas.current!);
		editor.current = ed;
		ed.kinds = kinds.current;
		ed.onState = () => setTick((n) => n + 1);
		ed.onInfo = say;
		const hb = new HeightBrush(v, ed, canvas.current!);
		heights.current = hb;
		hb.onChange = () => setTick((n) => n + 1);
		hb.onError = say;
		ed.hold = () => maskView.current!.painting() || hb.painting() || !!scatter.current?.painting();
		const se = new ShapeEditor(v, ed, canvas.current!);
		shapeEd.current = se;
		se.onChange = () => setTick((n) => n + 1);
		// The focus key (F) moves the camera to the selected shape (in the Shapes tab) or to the selected objects.
		canvas.current!.addEventListener("keydown", (e) => {
			// The selected objects one at a time. Hold the key to go through them.
			if (is(e, "view.focusNext")) return void (!cv.enabled && !se.enabled && ed.focusNext(1));
			if (is(e, "view.focusPrev")) return void (e.preventDefault(), !cv.enabled && !se.enabled && ed.focusNext(-1));
			if (!is(e, "view.focus")) return;
			if (cv.enabled) return void (cv.sel && cv.select(cv.sel, true));
			if (!(se.enabled && se.focus())) ed.focus();
		});
		se.onError = say;
		const mv = maskView.current!;
		// Shapes tab, "From mask": the outline of the mask region under the click, in local meters (row 0 of the mask is the north edge).
		se.outlineAt = async (x, y) => {
			const [m, t] = [mv.info, v.terrain];
			if (!m || !t) throw "Open the mask first (Map tab).";
			const [sx, sy] = [t.ncols * t.cell, t.nrows * t.cell];
			const ring = await maskOutline(Math.floor((x / sx) * m.width), Math.floor(((sy - y) / sy) * m.height));
			return ring.map((p) => [(p[0] / m.width) * sx, sy - (p[1] / m.height) * sy]);
		};
		mv.mapWidth = () => (v.terrain ? v.terrain.ncols * v.terrain.cell : 0);
		const p3 = (paint3d.current = new Paint3D(v, mv, canvas.current!));
		v.onBrushSize = (larger) => {
			const sb = scatter.current;
			if (p3.enabled && mv.in3d()) mv.resize(larger);
			else if (hb.tool === "stamp") hb.stamp = { ...hb.stamp, size: stepRadius(hb.stamp.size, larger, 1) };
			else if (hb.tool) hb.radius = stepRadius(hb.radius, larger, 1);
			else if (sb?.enabled) sb.radius = stepRadius(sb.radius, larger, 1);
			else return false;
			setTick((n) => n + 1);
			return true;
		};
		tileGrid.current = new TileGrid(v);
		// A change of the mask or the satellite image: load the changed part of the 3D drape again.
		mv.onPainted = (target, r) => {
			// The preview of the satellite blend follows the mask.
			if (target === "mask" && blendShown()) mv.satRefresh(mv.toSat(r));
			const z = target === "sat" ? mv.sat : mv.info;
			if (!z) return;
			const l = levelFor(z, target === "sat" ? SAT_MAX : MASK_3D_MAX);
			const k = 2 ** l;
			const [x, y] = [Math.floor(r[0] / k), Math.floor(r[1] / k)];
			const [w, h] = [Math.ceil(r[2] / k) - x, Math.ceil(r[3] / k) - y];
			if (target === "mask") return void maskRegion(l, x, y, w, h).then((ids) => mv.info === z && v.patchMaskIds(x, y, w, h, ids), fail);
			satRegion(l, x, y, w, h).then((p) => v.patchSatellite(x, y, w, h, p), fail);
			// The full resolution window around the camera changes too.
			const n = v.satWindow.rect;
			if (!n) return;
			const [nx, ny] = [Math.max(r[0], n[0]), Math.max(r[1], n[1])];
			const [nw, nh] = [Math.min(r[2], n[0] + n[2]) - nx, Math.min(r[3], n[1] + n[3]) - ny];
			if (nw > 0 && nh > 0) satRegion(0, nx, ny, nw, nh).then((p) => v.satWindow.patch(nx, ny, nw, nh, p), fail);
		};
		const sb = new ScatterBrush(v, ed, canvas.current!, recipe, se);
		scatter.current = sb;
		sb.onChange = () => setTick((n) => n + 1);
		sb.onError = say;
		const ft = new FenceTool(v, ed, canvas.current!);
		fence.current = ft;
		ft.onChange = () => setTick((n) => n + 1);
		ft.onError = say;
		const stl = new SettleTool(v, ed, hb, maskView.current!, se, canvas.current!);
		settle.current = stl;
		stl.onChange = () => setTick((n) => n + 1);
		const cl = new CliffTool(v, ed, maskView.current!, canvas.current!);
		cliff.current = cl;
		cl.onChange = () => setTick((n) => n + 1);
		cl.onError = say;
		const rg = new RidgeTool(v, ed, maskView.current!, canvas.current!);
		ridge.current = rg;
		rg.onChange = () => setTick((n) => n + 1);
		rg.onError = say;
		const rd = new RoadDecalTool(v, ed, se, canvas.current!);
		decals.current = rd;
		rd.onChange = () => setTick((n) => n + 1);
		rd.onError = say;
		const pt = new PathTool(v, se, canvas.current!);
		pathTool.current = pt;
		pt.onChange = () => setTick((n) => n + 1);
		pt.onError = say;
		pt.onBusy = setBusy;
		const ct = new CompositionTool(ed);
		composition.current = ct;
		const rt = new ReplaceTool(v, ed);
		replace.current = rt;
		rt.onChange = () => setTick((n) => n + 1);
		// The settings of the tools that the project file keeps (see toolstate.ts).
		keepFields("paint", mv, ["target", "tool", "satTool", "color", "polyErase", "rgb", "radius", "hardness", "opacity"]);
		keepFields("terrain", hb, ["radius", "strength", "hardness", "flatten", "noiseSize", "follow", "blend"]);
		keepFields("scatter", sb, ["radius"]);
		keepFields("fence", ft, ["mode", "snap", "upright", "model"]);
		keepFields("settlement", stl, ["settings"]);
		keepFields("cliff", cl, ["settings"]);
		keepFields("ridge", rg, ["settings"]);
		keepFields("roadDecals", rd, ["settings"]);
		keepFields("path", pt, ["settings"]);
		keepFields("composition", ct, ["settings"]);
		keepFields("replace", rt, ["settings"]);
		ct.onChange = () => setTick((n) => n + 1);
		const doc = new ConfigDoc(() => editor.current);
		configDoc.current = doc;
		const cv = new ConfigView(v, canvas.current!);
		configView.current = cv;
		const ot = new OutsideTool(() => viewer.current);
		outside.current = ot;
		ot.onChange = () => setTick((n) => n + 1);
		ot.onError = say;
		doc.onError = say;
		// The light of the 3D view comes from the lighting table of the map world (or its parents in P:\a3) and its latitude.
		let lightText: string | null = null;
		const updateLight = async () => {
			if (doc.text === lightText) return;
			lightText = doc.text;
			const md = parseCfg(doc.text);
			const wl = worldLight(worldOf(md)?.name, [md, ...(await doc.vanillaDocs())]);
			v.setWorldLight(wl, wl.latitude);
			if (wl.bad.length) say(`Lighting: these haze values are not correct, and the 3D view does not use them (it uses the values of the parent world): ${wl.bad.join(", ")}.`, "warning");
			setTick((n) => n + 1);
		};
		doc.onChange = () => {
			cv.setConfig(doc.cfg);
			updateLight().catch((e) => say(`Lighting: ${e}`, "error"));
			setTick((n) => n + 1);
		};
		cv.onError = say;
		cv.onChange = () => setTick((n) => n + 1);
		cv.onEdit = (e) => doc.edit(e.label, e.f, e.sel === undefined ? undefined : () => cv.select(e.sel!));
		// A change of the runway and taxiway sizes (not in the config: the project file keeps them) is one undo step.
		cv.onDims = (key, d, label, join) => {
			const before = cv.dims[key];
			const put = (x?: AirportDims) => {
				const next = { ...cv.dims };
				if (x) next[key] = x;
				else delete next[key];
				cv.dims = next;
				cv.draw();
				setTick((n) => n + 1);
			};
			put(d);
			let now = "after";
			ed.pushStep({ label: `Airport ${key || "(main)"}: ${label}`, changes: [], flip: () => (put(now === "after" ? before : d), (now = now === "after" ? "before" : "after")) });
			if (join) ed.merge(ed.depth - 2);
		};
		// The runway tool: move the runway of the selected airport, else make a new airport (the main airport when the world class has
		// none, else a class in SecondaryAirports).
		cv.onRunway = (pos, dir) => {
			const cfg = doc.cfg;
			const a = cv.selAirport();
			if (!cfg?.world) return;
			if (a && !a.inherited) return void doc.edit("Runway", (t) => editAirport(t, a.key, { pos, dir }), () => cv.select({ kind: "airport", key: a.key, part: "pos", i: 0 }));
			const main = cfg.airports[0];
			const key = !main || main.inherited ? "" : uniqueClass(`${cfg.world.name}_airport_${cfg.airports.length + 1}`, cfg.airports.map((x) => x.key));
			doc.edit("New airport", (t) => addAirport(t, { key, pos, dir, taxiIn: [], taxiOff: [], draw: 1 }), () => cv.select({ kind: "airport", key, part: "pos", i: 0 }));
		};
		const erased = (n: number) => say(`${n} object(s) deleted (${keyText("edit.undo")} gives them back).`);
		erasePoly.current = new EraseArea(v, ed, canvas.current!, "polygon", erased);
		eraseLasso.current = new EraseArea(v, ed, canvas.current!, "lasso", erased);
		stl.onError = say;
		// Test hook: ?demo=4096 loads a synthetic 4096 x 4096 terrain.
		const demo = new URLSearchParams(location.search).get("demo");
		if (demo) {
			const t = demoTerrain(Number(demo), 4);
			v.setTerrain(t);
			setTerrain(t);
		}
		// Test hook for scripts in a browser without Tauri.
		Object.assign(window, { terrainTool: { shapes: se, scatter: sb, fence: ft, settle: stl, heights: hb, maskView: maskView.current, viewer: v, parseAsc, parsePicture, parseObjects, setTerrain, editor: ed, config: doc, configView: cv, ObjectStore, storeFromWrp, ModelLibrary, parseMesh, parseDds, meshGeometry, ddsTexture, THREE } });
	}, []);
	// A new model library: show all objects again with the models.
	useEffect(() => {
		if (!library) return;
		library.upload = (t) => viewer.current?.renderer.initTexture(t);
		// The library of the scan before: release its meshes when the 3D view uses the new library (the new library has its textures).
		const old = oldLibrary.current;
		oldLibrary.current = library;
		editor.current!.setLibrary(library).then(() => old !== library && old?.dispose(), fail);
		// The road textures come from the new library too.
		shapeEd.current?.refreshRoads();
	}, [library]);
	const run = async (label: string, filters: { name: string; extensions: string[] }[], job: (path: string) => Promise<void>) => {
		const path = await open({ multiple: false, directory: false, filters });
		if (typeof path !== "string") return;
		setBusy(label);
		say("");
		try {
			await job(path);
		} catch (e) {
			fail(e);
		} finally {
			setBusy("");
		}
	};
	// The files of the heightmap and the satellite image, for the Rasters page of the Map tab.
	const [heightSrc, setHeightSrc] = useState("");
	const [satSrc, setSatSrc] = useState("");
	// A heightmap from the core (ASC, WRP, TB project, or project file). `src`: its file, or what made it.
	const useTerrain = (t: Terrain, src: string) => {
		viewer.current!.setTerrain(t);
		setTerrain(t);
		setHeightSrc(src);
		coreHeights.current = true;
		opened.current++;
	};
	const { maskSrc, cfgInfo, remap, setRemap, remapRev, cleanOpen, setCleanOpen, newCfgOpen, setNewCfgOpen, layerRemapOpen, setLayerRemapOpen, useMask, triedCfg, triedRoads, reloadCfg, openMaskImage, applyRemap, applyGroup, applyLayerRemap, newCfgSaved, applyClean, exportMask } = useMaskFlow({ busy, setBusy, say, fail, opened, maskView, shapeEd, configDoc, tbProject, cfgPath, mask, setMask, mapRes, mapExists, mapReady, mapRoadsLib, setCfgRev });
	const { projectPath, projectName, savedAt, saveProject, startOver, mapOpen, mayReplace, recent, clearRecent, openProjectFile, live } = useProjectFile({ busy, setBusy, say, fail, note, checkIpc, changes, viewer, editor, maskView, shapeEd, settle, configDoc, configView, outside, coreHeights, classMap, modelKeys, scanning, scanEnd, lastLibrary, triedCfg, triedRoads, terrain, mask, sat, relative, setRelative, ground, setGround, decimals, setDecimals, offMap, setOffMap, projectRoots, setProjectRoots, mapSet, setMapSet, game, setGame, setStepProgress, useTerrain, loadSat: (...a) => loadSat(...a), useMask, goStage: (...a) => goStage(...a) });
	const { addModelFolders, importText, openAsc, createMap, exportAsc, exportTer, offsetDh, setOffsetDh, applyOffset, importDeformer, openMission, importMission, loadStamp, loadReference, openWrp, openTv4p } = useMapImports({ setBusy, say, fail, note, checkIpc, run, viewer, editor, heights, shapeEd, tbProject, classMap, scanEnd, lastLibrary, opened, terrain, relative, setRelative, decimals, newMap, mission, setMission, projectRoots, setProjectRoots, mapSet, setMapSet, mapMods, useTerrain, loadSat: (...a) => loadSat(...a), useMask, mapOpen, mayReplace, setTick });
	// The UI size (Settings tab): the zoom of the window, as Ctrl+wheel in a browser. All parts scale, the views keep their sharpness (see
	// Viewer.resize). WebView2 does not keep the zoom, so it is set at each start.
	const uiScale = setting("uiScale");
	useEffect(() => {
		if (inTauri) getCurrentWebview().setZoom(uiScale / 100).catch(fail);
	}, [uiScale]);
	// The undo memory of the images (Settings tab, Editing), for the core. The open images take it at their next change.
	const undoGb = [setting("satUndoGb"), setting("maskUndoGb"), setting("heightUndoGb")];
	useEffect(() => {
		if (inTauri) setUndoLimits(...(undoGb.map((g) => Math.round(g * 1024)) as [number, number, number])).catch(fail);
	}, undoGb);
	// binarize and the glTF folder (Settings tab, Paths), for the core.
	// After a change, a new model library loads the models again (as after a model scan), so that the models that did not load before
	// come from the export now.
	const [binarizeExe, gltfFolder] = [setting("binarizeExe"), gltfFolderOf(setting("gltfFolder"))];
	const gltfSet = useRef(false);
	useEffect(() => {
		if (!inTauri) return;
		const first = !gltfSet.current;
		gltfSet.current = true;
		setGltf(binarizeExe, gltfFolder).then(() => !first && lastLibrary.current && onLibrary(new ModelLibrary(lastLibrary.current)), fail);
	}, [binarizeExe, gltfFolder]);
	const [texture, setTexture] = useState<{ path: string; size: number; info: string }>();
	// Show the satellite image of the core on the 3D terrain.
	const satTo3d = async (z = sat) => {
		if (!z) return;
		const l = levelFor(z, SAT_MAX);
		const [w, h] = [Math.ceil(z.width / 2 ** l), Math.ceil(z.height / 2 ** l)];
		viewer.current!.setSatellite({ width: w, height: h, rgba: await satRegion(l, 0, 0, w, h) });
	};
	// Full resolution satellite window around the camera, when the drape has less pixels than the image (Arma 3 shows all the pixels).
	// The window moves in steps of a quarter of its size, when the camera is a step or more from its center (see nearMove). A move loads
	// only the new strips (the window texture is a ring buffer, see satwindow.ts). A jump of the camera loads all of the window.
	const nearBusy = useRef(false);
	useEffect(() => {
		const v = viewer.current;
		if (!v) return;
		v.satWindow.set(null);
		const z = sat;
		if (!z || Math.max(z.width, z.height) <= SAT_MAX) return;
		const timer = setInterval(async () => {
			const t = v.terrain;
			if (!t || nearBusy.current) return;
			const c = v.pose();
			const px = (c.x / (t.ncols * t.cell)) * z.width;
			const py = (1 - c.y / (t.nrows * t.cell)) * z.height;
			const [w, h] = [Math.min(SAT_NEAR, z.width), Math.min(SAT_NEAR, z.height)];
			const n = v.satWindow.rect;
			const [x, y] = [nearMove(px, w, z.width, n?.[0]), nearMove(py, h, z.height, n?.[1])];
			if (n && n[0] === x && n[1] === y) return;
			nearBusy.current = true;
			try {
				const parts = n && n[2] === w && n[3] === h ? nearStrips(n, [x, y, w, h]) : null;
				if (parts) v.satWindow.move([x, y, w, h], [z.width, z.height], await Promise.all(parts.map(async (q) => ({ ...q, rgba: await satRegion(0, q.x, q.y, q.w, q.h) }))));
				else v.satWindow.set({ rect: [x, y, w, h], size: [z.width, z.height], rgba: await satRegion(0, x, y, w, h) });
			} catch (e) {
				fail(e);
			} finally {
				nearBusy.current = false;
			}
		}, 500);
		return () => clearInterval(timer);
	}, [sat]);
	// `open`: makes the image in the core from the path (a file, or a layers folder for satFromTiles).
	const loadSat = async (path: string, open: typeof satOpen = satOpen) => {
		const z = await open(path);
		opened.current++;
		setSat(z);
		setSatSrc(path);
		// The core forgets the texture of the old image.
		setTexture(undefined);
		maskView.current!.setSatellite(z);
		await satTo3d(z);
	};
	// Rasters page: scale the satellite image or the mask to a new edge length in pixels.
	const resizeRaster = async (which: "sat" | "mask", px: number) => {
		const mv = maskView.current!;
		const old = which === "sat" ? mv.sat : mv.info;
		if (!old || !terrain) return;
		const name = which === "sat" ? "satellite image" : "mask";
		const smaller = px < old.width || px < old.height;
		const text = `Scale the ${name} from ${old.width} x ${old.height} px to ${px} x ${px} px (${+((terrain.ncols * terrain.cell) / px).toFixed(4)} m/px)?\n\n${smaller ? "The image loses detail, and a larger size later does not give it back. " : "A larger image has no more detail, and it needs more memory. "}The undo steps of the ${name} go away${which === "sat" ? ", and the shade layer of the imprint (if it is not applied)" : ""}. The file that you opened does not change.`;
		if (!(await ask(text, { title: "Terrain Tool", kind: "warning" }))) return;
		setBusy(`Scaling the ${name}`);
		try {
			await mv.idle();
			if (which === "sat") {
				await satResize(px);
				const z = { width: px, height: px };
				setSat(z);
				mv.setSatellite(z);
				await satTo3d(z);
			} else {
				await maskResize(px);
				const info = { ...mv.info!, width: px, height: px };
				mv.setMaskSize(info);
				setMask(info);
			}
			opened.current++;
			say(`The ${name} now has ${px} x ${px} px.`);
		} catch (e) {
			fail(e);
		} finally {
			setBusy("");
		}
	};
	// Rasters page: scale the heightmap to a new grid. The shape of the terrain stays, so the objects stay on the ground.
	const resizeHeights = async (n: number) => {
		const [v, t] = [viewer.current!, terrain];
		if (!t) return;
		const cell = +((t.ncols * t.cell) / n).toFixed(4);
		const text = `Scale the heightmap from ${t.ncols} x ${t.nrows} points (cell ${t.cell} m) to ${n} x ${n} points (cell ${cell} m)?\n\n${n < t.ncols ? "The terrain loses detail, and a larger grid later does not give it back. Objects can float or sink. " : "The terrain keeps its shape, so the objects stay on the ground. It has no more detail until you change it. "}The undo steps up to the last terrain change go away. The file that you opened does not change.`;
		if (!(await ask(text, { title: "Terrain Tool", kind: "warning" }))) return;
		setBusy("Scaling the heightmap");
		try {
			const cam = v.cameraState();
			useTerrain(await heightResize(n), heightSrc);
			v.setCameraState(cam);
			editor.current!.dropHeightSteps();
			say(`The heightmap now has ${n} x ${n} points, cell ${cell} m.`);
		} catch (e) {
			fail(e);
		} finally {
			setBusy("");
		}
	};
	const openSat = () => run("Loading satellite image", [{ name: "Image", extensions: ["png", "bmp"] }], loadSat);
	const exportSat = async () => {
		const path = await save({ defaultPath: "satellite.png", filters: [{ name: "PNG", extensions: ["png"] }] });
		if (!path) return;
		setBusy("Writing satellite image");
		try {
			await satExport(path);
		} catch (e) {
			fail(e);
		} finally {
			setBusy("");
		}
	};
	// Color change of the whole satellite image: hue in degrees, the others in percent (-100 to 100).
	const [adj, setAdj] = useState(NO_ADJUST);
	// Paint tab: the height and the side of "Paint by height".
	const [byHeight, setByHeight] = useState({ h: 0, above: false });
	// Paint tab: each mask change also paints the satellite image with the ground texture of the layer, scaled to `size` meters.
	const [satFollow, setSatFollow] = useState({ on: false, size: 256 });
	useEffect(() => {
		const mv = maskView.current;
		if (!mv) return;
		const z = mv.sat;
		const repeat = z && terrain ? (satFollow.size * z.width) / (terrain.ncols * terrain.cell) : 0;
		mv.follow = satFollow.on && repeat ? () => satFromMask(paletteCo.current ?? [], repeat) : undefined;
		mv.fromMask = repeat ? (rings) => satPaintMask(paletteCo.current ?? [], repeat, rings) : undefined;
	}, [satFollow, sat, terrain]);
	// Objects tab: the map check shows in the property panel.
	// The page of the property panel of the Objects tab: the map check, the object export, or the selected objects.
	const [objPage, setObjPage] = useState<ObjectPage>(null);
	const applyAdjust = async () => {
		setBusy("Changing the satellite image");
		try {
			await maskView.current!.adjustSat({ hue: adj.hue, saturation: adj.saturation / 100, lightness: adj.lightness / 100, brightness: adj.brightness / 100, contrast: adj.contrast / 100 });
		} finally {
			setBusy("");
		}
	};
	const loadTexture = async (path: string, size: number) => {
		try {
			const [w, h] = await satTexture(path, size);
			setTexture({ path, size, info: `${path.split(/[\\/]/).pop()} (${w} x ${h})` });
		} catch (e) {
			fail(e);
		}
	};
	const openTexture = async () => {
		const p = await open({ title: "Select the texture", multiple: false, directory: false, filters: [{ name: "Texture", extensions: ["png", "bmp", "paa"] }] });
		if (typeof p === "string") await loadTexture(p, texture?.size ?? 64);
	};
	// The mask pixels for the 3D terrain (the mask colors, the ground detail, and the clutter). The paint changes come with onPainted.
	useEffect(() => {
		const v = viewer.current;
		if (!v) return;
		v.setMaskIds(null);
		if (!mask) return;
		let live = true;
		const l = levelFor(mask, MASK_3D_MAX);
		const [w, h] = [Math.ceil(mask.width / 2 ** l), Math.ceil(mask.height / 2 ** l)];
		maskRegion(l, 0, 0, w, h).then((ids) => live && v.setMaskIds({ w, h, ids }), (e) => live && fail(e));
		return () => void (live = false);
	}, [mask]);
	useEffect(() => viewer.current?.setMaskAlpha(!mask || ground === "sat" ? 0 : ground === "mask" ? 1 : maskView.current!.overlay), [ground, mask]);
	// Ground detail textures: the layer RVMAT files of layers.cfg give the _co textures (found in the model folders) and the repeat.
	// The texture covers (texture layer size / repeat) meters, with the diffuse and repeat of the first layer (as the game export).
	const layerSize = (game ?? defaultSettings(tbProject.current)).layerSize || 64;
	useEffect(() => {
		const v = viewer.current;
		if (!v) return;
		paletteLayer.current = null;
		paletteCo.current = null;
		v.setPalette(mask?.colors ?? [], null);
		v.setDetail(null);
		v.setClutter(null);
		v.setWaterColor(null);
		const cfg = cfgPath.current;
		if (!cfg) setLayerFiles([]);
		if (!mask || !library || !cfg) return;
		// Only the last run sets the detail. Each key in the texture layer field (Export page) starts a run: "40" first gives 4, and a
		// run for 4 m that ended after the run for 40 m made the detail repeat 10 times too much.
		let live = true;
		(async () => {
			const doc = configDoc.current;
			const d = await layerDetail(cfg, doc?.path ? doc.text : undefined);
			setLayerFiles(d.names.map((name, i) => ({ name, files: [d.co[i], d.materials[i]].filter(Boolean) })));
			// The texture arrays of the view need the DXT mipmaps, so the layer textures do not come from the model library (it keeps no pixels).
			const layers = await Promise.all(d.co.map((co) => (co ? loadDds(co).catch(() => null) : null)));
			const mid = await library.texture(d.mid);
			if (!live) return;
			if (typeof mid === "string") d.missing.push(`mid detail: ${d.mid} (${mid})`);
			const used = v.setDetail({ layers, scale: d.repeat / layerSize, blend: d.blend, diffuse: d.diffuse, mid: typeof mid === "string" ? null : mid });
			paletteLayer.current = Uint8Array.from(d.palette, (l) => (used[l] ? l : 255));
			paletteCo.current = d.palette.map((l) => d.co[l] ?? "");
			layers.forEach((x, i) => x && !used[i] && d.missing.push(`${d.names[i]}: ${d.co[i]} (no square mipmap of the size of the other layers)`));
			v.setPalette(mask.colors, paletteLayer.current);
			v.setClutter(d.clutter, library, clutterMissing);
			v.setWaterColor(d.water);
			if (d.missing.length) say(`Ground detail without: ${d.missing.join(", ")}`, "warning");
		})().catch((e) => live && fail(e));
		return () => void (live = false);
	}, [mask, library, layerSize, cfgRev]);
	// The clutter of the config text of the Config tab, also before the save: read again 0.5 s after the last change of the text.
	const configText = configDoc.current?.text;
	const firstText = useRef(true);
	useEffect(() => {
		const v = viewer.current;
		const cfg = cfgPath.current;
		const doc = configDoc.current;
		// The first text comes with the ground detail above.
		if (firstText.current) return void (firstText.current = false);
		if (!v || !mask || !library || !cfg || !doc?.path) return;
		let live = true;
		const timer = window.setTimeout(() => {
			layerDetail(cfg, doc.text).then((d) => {
				if (!live) return;
				v.setClutter(d.clutter, library, clutterMissing);
				v.setWaterColor(d.water);
			}, (e) => live && fail(e));
		}, 500);
		return () => {
			live = false;
			window.clearTimeout(timer);
		};
	}, [configText]);
	// The map config.cpp opens when its path changes (the Config tab edits it).
	useEffect(() => {
		const doc = configDoc.current;
		if (!doc) return;
		if (!mapConfig) return doc.close();
		if (!doc.path || !samePath(doc.path, mapConfig)) doc.load(mapConfig).catch((e) => say(`config.cpp: ${e}`, "error"));
	}, [mapConfig]);
	// Paint the runway and the taxiways of an airport on the mask (a layer) and on the satellite image (from the mask textures, or one
	// color), as one undo step.
	const paintAirport = async (a: Airport, o: AirportPaint) => {
		const [mv, ed, cv, t] = [maskView.current!, editor.current!, configView.current!, terrain];
		if (!t) throw "No terrain";
		const d = cv.dimsOf(a);
		const rings = airportRings(a, d, o);
		if (!rings.length) throw "Nothing to paint: the airport has no runway direction or no taxi points.";
		const [sx, sy] = [t.ncols * t.cell, t.nrows * t.cell];
		const px = (w: number, h: number) => (p: number[]) => [(p[0] / sx) * w, ((sy - p[1]) / sy) * h];
		const depth = ed.depth;
		setBusy("Painting the airport");
		try {
			if (o.layer >= 0) {
				const m = mv.info;
				if (!m) throw "Open the mask first (Map tab).";
				const done = await maskPolygons(rings.map((q) => q.map(px(m.width, m.height))), o.layer);
				if (done) mv.maskChanged(done);
			}
			const z = mv.sat;
			if (o.sat !== "none" && !z) throw "Open the satellite image first (Map tab).";
			if (o.sat === "mask" && !(o.layer >= 0 && mv.follow)) await mv.satFromMask(rings.map((q) => q.map(px(z!.width, z!.height))));
			if (o.sat === "color") {
				const rgb = [1, 3, 5].map((i) => parseInt(o.color.slice(i, i + 2), 16));
				const k = z!.width / sx;
				const p = px(z!.width, z!.height);
				const rl = runwayLine(a, d);
				// The brush is round: the runway line is shorter by half the width at each end, so that the ends stay in the runway.
				if (o.runway && rl) {
					const L = d.length;
					const c = Math.min(d.width / 2, L / 2) / L;
					const [s0, e0] = rl;
					const line = [[s0[0] + (e0[0] - s0[0]) * c, s0[1] + (e0[1] - s0[1]) * c], [e0[0] - (e0[0] - s0[0]) * c, e0[1] - (e0[1] - s0[1]) * c]];
					await mv.satBand(line.map(p), (d.width / 2) * k, 1, rgb, false);
				}
				if (o.taxi) for (const path of [a.taxiIn, a.taxiOff]) if (path.length > 1) await mv.satBand(path.map(p), (d.taxi / 2) * k, 1, rgb, false);
			}
			await mv.idle();
		} finally {
			ed.merge(depth);
			setBusy("");
		}
	};
	const reloadConfig = async () => {
		const doc = configDoc.current!;
		if (!mapConfig) return;
		if (doc.dirty && !(await ask("config.cpp has changes that are not saved. Read the file again and lose them?", { title: "Terrain Tool", kind: "warning" }))) return;
		try {
			await doc.load(mapConfig);
			say(doc.cfg?.doc.errors.length ? `config.cpp: ${doc.cfg.doc.errors.join(" ")}` : `Read ${doc.path}.`, doc.cfg?.doc.errors.length ? "error" : "result");
		} catch (e) {
			say(`config.cpp: ${e}`, "error");
		}
	};
	// Off-map ground: OutsideTerrain of config.cpp (satout and Layer0, see outsidetool.ts), else the ground texture of the selected
	// mask layer, on a ring around the map (see offmap.ts).
	const outsideCfg = configDoc.current?.cfg ? outsideOf(configDoc.current.cfg) : undefined;
	const outsideKey = JSON.stringify(outsideCfg ?? null);
	useEffect(() => {
		const ot = outside.current;
		if (!ot) return;
		let live = true;
		ot.load(outsideCfg, library).catch((e) => live && fail(e));
		return () => void (live = false);
	}, [outsideKey, library]);
	// A new satout source or Layer0 texture makes the ring again.
	const outsideRev = outside.current?.rev ?? 0;
	useEffect(() => {
		const v = viewer.current;
		const cfg = cfgPath.current;
		v?.offMap.set(null);
		const look = outside.current?.look();
		if (v && look) return v.offMap.set(look);
		const i = mask?.names.indexOf(offMap) ?? -1;
		if (!v || !library || !cfg || i < 0) return;
		let live = true;
		(async () => {
			const d = await layerDetail(cfg);
			const co = d.co[d.palette[i]];
			const t = co ? await library.texture(co) : "the layer has no texture";
			if (!live) return;
			if (typeof t === "string") throw `Off-map ground ${offMap}: ${t}`;
			v.offMap.set({ texture: t, scale: d.repeat / layerSize, diffuse: d.diffuse });
		})().catch(fail);
		return () => void (live = false);
	}, [offMap, mask, library, layerSize, cfgRev, outsideRev]);
	// A clutter model that does not load shows no clutter on its layers: tell the user (a missing model folder, for example).
	const clutterMissing = (models: string[]) => say(`Clutter models that did not load (no clutter for them): ${models.join(", ")}. Add their folders to the asset folders.`, "warning");
	// Clutter cut and surfaces: the road bands and the roadway LODs of the objects in the visible layers (see cutter.ts). Made again 1 s
	// after the last change of the objects or the shapes. The editor reads the roadway of each model one time.
	const radius = useRef(new Map<string, number>());
	useEffect(() => {
		const [v, e, s] = [viewer.current, editor.current, shapeEd.current];
		if (!v || !e || !s || !library) return;
		const timer = window.setTimeout(async () => {
			const st = e.store;
			await e.loadInfos(st.models);
			const g = new CutGrid();
			for (const line of s.roadLines()) {
				const road = s.roads.get(roadId(line)!);
				const c = road ? curve(line, 2) : [];
				for (let i = 0; i + 1 < c.length; i++) g.segment(c[i], c[i + 1], road!.width / 2);
			}
			const byModel = st.models.map((n) => {
				const i = e.infos.get(n);
				if (!i?.roadway.length) return null;
				if (!radius.current.has(n)) radius.current.set(n, Math.max(...i.roadway.flat().map((c) => Math.hypot(c[0], c[1]))));
				return { tris: i.roadway, h: i.roadwayH, r: radius.current.get(n)! };
			});
			for (const id of st.ids()) {
				const r = byModel[st.model[id]];
				if (r && st.inShownLayer(id)) g.object(st.t, id * 12, r.tris, r.r, r.h, id);
			}
			v.setClutterCut(g);
		}, 1000);
		return () => window.clearTimeout(timer);
	}, [editor.current?.version, library, shapeEd.current?.roads, shapeEd.current?.hidden.size]);
	// Stop the tools of the Populate tab, and the building preview of the Shapes tab (`foot` false: it stays).
	const stopTools = (foot = true) => {
		for (const x of [scatter.current, fence.current, settle.current, cliff.current, ridge.current, decals.current, erasePoly.current, eraseLasso.current, pathTool.current]) if (x?.enabled && (foot || x !== settle.current || !settle.current.foot)) x.setEnabled(false);
	};
	// Go to a tab. Terrain tab: the terrain brushes when one is selected. Only the Objects and Populate tabs give the left mouse button to the
	// object editor. The tools of a tab stop when the user goes to another tab.
	const goStage = (s: Stage, brush = heights.current?.tool ?? null) => {
		setStage(s);
		setSettingsOn(false);
		if (s === "objects") stopTools();
		// The settlement tool of the Populate tab, or its building preview in the Shapes tab.
		if (s === "populate" && settle.current?.foot) settle.current.setEnabled(false);
		if (s === "shapes") stopTools(false);
		if (s === "config") stopTools();
		showView(s === "terrain" && brush ? "terrain" : s === "shapes" ? "shapes" : "3d", s === "objects" || s === "populate", brush);
		configView.current?.setEnabled(s === "config");
	};
	// Select a terrain brush, or none (a second click on the brush).
	const pickBrush = (t: TerrainTool | null) => {
		if (t) setLastTool(t);
		goStage("terrain", t);
	};
	const showView = (v: "3d" | "terrain" | "shapes", objects = true, brush: TerrainTool | null = lastTool) => {
		heights.current!.setTool(v === "terrain" ? brush : null);
		if (v !== "3d" || !objects) scatter.current!.setEnabled(false);
		if ((v !== "3d" || !objects) && fence.current!.enabled) fence.current!.setEnabled(false);
		if ((v !== "3d" || !objects) && cliff.current!.enabled) cliff.current!.setEnabled(false);
		if ((v !== "3d" || !objects) && ridge.current!.enabled) ridge.current!.setEnabled(false);
		for (const x of [erasePoly.current!, eraseLasso.current!]) if ((v !== "3d" || !objects) && x.enabled) x.setEnabled(false);
		// The footprint mode of the settlement tool also works in the shapes view.
		if (settle.current!.enabled && (settle.current!.foot ? v !== "shapes" && (v !== "3d" || !objects) : v !== "3d" || !objects)) settle.current!.setEnabled(false);
		shapeEd.current!.setEnabled(v === "shapes");
		// Only the object view (without the scatter brush) gives the left mouse button to the object editor.
		editor.current!.enabled = v === "3d" && objects && !scatter.current!.enabled && !fence.current!.enabled && !settle.current!.enabled && !cliff.current!.enabled && !ridge.current!.enabled && !erasePoly.current!.enabled && !eraseLasso.current!.enabled;
	};
	const ed = editor.current;
	const st = ed?.store;
	const mv = maskView.current;
	const redraw = () => setTick((n) => n + 1);
	const setMv = (change: MvChange) => {
		Object.assign(mv!, change);
		// The view takes the new mask opacity at once.
		if (change.overlay !== undefined && ground === "both") viewer.current!.setMaskAlpha(change.overlay);
		redraw();
	};
	// The tab keys (Ctrl+1 to Ctrl+8) select the tabs. The first tab works without a map. The settings key opens or closes the Settings
	// tab, the sheet key the list of all keys.
	useEffect(() => {
		const key = (e: KeyboardEvent) => {
			if (is(e, "app.settings") || is(e, "app.keySheet")) {
				e.preventDefault();
				if (is(e, "app.settings")) setSettingsOn(!settingsOn);
				else setSheet(!sheet);
				return;
			}
			const n = STAGES.findIndex((_, i) => is(e, `app.tab${i + 1}`));
			if (n < 0) return;
			const s = STAGES[n].id;
			if (s !== "map" && !terrain) return;
			e.preventDefault();
			if (s === "export" && !game) setGame(defaultSettings(tbProject.current));
			goStage(s);
		};
		window.addEventListener("keydown", key);
		return () => window.removeEventListener("keydown", key);
	});
	useEffect(() => goStage("map", null), []);
	// The fence tool places the model picked in the model list (or the model shown in the preview).
	useEffect(() => {
		fence.current?.setModel(picked[0] ?? shown ?? "");
	}, [picked, shown]);
	const hb = heights.current;
	const sb = scatter.current;
	const ft = fence.current;
	const stl = settle.current;
	const cl = cliff.current;
	const rg = ridge.current;
	const rd = decals.current;
	const erase = [erasePoly.current, eraseLasso.current];
	// The tools of the Populate tab: one at a time.
	const toolOn = (t: { enabled: boolean; setEnabled: (on: boolean) => void } | null) => {
		const on = !t?.enabled;
		for (const x of [sb, ft, stl, cl, rg, rd, ...erase]) if (x?.enabled) x.setEnabled(false);
		if (on) t?.setEnabled(true);
		editor.current!.enabled = !on;
		setTick((n) => n + 1);
	};
	// Populate tab: stop the active tool. The property panel then shows the object fill.
	const toolsOff = () => {
		stopTools();
		editor.current!.enabled = true;
		setTick((n) => n + 1);
	};
	// The building preview for the footprints of a shape group (Shapes tab).
	const startFoot = (group: string) => {
		for (const x of [sb, ft]) if (x?.enabled) x.setEnabled(false);
		stl?.startFootprints(group);
		setTick((n) => n + 1);
	};
	// Tile check of the Export page: the outlines of the tiles in the Paint tab. "Show" goes there and shows one tile from above.
	const tileView: TileView = {
		setGrid: (g) => {
			tileGrid.current!.set(g, maskView.current!.info);
		},
		show: (t, all) => {
			const { width, height } = maskView.current!.info!;
			const [w, h] = [terrain!.ncols * terrain!.cell, terrain!.nrows * terrain!.cell];
			tileGrid.current!.set({ tiles: all, focus: [t.tx, t.ty] }, maskView.current!.info);
			if (ground === "sat") setGround("both");
			goStage("imagery");
			viewer.current!.showArea([(t.rect[0] / width) * w, (1 - t.rect[3] / height) * h, (t.rect[2] / width) * w, (1 - t.rect[1] / height) * h]);
		},
		changed: (r) => maskView.current!.maskChanged(r),
	};
	const paintByHeight = async () => {
		setBusy("Painting the mask");
		try {
			const r = await maskByHeight(byHeight.h, byHeight.above, mv!.color);
			if (r) mv!.maskChanged(r);
		} catch (e) {
			fail(e);
		} finally {
			setBusy("");
		}
	};
	// Paint the whole satellite image from the mask (Paint tab).
	const satFromMaskAll = async () => {
		if (!(await ask(`Paint the whole satellite image with the ground textures of the mask layers? ${keyText("edit.undo")} gives back the image.`, { title: "Terrain Tool", kind: "warning" }))) return;
		setBusy("Painting the satellite image");
		try {
			await mv!.satFromMask(null);
			await mv!.idle();
		} catch (e) {
			fail(e);
		} finally {
			setBusy("");
		}
	};
	// The P3D name of the selected objects (one name when they all have the same model).
	const selectedModel = () => {
		const names = new Set<string>();
		for (const id of ed!.selection) {
			names.add(st!.models[st!.model[id]]);
			if (names.size > 1) return "several models";
		}
		return [...names][0] ?? "";
	};
	const stageHelp: Record<Stage, string> = {
		map: `Set the map files, then make a new map or open a DEM. Then open the satellite image and the mask. Right mouse: look. ${moveText()}: move. ${keyText("app.tab1")} to ${keyText("app.tab8")}: tabs. ${keyText("cam.home")}: show the whole map. ${keyText("cam.map")}: map from above (middle click: move the camera there; ${keyText("cam.map")} again: back).`,
		terrain: hb?.tool ? `Left mouse: paint the terrain. Ctrl+click: pick a height (flatten) or a plane point. Click the brush again to stop. Right mouse: look. ${moveText()}: move.` : `Select a brush in the ribbon. Right mouse: look. ${moveText()}: move.`,
		objects: `Left mouse: select (drag: box, Shift: add, Ctrl: toggle). Drag a selected object: move the selection on the terrain. ${keyText("obj.move")} ${keyText("obj.rotate")} ${keyText("obj.scale")}: move, rotate, scale. ${keyText("obj.axes")}: world or local. ${keyText("view.focus")}: go to the selection (${keyText("view.focusNext")}, ${keyText("view.focusPrev")}: next or previous object). Click a model in the model list to place it. Right mouse: look. ${moveText()}: move.`,
		populate: `Select a tool in the ribbon. Without a tool, the property panel shows the object fill, and a click in the model list picks models for the recipe. Right mouse: look. ${moveText()}: move.`,
		shapes: pathTool.current?.enabled ? `Least-cost path: click points on the terrain (in order). ${keyText("tool.backPoint")} removes the last point. ${keyText("tool.finish")}: make the line. ${keyText("tool.cancel")}: stop. Settings in the property panel.` : shapeEd.current?.drawing !== null && shapeEd.current?.drawing !== undefined ? `Drawing: click to add points. To end: click the last point again, ${keyText("tool.finish")}, double-click, or the New button (a polygon also closes with a click on its first point). ${keyText("tool.backPoint")} removes the last point.` : `Click a shape to select it. Drag a point to move it. Ctrl+click on the selected shape adds a point there (away from it: at its nearer end). ${keyText("tool.delete")} removes the selected point. Shift+click selects more shapes, drag a box to select shapes, Ctrl+drag a box to select points (drag one to move them all, ${keyText("tool.delete")} removes them). Click a line end, then Shift+click the end of another line: Join ends. ${keyText("view.focus")}: go to the selected shape. ${keyText("cam.map")}: map from above.`,
		imagery: `Left mouse: brush or fill on the terrain (to see mask changes, set Ground in the viewport panel to Mask or Both). Polygon: click points, double-click or ${keyText("tool.finish")} (${keyText("tool.backPoint")} removes the last point). Lasso: drag. ${keyText("paint.smaller")} ${keyText("paint.larger")}: radius. ${keyText("cam.map")}: map from above. ${keyText("tool.cancel")} cancels the area. Ctrl+click picks a color, Alt+click sets the clone source. Right mouse: look. ${moveText()}: move.`,
		export: `Check the settings, then click Export. Around the settings: right mouse: look, ${moveText()}: move.`,
		config: configView.current?.tool === "runway" ? `Runway: click the touchdown point, then a point down the runway (the landing direction). ${keyText("tool.cancel")}: stop.` : configView.current?.tool === "taxiIn" || configView.current?.tool === "taxiOff" ? `Click to add a point at the end of the path. Shift+drag moves a point. ${keyText("tool.delete")} removes the selected point. ${keyText("tool.cancel")}: stop.` : configView.current?.tool === "name" ? `Click on the terrain to add a name. Shift+drag moves a name. ${keyText("tool.cancel")}: stop.` : `Click a point to select it, drag it to move it. The end point of a runway turns it and sets its length. ${keyText("tool.delete")} removes the selected name or taxi point. ${keyText("view.focus")}: go to the selection. Right mouse: look. ${moveText()}: move.`,
	};
	const settingsHelp = `Settings of this PC. Keys: click a key button, then push the new key. ${keyText("app.settings")} or a tab: close the settings. ${keyText("app.keySheet")}: the list of all keys.`;
	const se = shapeEd.current;
	// The least-cost path uses the cost of each mask layer by its palette index.
	if (pathTool.current) pathTool.current.maskNames = mask?.names ?? [];
	// Populate tab: the object fill shows when no tool with its own settings is active (the scatter brush uses the fill recipe).
	const fillShown = !ft?.enabled && !stl?.enabled && !cl?.enabled && !rg?.enabled && !rd?.enabled;
	const objTab = stage === "objects" || stage === "populate";
	// The property panel shows only when the tab or the tool has settings.
	const hasProps = stage !== "export" && !settingsOn;
	// The browser (left panel) holds the lists to pick from: models, layers, shapes, mask layers, config pages.
	const hasBrowser = (objTab || stage === "map" || stage === "shapes" || stage === "imagery" || stage === "config") && !settingsOn;
	const showModels = (objTab && objBrowse === "models") || (stage === "shapes" && shapeBrowse === "models");
	return (
		<div className="app">
			<div className="top">
				<span className="title" title={projectPath.current ?? "Not saved"}>{projectName ?? "Untitled"}{changes() !== savedAt.current ? " *" : ""}</span>
				<Tool icon="folder-open-line" disabled={busyOrNo} onClick={() => openProjectFile()} title="Open a Terrain Tool project (.ttproj)" />
				<details className="recent">
					<summary title={`Open one of the last ${setting("recentCount")} projects`}><Icon name="history-line" /></summary>
					<div className="menu">
						{recent.length ? recent.slice(0, setting("recentCount")).map((p) => (
							<button key={p} disabled={busyOrNo} title={p} onClick={(e) => ((e.currentTarget.closest("details") as HTMLDetailsElement).open = false, openProjectFile(p))}>{p.split(/[\\/]/).pop()}</button>
						)) : <div className="muted">No recent projects</div>}
					</div>
				</details>
				<Tool icon="save-3-line" disabled={busyOrNo} onClick={() => saveProject(false)} title={`Save the project${tip("app.save")}`} />
				<Tool icon="file-copy-2-line" disabled={busyOrNo} onClick={() => saveProject(true)} title={`Save the project as a new file${tip("app.saveAs")}`} />
				<Sep />
				<Tool icon="arrow-go-back-line" disabled={!ed?.canUndo} onClick={() => ed!.undo()} title={`Undo${tip("edit.undo")}. One undo list for all changes: terrain, paint, shapes, and objects.`} />
				<Tool icon="arrow-go-forward-line" disabled={!ed?.canRedo} onClick={() => ed!.redo()} title={`Redo${tip("edit.redo")}`} />
				<nav className="tabs">
					{STAGES.map((s, i) => (
						<button key={s.id} className={`tab${stage === s.id && !settingsOn ? " on" : ""}`} disabled={s.id !== "map" && !terrain} onClick={() => (s.id === "export" && !game && setGame(defaultSettings(tbProject.current)), goStage(s.id))} title={`${s.help}${tip(`app.tab${i + 1}`)}`}>
							<Icon name={s.icon} /> {s.name}
						</button>
					))}
				</nav>
				<span className="spacer" />
				<span className="busy">{busy && `${busy}...`}</span>
				{progress < 1 && (
					<span className="progress">
						<progress value={progress} max={1} />
						<Btn icon="stop-circle-line" onClick={() => cancelJob()} title="Stop the job. A cancelled fill, imprint, or model scan changes nothing. A cancelled export writes no WRP (some tiles can be written).">Cancel</Btn>
					</span>
				)}
				<Sep />
				<Tool icon={theme === "dark" ? "sun-line" : "moon-line"} onClick={() => setTheme(theme === "dark" ? "light" : "dark")} title={theme === "dark" ? "Light theme" : "Dark theme"} />
				<Tool icon="layout-left-line" on={left} disabled={!hasBrowser} onClick={() => (setLeft(!left), setPref("leftPanel", left ? "0" : "1"))} title={left ? "Hide the browser (left panel)" : "Show the browser (left panel)"} />
				<Tool icon="layout-right-line" on={right} disabled={!hasProps} onClick={() => (setRight(!right), setPref("rightPanel", right ? "0" : "1"))} title={right ? "Hide the property panel" : "Show the property panel"} />
				<button className={`tab settings-tab${foldersOpen ? " on" : ""}`} onClick={() => setFoldersOpen(true)} title="Asset folders: the folders that the tool scans for models, textures, materials, and configs. Set them also before you open a map.">
					<Icon name="folder-3-line" /> Assets
				</button>
				{/* The Settings tab is not a step of the work, so it is not with the numbered tabs: it is at the right end of the top bar. */}
				<button className={`tab settings-tab${settingsOn ? " on" : ""}`} onClick={() => setSettingsOn(!settingsOn)} title={`Settings of this PC: keys, autosave, camera, performance, editing${tip("app.settings")}`}>
					<Icon name="settings-3-line" /> Settings
				</button>
			</div>
			{remap && cfgInfo && <RemapDialog key={remapRev.current} check={remap} cfg={cfgInfo} busy={!!busy} onApply={applyRemap} onGroup={applyGroup} onCancel={() => (setRemap(undefined), say("The mask is not made again. To compare the colors again, open the mask image again (Map tab, Open, Mask).", "warning"))} onClean={() => (setRemap(undefined), setCleanOpen(true))} />}
			{configSave && configDoc.current && <ConfigSaveDialog doc={configDoc.current} onCancel={() => setConfigSave(false)} onDone={(m) => (setConfigSave(false), say(m), setCfgRev((r) => r + 1))} />}
			{mission && <MissionDialog m={mission.m} name={missionName(mission.path)} onImport={importMission} onCancel={() => setMission(undefined)} />}
			{layerRemapOpen && mask && <LayerRemapDialog mask={mask} busy={!!busy} onApply={applyLayerRemap} onCancel={() => setLayerRemapOpen(false)} />}
			{newCfgOpen && <NewCfgDialog busy={!!busy} defaultPath={mapRes.files.layersCfg} onSaved={newCfgSaved} onCancel={() => setNewCfgOpen(false)} />}
			{cleanOpen && <CleanDialog busy={!!busy} hasCfg={!!cfgInfo} onApply={applyClean} onCancel={() => setCleanOpen(false)} />}
			{/* The Export tab has no ribbon: its settings are on the page. The empty element keeps the grid row of the ribbon. */}
			{stage === "export" || settingsOn ? <div /> : <Ribbon>
				{stage === "map" && (
					<MapRibbon
						busy={busy}
						startOver={startOver}
						openAsc={openAsc}
						openTv4p={openTv4p}
						openWrp={openWrp}
						openSat={openSat}
						openMaskImage={openMaskImage}
					/>
				)}
				{stage === "terrain" && <TerrainRibbon busy={busy} terrain={terrain} hb={hb} hasAsc={coreHeights.current} pickBrush={pickBrush} importDeformer={importDeformer} exportAsc={exportAsc} exportTer={exportTer} />}
				{stage === "imagery" && mv && <PaintRibbon mv={mv} mask={mask} hasMaskSrc={!!maskSrc} sat={sat} busy={busy} setMv={setMv} reloadCfg={reloadCfg} hasCfg={!!cfgInfo} openRemap={() => setLayerRemapOpen(true)} openClean={() => setCleanOpen(true)} openNewCfg={() => setNewCfgOpen(true)} exportMask={exportMask} exportSat={exportSat} />}
				{stage === "shapes" && se && <ShapesRibbon se={se} stl={stl} pt={pathTool.current} onFoot={startFoot} terrain={terrain} hasMask={!!mask} clearDist={clearDist} setClearDist={setClearDist} setError={say} setBusy={setBusy} redraw={redraw} focus={() => canvas.current!.focus()} />}
				{stage === "objects" && ed && <ObjectsRibbon ed={ed} ct={composition.current} busy={busy} terrain={terrain} relative={relative} setRelative={setRelative} importText={importText} importMission={openMission} page={objPage} setPage={setObjPage} onMessage={say} />}
				{stage === "populate" && ed && <PopulateRibbon terrain={terrain} sb={sb} ft={ft} stl={stl} cl={cl} rg={rg} rd={rd} erase={erase} toolOn={toolOn} toolsOff={toolsOff} focus={() => canvas.current!.focus()} />}
				{stage === "config" && configDoc.current && configView.current && <ConfigRibbon doc={configDoc.current} cv={configView.current} busy={busy} mapConfig={mapConfig} reload={reloadConfig} openSave={() => setConfigSave(true)} redraw={redraw} />}
			</Ribbon>}
			<div className="main" style={{ gridTemplateColumns: `${left && hasBrowser ? "270px" : "0"} 1fr ${right && hasProps ? "320px" : "0"}` }}>
				{/* Browser: the lists to pick from. The panels keep their state while other tabs show. */}
				{/* Each part has its own grid column: a hidden panel (display none) takes no grid cell, so the view would move into its column. */}
				<div className="side browser" style={{ display: left && hasBrowser ? "flex" : "none", gridColumn: 1 }}>
					{objTab && <div className="pages">
						<button className={objBrowse === "models" ? "on" : ""} onClick={() => setObjBrowse("models")}><Icon name="box-3-line" /> Models</button>
						<button className={objBrowse === "layers" ? "on" : ""} onClick={() => setObjBrowse("layers")}><Icon name="stack-line" /> Layers</button>
						<button className={objBrowse === "history" ? "on" : ""} onClick={() => setObjBrowse("history")} title="The undo history of all changes"><Icon name="history-line" /> History</button>
					</div>}
					{stage === "shapes" && <div className="pages">
						<button className={shapeBrowse === "shapes" ? "on" : ""} onClick={() => setShapeBrowse("shapes")}><Icon name="route-line" /> Shapes</button>
						<button className={shapeBrowse === "models" ? "on" : ""} onClick={() => setShapeBrowse("models")}><Icon name="box-3-line" /> Models</button>
					</div>}
					<div className="page" style={{ display: showModels ? "flex" : "none" }}>
						<ModelPanel enabled={inTauri} onKeys={(k, mods) => {
							if (settle.current) settle.current.fenceNames = k.filter((n) => /fence/i.test(n));
							cliff.current?.setModels(k, mods);
							ridge.current?.setModels(k, mods);
							classMap.current = classModels([mods, vanilla as Catalog]);
							modelKeys.current = new Set(k.map((x) => x.toLowerCase()));
							const n = editor.current?.resolveClasses(classMap.current, modelKeys.current);
							if (n) say(`${n.toLocaleString()} mission objects got the model of their class (the model list now has the class).`);
						}} onKinds={(k) => {
							kinds.current = k;
							if (editor.current) editor.current.kinds = k;
						}} onLibrary={onLibrary} onScan={onScan} onShow={setShown} onPick={setPicked} projectRoots={projectRoots} onProjectRoots={(r) => (setProjectRoots(r), opened.current++)} foldersOpen={foldersOpen} onCloseFolders={() => setFoldersOpen(false)} onTml={(m) => addModelFolders(m, false)} mapRoots={mapMods} onPlace={(md) => {
							// Only in the Objects tab. In the other tabs, a click picks models for the tool or the fill.
							if (stage !== "objects") return;
							ed!.startPlace(md);
							canvas.current!.focus();
						}} />
					</div>
					{objTab && objBrowse === "history" && ed && <div className="panel layers page"><HistoryPanel ed={ed} /></div>}
					<div className="panel layers page" style={{ display: objTab && objBrowse === "layers" ? "flex" : "none" }}>{ed && <LayersPanel ed={ed} redraw={redraw} onEditSettlement={(k) => {
						if (stage !== "populate") goStage("populate");
						if (!stl?.enabled) toolOn(stl);
						stl?.edit(k);
					}} />}</div>
					<div className="panel layers page" style={{ display: stage === "shapes" && shapeBrowse === "shapes" ? "flex" : "none" }}>{ed && se && hb && mv && <ShapesPanel part="list" se={se} ed={ed} hb={hb} mv={mv} mask={mask} terrain={terrain} shown={shown} recipe={recipe} onError={say} onBusy={setBusy} />}</div>
					{stage === "map" && <div className="panel layers page"><RasterPanel terrain={terrain} heightSrc={heightSrc} sat={sat} satSrc={satSrc} mask={mask} maskSrc={maskSrc} layersCfg={cfgPath.current ?? undefined} ground={ground} setGround={setGround} busy={busy} resize={resizeRaster} resizeHeights={resizeHeights} /></div>}
					{stage === "imagery" && <div className="panel layers page">{mv && <MaskBrowser mv={mv} mask={mask} setMv={setMv} />}</div>}
					{stage === "config" && configDoc.current && configView.current && <ConfigBrowser doc={configDoc.current} cv={configView.current} layers={layerFiles} terrain={terrain} redraw={redraw} />}
				</div>
				<div className="viewbox" style={{ gridColumn: 2 }}>
					<canvas ref={canvas} className="view" />
					{log.length > 0 && <MessageBar message={shownMessage} log={log} open={logOpen} setOpen={setLogOpen} close={() => (say(""), setLogOpen(false))} />}
					{/* The status at the top is easy to miss, so a job also shows in the middle of the view. */}
					{busy && (
						<div className="busy-overlay" role="status" aria-live="polite">
							<div className="busy-card">
								<Icon name="loader-4-line" />
								<span>{busy}...</span>
								{stepProgress < 1 && progress >= 1 && <progress value={stepProgress} max={1} />}
								{progress < 1 && (
									<>
										<progress value={progress} max={1} />
										<Btn icon="stop-circle-line" onClick={() => cancelJob()} title="Stop the job. A cancelled fill, imprint, or model scan changes nothing. A cancelled export writes no WRP (some tiles can be written).">Cancel</Btn>
									</>
								)}
							</div>
						</div>
					)}
					{settingsOn && <SettingsPage theme={theme} setTheme={setTheme} recent={recent.length} clearRecent={clearRecent} mayDiscard={() => live.current.mayDiscard()} onMessage={say} />}
					{stage === "export" && game && ed && shapeEd.current && <GameExport settings={game} paths={{ wrp: mapRes.files.wrp, layersDir: mapRes.files.layersDir, prefix: mapRes.prefix, roadsDir: mapRes.files.roadsDir, satout: mapRes.files.satout }} onChange={setGame} store={ed.store} shapes={shapeEd.current.shapes} terrain={terrain} layersCfg={cfgPath.current} searchRoots={[...savedRoots(), ...projectRoots]} mask={mask} sat={sat} frame={tbProject.current?.mapFrame} tileView={tileView} version={ed.version} busy={busy} onBusy={setBusy} result={gameResult} setResult={setGameResult} trash={projectPath.current && joinPath(dirOf(projectPath.current), "_to_delete")} />}
				</div>
				{/* Properties: the settings of the tab, the selected item, or the active tool. */}
				<div className="side props" style={{ display: right && hasProps ? "flex" : "none", gridColumn: 3 }}>
					{stage === "map" && <div className="panel layers"><MapFilesPanel busy={busy} set={mapSet} res={mapRes} exists={mapExists} onSet={changeMapSet} notes={mapNotes} /><ProjectPanel busy={busy} newMap={newMap} setNewMap={setNewMap} mask={mask} st={st} offMap={offMap} setOffMap={setOffMap} createMap={createMap} /></div>}
					{stage === "terrain" && <div className="panel layers">
						{hb && <BrushPanel hb={hb} redraw={redraw} loadStamp={loadStamp} loadReference={loadReference} />}
						<HeightPanel busy={busy} terrain={terrain} version={ed?.version} offsetDh={offsetDh} setOffsetDh={setOffsetDh} decimals={decimals} setDecimals={setDecimals} applyOffset={applyOffset} />
					</div>}
					{stage === "imagery" && <div className="panel layers">{mv && <PaintPanel mv={mv} setMv={setMv} mask={mask} sat={sat} terrain={terrain} busy={busy} adj={adj} setAdj={setAdj} applyAdjust={applyAdjust} texture={texture} openTexture={openTexture} loadTexture={loadTexture} satFollow={satFollow} setSatFollow={setSatFollow} hasTextures={!!paletteCo.current?.some(Boolean)} byHeight={byHeight} setByHeight={setByHeight} paintByHeight={paintByHeight} satFromMaskAll={satFromMaskAll} textures={paletteCo.current ?? []} onError={say} />}</div>}
					<div className="panel layers" style={{ display: stage === "shapes" ? "flex" : "none" }}>{stage === "shapes" && pathTool.current?.enabled ? <PathPanel pt={pathTool.current} mask={mask} redraw={redraw} onError={say} /> : stage === "shapes" && stl?.enabled && stl.foot ? <SettlementPanel st={stl} mask={mask} picked={picked} shown={shown} redraw={redraw} onError={say} /> : ed && se && hb && mv && <ShapesPanel part="props" se={se} ed={ed} hb={hb} mv={mv} mask={mask} terrain={terrain} shown={shown} recipe={recipe} onError={say} onBusy={setBusy} />}</div>
					{stage === "config" && configDoc.current && configView.current && viewer.current && <div className="panel layers"><ConfigProps doc={configDoc.current} cv={configView.current} viewer={viewer.current} layers={layerFiles} terrain={terrain} shown={shown} mask={mask} hasSat={!!sat} paint={paintAirport} outside={outside.current!} satout={mapRes.files.satout} paaExe={(game ?? defaultSettings(tbProject.current)).imageToPaa} redraw={redraw} /></div>}
					{stage === "objects" && <div className="panel layers">
						{objPage === "export" ? ed && <ObjectExport ed={ed} relative={relative} onError={say} onBusy={setBusy} />
							: objPage === "imprint" ? ed && mv && <ImprintPanel ed={ed} mv={mv} hb={heights.current} mask={mask} terrain={terrain} redraw={redraw} onError={say} onBusy={setBusy} />
							: objPage === "replace" ? replace.current && <ReplacePanel rt={replace.current} picked={picked} shown={shown} redraw={redraw} onError={say} />
							: objPage === "check" ? ed && viewer.current && <MapCheck ed={ed} viewer={viewer.current} shapes={shapeEd.current} terrain={terrain} onError={say} onBusy={setBusy} />
							: objPage === "composition" ? composition.current && <CompositionPanel ct={composition.current} redraw={redraw} onMessage={say} />
							: ed && <>
								{ed.selection.size ? <ObjectProps ed={ed} relative={relative} /> : <div className="muted">Select objects in the view (click, or drag a box) to see and change their position, angles, and scale here. Click a model in the model list to place it.</div>}
								<ObjectTools ed={ed} busy={busy} terrain={terrain} shown={shown} onMessage={say} />
							</>}
					</div>}
					{/* Populate tab: the settings of the active tool, else the object fill. The fill panel stays mounted (the Shapes tab uses its recipe). */}
					<div className="panel layers" style={{ display: stage === "populate" ? "flex" : "none" }}>
						{stl?.enabled && !stl.foot && <SettlementPanel st={stl} mask={mask} picked={picked} shown={shown} redraw={redraw} onError={say} />}
						{cl?.enabled && <CliffPanel ct={cl} mask={mask} hasSat={!!sat} redraw={redraw} onError={say} />}
						{rg?.enabled && <CliffPanel key="ridge" ct={rg} mask={mask} hasSat={!!sat} redraw={redraw} onError={say} />}
						{ft?.enabled && <FencePanel ft={ft} redraw={redraw} />}
						{rd?.enabled && <RoadDecalPanel rd={rd} redraw={redraw} />}
						<div style={{ display: fillShown ? "contents" : "none" }}>
							<b>Object fill and scatter brush</b>
							{sb?.enabled && <label className="field-row" title="Scatter brush radius in meters">Brush radius m {num(sb.radius, (v) => ((sb.radius = Math.max(1, v)), redraw()), 5, 1)}</label>}
							{ed && <FillPanel ed={ed} se={se} viewer={viewer.current!} mask={mask} shown={shown} picked={picked} onError={say} onDone={() => setTick((n) => n + 1)} recipe={recipe} />}
						</div>
					</div>
				</div>
			</div>
			<div className="vpanel" ref={belowView}>
				<button className="vhead" onClick={() => setVpOpen(!vpOpen)} title="Show or hide the viewport settings (ground, show, overlays, camera, sun, light, air, ground detail, effects)">
					<Icon name={vpOpen ? "arrow-down-s-line" : "arrow-up-s-line"} /> Viewport <span className="muted">{hhmm(env.hour)}, {env.day} {MONTHS[env.month - 1]}</span>
				</button>
				{vpOpen && <Ribbon><ViewportGroups env={env} setEnv={setEnv} terrain={terrain} viewer={viewer} redraw={redraw} drawDist={drawDist} setDrawDistance={setDrawDistance} se={shapeEd.current} ground={ground} setGround={setGround} hasMask={!!mask} groundOn={stage !== "export" && !!terrain} showObjects={showObjects} toggleObjects={() => {
					setShowObjects(!showObjects);
					viewer.current!.objectsVisible = !showObjects;
				}} /></Ribbon>}
			</div>
			<div className="status">
				<div className="status-info"><ViewStatus terrain={terrain} ed={ed} model={selectedModel} layer={stage === "imagery" && mask ? (x, y) => mask.names[viewer.current!.maskAt(x, y)] : undefined} /></div>
				<span className="help" title={settingsOn ? settingsHelp : stageHelp[stage]}>{settingsOn ? settingsHelp : stageHelp[stage]}</span>
			</div>
			{sheet && <KeySheet onClose={() => setSheet(false)} />}
		</div>
	);
}
