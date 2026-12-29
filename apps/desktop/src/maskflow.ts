// The mask of the map: the source mask image and layers.cfg, the compare of their colors, the changes of the colors, and RoadsLib.cfg.
// The app gives its state and its functions (MaskFlowApp).
import { useEffect, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from "react";
import { ask, open, save } from "@tauri-apps/plugin-dialog";
import { pathsExist, maskExport, maskBuild, maskCheck, maskDropImage, maskEdited, maskLoadCfg, maskLoadImage, maskRemap, maskRemapLayers, maskSetPalette, readText, type CfgInfo, type ColorMove, type MaskCheck, type MaskInfo, type Project } from "./data";
import type { ShapeEditor } from "./shapeview";
import { expandIncludes } from "./cfginclude";
import { resolveMapFiles, samePath, type MapFiles, type Resolved } from "./mapfiles";
import { paletteMap } from "./ground";
import type { MaskView } from "./maskview";
import type { Say } from "./messages";
import type { ConfigDoc } from "./configdoc";
import { readConfig } from "./mapconfig";

// A file dialog for one file. Undefined: cancel.
export const pickFile = async (title: string, name: string, extensions: string[], defaultPath?: string) => {
	const f = await open({ title, multiple: false, directory: false, defaultPath, filters: [{ name, extensions }] });
	return typeof f === "string" ? f : undefined;
};

// A map path (layers.cfg or the WRP) of map files before the map config.cpp is open (it can come from newRoadsShape or worldName of
// config.cpp), when it exists.
export const mapPathOf = async (files: Partial<MapFiles>, key: "layersCfg" | "wrp" = "layersCfg") => {
	const read = async (p: string) => ((await pathsExist([p]))[0] ? readText(p) : null);
	const main = files.config ? await read(files.config) : null;
	const c = files.config && main !== null ? readConfig((await expandIncludes(files.config, main, read)).text) : undefined;
	const path = resolveMapFiles(files, c).files[key];
	return path && (await pathsExist([path]))[0] ? path : undefined;
};

export interface MaskFlowApp {
	busy: string;
	setBusy: (label: string) => void;
	say: Say;
	fail: (e: unknown) => void;
	opened: RefObject<number>;
	maskView: RefObject<MaskView | null>;
	shapeEd: RefObject<ShapeEditor | null>;
	configDoc: RefObject<ConfigDoc | null>;
	tbProject: RefObject<Project | null>;
	cfgPath: RefObject<string | null>;
	mask: MaskInfo | undefined;
	setMask: (m: MaskInfo) => void;
	mapRes: Resolved;
	mapExists: Record<string, boolean>;
	mapReady: boolean;
	mapRoadsLib: string;
	setCfgRev: Dispatch<SetStateAction<number>>;
	// The palette changed: the new index of each old index, null when the layer is gone.
	onPalette: (map: (number | null)[]) => void;
}

export function useMaskFlow(app: MaskFlowApp) {
	const { busy, setBusy, say, fail, opened, maskView, shapeEd, configDoc, tbProject, cfgPath, mask, setMask, mapRes, mapExists, mapReady, mapRoadsLib, setCfgRev, onPalette } = app;
	// Mask import in two parts: the source mask image and layers.cfg. Both stay in the core until the next load (see mask_src.rs).
	const [maskSrc, setMaskSrc] = useState<{ path: string; width: number; height: number }>();
	const [cfgInfo, setCfgInfo] = useState<CfgInfo>();
	// The open remap dialog (image colors that are not in layers.cfg), and the open clean dialog.
	const [remap, setRemap] = useState<MaskCheck>();
	// Goes up with each color check, so that the remap dialog starts again with the new colors.
	const remapRev = useRef(0);
	const [cleanOpen, setCleanOpen] = useState(false);
	// A new mask image is in the core, and the mask is not made from it yet: the source of the open mask, to go back to it.
	const back = useRef<{ src: typeof maskSrc } | undefined>(undefined);
	const [newCfgOpen, setNewCfgOpen] = useState(false);
	const [layerRemapOpen, setLayerRemapOpen] = useState(false);
	// The layers of a new palette can have other indices: the settings of the tools follow them.
	const paletteChanged = (now: MaskInfo) => {
		const map = mask ? paletteMap(mask, now) : [];
		if (map.some((m, i) => m !== i)) onPalette(map);
	};
	// The user stops before the mask is made from a new mask image (Cancel): the open mask stays, and its source image is the source again.
	const dropImage = async () => {
		const b = back.current;
		if (!b) return;
		back.current = undefined;
		setMaskSrc(b.src);
		await maskDropImage();
	};
	// Make the mask of the painter from the source image and layers.cfg. Paint changes of the open mask go away, so the user agrees first.
	const buildMask = async () => {
		if (await maskEdited()) {
			if (!(await ask("The open mask has paint changes. Make the mask again from the mask image? The paint changes go away.", { title: "Terrain Tool", kind: "warning" }))) return dropImage();
		}
		const info = await maskBuild();
		back.current = undefined;
		paletteChanged(info);
		setMask(info);
		maskView.current!.setMask(info);
		opened.current++;
		const notes = [];
		if (info.inexact) notes.push(`${info.inexact} pixels were not an exact palette color. They got the nearest color.`);
		if (notes.length) say(notes.join(" "), "warning");
	};
	// Show a mask that the core opened with its layers.cfg (maskOpen).
	const useMask = (path: string, cfg: string, info: MaskInfo) => {
		cfgPath.current = cfg;
		setMaskSrc({ path, width: info.width, height: info.height });
		setCfgInfo({ colors: info.colors, names: info.names, warnings: info.warnings });
		setMask(info);
		maskView.current!.setMask(info);
	};
	// Compare the image colors with layers.cfg. All colors match: make the mask. Other colors: open the remap dialog.
	const checkMask = async () => {
		const c = await maskCheck();
		remapRev.current++;
		setRemap(c.unknown.length ? c : undefined);
		if (!c.unknown.length) await buildMask();
	};
	const job = async (label: string, f: () => Promise<void>) => {
		setBusy(label);
		say("");
		try {
			await f();
		} catch (e) {
			fail(e);
		} finally {
			setBusy("");
		}
	};
	// Read layers.cfg (a new path of the map files, or the same file again). The mask is made again only when the palette changed.
	// The tool asks before paint changes go away. Returns the notes for the user.
	const readCfg = async (path: string): Promise<string[]> => {
		const info = await maskLoadCfg(path);
		const changed = !cfgPath.current || !samePath(cfgPath.current, path);
		cfgPath.current = path;
		if (changed) opened.current++;
		setCfgInfo(info);
		const notes = info.warnings.map((w) => `layers.cfg: ${w}`);
		const same = !!mask && info.colors.length === mask.colors.length && info.colors.every((c, i) => c.every((v, j) => v === mask.colors[i][j]) && info.names[i] === mask.names[i]);
		if (maskSrc && !same) await checkMask();
		else if (mask && !same) notes.push("The palette of layers.cfg changed, but there is no mask image to make the mask again.");
		return notes;
	};
	// layers.cfg of the map files loads when its path changes. Not during a job: the project load reads it with the mask.
	const triedCfg = useRef("");
	const mapLayersCfg = mapRes.files.layersCfg;
	useEffect(() => {
		if (busy || !mapReady || !mapLayersCfg || !mapExists[mapLayersCfg] || (cfgPath.current && samePath(cfgPath.current, mapLayersCfg)) || triedCfg.current === mapLayersCfg) return;
		triedCfg.current = mapLayersCfg;
		job("Loading layers.cfg", async () => {
			const notes = await readCfg(mapLayersCfg);
			if (notes.length) say(notes.join(" "), "warning");
		});
	}, [mapLayersCfg, mapExists, busy, mapReady]);
	// RoadsLib.cfg of the roads folder loads when its path changes.
	const triedRoads = useRef("");
	useEffect(() => {
		const se = shapeEd.current;
		if (busy || !mapReady || !se || !mapRoadsLib || !mapExists[mapRoadsLib] || samePath(se.roadsPath, mapRoadsLib) || triedRoads.current === mapRoadsLib) return;
		triedRoads.current = mapRoadsLib;
		se.loadRoads(mapRoadsLib).then((w) => (se.draw(), w.length && say(`RoadsLib.cfg: ${w.join(" ")}`, "warning")), (e) => say(`RoadsLib.cfg: ${e}`, "error"));
	}, [mapRoadsLib, mapExists, busy, mapReady]);
	// Read the open layers.cfg and the map config.cpp again from the disk (for changes in a different editor).
	const reloadCfg = () =>
		job("Reading layers.cfg and config.cpp again", async () => {
			const path = cfgPath.current;
			if (!path) throw "No layers.cfg is open";
			const notes = await readCfg(path);
			triedCfg.current = triedRoads.current = "";
			// The ground detail uses the config text of the Config tab. Read it again too, when it has no changes of the tool.
			const doc = configDoc.current;
			if (doc?.path && !doc.dirty) await doc.load(doc.path);
			else if (doc?.dirty) notes.push("The Config tab has changes that are not saved: the 3D view uses them, not the files.");
			setCfgRev((r) => r + 1);
			if (notes.length) say(notes.join(" "), "warning");
		});
	// Load the source mask image (PNG or BMP). The file dialog starts at the mask of the TB project.
	const openMaskImage = async () => {
		const path = await pickFile("Select the source mask", "Mask image", ["png", "bmp"], tbProject.current?.mask || undefined);
		if (!path) return;
		await job("Loading mask image", async () => {
			if (mask) back.current ??= { src: maskSrc };
			try {
				const info = await maskLoadImage(path);
				setMaskSrc({ path, width: info.width, height: info.height });
				if (cfgInfo) return await checkMask();
				say(`The mask image has ${info.colors} colors. Set layers.cfg on the Map tab (Map files), or make a new layers.cfg (Paint tab, layers.cfg, New), to make the mask.`, "warning");
			} catch (e) {
				await dropImage();
				throw e;
			}
		});
	};
	const cancelRemap = () => {
		setRemap(undefined);
		say(`${mask ? "The open mask stays" : "The mask is not made"}. To compare the colors again, open the mask image again (Map tab, Mask).`, "warning");
		dropImage().catch(fail);
	};
	const cancelClean = () => {
		setCleanOpen(false);
		dropImage().catch(fail);
	};
	const applyRemap = (moves: ColorMove[]) =>
		job("Changing the mask colors", async () => {
			await maskRemap(moves);
			setRemap(undefined);
			await buildMask();
		});
	// Group the colors of the mask image, then compare them with layers.cfg again (the remap dialog shows the new colors).
	const applyGroup = (moves: ColorMove[]) =>
		job("Grouping the mask colors", async () => {
			await maskRemap(moves);
			await checkMask();
		});
	const applyLayerRemap = (map: number[]) =>
		job("Changing the mask layers", async () => {
			const r = await maskRemapLayers(map);
			setLayerRemapOpen(false);
			if (r) maskView.current!.maskChanged(r);
		});
	// After a save of the Config tab: the open mask gets the palette of the saved layers.cfg. Each pixel keeps its layer. A color check of
	// the mask image is not necessary. Returns a note for the user, or "".
	const cfgSaved = async (): Promise<string> => {
		const path = cfgPath.current;
		if (!path || !configDoc.current?.layersPath || !samePath(path, configDoc.current.layersPath)) return "";
		const info = await maskLoadCfg(path);
		setCfgInfo(info);
		const mv = maskView.current!;
		const old = mask ?? { names: [], colors: [] };
		const map = paletteMap(old, info);
		const keep = map.length === info.colors.length && map.every((m, i) => m === i);
		if (!mask || (keep && info.colors.every((c, i) => c.join() === old.colors[i].join() && info.names[i] === old.names[i]))) return "";
		const next = await maskSetPalette(map);
		const name = mask.names[mv.color];
		mv.info = next;
		mv.color = Math.max(0, next.names.indexOf(next.names[map[mv.color] ?? 0] ?? name));
		paletteChanged(next);
		// The core made the mask again when an index changed. Its undo steps are gone.
		if (map.some((m, i) => m !== i)) mv.setMaskSize(next);
		setMask(next);
		opened.current++;
		return "The mask has the new layers and colors: save the project too.";
	};
	// After the save of a new layers.cfg: change the image colors to the group colors, then read layers.cfg (it makes the mask).
	const newCfgSaved = (path: string, moves: ColorMove[]) =>
		job("Reading the new layers.cfg", async () => {
			setNewCfgOpen(false);
			await maskRemap(moves);
			const notes = await readCfg(path);
			say([...notes, "Select a texture for each layer (Config tab, Ground)."].join(" "), notes.length ? "warning" : "result");
		});
	const applyClean = (moves: ColorMove[]) =>
		job("Cleaning the mask", async () => {
			const n = await maskRemap(moves);
			setCleanOpen(false);
			if (cfgInfo) await checkMask();
			else say(`${n} pixels changed. The mask image is in memory. To save it, use Mask PNG in the Export tab (Single files).`);
		});
	const exportMask = async () => {
		const path = await save({ defaultPath: "mask.png", filters: [{ name: "PNG", extensions: ["png"] }] });
		if (!path) return;
		setBusy("Writing mask");
		try {
			await maskExport(path);
		} catch (e) {
			fail(e);
		} finally {
			setBusy("");
		}
	};
	return { maskSrc, cfgInfo, remap, setRemap, remapRev, cleanOpen, setCleanOpen, newCfgOpen, setNewCfgOpen, layerRemapOpen, setLayerRemapOpen, useMask, triedCfg, triedRoads, reloadCfg, openMaskImage, applyRemap, applyGroup, applyLayerRemap, newCfgSaved, cfgSaved, applyClean, exportMask, cancelRemap, cancelClean };
}
