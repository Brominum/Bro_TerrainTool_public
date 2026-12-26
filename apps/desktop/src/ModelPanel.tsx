// Model browser: scan the model folders, search the object database, and show one model in the preview.
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Icon } from "./ui";
import { open } from "@tauri-apps/plugin-dialog";
import { dirExists, scanModels, texturesChanged, tmlModels } from "./data";
import { newFolders, workRoot } from "./mapfiles";
import { pref, setPref } from "./pref";
import { buildTree, isRuin, modelKinds, treeRows, type Catalog, type Kind } from "./modeltree";
import vanilla from "./vanilla.json";
import { ModelLibrary, type Model } from "./models";
import { Preview } from "./preview";
import { keyText } from "./keys";

const ROOTS_KEY = "terrainTool.modelRoots";
// Show only this many models, so that the list stays fast.
const LIST_MAX = 500;

// The folders for all projects are kept for the next start as one text, separated with ";". The folders of one project are in its
// project file.
export function savedRoots(): string[] {
	try {
		return (localStorage.getItem(ROOTS_KEY) ?? "").split(";").filter(Boolean);
	} catch {
		return [];
	}
}

function saveRoots(roots: string[]) {
	try {
		localStorage.setItem(ROOTS_KEY, roots.join(";"));
	} catch {
		// The folders are then not kept for the next start.
	}
}

// onPlace gets the model of a plain click: the Objects tab without an active tool places it with the next click in the 3D view.
// Click selection of a list: a click selects one item, Ctrl+click adds or removes one, Shift+click selects the range from the last clicked item.
export function pickClick(list: string[], sel: string[], last: string | undefined, k: string, e: { ctrlKey: boolean; shiftKey: boolean; metaKey?: boolean }): string[] {
	if (e.shiftKey && last && list.includes(last)) {
		const [a, b] = [list.indexOf(last), list.indexOf(k)].sort((x, y) => x - y);
		return [...new Set([...sel, ...list.slice(a, b + 1)])];
	}
	if (e.ctrlKey || e.metaKey) return sel.includes(k) ? sel.filter((x) => x !== k) : [...sel, k];
	return [k];
}

// onShow gets the name of the model in the preview (the last clicked model: placement uses it).
// onPick gets the selected models (Shift or Ctrl+click), for the recipe of the fill and the brushes.
// projectRoots: the folders of the open project (in its project file). The panel scans them with the folders for all projects.
// onProjectRoots gets the new project folders after a change in the asset folders dialog.
// onScan gets true when a scan starts and false when it ends (after onLibrary).
// mapRoots: the mod folders of the map files (see mapfiles.ts). The scan reads them too, but they are not kept with the folders of
// the user (not for the next start, not in the project file): they come from the map files of the open project.
// foldersOpen shows the asset folders dialog. It shows also when the panel is hidden, so that the user can set the folders before a map opens.
export function ModelPanel({ enabled, onLibrary, onScan, onPlace, onShow, onPick, onKeys, onKinds, projectRoots, onProjectRoots, mapRoots = [], foldersOpen, onCloseFolders, onTml }: { onTml: (models: string[]) => Promise<string>; onScan?: (running: boolean) => void; onKeys?: (keys: string[], mods: Catalog, paths: string[]) => void; onKinds?: (kinds: Map<string, Kind>) => void; enabled: boolean; onLibrary: (l: ModelLibrary) => void; onPlace: (model: string) => void; onShow?: (model: string) => void; onPick?: (models: string[]) => void; projectRoots: string[]; onProjectRoots: (roots: string[]) => void; mapRoots?: string[]; foldersOpen: boolean; onCloseFolders: () => void }) {
	const canvas = useRef<HTMLCanvasElement>(null);
	const preview = useRef<Preview>(null);
	const library = useRef(new ModelLibrary());
	// The preview has its own library: the textures of the 3D view library keep no pixels after their upload (see ModelLibrary.upload).
	const previewLib = useRef(new ModelLibrary());
	const [roots, setRoots] = useState(savedRoots);
	// The folders of the user, of the project, and of the map files for the scan that runs (refs: a scan can start from an older render).
	const rootsRef = useRef(roots);
	const projectRef = useRef(projectRoots);
	const mapRef = useRef<string[]>([]);
	const own = newFolders(projectRoots, roots);
	const extra = newFolders(mapRoots, [...roots, ...own]);
	const scanList = () => {
		const p = newFolders(projectRef.current, rootsRef.current);
		return [...rootsRef.current, ...p, ...newFolders(mapRef.current, [...rootsRef.current, ...p])];
	};
	// One scan at a time: a request during a scan runs after it (a full scan when one of the requests was full).
	const running = useRef(false);
	const again = useRef<boolean | null>(null);
	const [keys, setKeys] = useState<string[]>([]);
	// Game path of each key, and the catalog of the mod folders (see modeltree.ts).
	const [paths, setPaths] = useState<string[]>([]);
	const [mods, setMods] = useState<Catalog>({ cats: {}, subs: {}, entries: [] });
	// The open branches of the tree.
	const [openIds, setOpenIds] = useState(new Set<string>());
	const [dups, setDups] = useState<[string, string[]][]>([]);
	const [textures, setTextures] = useState(0);
	const [search, setSearch] = useState("");
	// Kind filter (see modelKinds): all, trees, bushes, or rocks.
	const [kind, setKind] = useState<"" | Kind>("");
	// Hide ruins: the classes (or the models without a class) with "ruin" in the name.
	const [noRuins, setNoRuins] = useState(() => pref("noRuins", "0") === "1");
	const [busy, setBusy] = useState(false);
	const [model, setModel] = useState<Model>();
	const [picked, setPicked] = useState<string[]>([]);
	const [error, setError] = useState("");
	// The floating preview closes with its ✕ and opens again with the next model click.
	const [closed, setClosed] = useState(false);
	// Scan the kept folders at the start. At the first start (no folders kept yet), use P:\a3 (the extracted game data) when it exists.
	useEffect(() => {
		if (!enabled) return;
		let first = false;
		try {
			first = localStorage.getItem(ROOTS_KEY) === null;
		} catch {
			// No storage: not the first start.
		}
		if (first) dirExists(`${workRoot()}a3`).then((ok) => void (ok && scan([`${workRoot()}a3`])), () => {});
		else if (roots.length) scan(roots);
	}, []);
	// Scan again when the project folders or the mod folders of the map change the folder list (for example another project or another
	// map config.cpp).
	const projectKey = projectRoots.join(";").toLowerCase();
	const mapKey = mapRoots.join(";").toLowerCase();
	useEffect(() => {
		const before = scanList().join(";").toLowerCase();
		projectRef.current = projectRoots;
		mapRef.current = mapRoots;
		if (enabled && scanList().join(";").toLowerCase() !== before) scan(null);
	}, [projectKey, mapKey]);
	useEffect(() => {
		preview.current = new Preview(canvas.current!);
		// Test hook for scripts in a browser without Tauri.
		Object.assign(window, { terrainPreview: preview.current });
	}, []);
	const tree = useMemo(() => buildTree(keys, paths, [mods, vanilla as Catalog]), [keys, paths, mods]);
	const kinds = useMemo(() => modelKinds(keys, paths, [mods, vanilla as Catalog]), [keys, paths, mods]);
	useEffect(() => onKinds?.(kinds), [kinds]);
	const view = useMemo(() => treeRows(tree, openIds, (l) => (!kind || kinds.get(l.key) === kind) && !(noRuins && isRuin(l)), search, LIST_MAX), [tree, openIds, search, kind, kinds, noRuins]);
	// The shown models in their order, for Shift+click (a model with more than one class is there one time).
	const found = useMemo(() => [...new Set(view.leaves.map((l) => l.key))], [view]);
	const toggle = (id: string) => setOpenIds((o) => {
		const n = new Set(o);
		if (!n.delete(id)) n.add(id);
		return n;
	});
	// Keep the folders of the user (null: no change) and scan them with the mod folders of the map. A scan with no folders gives an
	// empty database. The scan lists only the folders that changed after the last scan (the scan cache of the core). `full` lists
	// all folders again.
	const scan = async (list: string[] | null, full = false) => {
		if (list) {
			rootsRef.current = list;
			setRoots(list);
			saveRoots(list);
		}
		if (running.current) {
			again.current = (again.current ?? false) || full;
			return;
		}
		running.current = true;
		onScan?.(true);
		setBusy(true);
		setError("");
		try {
			for (let f = full; ; ) {
				const r = await scanModels(scanList(), f);
				// A request came during the scan (for example the folders of a project that opens): scan again first. The views get only
				// the library of the last scan, so the objects do not load two times.
				if (again.current !== null) {
					f = again.current;
					again.current = null;
					continue;
				}
				// A new library for each scan, so that the 3D view loads the models again, and the textures that changed on the disk.
				const changed = new Set(await texturesChanged());
				library.current = new ModelLibrary(library.current, changed);
				const oldPreview = previewLib.current;
				previewLib.current = new ModelLibrary(oldPreview, changed);
				oldPreview.dispose();
				setKeys(r.keys);
				onKeys?.(r.keys, r.catalog, r.paths);
				setPaths(r.paths);
				setMods(r.catalog);
				setError(r.notes.length ? `Configs: ${r.notes.slice(0, 5).join("; ")}${r.notes.length > 5 ? ` (and ${r.notes.length - 5} more)` : ""}` : "");
				setDups(r.duplicates);
				setTextures(r.textures);
				onLibrary(library.current);
				break;
			}
		} catch (e) {
			setError(String(e));
		} finally {
			running.current = false;
			setBusy(false);
			onScan?.(false);
		}
	};
	// Set the folders for all projects and the project folders, then scan one time.
	const setFolders = (all: string[], project: string[]) => {
		projectRef.current = project;
		onProjectRoots(project);
		scan(all);
	};
	const addFolders = async () => {
		const f = await open({ title: "Select asset folders", directory: true, multiple: true });
		const add = (Array.isArray(f) ? f : f ? [f] : []).filter((x) => ![...roots, ...projectRoots].some((r) => r.toLowerCase() === x.toLowerCase()));
		if (add.length) setFolders([...roots, ...add], projectRoots);
	};
	// Import TML: the mod folders of the models in TB template libraries become folders of this project (onTml).
	const importTml = async () => {
		const f = await open({ title: "Select TB template libraries", multiple: true, defaultPath: `${workRoot()}TemplateLibs`, filters: [{ name: "TB template library", extensions: ["tml"] }] });
		const files = Array.isArray(f) ? f : f ? [f] : [];
		if (!files.length) return;
		try {
			setError(await onTml(await tmlModels(files)));
		} catch (e) {
			setError(String(e));
		}
	};
	const click = (key: string, e: { ctrlKey: boolean; shiftKey: boolean; metaKey: boolean }) => {
		const p = pickClick(found, picked, model?.name, key, e);
		setPicked(p);
		onPick?.(p);
		show(key);
		// A plain click starts the placement (as in 3DEN). Ctrl and Shift select more models.
		if (!e.ctrlKey && !e.shiftKey && !e.metaKey) onPlace(key);
	};
	const lastShow = useRef("");
	const show = async (key: string) => {
		lastShow.current = key;
		const m = await previewLib.current.model(key);
		// A slow model of an earlier click.
		if (lastShow.current !== key) return;
		setModel(m);
		setClosed(false);
		onShow?.(key);
		preview.current!.show(m);
	};
	return (
		<div className="panel">
			<div className="muted">{keys.length} models, {textures} textures{busy ? ", scanning..." : ""}</div>
			{error && <div className="error">{error}</div>}
			<input placeholder="Search model name" value={search} onChange={(e) => setSearch(e.target.value)} />
			<div className="row pages" role="radiogroup" aria-label="Model kind">
				{([["", "All"], ["tree", "Trees"], ["bush", "Bushes"], ["rock", "Rocks"]] as const).map(([k, label]) => (
					<button key={k} role="radio" aria-checked={kind === k} className={kind === k ? "on" : ""} onClick={() => setKind(k)} title={k ? `Only the ${label.toLowerCase()}: the map type of the model (P3D) or the editor subcategory of its class` : "All models"}>{label}</button>
				))}
			</div>
			<label title="Hide the objects with 'ruin' in the class name. For a model without a class: in the file name."><input type="checkbox" checked={noRuins} onChange={(e) => (setNoRuins(e.target.checked), setPref("noRuins", e.target.checked ? "1" : "0"))} />Hide ruins</label>
			<ul className="list tree" title="Source, category, subcategory, then the objects (display name, class name, and model). Click shows a model. Ctrl+click and Shift+click select more models (object fill, settlement). The search finds display names, class names, and model names.">
				{view.rows.map((row, i) =>
					row.branch ? (
						<li key={row.branch.id} className="branch" style={{ paddingLeft: 4 + row.depth * 12 }} onClick={() => toggle(row.branch!.id)}>
							<Icon name={row.open ? "arrow-down-s-line" : "arrow-right-s-line"} /> {row.branch.label} <span className="muted">({row.count})</span>
						</li>
					) : (
						<li key={`${row.leaf!.cls}|${row.leaf!.key}|${i}`} className={model?.name === row.leaf!.key ? "active" : picked.includes(row.leaf!.key) ? "picked" : ""} style={{ paddingLeft: 16 + row.depth * 12 }} onClick={(e) => click(row.leaf!.key, e)} title={`${row.leaf!.name}\n${row.leaf!.cls || "no class"}\n${row.leaf!.key}`}>
							{row.leaf!.name} {row.leaf!.cls && <span className="muted">{row.leaf!.cls}</span>}
						</li>
					),
				)}
				{view.more && <li className="muted">More than {LIST_MAX} models: type more of the name.</li>}
			</ul>
			<div className="preview-float" style={{ display: model && !closed ? "flex" : "none" }}>
				<div className="row">
					<b className="name" title={model?.name}>{model?.name.split(/[\\/]/).pop()!.replace(/\.p3d$/i, "")}</b>
					<button className="icon" title="Close the preview (the next model click opens it again)" onClick={() => setClosed(true)}><Icon name="close-line" /></button>
				</div>
				<canvas ref={canvas} className="preview" />
			{model && !model.error && !model.empty && <div className="muted">Objects tab: click in the view to place it (Shift+click: place more). {keyText("tool.turn")} or Alt+wheel turns it, {keyText("tool.cancel")} stops.</div>}
			{model && (
				<div className="muted info">
					{model.error ? <span className="error">{model.error}</span> : model.empty ? "No visual LOD. The model shows nothing." : `${model.triangles} triangles, ${model.materials.length} textures`}
					{model.missing.map((t) => <div key={t} className="error">Missing: {t}</div>)}
				</div>
			)}
			</div>
			{foldersOpen && createPortal(
				<div className="dialog-back" onClick={onCloseFolders}>
					<div className="dialog asset-folders" role="dialog" aria-label="Asset folders" onClick={(e) => e.stopPropagation()}>
						<b>Asset folders</b>
						<div className="muted">The folders that the tool scans for all assets: models (P3D), textures, materials (RVMAT), and configs. Add P:\a3 and the mod folders of all assets that the map uses, also the ground textures of layers.cfg. Always on: the tool always scans the folder. Always off: the project file keeps the folder. An import (TB project or WRP) and Import TML add the mod folders of their models to this project.</div>
						<table className="folder-table">
							<thead>
								<tr><th>Folder</th><th title="On: the tool always scans the folder (all projects). Off: the project file keeps the folder, and the tool scans it only for this project.">Always</th><th /></tr>
							</thead>
							<tbody>
								{[...roots.map((r) => [r, "all"] as const), ...own.map((r) => [r, "project"] as const)].map(([r, scope]) => (
									<tr key={r}>
										<td className="path-value selectable" title={r}>{r}</td>
										<td className="center"><input type="checkbox" checked={scope === "all"} disabled={!enabled || busy} aria-label={`Always scan ${r}`} title="On: the tool always scans the folder (all projects). Off: the project file keeps the folder, and the tool scans it only for this project." onChange={(e) => (e.target.checked ? setFolders([...roots, r], projectRoots.filter((x) => x !== r)) : setFolders(roots.filter((x) => x !== r), [...projectRoots, r]))} /></td>
										<td><button className="icon" disabled={!enabled || busy} title="Remove this folder" onClick={() => (scope === "all" ? setFolders(roots.filter((x) => x !== r), projectRoots) : setFolders(roots, projectRoots.filter((x) => x !== r)))}><Icon name="close-line" /></button></td>
									</tr>
								))}
								{extra.map((r) => (
									<tr key={r} title={`${r}\nA mod folder of the map files (Map tab): the folder with the config.cpp of the map config, the WRP, the layers, or the roads. Only for this project: the tool does not keep it with your folders.`}>
										<td className="path-value">{r}</td>
										<td className="muted center">Map files</td>
										<td />
									</tr>
								))}
								{!roots.length && !own.length && !extra.length && <tr><td className="muted">No asset folders</td></tr>}
							</tbody>
						</table>
						<div className="muted" title={dups.length ? `File names in more than one folder:\n${dups.slice(0, 30).map(([k, files]) => `${k}: ${files.join(", ")}`).join("\n")}${dups.length > 30 ? `\n(and ${dups.length - 30} more)` : ""}` : undefined}>
							{keys.length} models, {textures} textures{dups.length ? `, ${dups.length} file names in more than one folder (the model list shows each file)` : ""}{busy ? ", scanning..." : ""}
						</div>
						{error && <div className="warn">{error}</div>}
						<div className="row">
							<button disabled={!enabled || busy} onClick={addFolders} title="Add folders for all projects. The tool scans them now, and at each start it scans the folders that changed."><Icon name="folder-add-line" /> Add folder</button>
							<button disabled={!enabled || busy} onClick={importTml} title="Add the mod folders of the models in TB template libraries (.tml) to this project, as an import does. Use this to get the libraries of a TB project."><Icon name="file-list-3-line" /> Import TML</button>
							<button disabled={!enabled || busy || !(roots.length + own.length + extra.length)} onClick={() => scan(roots, true)} title="Scan all folders again, and load the models and the changed textures again. The usual scan (at each start) reads only the folders that changed. Use this when a new model does not show, or after a change of a model or a texture."><Icon name="refresh-line" /> {busy ? "Scanning..." : "Rescan"}</button>
							<span className="spacer" />
							<button onClick={onCloseFolders}>Close</button>
						</div>
					</div>
				</div>,
				document.body,
			)}
		</div>
	);
}
