// The files that make a map: the heightmap (DEM), object text, a WRP, a TB project, and an Eden mission, and the exports of the heightmap.
// The app gives its state and its functions (MapImportsApp).
import { useState, type Dispatch, type RefObject, type SetStateAction } from "react";
import { ask, message, open, save } from "@tauri-apps/plugin-dialog";
import { pathsExist, newTerrain, heightDeformer, missionRead, heightExport, heightExportTer, heightOffset, heightStampLoad, loadAsc, loadProject, loadTbLayers, loadWrp, maskOpen, readText, satOpen, type MaskInfo, type Mission, type Objects, type Project, type Terrain } from "./data";
import { groundChanges, type HeightBrush } from "./heightbrush";
import type { Editor } from "./editor";
import { storeFromWrp } from "./store";
import type { ModelLibrary } from "./models";
import { missionName, type ClassFinder } from "./mission";
import { savedRoots } from "./ModelPanel";
import type { ShapeEditor } from "./shapeview";
import { addShapeFiles } from "./ShapesPanel";
import { configCandidates, diskPath, dirOf, joinPath, modelChains, modFolders, nameOf, newFolders, workDrive, workRoot, type MapFiles } from "./mapfiles";
import type { Viewer } from "./viewer";
import type { MissionOptions } from "./ObjectsTab";
import type { Say } from "./messages";
import type { Stage } from "./ui";
import { keyText } from "./keys";
import { mapPathOf, pickFile } from "./maskflow";

export interface MapImportsApp {
	setBusy: (label: string) => void;
	say: Say;
	fail: (e: unknown) => void;
	note: (text: string) => void;
	checkIpc: () => Promise<void>;
	run: (label: string, filters: { name: string; extensions: string[] }[], job: (path: string) => Promise<void>) => Promise<void>;
	viewer: RefObject<Viewer | null>;
	editor: RefObject<Editor | null>;
	heights: RefObject<HeightBrush | null>;
	shapeEd: RefObject<ShapeEditor | null>;
	tbProject: RefObject<Project | null>;
	findClass: RefObject<ClassFinder>;
	scanEnd: RefObject<(() => void)[]>;
	lastLibrary: RefObject<ModelLibrary | undefined>;
	opened: RefObject<number>;
	terrain: Terrain | undefined;
	relative: boolean;
	setRelative: (on: boolean) => void;
	decimals: string;
	newMap: { cells: number; cell: number; x: number; y: number; height: number };
	mission: { path: string; m: Mission } | undefined;
	setMission: (m: { path: string; m: Mission } | undefined) => void;
	projectRoots: string[];
	setProjectRoots: Dispatch<SetStateAction<string[]>>;
	mapSet: Partial<MapFiles>;
	setMapSet: Dispatch<SetStateAction<Partial<MapFiles>>>;
	mapMods: string[];
	useTerrain: (t: Terrain, src: string) => void;
	// Asks what happens to the objects on a new heightmap. Null: cancel.
	askGround: () => Promise<"move" | "keep" | null>;
	loadSat: (path: string, open?: typeof satOpen) => Promise<void>;
	useMask: (path: string, cfg: string, info: MaskInfo) => void;
	mapOpen: () => boolean;
	mayReplace: (what: string) => Promise<boolean>;
	setTick: Dispatch<SetStateAction<number>>;
	goStage: (s: Stage) => void;
}

export function useMapImports(app: MapImportsApp) {
	const { setBusy, say, fail, note, checkIpc, run, viewer, editor, heights, shapeEd, tbProject, findClass, scanEnd, lastLibrary, opened, terrain, relative, setRelative, decimals, newMap, mission, setMission, projectRoots, setProjectRoots, mapSet, setMapSet, mapMods, useTerrain, askGround, loadSat, useMask, mapOpen, mayReplace, setTick, goStage } = app;
	// Add the mod folders of imported models (the nearest folder with a config.cpp above each model, and P:\a3 for vanilla models) to
	// the folders of this project, when the asset folders do not have them yet. Returns a line for the import message.
	// With new folders and `load` (the objects load next), it waits for their scan and gives its library to the editor. So call it before
	// the objects load: they load one time, with all their models, and the import message tells only the models that really did not load.
	// Without `load`, the scan gives its library to the objects that are open, as usual.
	// shortcut: a scan that runs at the call and ends before the scan of the new folders starts gives the old library. The objects then
	// load again with the next library, but the import message can tell models that load later. Wait for a scan of the new list if this occurs.
	const addModelFolders = async (models: string[], load = true) => {
		const files = [...new Map(models.filter(Boolean).map((m) => [m.toLowerCase(), diskPath(m)])).values()];
		const there = await pathsExist(files);
		const { chains, vanilla } = modelChains(files.filter((_, i) => there[i]));
		const dirs = [...new Set(chains.flat())];
		const ok = await pathsExist(dirs.map((d) => joinPath(d, "config.cpp")));
		const has = new Set(dirs.filter((_, i) => ok[i]));
		const found = [...(vanilla ? [`${workRoot()}a3`] : []), ...modFolders(chains, (d) => has.has(d))];
		const add = newFolders(found, [...savedRoots(), ...projectRoots, ...mapMods]);
		if (add.length) {
			// The model panel starts the scan after the next render, and its end calls onScan(false).
			const scanned = new Promise<void>((r) => scanEnd.current.push(r));
			setProjectRoots((r) => [...r, ...add]);
			opened.current++;
			if (load) {
				await scanned;
				if (lastLibrary.current) editor.current!.useLibrary(lastLibrary.current);
			}
		}
		const missing = there.filter((x) => !x).length;
		return `Asset folders: ${add.length ? `added to this project: ${add.join(", ")}` : "no new folders"}${missing ? `. ${missing.toLocaleString()} models are not on the work drive ${workDrive()} (unpack their mods to see them)` : ""}`;
	};
	// Returns a line for the import message when models did not load, else "".
	const showObjects_ = async (o: Objects, name: string) => {
		const ed = editor.current!;
		await ed.setStore(storeFromWrp(o, name));
		const failed = viewer.current!.failed;
		return failed.length ? `${failed.length} models did not load (red boxes). First: ${failed[0].name}: ${failed[0].error}` : "";
	};
	const importText = () =>
		run("Importing objects", [{ name: "Object text", extensions: ["txt"] }], async (p) => {
			const name = p.split(/[\\/]/).pop()!.replace(/\.txt$/i, "");
			const { errors, corner, relative: used } = await editor.current!.importText(await readText(p), name, relative);
			const t = viewer.current!.terrain;
			const parts: string[] = [];
			if (used !== relative) {
				setRelative(used);
				parts.push(used ? "The Z values of the text are above the terrain: the import used Relative z." : "The Z values of the text follow the terrain (above sea level): the import used Absolute z.");
			}
			if (t && (corner[0] !== t.xll || corner[1] !== t.yll)) parts.push(`The text has TB coordinates: the import subtracted ${corner[0]}, ${corner[1]} (the map has no TB corner). The export of the layer adds it again.`);
			if (errors.length) parts.push(`${errors.length} lines not read. First: ${errors[0]}`);
			if (parts.length) say(parts.join(" "), errors.length ? "warning" : "result");
			goStage("objects");
		});
	// A Terragen file (.ter) has no map position. It gets the TB corner 200000, 0.
	// A new heightmap under the open objects. The move of the objects is an undo step.
	const newGround = async (load: () => Promise<Terrain>, src: string) => {
		const [ed, old] = [editor.current!, viewer.current!.terrain];
		const how = old && ed.store.count ? await askGround() : "keep";
		if (!how) return;
		const t = await load();
		useTerrain(t, src);
		if (!old || how === "keep") return;
		const changes = groundChanges(ed.store, old, t);
		if (!changes.length) return;
		ed.store.apply(changes, true);
		ed.pushStep({ label: "Objects to the new ground", changes });
		say(`${changes.length.toLocaleString()} object(s) moved with the ground (${keyText("edit.undo")} gives back their heights).`);
	};
	const openAsc = async () => (!terrain || (await mayReplace("the open heightmap"))) && run("Loading heightmap", [{ name: "Heightmap (ASC, Terragen)", extensions: ["asc", "ter"] }], async (p) => newGround(() => loadAsc(p), p));
	const createMap = async () => {
		if (terrain && !(await ask("Replace the open heightmap with a new flat map?", { title: "New map", kind: "warning" }))) return;
		setBusy("Making the map");
		say("");
		try {
			const m = newMap;
			await newGround(() => newTerrain(m.cells, m.cells, m.cell, m.x, m.y, m.height), "New flat map");
		} catch (e) {
			fail(e);
		} finally {
			setBusy("");
		}
	};
	const exportAsc = async () => {
		const path = await save({ defaultPath: "heightmap.asc", filters: [{ name: "ASC heightmap", extensions: ["asc"] }] });
		if (!path) return;
		setBusy("Writing ASC");
		try {
			await heightExport(path, decimals.trim() === "" ? null : Math.max(0, Math.min(9, Math.round(Number(decimals)))));
		} catch (e) {
			fail(e);
		} finally {
			setBusy("");
		}
	};
	const exportTer = async () => {
		const path = await save({ defaultPath: "heightmap.ter", filters: [{ name: "Terragen heightmap", extensions: ["ter"] }] });
		if (!path) return;
		setBusy("Writing Terragen file");
		try {
			const step = await heightExportTer(path);
			say(`Terragen file written: ${path} (${terrain!.ncols} x ${terrain!.nrows} points, cell ${terrain!.cell} m, height step ${step.toFixed(4)} m).`);
		} catch (e) {
			fail(e);
		} finally {
			setBusy("");
		}
	};
	// Raise or lower the whole heightmap (for example a DEM that cannot go below 0 m). One undo step.
	const [offsetDh, setOffsetDh] = useState(0);
	const applyOffset = async () => {
		const hb = heights.current;
		if (!hb || !offsetDh) return;
		setBusy("Moving the heights");
		try {
			const r = await heightOffset(offsetDh);
			if (r) await hb.finish(r);
		} catch (e) {
			fail(e);
		} finally {
			setBusy("");
		}
	};
	// The Deformer edits of a mission (Terrain tab). One undo step, objects follow when that brush setting is on.
	const importDeformer = () => run("Importing Deformer edits", [{ name: "Mission", extensions: ["sqm"] }], async (p) => say(`${await applyDeformer(p)}.`));
	// Set the Deformer heights of a mission. Gives the result text.
	const applyDeformer = async (p: string) => {
		const hb = heights.current!;
		const r = await heightDeformer(p);
		if (r.rect) await hb.finish(r.rect);
		const f = (v: number) => `${v >= 0 ? "+" : ""}${v.toFixed(2)}`;
		const parts = [r.points ? `${r.points.toLocaleString()} Deformer points: change ${f(r.min)} to ${f(r.max)} m (mean ${f(r.mean)} m)` : "No Deformer points on this map"];
		if (r.outside) parts.push(`${r.outside.toLocaleString()} points are not on the heightmap (a different grid?)`);
		return parts.join(". ");
	};
	// Objects > Import > Mission: read the mission, then the dialog shows the choices (importMission).
	const openMission = () => run("Reading the mission", [{ name: "Mission", extensions: ["sqm"] }], async (path) => setMission({ path, m: await missionRead(path) }));
	const importMission = async (o: MissionOptions) => {
		const { path, m } = mission!;
		setMission(undefined);
		setBusy("Importing the mission");
		say("");
		try {
			const parts: string[] = [];
			let warn = false;
			if (o.deformer) parts.push(await applyDeformer(path));
			const r = await editor.current!.importMission(m, missionName(path), o, findClass.current);
			if (o.hide) parts.push(`Hide Terrain Objects modules: ${r.hidden.toLocaleString()} map objects deleted`);
			if (r.untyped) parts.push(`${r.untyped.toLocaleString()} map objects in the module areas stay: their model is not in the asset folders or has no map type`);
			if (o.objects) parts.push(`${r.added.toLocaleString()} objects in ${r.layers} layers`);
			if (r.byName) parts.push(`${r.byName.toLocaleString()} classes are not in a config: their model is from the class name`);
			if ((warn = !!r.unknown.length)) parts.push(`${r.unknown.length} classes are not in the model list (${r.unknown.slice(0, 5).join(", ")}${r.unknown.length > 5 ? ", ..." : ""}). Their objects get the model after a model scan of their mod folder`);
			const bad = await editor.current!.modelErrors(r.models);
			if (bad.length) parts.push(`${bad.length} models did not load (red boxes). First: ${bad[0].name}: ${bad[0].error}`);
			warn ||= !!bad.length;
			say(`${parts.join(". ")}.`, warn ? "warning" : "result");
			if (o.objects) goStage("objects");
		} catch (e) {
			fail(e);
		} finally {
			setBusy("");
		}
	};
	const loadStamp = async () => {
		const p = await open({ title: "Select the stamp image", multiple: false, directory: false, filters: [{ name: "Height image", extensions: ["png", "bmp"] }] });
		if (typeof p !== "string") return;
		try {
			const [w, h] = await heightStampLoad(p);
			heights.current!.stamp.loaded = `${p.split(/[\\/]/).pop()} (${w} x ${h})`;
			setTick((n) => n + 1);
		} catch (e) {
			fail(e);
		}
	};
	const loadReference = async () => {
		const p = await open({ title: "Select the reference heightmap", multiple: false, directory: false, filters: [{ name: "Heightmap", extensions: ["asc", "ter"] }] });
		if (typeof p !== "string") return;
		try {
			await heights.current!.loadReference(p);
		} catch (e) {
			fail(e);
		}
	};
	const openWrp = async () =>
		(!(terrain || editor.current?.store.count) || (await mayReplace("the open heightmap and all objects"))) &&
		run("Loading WRP", [{ name: "WRP", extensions: ["wrp"] }], async (p) => {
			// The time of each step goes into the log, for reports of a slow load.
			const s = (a: number, b: number) => `${((b - a) / 1000).toFixed(1)} s`;
			const t0 = performance.now();
			const { terrain: t, objects: o } = await loadWrp(p);
			const t1 = performance.now();
			useTerrain(t, p);
			const folders = await addModelFolders(o.models);
			const t2 = performance.now();
			const failed = await showObjects_(o, p.split(/[\\/]/).pop()!);
			const t3 = performance.now();
			note(`WRP loaded: ${o.count.toLocaleString()} objects, ${o.models.length.toLocaleString()} models. Read ${s(t0, t1)}, terrain and asset folders ${s(t1, t2)}, objects and models ${s(t2, t3)}. GPU: ${viewer.current!.gpuName()}`);
			say(failed ? `${folders}. ${failed}` : folders, failed ? "warning" : "result");
			await checkIpc();
		});
	// The map config.cpp of a TB project: the nearest config.cpp with CfgWorlds (see configCandidates) near layers.cfg, the WRP export
	// folder, and the project file, not in a _layers, _wrp, or _data folder when there is one.
	const findMapConfig = async (project: Project, path: string) => {
		const list = configCandidates([project.layersCfg && dirOf(diskPath(project.layersCfg)), project.wrpFolder, dirOf(path)], project.frameName);
		const ok = await pathsExist(list);
		const hits: string[] = [];
		for (const c of list.filter((_, i) => ok[i])) if (/\bclass\s+CfgWorlds\b/i.test(await readText(c))) hits.push(c);
		// A split map can have its world class in the WRP folder too (only worldName): the main folder is the map config.
		return hits.find((c) => !/_(layers|wrp|data)[\\/]config\.cpp$/i.test(c)) ?? hits[0];
	};
	// TB project: the heightmap, the satellite image, the mask, the object layers, and the shape layers of the project. Without objects in
	// the layers, the objects come from the exported WRP. When the WRP is not in the export folder of the project, the user can select it.
	// At the end, a message tells what loaded.
	const openTv4p = async () =>
		(!mapOpen() || (await mayReplace("the open map"))) &&
		run("Loading TB project", [{ name: "Terrain Builder project", extensions: ["tv4p"] }], async (p) => {
			const project = await loadProject(p);
			tbProject.current = project;
			if (!project.heightmap) throw `the project ${project.name} has no imported ASC heightmap`;
			const report: string[] = [];
			const t = await loadAsc(project.heightmap);
			useTerrain(t, project.heightmap);
			report.push(`Heightmap: ${project.heightmap}`);
			if (project.satellite) await loadSat(project.satellite);
			report.push(`Satellite image: ${project.satellite || "the project has none"}`);
			// Without a map config.cpp, look for the one of the project: it gives the other map paths and the mod folders of the map (the
			// asset folders need them for the layer materials). Without one, the TB project gives the WRP and layers.cfg (a game path).
			const config = mapSet.config || (await findMapConfig(project, p));
			const files = config ? { ...mapSet, config } : { ...mapSet, wrp: mapSet.wrp || (project.wrp ?? ""), layersCfg: mapSet.layersCfg || (project.layersCfg ? diskPath(project.layersCfg) : "") };
			if (!mapSet.config) report.push(config ? `Map config.cpp: ${config}` : "Map config.cpp: not found. Set it in Map files (Map folder), so that the asset folders get the mod folders of the map.");
			if (!project.mask) report.push("Mask: the project has none");
			else {
				const cfg = await mapPathOf(files);
				try {
					if (!cfg) throw "layers.cfg of the project is not found. Set layers.cfg in Map files, then use Mask";
					useMask(project.mask, cfg, await maskOpen(project.mask, cfg));
					report.push(`Mask: ${project.mask}`);
				} catch (e) {
					report.push(`Mask: not loaded (${e})`);
				}
			}
			const tb = await loadTbLayers(p, `${workRoot()}TemplateLibs`, t.xll, t.yll);
			if (tb.model.length) {
				const folders = await addModelFolders(tb.models);
				await editor.current!.setTbLayers(tb, [t.xll, t.yll]);
				const failed = viewer.current!.failed;
				report.push(`Objects: ${tb.model.length.toLocaleString()} in the TB layers ${tb.layers.map((l) => `${l.name} (${l.count.toLocaleString()})`).join(", ")}`, folders);
				if (tb.unknown) report.push(`Not loaded: ${tb.unknown.toLocaleString()} objects with a template that is not in the template libraries (${tb.libs.join(", ") || "none"})`);
				if (failed.length) report.push(`${failed.length} models did not load (red boxes). First: ${failed[0].name}: ${failed[0].error}`);
				setMapSet(files);
			} else {
				let wrp = project.wrp ?? (config ? ((await mapPathOf(files, "wrp")) ?? null) : null);
				if (!wrp) {
					const missing = joinPath(project.wrpFolder, `${project.frameName || project.name}.wrp`);
					if (await ask(`The exported WRP of the project is not found:\n${missing}\n\nSelect the WRP to get the objects?`, { title: "TB project", kind: "warning" })) wrp = (await pickFile("Select the WRP of the project", "WRP", ["wrp"], project.wrpFolder || undefined)) ?? null;
					// The selected WRP is the WRP of the map, unless the user set a different one.
					if (wrp && !files.config && !mapSet.wrp) files.wrp = wrp;
				}
				setMapSet(files);
				if (!wrp) report.push("Objects: not loaded (no WRP)");
				else
					try {
						const { objects: o } = await loadWrp(wrp);
						const folders = await addModelFolders(o.models);
						const failed = await showObjects_(o, nameOf(wrp));
						report.push(`Objects: ${o.count.toLocaleString()} from ${wrp}`, folders, ...(failed ? [failed] : []));
					} catch (e) {
						report.push(`Objects: not loaded (${e})`);
					}
			}
			// Each shape layer is one shape group. A new import of the project replaces the groups of the same name.
			const shapeFiles = tb.shapes.flatMap((l) => (["line", "polygon", "point"] as const).map((kind) => ({ f: l.name, r: { kind, shapes: l.shapes.filter(([k]) => k === kind).map(([, x]) => x) } }))).filter((x) => x.r.shapes.length);
			if (shapeFiles.length && shapeEd.current) {
				await addShapeFiles(shapeEd.current, t, shapeFiles, true);
				shapeEd.current.draw();
				report.push(`Shapes: ${tb.shapes.filter((l) => l.shapes.length).map((l) => `${l.name} (${l.shapes.length})`).join(", ")}`);
			}
			for (const e of tb.errors) report.push(`Not read: ${e}`);
			for (const line of report) note(`TB project: ${line}`);
			await message(report.join("\n"), { title: `TB project ${project.name}`, kind: "info" });
		});
	return { addModelFolders, importText, openAsc, createMap, exportAsc, exportTer, offsetDh, setOffsetDh, applyOffset, importDeformer, openMission, importMission, loadStamp, loadReference, openWrp, openTv4p };
}
