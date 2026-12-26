// The project file: open, save, save as, autosave, the recent projects, "New map", and the title of the window. The app gives its state and
// its functions (ProjectFileApp).
import { useEffect, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from "react";
import { ask, open, save } from "@tauri-apps/plugin-dialog";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { pathsExist, resetState, maskOpen, PROJECT_NEW, fileTimes, projectCommit, projectFinish, projectHeights, projectSave, projectSaved, readBytes, writeBytes, type MaskInfo, type Terrain } from "./data";
import { autosaveOf, dataDir, join, storeFromBytes, storeToBytes, type ProjectFile } from "./project";
import type { Editor } from "./editor";
import type { ClassFinder } from "./mission";
import type { ModelLibrary } from "./models";
import { savedRoots } from "./ModelPanel";
import type { SettleTool } from "./settletool";
import type { Tier } from "./settlement";
import type { ShapeEditor } from "./shapeview";
import { settingsOf, type GameSettings } from "./GameExport";
import { migrateMapFiles, samePath, setPaths, type MapFiles } from "./mapfiles";
import type { Viewer } from "./viewer";
import type { MaskView } from "./maskview";
import { inTauri, type Stage } from "./ui";
import type { Say } from "./messages";
import type { ConfigDoc } from "./configdoc";
import type { ConfigView } from "./configview";
import type { OutsideTool } from "./outsidetool";
import { NO_TINT, type Tint } from "./outside";
import type { AirportDims } from "./airport";
import { upgradeTools } from "./fillrules";
import { loadToolStates, toolStates } from "./toolstate";
import { is } from "./keys";
import { setting } from "./settings";
import { mapPathOf } from "./maskflow";
import { pref, setPref } from "./pref";

// Session storage key: the project file that opens after the page loads again (see `restart`).
const OPEN_NEXT = "terrainTool.openNext";

export interface ProjectFileApp {
	busy: string;
	setBusy: (label: string) => void;
	say: Say;
	fail: (e: unknown) => void;
	note: (text: string) => void;
	checkIpc: () => Promise<void>;
	changes: () => number;
	viewer: RefObject<Viewer | null>;
	editor: RefObject<Editor | null>;
	maskView: RefObject<MaskView | null>;
	shapeEd: RefObject<ShapeEditor | null>;
	settle: RefObject<SettleTool | null>;
	configDoc: RefObject<ConfigDoc | null>;
	configView: RefObject<ConfigView | null>;
	outside: RefObject<OutsideTool | null>;
	coreHeights: RefObject<boolean>;
	findClass: RefObject<ClassFinder>;
	modelKeys: RefObject<Set<string>>;
	scanning: RefObject<boolean>;
	scanEnd: RefObject<(() => void)[]>;
	lastLibrary: RefObject<ModelLibrary | undefined>;
	triedCfg: RefObject<string>;
	triedRoads: RefObject<string>;
	terrain: Terrain | undefined;
	mask: MaskInfo | undefined;
	sat: { width: number; height: number } | undefined;
	relative: boolean;
	setRelative: (on: boolean) => void;
	ground: "sat" | "mask" | "both";
	setGround: (g: "sat" | "mask" | "both") => void;
	decimals: string;
	setDecimals: (d: string) => void;
	offMap: string;
	setOffMap: (layer: string) => void;
	projectRoots: string[];
	setProjectRoots: Dispatch<SetStateAction<string[]>>;
	mapSet: Partial<MapFiles>;
	setMapSet: Dispatch<SetStateAction<Partial<MapFiles>>>;
	game: GameSettings | null;
	setGame: (g: GameSettings | null) => void;
	setStepProgress: (part: number) => void;
	useTerrain: (t: Terrain, src: string) => void;
	loadSat: (path: string) => Promise<void>;
	useMask: (path: string, cfg: string, info: MaskInfo) => void;
	goStage: (s: Stage) => void;
}

// Saves a copy of the open map after an error that stopped the window (see main.tsx). It gives the path of the copy, or null when there is
// nothing to save. The copy has its own file: the project and its autosave stay as they are, because the map can have the damage of the error.
export const rescue: { run?: () => Promise<string | null> } = {};
const rescueOf = (path: string) => `${path.replace(/(\.crash)?(\.autosave)?\.ttproj$/i, "")}.crash.autosave.ttproj`;

export function useProjectFile(app: ProjectFileApp) {
	const { busy, setBusy, say, fail, note, checkIpc, changes, viewer, editor, maskView, shapeEd, settle, configDoc, configView, outside, coreHeights, findClass, modelKeys, scanning, scanEnd, lastLibrary, triedCfg, triedRoads, terrain, mask, sat, relative, setRelative, ground, setGround, decimals, setDecimals, offMap, setOffMap, projectRoots, setProjectRoots, mapSet, setMapSet, game, setGame, setStepProgress, useTerrain, loadSat, useMask, goStage } = app;
	// Project file: path, the change count at the last save and autosave, and no save during another save.
	const projectPath = useRef<string>(null);
	const [projectName, setProjectName] = useState<string>();
	const savedAt = useRef(0);
	const autosavedAt = useRef(0);
	const saving = useRef(false);
	// Write the project: the images (only the changed ones), the objects, and the project file. The last step moves them all to their places.
	const writeProject = async (path: string) => {
		const dir = dataDir(path);
		const ed = editor.current!;
		const st = ed.store;
		const to = await projectSave(dir);
		const { bin, raw } = storeToBytes(st);
		await writeBytes(join(to, "objects.bin"), bin);
		await writeBytes(join(to, "objects_raw.txt"), raw);
		const p: ProjectFile = {
			format: "terrain-tool-project",
			version: 1,
			files: { mask: !!mask, satellite: !!sat, heights: coreHeights.current },
			modelRoots: projectRoots,
			models: st.models,
			offsets: Object.fromEntries(ed.used),
			layers: st.layers,
			order: st.order,
			fills: st.fills,
			missionClasses: st.missionClasses.size ? [...st.missionClasses] : undefined,
			shapes: st.shapes,
			shapeGroups: { hidden: [...shapeEd.current!.hidden], locked: [...shapeEd.current!.locked], active: shapeEd.current!.activeGroup },
			mapFiles: setPaths(mapSet),
			gameExport: game ?? undefined,
			activeLayer: ed.activeLayer,
			settings: { relative, ground, overlay: maskView.current!.overlay, decimals, offMap, roadTiers: settle.current!.tiers, camera: viewer.current!.cameraState(), airports: configView.current!.dims, outside: { tint: outside.current!.tint }, tools: toolStates() },
		};
		await writeBytes(join(to, PROJECT_NEW), new TextEncoder().encode(JSON.stringify(p, null, "\t")));
		await projectCommit(dir, to, path);
	};
	const saveProject = async (as: boolean) => {
		// During a job (for example while a project opens) the map is not complete.
		if (busy) return say(`Not saved: "${busy}" runs now. Save again when it is done.`, "warning");
		let path = projectPath.current;
		if (as || !path) {
			path = await save({ defaultPath: projectName ? `${projectName}.ttproj` : "terrain.ttproj", filters: [{ name: "Terrain Tool project", extensions: ["ttproj"] }] });
			if (!path) return;
		}
		if (saving.current) {
			say("A save or an autosave runs now. Save again when it is done.", "warning");
			return;
		}
		saving.current = true;
		setBusy("Saving project");
		say("");
		try {
			const n = changes();
			await writeProject(path);
			projectPath.current = path;
			addRecent(path);
			setProjectName(path.split(/[\\/]/).pop()!.replace(/\.ttproj$/i, ""));
			savedAt.current = n;
			await checkIpc();
		} catch (e) {
			say(`The project is not saved: ${e}`, "error");
		} finally {
			saving.current = false;
			setBusy("");
		}
	};
	// Ask before the work that is not saved is lost.
	// "New map": close everything and start again, as after a new start of the tool (the settings and the model folders stay).
	const mapOpen = () => !!terrain || !!mask || !!sat || !!editor.current?.store.count || !!editor.current?.store.shapes.length;
	// Load the page again with no open map. Then the tool opens the project file `next` ("": none).
	const restart = async (next: string) => {
		sessionStorage.setItem(OPEN_NEXT, next);
		await resetState();
		location.reload();
	};
	const startOver = async () => {
		if (mapOpen()) {
			const unsaved = changes() !== savedAt.current ? " Changes that are not saved are lost." : "";
			if (!(await ask(`Close the open map and start again?${unsaved}`, { title: "New map", kind: "warning" }))) return;
		}
		await restart("");
	};
	// Before a file replaces the open heightmap or the open objects.
	const mayReplace = async (what: string) => changes() === savedAt.current || (await ask(`The new file will replace ${what}. There are changes that are not saved. Continue without saving?`, { title: "Terrain Tool", kind: "warning" }));
	const mayDiscard = async () =>
		(changes() === savedAt.current || (await ask("There are changes that are not saved. Continue without saving?", { title: "Terrain Tool", kind: "warning" }))) &&
		(!configDoc.current?.dirty || (await ask("The Config tab has changes that are not saved. Continue without saving them?", { title: "Terrain Tool", kind: "warning" })));
	// The last opened or saved project files, newest first (kept for the next start). The Settings tab sets how many.
	const [recent, setRecent] = useState<string[]>(() => {
		try {
			return JSON.parse(pref("recent", "[]"));
		} catch {
			return [];
		}
	});
	const addRecent = (path: string) => {
		const list = [path, ...recent.filter((p) => p.toLowerCase() !== path.toLowerCase())].slice(0, setting("recentCount"));
		setRecent(list);
		setPref("recent", JSON.stringify(list));
	};
	// Open a project: the given file (recent list), else a file dialog.
	const openProjectFile = async (given?: string) => {
		if (saving.current) return say("A save or an autosave runs now. Open the project when it is done.", "warning");
		if (!(await mayDiscard())) return;
		const path = given ?? (await open({ multiple: false, directory: false, filters: [{ name: "Terrain Tool project", extensions: ["ttproj"] }] }));
		if (typeof path !== "string") return;
		setBusy("Opening project");
		say("");
		// True when a part of the new project can be open.
		let started = false;
		try {
			const read = async (file: string) => {
				await projectFinish(dataDir(file));
				const x = JSON.parse(new TextDecoder().decode(await readBytes(file))) as ProjectFile;
				if (x.format !== "terrain-tool-project") throw `${file} is not a Terrain Tool project`;
				return x;
			};
			let p = await read(path);
			// A map is open: the page starts again, so that nothing of the open map goes into the project.
			if (mapOpen()) return await restart(path);
			// No save and no autosave into this file before all of it is open.
			projectPath.current = null;
			started = true;
			// An autosave that is newer than the project (for example after a stop of the PC).
			const auto = autosaveOf(path);
			const isAuto = /\.autosave\.ttproj$/i.test(path);
			const [saved, backup] = isAuto ? [null, null] : await fileTimes([path, auto]);
			const useAuto = !!saved && !!backup && backup > saved && (await ask(`The autosave of this project is newer than the project file:\n\nProject: ${new Date(saved).toLocaleString()}\nAutosave: ${new Date(backup).toLocaleString()}\n\nOpen the autosave? The project file does not change until you save.`, { title: "Autosave", kind: "warning", okLabel: "Open the autosave", cancelLabel: "Open the project" }));
			if (useAuto) p = await read(auto);
			const dir = dataDir(useAuto ? auto : path);
			// The scan of the model folders of the project runs while the images load.
			// An older project file has all asset folders: the folders for all projects are not project folders.
			setProjectRoots((p.modelRoots ?? []).filter((r) => !savedRoots().some((g) => samePath(g, r))));
			// The time of each step goes into the log, for reports of a slow load.
			const times: string[] = [];
			const start = performance.now();
			let last = start;
			const step = (name: string) => {
				const now = performance.now();
				times.push(`${name} ${((now - last) / 1000).toFixed(1)} s`);
				last = now;
			};
			// The core reads the object files while it reads the images (hundreds of MB for a large map). The steps below use the
			// results in the same order as before. The empty catch stops a report of an error that a later await gives again.
			const objectBytes = Promise.all([readBytes(join(dir, "objects.bin")), readBytes(join(dir, "objects_raw.txt"))]);
			objectBytes.catch(() => {});
			setBusy("Opening project: heightmap");
			if (p.files.heights) useTerrain(await projectHeights(dir), path);
			step("Heights");
			setBusy("Opening project: satellite image");
			if (p.files.satellite) await loadSat(join(dir, "satellite.png"));
			step("satellite");
			setBusy("Opening project: mask");
			const files = migrateMapFiles(p);
			setMapSet(files);
			triedCfg.current = triedRoads.current = "";
			if (p.files.mask) {
				let cfg = await mapPathOf(files);
				let info: MaskInfo | undefined;
				for (;;) {
					try {
						if (!cfg) throw "the project has no layers.cfg path";
						info = await maskOpen(join(dir, "mask.png"), cfg);
						break;
					} catch (e) {
						say(`${e}. Select the layers.cfg of the project.`, "error");
						const c = await open({ title: "Select layers.cfg", multiple: false, directory: false, filters: [{ name: "layers.cfg", extensions: ["cfg"] }] });
						if (typeof c !== "string") throw e;
						cfg = c;
						setMapSet((m) => ({ ...m, layersCfg: c }));
					}
				}
				useMask(join(dir, "mask.png"), cfg, info);
			}
			step("mask");
			setBusy("Opening project: objects");
			const [bin, raw] = await objectBytes;
			const store = storeFromBytes(p, bin, raw);
			const fixed = store.repairLayers();
			step("objects");
			const ed = editor.current!;
			// Wait for the model scan, so the objects load one time, with the models of all folders (also those of the map config).
			if (scanning.current) {
				setBusy("Opening project: model scan");
				await new Promise<void>((r) => scanEnd.current.push(r));
				step("model scan");
			}
			// The first load of a binarized model exports it to glTF (binarize), which is slow. The next loads read the export.
			setBusy("Opening project: models (binarized models are exported to glTF the first time)");
			viewer.current!.onModels = (done, total) => setStepProgress(done / total);
			const lib = lastLibrary.current;
			const newLib = !!lib && lib !== ed.lib;
			if (newLib) ed.useLibrary(lib);
			await ed.setStore(store).finally(() => {
				viewer.current!.onModels = undefined;
				setStepProgress(1);
			});
			setBusy("Opening project");
			// Mission objects of a class that the model list did not have at the save (not an undo step).
			ed.resolveClasses(findClass.current, modelKeys.current, false);
			step("object grid and models");
			ed.used = new Map(Object.entries(p.offsets ?? {}).map(([k, v]) => [Number(k), v]));
			// The models of the new scan can have other offsets than at the save (see Editor.setLibrary).
			if (newLib) await ed.migrateOffsets();
			const sg = p.shapeGroups;
			shapeEd.current!.hidden = new Set(sg?.hidden ?? []);
			shapeEd.current!.locked = new Set(sg?.locked ?? []);
			shapeEd.current!.activeGroup = sg?.active ?? null;
			shapeEd.current!.selected = null;
			shapeEd.current!.draw();
			ed.activeLayer = store.layers[p.activeLayer] && !store.layers[p.activeLayer].deleted ? p.activeLayer : (store.shown()[0] ?? 0);
			const set = p.settings ?? {};
			if (typeof set.relative === "boolean") setRelative(set.relative);
			if (typeof set.mask3d === "boolean") setGround(set.mask3d ? "both" : "sat");
			if (set.ground === "sat" || set.ground === "mask" || set.ground === "both") setGround(set.ground);
			if (typeof set.overlay === "number") maskView.current!.overlay = set.overlay;
			if (typeof set.decimals === "string") setDecimals(set.decimals);
			if (typeof set.offMap === "string") setOffMap(set.offMap);
			if (set.roadTiers && typeof set.roadTiers === "object") settle.current!.tiers = set.roadTiers as Record<number, Tier>;
			configView.current!.dims = set.airports && typeof set.airports === "object" ? (set.airports as Record<string, AirportDims>) : {};
			// The satout tint that is not saved yet (an old file has none).
			const os = set.outside as { tint?: Partial<Tint> } | undefined;
			const ot = outside.current!;
			ot.tint = { ...NO_TINT, ...os?.tint };
			ot.changed();
			// The tool settings of the last save (see toolstate.ts).
			loadToolStates(upgradeTools(set.tools));
			// The camera of the last save: the same place and view.
			if (Array.isArray(set.camera)) viewer.current!.setCameraState(set.camera);
			setGame(p.gameExport ? settingsOf(p.gameExport) : null);
			await projectSaved(dir);
			// An autosave file that the user selected has no save path: the next save asks for the file.
			projectPath.current = isAuto ? null : path;
			setProjectName(path.split(/[\\/]/).pop()!.replace(/(\.autosave)?\.ttproj$/i, ""));
			autosavedAt.current = changes();
			savedAt.current = useAuto || isAuto ? -1 : changes();
			addRecent(path);
			goStage("objects");
			note(`Project opened in ${((performance.now() - start) / 1000).toFixed(1)} s: ${store.count.toLocaleString()} objects, ${store.models.length.toLocaleString()} models. ${times.join(", ")}. GPU: ${viewer.current!.gpuName()}${fixed.length ? `. Repaired objects without a layer: ${fixed.map((f) => `${f.count.toLocaleString()} in the new layer ${f.name}`).join(", ")}. Save the project to keep the repair.` : ""}`);
		} catch (e) {
			// A part of the new project can be open now. The next save must not write it into the old project, so it asks for a file.
			if (started) {
				projectPath.current = null;
				setProjectName(undefined);
			}
			fail(e);
		} finally {
			setBusy("");
		}
	};
	// The newest functions for the timer, the keys, and the close question, which keep one function from the first render.
	const clearRecent = () => {
		setRecent([]);
		setPref("recent", "[]");
	};
	const live = useRef({ saveProject, autosave: async () => {}, mayDiscard, openProjectFile });
	live.current = {
		saveProject,
		mayDiscard,
		openProjectFile,
		// Autosave to <name>.autosave.ttproj (the project file of the user stays as it is). Only after the first save, and only with new changes.
		autosave: async () => {
			const path = projectPath.current;
			const n = changes();
			if (!path || busy || saving.current || n === savedAt.current || n === autosavedAt.current) return;
			saving.current = true;
			try {
				await writeProject(autosaveOf(path));
				autosavedAt.current = n;
			} catch (e) {
				say(`Autosave: ${e}`, "error");
			} finally {
				saving.current = false;
			}
		},
	};
	// After each render that is good. There is no cleanup: the window needs the function after the error took the app away.
	useEffect(() => {
		rescue.run = async () => {
			if (!mapOpen() || changes() === savedAt.current) return null;
			if (busy || saving.current) throw `"${busy || "Saving project"}" was not done, so the map is not complete`;
			const path = projectPath.current ?? (await save({ defaultPath: "terrain.ttproj", filters: [{ name: "Terrain Tool project", extensions: ["ttproj"] }] }));
			if (!path) return null;
			const to = projectPath.current ? rescueOf(path) : path;
			await writeProject(to);
			return to;
		};
	});
	useEffect(() => {
		if (!inTauri) return;
		const key = (e: KeyboardEvent) => {
			const as = is(e, "app.saveAs");
			if (as || is(e, "app.save")) {
				e.preventDefault();
				live.current.saveProject(as);
			}
		};
		window.addEventListener("keydown", key);
		const close = getCurrentWindow().onCloseRequested(async (e) => {
			if (!(await live.current.mayDiscard())) e.preventDefault();
		});
		return () => {
			window.removeEventListener("keydown", key);
			close.then((f) => f());
		};
	}, []);
	// Autosave: on or off, and its interval in minutes (Settings tab).
	const [autosaveOn, autosaveMin] = [setting("autosave"), setting("autosaveMinutes")];
	useEffect(() => {
		if (!inTauri || !autosaveOn) return;
		const timer = setInterval(() => live.current.autosave(), autosaveMin * 60 * 1000);
		return () => clearInterval(timer);
	}, [autosaveOn, autosaveMin]);
	// Open the project of `restart`, or the last project at the start (Settings tab). The views exist: their effect is before this one.
	useEffect(() => {
		const next = sessionStorage.getItem(OPEN_NEXT);
		sessionStorage.removeItem(OPEN_NEXT);
		const last = next ?? (setting("openLast") ? recent[0] : "");
		if (!inTauri || !last) return;
		pathsExist([last]).then(([ok]) => (ok ? live.current.openProjectFile(last) : say(`The last project is not there: ${last}`, "warning")), fail);
	}, []);
	// The window title shows the project name and * for changes that are not saved.
	const title = `${projectName ?? "Untitled"}${changes() !== savedAt.current ? " *" : ""} - Terrain Tool ${__APP_VERSION__}`;
	const lastTitle = useRef("");
	useEffect(() => {
		if (title === lastTitle.current) return;
		lastTitle.current = title;
		document.title = title;
		if (inTauri) getCurrentWindow().setTitle(title).catch(() => {});
	});
	return { projectPath, projectName, savedAt, saveProject, startOver, mapOpen, mayReplace, recent, clearRecent, openProjectFile, live };
}
