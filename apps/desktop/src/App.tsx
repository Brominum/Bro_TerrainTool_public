// Main window: the ribbon (tabs in the order of the work: Map, Terrain, Paint, Shapes, Objects, Config, Export; each tab has its file, for example TerrainTab.tsx),
// the viewport panel, the 3D view, the property panel on the right (it shows the settings of the tab or the tool), and the status bar.
// The project file saves all work (projectfile.ts). mapimports.ts has the file imports, and maskflow.ts the mask and layers.cfg.
import { useEffect, useRef, useState } from "react";
import * as THREE from "three";
import { ask, open, save } from "@tauri-apps/plugin-dialog";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { listen } from "@tauri-apps/api/event";
import { setGltf, checkGltf, setWorkRoot, setUndoLimits, cancelJob, demoTerrain, layersGameFolder, ipcFast, pathsExist, layerDetail, dirExists, maskLimits, maskOutline, maskPolygons, satFromMask, satPaintMask, maskRegion, loadDds, parseAsc, parseDds, parseMesh, parseObjects, parsePicture, satExport, satOpen, satResize, heightResize, maskResize, satRegion, satTexture, type MaskInfo, type Mission, type Project, type Terrain } from "./data";
import { HeightBrush, type TerrainTool } from "./heightbrush";
import { Editor } from "./editor";
import { ObjectStore, storeFromWrp } from "./store";
import { ddsTexture, meshGeometry, ModelLibrary } from "./models";
import type { Catalog, Kind } from "./modeltree";
import vanilla from "./vanilla.json";
import { classFinder, classModels, missionName, type ClassFinder } from "./mission";
import { ModelPanel, savedRoots } from "./ModelPanel";
import { FillPanel, type Recipe } from "./FillPanel";
import { SettleTool } from "./settletool";
import { Hints, hintsOf } from "./hints";
import { DeletePanel } from "./DeletePanel";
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
import { coreRules, limitLines, NO_RULES, rulesActive, ruleShapes, shapesKey } from "./paintrules";
import { MapCheck } from "./MapCheck";
import { ScatterBrush } from "./scatter";
import { ShapesPanel, shapeFiles } from "./ShapesPanel";
import { GameExport, defaultSettings, exportTiles, paaConverter, type ExportResult, type GameSettings, type TileView } from "./GameExport";
import { MapFilesPanel, pictureSources } from "./MapFilesPanel";
import { checkMapFiles, folderChains, gltfFolderOf, joinPath, modFolders, resolveMapFiles, samePath, type MapFiles } from "./mapfiles";
import type { FillSettings } from "./data";
import { Viewer } from "./viewer";
import { MaskView, stepRadius } from "./maskview";
import { Paint3D } from "./paint3d";
import { TileGrid } from "./tilegrid";
import { Btn, Icon, inTauri, Ribbon, Sep, Slide, STAGES, Tool, type Stage } from "./ui";
import { DEFAULT_ENV, hhmm, type Environment } from "./env";
import { GroundDialog, BrushPanel, HeightPanel, MapRibbon, ProjectPanel, RasterPanel, TerrainRibbon } from "./TerrainTab";
import { FencePanel, LayersPanel, RoadDecalPanel, ObjectsRibbon, ObjectProps, HistoryPanel, MissionDialog, type ObjectPage, type Switch } from "./ObjectsTab";
import { ImprintPanel } from "./ImprintPanel";
import { ReplacePanel } from "./ReplacePanel";
import { ReplaceTool } from "./replacetool";
import { ExportFiles } from "./ExportFiles";
import { ObjectTools } from "./ObjectTools";
import type { Level, Say } from "./messages";
import { ShapesRibbon } from "./ShapesTab";
import { MaskBrowser, PaintPanel, PaintRibbon, type MvChange } from "./PaintTab";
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
import { NewFolderDialog } from "./NewFolder";
import { paletteMap } from "./ground";
import { dropThumbs, resetStudio } from "./GroundPage";
import { ConfigBrowser, ConfigProps, ConfigRibbon, ConfigSaveDialog, type AirportPaint } from "./ConfigTab";
import { addAirport, editAirport, outsideOf, uniqueClass, worldOf, type Airport, type LayerFiles } from "./mapconfig";
import { OutsideTool } from "./outsidetool";
import { parse as parseCfg } from "./cfgtext";
import { worldLight } from "./lighting";
import { airportRings, runwayLine, type AirportDims } from "./airport";
import { keepFields, remapLayers, remapToolLayers, useToolState } from "./toolstate";
import { blendShown } from "./MaskBlendPanel";
import { colorsShown } from "./SatColorsPanel";
import { actionFor, is, keyText, loadLayout, tip, useKeys } from "./keys";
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
// True in a field that takes text, or in a dialog: the keys belong to it.
const typing = (t: EventTarget | null) => !!(t as HTMLElement | null)?.closest?.("input:not([type=checkbox], [type=radio], [type=range]), textarea, select, .dialog-back");
const levelFor = (z: { width: number; height: number }, max: number) => {
	let l = 0;
	while (Math.max(z.width, z.height) >> l > max) l++;
	return l;
};
// The classes before the first model scan: only the vanilla index.
const NO_SCAN = classFinder(classModels([vanilla as Catalog]), []);

export function App() {
	const canvas = useRef<HTMLCanvasElement>(null);
	const viewer = useRef<Viewer>(null);
	const editor = useRef<Editor>(null);
	// The model kinds of the last model scan (the editor can start after the scan).
	const kinds = useRef(new Map<string, Kind>());
	// The model of a class name (the mod folders of the last model scan, then the vanilla index), for the mission import.
	const findClass = useRef<ClassFinder>(NO_SCAN);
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
	// An error that no action reports (for example a file that a button cannot write) goes to the status bar too. A cancel is not an error.
	useEffect(() => {
		const lost = (e: PromiseRejectionEvent) => String(e.reason) !== "cancelled" && fail(e.reason);
		window.addEventListener("unhandledrejection", lost);
		return () => window.removeEventListener("unhandledrejection", lost);
	}, []);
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
	// Object erase tools of the Delete page (Objects tab): delete the objects inside a polygon or a lasso area.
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
	const [folderOpen, setFolderOpen] = useState(false);
	// The layers of layers.cfg with their texture and RVMAT (for the Ground page of the Config tab), and the texture repeat and the diffuse of
	// the layer RVMAT files of the map.
	const [layerFiles, setLayerFiles] = useState<LayerFiles[]>([]);
	// The clutter models of the asset folders (game paths): the c_ models in a clutter folder.
	const [clutterModels, setClutterModels] = useState<string[]>([]);
	const [groundMat, setGroundMat] = useState({ repeat: 10, diffuse: 1 });
	// The recipe of the fill panel (the panel sets the function).
	const recipe = useRef<() => Recipe>(() => ({ settings: {} as FillSettings, models: [], avoid: false, avoidShapes: false }));
	// The last terrain brush (null: the user stopped it), and the tool of the Objects tab when the user left it. A tab has its last tool
	// again when the user comes back.
	const lastBrush = useRef<TerrainTool | null>(null);
	const lastObjTool = useRef<Switch>(null);
	// The active tab, the tab before it, and the quick key that is down (`used`: the user clicked in the view while it was down).
	const stageNow = useRef<Stage>("map");
	const stageBefore = useRef<Stage>("map");
	const quick = useRef<{ code: string; from: Stage; used: boolean } | null>(null);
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
		ed.hold = () => maskView.current!.painting() || hb.painting() || !!scatter.current?.painting() || !!shapeEd.current?.painting();
		const se = new ShapeEditor(v, ed, canvas.current!);
		shapeEd.current = se;
		se.onChange = () => setTick((n) => n + 1);
		// The view takes the keys when the mouse goes into it, but not while the user types in a field or drags.
		canvas.current!.addEventListener("pointerenter", (e) => {
			const a = document.activeElement as HTMLElement | null;
			if (!e.buttons && !a?.matches("input:not([type=checkbox], [type=radio], [type=range]), textarea, select")) canvas.current!.focus({ preventScroll: true });
		});
		// The brush keys, for the brush of the active tab.
		canvas.current!.addEventListener("keydown", (e) => {
			const id = actionFor(e, ["common"]);
			if (id === "paint.smaller" || id === "paint.larger") return void v.onBrushSize?.(id === "paint.larger");
			const more = id === "brush.stronger";
			if (!more && id !== "brush.weaker") return;
			const mv = maskView.current!;
			if (hb.tool) hb.strength = Number((hb.strength * (more ? 1.25 : 0.8)).toPrecision(2));
			else if (paint3d.current?.enabled) mv.opacity = Math.min(1, Math.max(0.05, Math.round((mv.opacity + (more ? 0.1 : -0.1)) * 20) / 20));
			setTick((n) => n + 1);
		});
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
			// The previews of the satellite blend and of the layer colors follow the mask.
			if (target === "mask" && (blendShown() || colorsShown())) mv.satRefresh(mv.toSat(r));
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
		pt.version = () => `${ed.version} ${mv.version}`;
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
		keepFields("terrain", hb, ["radius", "strengths", "hardness", "flatten", "noiseSize", "follow", "blend"]);
		keepFields("scatter", sb, ["radius"]);
		keepFields("fence", ft, ["mode", "snap", "upright", "model"]);
		// A new name: the settings from before the styles have other meanings.
		// The settings of the settlement, also while the tool makes buildings in footprints.
		keepFields("settle", {
			get settings() { return stl.foot ? stl.other.settings : stl.settings; },
			set settings(v) { (stl.foot ? stl.other : stl).settings = { ...v, source: "roads" }; },
		}, ["settings"]);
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
		// Ground page: a click on the terrain selects the layer of the mask pixel.
		cv.onGround = (p) => {
			const [m, t, cfg] = [maskView.current?.info, v.terrain, doc.layers];
			if (doc.page !== "ground") return false;
			if (!m || !t || !cfg) return true;
			const [x, y] = [(p[0] / (t.ncols * t.cell)) * m.width, (1 - p[1] / (t.nrows * t.cell)) * m.height].map(Math.floor);
			maskRegion(0, x, y, 1, 1).then(([i]) => {
				const k = paletteMap(m, cfg.palette)[i];
				if (k == null) return;
				doc.layer = cfg.layers.findIndex((l) => l.name === cfg.palette.names[k]);
				setTick((n) => n + 1);
			}, fail);
			return true;
		};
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
		// The undo steps of the heightmap before it are gone in the core.
		editor.current!.dropHeightSteps();
		coreHeights.current = true;
		opened.current++;
	};
	// The question about the objects on a new heightmap (its dialog is open while there is a function).
	const [groundAsk, setGroundAsk] = useState<(how: "move" | "keep" | null) => void>();
	const askGround = () => new Promise<"move" | "keep" | null>((done) => setGroundAsk(() => (how: "move" | "keep" | null) => (setGroundAsk(undefined), done(how))));
	// The mask palette changed: the layer choices of the tools, of the fills, and of the settlements keep their layers.
	const onPalette = (map: (number | null)[]) => {
		remapToolLayers(map);
		const stl = settle.current!;
		const foot = stl.foot ? stl : stl.other;
		foot.settings = remapLayers(foot.settings, map);
		if (stl.result) stl.result.from = remapLayers(stl.result.from, map);
		for (const f of editor.current!.store.fills) Object.assign(f, remapLayers({ settings: f.settings, settle: f.settle }, map));
	};
	const { maskSrc, cfgInfo, remap, setRemap, remapRev, cleanOpen, setCleanOpen, newCfgOpen, setNewCfgOpen, layerRemapOpen, setLayerRemapOpen, useMask, triedCfg, triedRoads, reloadCfg, openMaskImage, applyRemap, applyGroup, applyLayerRemap, newCfgSaved, cfgSaved, applyClean, exportMask, cancelRemap, cancelClean } = useMaskFlow({ busy, setBusy, say, fail, opened, maskView, shapeEd, configDoc, tbProject, cfgPath, mask, setMask, mapRes, mapExists, mapReady, mapRoadsLib, setCfgRev, onPalette });
	const { projectPath, projectName, savedAt, saveProject, startOver, mapOpen, mayReplace, recent, clearRecent, openProjectFile, live } = useProjectFile({ busy, setBusy, say, fail, note, checkIpc, changes, viewer, editor, maskView, shapeEd, settle, configDoc, configView, outside, coreHeights, findClass, modelKeys, scanning, scanEnd, lastLibrary, triedCfg, triedRoads, terrain, mask, sat, relative, setRelative, ground, setGround, decimals, setDecimals, offMap, setOffMap, projectRoots, setProjectRoots, mapSet, setMapSet, game, setGame, setStepProgress, useTerrain, loadSat: (...a) => loadSat(...a), useMask, goStage: (...a) => goStage(...a) });
	const { addModelFolders, importText, openAsc, createMap, exportAsc, exportTer, offsetDh, setOffsetDh, applyOffset, importDeformer, openMission, importMission, loadStamp, loadReference, openWrp, openTv4p } = useMapImports({ setBusy, say, fail, note, checkIpc, run, viewer, editor, heights, shapeEd, tbProject, findClass, scanEnd, lastLibrary, opened, terrain, relative, setRelative, decimals, newMap, mission, setMission, projectRoots, setProjectRoots, mapSet, setMapSet, mapMods, useTerrain, askGround, loadSat: (...a) => loadSat(...a), useMask, mapOpen, mayReplace, setTick, goStage: (...a) => goStage(...a) });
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
		setGltf(binarizeExe, gltfFolder).then(() => {
			if (!first && lastLibrary.current) onLibrary(new ModelLibrary(lastLibrary.current));
			// A warning when the models cannot come from the export (for example an old version of the Arma 3 Tools).
			checkGltf().catch((e) => say(String(e), "warning"));
		}, fail);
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
	// Paint tab: the paint rules, and the limit of 6 layers in a game tile. The core gets them before each paint step.
	const [rules] = useToolState("paint.rules", NO_RULES);
	const [sixLayers] = useToolState("paint.sixLayers", true);
	// The lines that the core has (see shapesKey).
	const sentLines = useRef("");
	const sendLimits = async (withRules: boolean) => {
		const [se, layers, px] = [shapeEd.current!, cfgPath.current, sat?.width ?? mask?.width];
		const on = withRules && rulesActive(rules);
		const list = on ? ruleShapes(rules, se.shapes, se.roadLines()) : [];
		if (on && !list.length && (rules.lines[0] !== null || rules.lines[1] !== null)) throw `Paint rules: there are no lines for the distance (${rules.lineLayer || "Roads"}).`;
		const key = shapesKey(list, se.roads);
		const lines = on && key !== sentLines.current ? limitLines(list, se.roads) : null;
		const tiles = sixLayers && layers && px && terrain ? exportTiles(game ?? defaultSettings(tbProject.current), px, terrain.ncols * terrain.cell) : null;
		await maskLimits(on ? coreRules(rules) : null, lines, tiles && { ...tiles, layersCfg: layers! });
		if (lines) sentLines.current = key;
	};
	if (maskView.current) maskView.current.limits = () => sendLimits(rules.tools);
	// Paint tab: each mask change also paints the satellite image with the ground texture of the layer, scaled to `size` meters.
	// ragged: the layer borders of the actions that paint the satellite image from the mask, in meters.
	const [satFollow, setSatFollow] = useState({ on: false, size: 256, ragged: 2 });
	useEffect(() => {
		const mv = maskView.current;
		if (!mv) return;
		const z = mv.sat;
		const repeat = z && terrain ? (satFollow.size * z.width) / (terrain.ncols * terrain.cell) : 0;
		mv.follow = satFollow.on && repeat ? () => satFromMask(paletteCo.current ?? [], repeat) : undefined;
		mv.fromMask = repeat ? (rings) => satPaintMask(paletteCo.current ?? [], repeat, (satFollow.ragged * repeat) / satFollow.size, rings) : undefined;
	}, [satFollow, sat, terrain]);
	// Objects tab: the map check shows in the property panel.
	// The page of the property panel of the Objects tab: the map check, the object export, or the selected objects.
	const [objPage, setObjPage] = useState<ObjectPage>(null);
	const [exportPage, setExportPage] = useState<"game" | "files">("game");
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
	// The text of layers.cfg and the new textures of the Ground page before the save. A change of them keeps the old detail until the new
	// one is ready. Each other change removes it first.
	const newGround = configDoc.current?.ground;
	const groundKey = newGround ? JSON.stringify(newGround) : "";
	const detailKey = useRef<unknown[]>([]);
	// Without a mask, a new layers.cfg gives the list of the Ground page.
	const cfgOnly = mask ? undefined : cfgInfo;
	useEffect(() => {
		const v = viewer.current;
		if (!v) return;
		const key = [mask, library, layerSize, cfgRev, cfgOnly];
		if (key.some((k, i) => k !== detailKey.current[i])) {
			paletteLayer.current = null;
			paletteCo.current = null;
			v.setPalette(mask?.colors ?? [], null);
			v.setDetail(null);
			v.setClutter(null);
			v.setWaterColor(null);
		}
		detailKey.current = key;
		const cfg = cfgPath.current;
		if (!cfg) setLayerFiles([]);
		if (!library || !cfg) return;
		// Only the last run sets the detail. Each key in the texture layer field (Export page) starts a run: "40" first gives 4, and a
		// run for 4 m that ended after the run for 40 m made the detail repeat 10 times too much.
		let live = true;
		(async () => {
			const doc = configDoc.current;
			const d = await layerDetail(cfg, doc?.path ? doc.text : undefined, doc?.ground);
			if (!live) return;
			setLayerFiles(d.names.map((name, i) => ({ name, files: [d.target[i], d.materials[i]].filter(Boolean), picture: d.co[i] || undefined, noRvmat: d.noRvmat.includes(name) })));
			setGroundMat({ repeat: d.repeat, diffuse: d.diffuse });
			if (!mask) return;
			// The mask keeps its palette until the save: find the new layer of each mask color.
			const palette = doc?.ground && doc.layers ? paletteMap(mask, doc.layers.palette).map((k) => (k === null ? 255 : d.palette[k])) : d.palette;
			// The texture arrays of the view need the DXT mipmaps, so the layer textures do not come from the model library (it keeps no pixels).
			const layers = await Promise.all(d.co.map((co) => (co ? loadDds(co).catch(() => null) : null)));
			const mid = await library.texture(d.mid);
			if (!live) return;
			if (typeof mid === "string") d.missing.push(`mid detail: ${d.mid} (${mid})`);
			const used = v.setDetail({ layers, scale: d.repeat / layerSize, blend: d.blend, diffuse: d.diffuse, mid: typeof mid === "string" ? null : mid });
			paletteLayer.current = Uint8Array.from(palette, (l) => (used[l] ? l : 255));
			paletteCo.current = palette.map((l) => d.co[l] ?? "");
			layers.forEach((x, i) => x && !used[i] && d.missing.push(`${d.names[i]}: ${d.co[i]} (no square mipmap of the size of the other layers)`));
			v.setPalette(mask.colors, paletteLayer.current);
			v.setClutter(d.clutter, library, clutterMissing);
			v.setWaterColor(d.water);
			const warn = [
				d.missing.length && `Ground detail without: ${d.missing.join(", ")}`,
				d.noRvmat.length && `These layers of layers.cfg have an RVMAT that does not exist: ${d.noRvmat.join(", ")}. The view uses the textures with the same names, but the tile export needs the RVMAT files`,
			].filter(Boolean);
			if (warn.length) say(warn.join(". "), "warning");
		})().catch((e) => live && fail(e));
		return () => void (live = false);
	}, [mask, library, layerSize, cfgRev, cfgOnly, groundKey]);
	// layers.cfg of the Config tab: the file that the mask uses.
	useEffect(() => {
		configDoc.current?.loadLayers(cfgPath.current).catch((e) => say(`layers.cfg: ${e}`, "error"));
	}, [cfgInfo, cfgRev]);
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
			layerDetail(cfg, doc.text, doc.ground).then((d) => {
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
	const configSaved = async (message: string) => {
		setConfigSave(false);
		dropThumbs();
		try {
			const note = await cfgSaved();
			say([message, note].filter(Boolean).join(" "));
		} catch (e) {
			fail(e);
		}
		setCfgRev((r) => r + 1);
	};
	const reloadConfig = async () => {
		const doc = configDoc.current!;
		if (doc.dirty && !(await ask("The Config tab has changes that are not saved. Read the files again and lose them?", { title: "Terrain Tool", kind: "warning" }))) return;
		try {
			if (doc.layersPath) await doc.loadLayers(doc.layersPath, true);
			if (!mapConfig) return;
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
	const viewTools = () => [scatter.current, fence.current, settle.current, cliff.current, ridge.current, decals.current, erasePoly.current, eraseLasso.current, pathTool.current];
	// Stop the tools of the Objects tab, and the tools of the Shapes tab: the least-cost path and the building preview (`foot` false: it stays).
	const stopTools = (foot = true) => {
		for (const x of viewTools()) if (x?.enabled && (foot || x !== settle.current || !settle.current.foot)) x.setEnabled(false);
	};
	// Go to a tab. Terrain tab: the terrain brushes when one is selected. Only the Objects tab gives the left mouse button to the
	// object editor. The tools of a tab stop when the user goes to another tab.
	const goStage = (s: Stage, brush = s === "terrain" ? lastBrush.current : null) => {
		const from = stageNow.current;
		if (from !== s) stageBefore.current = from;
		stageNow.current = s;
		if (from === "objects" && s !== from) lastObjTool.current = [scatter.current, fence.current, settle.current, cliff.current, ridge.current, decals.current].find((x) => x?.enabled) ?? null;
		setStage(s);
		setSettingsOn(false);
		if (s !== "objects") stopTools(s !== "shapes");
		// The Objects tab keeps its active tool. The tools of the Shapes tab stop.
		else for (const x of [settle.current?.foot ? settle.current : null, pathTool.current]) if (x?.enabled) x.setEnabled(false);
		showView(s === "terrain" && brush ? "terrain" : s === "shapes" ? "shapes" : "3d", s === "objects", brush);
		configView.current?.setEnabled(s === "config");
		if (s === "objects" && s !== from && lastObjTool.current) toolOn(lastObjTool.current);
	};
	// Select a terrain brush, or none (a second click on the brush).
	const pickBrush = (t: TerrainTool | null) => {
		lastBrush.current = t;
		goStage("terrain", t);
	};
	const showView = (v: "3d" | "terrain" | "shapes", objects: boolean, brush: TerrainTool | null) => {
		heights.current!.setTool(v === "terrain" ? brush : null);
		shapeEd.current!.setEnabled(v === "shapes");
		// Only the object view without an active tool gives the left mouse button to the object editor.
		editor.current!.enabled = v === "3d" && objects && !viewTools().some((x) => x?.enabled);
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
	// Undo and redo work in all of the window, for example after a click on a button of a panel. A text field has its own undo.
	// The tab keys (Ctrl+1 to Ctrl+7) select the tabs. The first tab works without a map. The settings key opens or closes the Settings
	// tab, the sheet key the list of all keys.
	useEffect(() => {
		const key = (e: KeyboardEvent) => {
			if (is(e, "app.settings") || is(e, "app.keySheet")) {
				e.preventDefault();
				if (is(e, "app.settings")) setSettingsOn(!settingsOn);
				else setSheet(!sheet);
				return;
			}
			if (is(e, "edit.undo") || is(e, "edit.redo")) {
				if (settingsOn || sheet || !editor.current || typing(e.target)) return;
				e.preventDefault();
				if (is(e, "edit.undo")) editor.current.undo();
				else editor.current.redo();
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
	// The quick keys (scope "switch" in keys.ts), and the number keys of the terrain brushes and the mask layers. They work in the window,
	// but not in a text field, a dialog, or the Settings tab.
	useEffect(() => {
		const selectTool = () => (toolsOff(), ed!.startPlace(null), setObjPage(null));
		const goTo: Record<string, { stage: Stage; go: () => void }> = {
			"go.objects": { stage: "objects", go: () => (stage === "objects" ? selectTool() : goStage("objects")) },
			"go.terrain": { stage: "terrain", go: () => pickBrush(lastBrush.current ?? "raise") },
			"go.paint": { stage: "imagery", go: () => goStage("imagery") },
			"go.shapes": { stage: "shapes", go: () => goStage("shapes") },
		};
		const pick = () => {
			if (stage === "imagery") return paint3d.current!.pick();
			if (stage === "terrain") {
				const c = viewer.current!.lastCursor;
				if (!c) return;
				hb!.flatten = Math.round(c.h * 100) / 100;
				pickBrush("flatten");
				return say(`Flatten to ${hb!.flatten} m.`);
			}
			if (stage !== "objects") return;
			const m = ed!.pickModel();
			if (!m) return say("No object under the mouse.", "warning");
			toolsOff();
			ed!.startPlace(m);
		};
		const key = (e: KeyboardEvent) => {
			if (!terrain || settingsOn || sheet || e.repeat || typing(e.target)) return;
			const id = actionFor(e, ["switch", ...(stage === "terrain" ? ["terrain" as const] : stage === "imagery" ? ["paint" as const] : [])]);
			if (!id) return;
			e.preventDefault();
			const to = goTo[id];
			const n = Number(id.split(".")[1]);
			if (to) {
				if (to.stage !== stage) quick.current = { code: e.code, from: stage, used: false };
				to.go();
			} else if (id === "go.back") goStage(stageBefore.current);
			else if (id === "obj.again") {
				goStage("objects");
				toolsOff();
				if (!ed!.placeAgain()) say("Click a model in the model list to place it.", "warning");
			} else if (id === "tool.pick") pick();
			else if (id === "view.ground") mask ? setGround(ground === "sat" ? "both" : ground === "both" ? "mask" : "sat") : say("Open a mask first.", "warning");
			else if (id.startsWith("brush.")) pickBrush((["raise", "lower", "smooth", "flatten", "plane", "noise", "stamp", "blend"] as TerrainTool[])[n - 1]);
			else if (mask && n <= mask.colors.length) setMv({ target: "mask", color: n - 1, tool: mv!.tool === "erase" ? "brush" : mv!.tool });
		};
		// Release of a quick key after a click in the view: back to the tab before.
		const up = (e: KeyboardEvent) => {
			const q = quick.current;
			if (!q || q.code !== e.code) return;
			quick.current = null;
			if (q.used) goStage(q.from);
		};
		const down = () => quick.current && (quick.current.used = true);
		const lost = () => (quick.current = null);
		const c = canvas.current!;
		window.addEventListener("keydown", key);
		window.addEventListener("keyup", up);
		window.addEventListener("blur", lost);
		c.addEventListener("pointerdown", down);
		return () => {
			window.removeEventListener("keydown", key);
			window.removeEventListener("keyup", up);
			window.removeEventListener("blur", lost);
			c.removeEventListener("pointerdown", down);
		};
	});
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
	// The tools of the Objects tab: one at a time.
	const toolOn = (t: Switch) => {
		const on = !t?.enabled;
		for (const x of [sb, ft, stl, cl, rg, rd, ...erase]) if (x?.enabled) x.setEnabled(false);
		if (on) {
			// The model that follows the mouse goes away.
			editor.current!.startPlace(null);
			t?.setEnabled(true);
		}
		editor.current!.enabled = !on;
		setTick((n) => n + 1);
	};
	// Objects tab: stop the active tool. The property panel then shows its page (see objPage).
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
	const paintByRules = async () => {
		setBusy("Painting the mask");
		try {
			await mv!.paintByRules(mv!.color, () => sendLimits(true));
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
	const se = shapeEd.current;
	// The least-cost path uses the cost of each mask layer by its palette index.
	if (pathTool.current) pathTool.current.maskNames = mask?.names ?? [];
	// Objects tab: a tool with its own settings shows them in the property panel, else the page of the ribbon shows. The object fill shows
	// for its page and for the scatter brush (it uses the fill recipe).
	const objTab = stage === "objects";
	const toolProps = !!(ft?.enabled || stl?.enabled || cl?.enabled || rg?.enabled || rd?.enabled || sb?.enabled);
	const fillShown = !!sb?.enabled || (!toolProps && objPage === "fill");
	// The property panel shows only when the tab or the tool has settings.
	const hasProps = stage !== "export" && !settingsOn;
	// The browser (left panel) holds the lists to pick from: models, layers, shapes, mask layers, config pages. Each tab with a map view has it,
	// so that the view does not move when the tab changes.
	const hasBrowser = stage !== "export" && !settingsOn;
	// The tool names for the hints of the status bar.
	const cv = configView.current;
	const hints = hintsOf({
		stage,
		settings: settingsOn,
		brush: hb?.tool ?? null,
		paint: mv ? `${mv.target} ${mv.target === "mask" ? mv.tool : mv.satTool}` : "",
		tool: sb?.enabled ? "scatter" : ft?.enabled ? "fence" : rd?.enabled ? "road decals" : stl?.enabled || cl?.enabled || rg?.enabled ? "plan" : erase[0]?.enabled ? "polygon" : erase[1]?.enabled ? "lasso" : ed?.measuring ? "measure" : ed?.placing ? "place" : "",
		shape: pathTool.current?.enabled ? "path" : se && se.drawing !== null ? "draw" : "",
		config: configDoc.current?.page === "ground" && cv?.tool === "select" ? "ground" : cv?.tool === "taxiIn" || cv?.tool === "taxiOff" ? "taxi" : (cv?.tool ?? ""),
	});
	const shpFiles = se && shapeFiles(se, terrain, say, setBusy, redraw);
	const exportHead = (
		<div className="pages">
			<button className={exportPage === "game" ? "on" : ""} onClick={() => setExportPage("game")} title="The files for the game: tiles, RVMAT files, WRP, and roads.shp"><Icon name="gamepad-line" /> Game</button>
			<button className={exportPage === "files" ? "on" : ""} onClick={() => setExportPage("files")} title="Each part of the map as its own file, for TB and other programs: heightmap, mask, satellite image, shapes, and objects"><Icon name="file-download-line" /> Single files</button>
		</div>
	);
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
			{remap && cfgInfo && <RemapDialog key={remapRev.current} check={remap} cfg={cfgInfo} busy={!!busy} onApply={applyRemap} onGroup={applyGroup} onCancel={cancelRemap} onClean={() => (setRemap(undefined), setCleanOpen(true))} />}
			{folderOpen && configDoc.current && <NewFolderDialog doc={configDoc.current} size={terrain ? terrain.ncols * terrain.cell : newMap.cells * newMap.cell} onCancel={() => setFolderOpen(false)} onDone={(config, message) => {
				setFolderOpen(false);
				changeMapSet({ config });
				say(message);
			}} />}
			{configSave && configDoc.current && <ConfigSaveDialog doc={configDoc.current} onCancel={() => setConfigSave(false)} onDone={configSaved} />}
			{groundAsk && <GroundDialog count={ed!.store.count} onSelect={groundAsk} />}
			{mission && <MissionDialog m={mission.m} name={missionName(mission.path)} onImport={importMission} onCancel={() => setMission(undefined)} />}
			{layerRemapOpen && mask && <LayerRemapDialog mask={mask} busy={!!busy} onApply={applyLayerRemap} onCancel={() => setLayerRemapOpen(false)} />}
			{newCfgOpen && <NewCfgDialog busy={!!busy} defaultPath={mapRes.files.layersCfg} onSaved={(path, moves) => void newCfgSaved(path, moves).then(() => ((configDoc.current!.page = "ground"), goStage("config")))} onCancel={() => setNewCfgOpen(false)} />}
			{cleanOpen && <CleanDialog busy={!!busy} hasCfg={!!cfgInfo} onApply={applyClean} onCancel={cancelClean} />}
			{/* The Export tab has no ribbon: its settings are on the page. The empty element keeps the grid row of the ribbon. */}
			{stage === "export" || settingsOn ? <div /> : <Ribbon>
				{stage === "map" && (
					<MapRibbon
						busy={busy}
						terrain={terrain}
						startOver={startOver}
						openAsc={openAsc}
						openTv4p={openTv4p}
						openWrp={openWrp}
						openSat={openSat}
						openMaskImage={openMaskImage}
						importText={importText}
						importMission={openMission}
						importDeformer={importDeformer}
						importShp={() => shpFiles?.importShp(() => goStage("shapes"))}
						importFootprints={() => shpFiles?.importFootprints((group) => (goStage("shapes"), startFoot(group)))}
					/>
				)}
				{stage === "terrain" && <TerrainRibbon terrain={terrain} hb={hb} pickBrush={pickBrush} />}
				{stage === "imagery" && mv && <PaintRibbon mv={mv} mask={mask} hasMaskSrc={!!maskSrc} sat={sat} busy={busy} setMv={setMv} reloadCfg={reloadCfg} hasCfg={!!cfgInfo} openRemap={() => setLayerRemapOpen(true)} openClean={() => setCleanOpen(true)} openNewCfg={() => setNewCfgOpen(true)} />}
				{stage === "shapes" && se && <ShapesRibbon se={se} stl={stl} pt={pathTool.current} onFoot={startFoot} terrain={terrain} hasMask={!!mask} setError={say} redraw={redraw} focus={() => canvas.current!.focus()} />}
				{stage === "objects" && ed && <ObjectsRibbon ed={ed} ct={composition.current} sb={sb} ft={ft} stl={stl} cl={cl} rg={rg} rd={rd} toolOn={toolOn} toolsOff={toolsOff} busy={busy} terrain={terrain} page={objPage} setPage={setObjPage} onMessage={say} />}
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
						<ModelPanel enabled={inTauri} onKeys={(k, mods, paths) => {
							setClutterModels(paths.filter((p) => /\\clutter\\(.*\\)?c_[^\\]*\.p3d$/i.test(p)));
							resetStudio();
							settle.current?.setModels(k);
							cliff.current?.setModels(k, mods);
							ridge.current?.setModels(k, mods);
							findClass.current = classFinder(classModels([mods, vanilla as Catalog]), k);
							modelKeys.current = new Set(k.map((x) => x.toLowerCase()));
							const n = editor.current?.resolveClasses(findClass.current, modelKeys.current);
							if (n) say(`${n.toLocaleString()} mission objects got the model of their class (the model list now has the class).`);
						}} onKinds={(k) => {
							kinds.current = k;
							if (editor.current) editor.current.kinds = k;
						}} onLibrary={onLibrary} onScan={onScan} onShow={setShown} onPick={setPicked} projectRoots={projectRoots} onProjectRoots={(r) => (setProjectRoots(r), opened.current++)} foldersOpen={foldersOpen} onCloseFolders={() => setFoldersOpen(false)} onTml={(m) => addModelFolders(m, false)} mapRoots={mapMods} onPlace={(md) => {
							// In the Objects tab without an active tool. In the other tabs and with a tool, a click only picks models.
							if (stage !== "objects" || !ed!.enabled) return;
							ed!.startPlace(md);
							canvas.current!.focus();
						}} />
					</div>
					{objTab && objBrowse === "history" && ed && <div className="panel layers page"><HistoryPanel ed={ed} /></div>}
					<div className="panel layers page" style={{ display: objTab && objBrowse === "layers" ? "flex" : "none" }}>{ed && <LayersPanel ed={ed} redraw={redraw} onEditSettlement={(k) => {
						if (stage !== "objects") goStage("objects");
						if (!stl?.enabled) toolOn(stl);
						stl?.edit(k);
						// The panel of buildings in footprints is in the Shapes tab.
						if (stl?.foot) goStage("shapes");
					}} />}</div>
					<div className="panel layers page" style={{ display: stage === "shapes" && shapeBrowse === "shapes" ? "flex" : "none" }}>{ed && se && hb && mv && <ShapesPanel part="list" se={se} ed={ed} hb={hb} mv={mv} mask={mask} terrain={terrain} shown={shown} recipe={recipe} onError={say} onBusy={setBusy} />}</div>
					{stage === "map" && <div className="panel layers page"><RasterPanel terrain={terrain} heightSrc={heightSrc} sat={sat} satSrc={satSrc} mask={mask} maskSrc={maskSrc} layersCfg={cfgPath.current ?? undefined} ground={ground} setGround={setGround} busy={busy} resize={resizeRaster} resizeHeights={resizeHeights} /></div>}
					{stage === "terrain" && <div className="panel layers page"><HeightPanel busy={busy} terrain={terrain} version={ed?.version} offsetDh={offsetDh} setOffsetDh={setOffsetDh} applyOffset={applyOffset} /></div>}
					{stage === "imagery" && <div className="panel layers page">{mv && <MaskBrowser mv={mv} mask={mask} setMv={setMv} />}</div>}
					{stage === "config" && configDoc.current && configView.current && <ConfigBrowser doc={configDoc.current} cv={configView.current} layers={layerFiles} terrain={terrain} mask={mask} redraw={redraw} />}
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
					{stage === "export" && ed && shpFiles && exportPage === "files" && <div className="export-page"><div className="dialog game-export layers">{exportHead}<ExportFiles ed={ed} terrain={terrain} hasAsc={coreHeights.current} mask={mask} hasMaskSrc={!!maskSrc} sat={sat} hasShapes={shapeEd.current!.shapes.some((x) => !x.deleted)} decimals={decimals} setDecimals={setDecimals} exportAsc={exportAsc} exportTer={exportTer} exportMask={exportMask} exportSat={exportSat} exportShp={shpFiles.exportShp} relative={relative} setRelative={setRelative} busy={busy} onBusy={setBusy} onError={say} /></div></div>}
					{stage === "export" && exportPage === "game" && game && ed && shapeEd.current && <GameExport head={exportHead} settings={game} paths={{ wrp: mapRes.files.wrp, layersDir: mapRes.files.layersDir, prefix: mapRes.prefix, roadsDir: mapRes.files.roadsDir, satout: mapRes.files.satout }} onChange={setGame} store={ed.store} shapes={shapeEd.current.shapes} terrain={terrain} layersCfg={cfgPath.current} searchRoots={[...savedRoots(), ...projectRoots]} mask={mask} sat={sat} frame={tbProject.current?.mapFrame} tileView={tileView} version={ed.version} busy={busy} onBusy={setBusy} result={gameResult} setResult={setGameResult} />}
				</div>
				{/* Properties: the settings of the tab, the selected item, or the active tool. */}
				<div className="side props" style={{ display: right && hasProps ? "flex" : "none", gridColumn: 3 }}>
					{stage === "map" && <div className="panel layers"><MapFilesPanel busy={busy} set={mapSet} res={mapRes} exists={mapExists} onSet={changeMapSet} onNewFolder={() => setFolderOpen(true)} notes={mapNotes} /><ProjectPanel busy={busy} newMap={newMap} setNewMap={setNewMap} mask={mask} st={st} offMap={offMap} setOffMap={setOffMap} createMap={createMap} /></div>}
					{stage === "terrain" && <div className="panel layers">
						{hb && <BrushPanel hb={hb} redraw={redraw} loadStamp={loadStamp} loadReference={loadReference} />}
					</div>}
					{stage === "imagery" && <div className="panel layers">{mv && <PaintPanel mv={mv} setMv={setMv} mask={mask} sat={sat} terrain={terrain} busy={busy} texture={texture} openTexture={openTexture} loadTexture={loadTexture} satFollow={satFollow} setSatFollow={setSatFollow} hasTextures={!!paletteCo.current?.some(Boolean)} lineLayers={[...new Set(se?.shapes.filter((x) => !x.deleted && x.kind !== "point").map((x) => x.group) ?? [])]} paintByRules={paintByRules} satFromMaskAll={satFromMaskAll} textures={paletteCo.current ?? []} onError={say} />}</div>}
					<div className="panel layers" style={{ display: stage === "shapes" ? "flex" : "none" }}>{stage === "shapes" && pathTool.current?.enabled ? <PathPanel pt={pathTool.current} mask={mask} redraw={redraw} onError={say} /> : stage === "shapes" && stl?.enabled && stl.foot ? <SettlementPanel st={stl} mask={mask} picked={picked} shown={shown} redraw={redraw} onError={say} /> : ed && se && hb && mv && <ShapesPanel part="props" se={se} ed={ed} hb={hb} mv={mv} mask={mask} terrain={terrain} shown={shown} recipe={recipe} onError={say} onBusy={setBusy} />}</div>
					{stage === "config" && configDoc.current && configView.current && viewer.current && <div className="panel layers"><ConfigProps doc={configDoc.current} cv={configView.current} viewer={viewer.current} layers={layerFiles} terrain={terrain} shown={shown} mask={mask} ground={{ ...groundMat, meters: layerSize / groundMat.repeat }} clutterModels={clutterModels} hasSat={!!sat} paint={paintAirport} outside={outside.current!} satout={mapRes.files.satout} paaExe={paaConverter(game ?? defaultSettings(tbProject.current))} redraw={redraw} /></div>}
					{stage === "objects" && !fillShown && <div className="panel layers">
						{stl?.enabled && !stl.foot && <SettlementPanel st={stl} mask={mask} picked={picked} shown={shown} redraw={redraw} onError={say} />}
						{cl?.enabled && <CliffPanel ct={cl} mask={mask} hasSat={!!sat} redraw={redraw} onError={say} />}
						{rg?.enabled && <CliffPanel key="ridge" ct={rg} mask={mask} hasSat={!!sat} redraw={redraw} onError={say} />}
						{ft?.enabled && <FencePanel ft={ft} redraw={redraw} />}
						{rd?.enabled && <RoadDecalPanel rd={rd} redraw={redraw} />}
						{toolProps ? null
							: objPage === "delete" ? ed && <DeletePanel ed={ed} se={se} erase={erase} toolOn={(x) => (toolOn(x), canvas.current!.focus())} busy={busy} onMessage={say} />
							: objPage === "imprint" ? ed && mv && <ImprintPanel ed={ed} se={shapeEd.current} mv={mv} hb={heights.current} mask={mask} terrain={terrain} redraw={redraw} onError={say} onBusy={setBusy} />
							: objPage === "replace" ? replace.current && <ReplacePanel rt={replace.current} picked={picked} shown={shown} redraw={redraw} onError={say} />
							: objPage === "check" ? ed && viewer.current && <MapCheck ed={ed} viewer={viewer.current} shapes={shapeEd.current} terrain={terrain} onError={say} onBusy={setBusy} />
							: objPage === "composition" ? composition.current && <CompositionPanel ct={composition.current} redraw={redraw} onMessage={say} />
							: ed && <>
								{ed.selection.size ? <ObjectProps ed={ed} relative={relative} setRelative={setRelative} /> : <div className="muted">Select objects in the view (click, or drag a box) to see and change their position, angles, and scale here. Click a model in the model list to place it.</div>}
								<ObjectTools ed={ed} terrain={terrain} shown={shown} onMessage={say} />
							</>}
					</div>}
					{/* Object fill page and scatter brush. The panel stays mounted (the Shapes tab uses its recipe). */}
					<div className="panel layers" style={{ display: stage === "objects" && fillShown ? "flex" : "none" }}>
						<b>{sb?.enabled ? "Scatter brush" : "Object fill"}</b>
						{sb?.enabled && <Slide label="Brush radius m" title="Scatter brush radius in meters. Ctrl+wheel in the view changes it too." value={sb.radius} from={1} to={200} step={1} min={1} curve={2} onChange={(v) => ((sb.radius = v), redraw())} />}
						{ed && <FillPanel ed={ed} se={se} viewer={viewer.current!} mask={mask} shown={shown} picked={picked} modelKeys={modelKeys} active={stage === "objects" && fillShown && !settingsOn && !!ed.enabled} onError={say} onDone={() => setTick((n) => n + 1)} recipe={recipe} />}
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
				<Hints list={hints} />
			</div>
			{sheet && <KeySheet onClose={() => setSheet(false)} />}
		</div>
	);
}
