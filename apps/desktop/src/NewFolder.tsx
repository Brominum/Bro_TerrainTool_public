// Dialog: make the mod folder of a new map (see newmap.ts). It writes only new files. Then the map files of the project use the folder.
import { open } from "@tauri-apps/plugin-dialog";
import { useEffect, useMemo, useState } from "react";
import type { ConfigDoc } from "./configdoc";
import type { CfgDoc } from "./cfgtext";
import { groundTextures, makeFolder, pathsExist, readBytes, writeBytes } from "./data";
import { copyFiles, type GroundTexture } from "./ground";
import { diskPath, gamePath, joinPath, onP, workDrive, workRoot } from "./mapfiles";
import { AMBIENT, newMapState, PARENTS, roadsLib, SETS, specProblem, type NewMapSpec } from "./newmap";
import { pref, setPref } from "./pref";
import { Btn, NumInput } from "./ui";

export function NewFolderDialog({ doc, size, onDone, onCancel }: { doc: ConfigDoc; size: number; onDone: (config: string, message: string) => void; onCancel: () => void }) {
	const [s, setS] = useState<NewMapSpec>(() => ({ parent: pref("newMapParent", workRoot()), name: "", title: "", author: pref("newMapAuthor", ""), world: "CAWorld", size, latitude: 35, longitude: 0, set: "enoch", ambient: "Enoch" }));
	const [textures, setTextures] = useState<GroundTexture[]>([]);
	const [docs, setDocs] = useState<CfgDoc[]>([]);
	const [busy, setBusy] = useState(false);
	const [err, setErr] = useState("");
	useEffect(() => {
		groundTextures().then(setTextures, (e) => setErr(String(e)));
		doc.vanillaDocs().then(setDocs);
	}, []);
	const set = (p: Partial<NewMapSpec>) => (setS({ ...s, ...p }), setErr(""));
	const root = joinPath(s.parent, s.name);
	const problem = specProblem(s) || (onP(root) ? "" : `The folder must be on the work drive ${workDrive()}, or the game paths are wrong.`);
	const made = useMemo(() => (problem ? undefined : newMapState(s, gamePath(root), textures, doc.vanilla, docs)), [s, textures, docs, problem]);
	const enc = new TextEncoder();
	const texts: [string, string][] = made
		? [
				[joinPath(root, "config.cpp"), made.state.text],
				...(made.state.layers ? ([[joinPath(root, "data\\layers.cfg"), made.state.layers]] as [string, string][]) : []),
				[joinPath(root, "data\\roads\\RoadsLib.cfg"), roadsLib()],
				...made.state.copies.map((c): [string, string] => [diskPath(c.material), c.rvmat]),
			]
		: [];
	const copies = made?.state.copies.flatMap(copyFiles).map((c) => ({ from: diskPath(c.from), to: diskPath(c.to) })) ?? [];
	const make = async () => {
		setBusy(true);
		try {
			const all = [...texts.map((t) => t[0]), ...copies.map((c) => c.to)];
			const there = (await pathsExist(all)).flatMap((ok, i) => (ok ? [all[i]] : []));
			if (there.length) throw `These files are on the disk already: ${there.join(", ")}. The tool does not write over them. Use a different name, or use Map folder for a map that you have.`;
			for (const d of ["", "data", "data\\layers", "data\\roads"]) await makeFolder(d ? joinPath(root, d) : root);
			for (const c of copies) await writeBytes(c.to, await readBytes(c.from));
			for (const [p, t] of texts) await writeBytes(p, enc.encode(t));
			setPref("newMapParent", s.parent);
			setPref("newMapAuthor", s.author);
			onDone(joinPath(root, "config.cpp"), `Made ${root} with ${all.length} files. Not made: icon_ca.paa, picturemap_ca.paa, and ui_${s.name.toLowerCase()}_ca.paa (pictures), and the WRP, the tiles, and the roads (Export tab).`);
		} catch (e) {
			setErr(String(e));
			setBusy(false);
		}
	};
	const browse = async () => {
		const d = await open({ title: "Select the folder for the new map folder", directory: true, multiple: false, defaultPath: s.parent || undefined });
		if (typeof d === "string") set({ parent: d });
	};
	const text = (label: string, key: "name" | "title" | "author", help: string, hint?: string) => (
		<label className="field-row" title={help}>{label} <input value={s[key]} placeholder={hint} onChange={(e) => set({ [key]: e.target.value })} /></label>
	);
	return (
		<div className="dialog-back" onClick={busy ? undefined : onCancel}>
			<div className="dialog new-folder" role="dialog" aria-label="New map folder" onClick={(e) => e.stopPropagation()}>
				<b>New map folder</b>
				<div className="muted">Make the mod folder of a new map: config.cpp, layers.cfg, the first ground textures with their surfaces and clutter, and RoadsLib.cfg. You can change all of it later in the Config tab.</div>
				<label className="field-row" title="The new map folder goes into this folder (for example P:\bromine)">
					In folder <input value={s.parent} onChange={(e) => set({ parent: e.target.value })} />
					<button onClick={browse} title="Select the folder">…</button>
				</label>
				{text("Map name", "name", "The name of the folder, the world class, and the WRP. Start with your tag. It must be different from the names of all other maps.", "bro_newmap")}
				{text("Title", "title", "The name of the map in the game")}
				{text("Author", "author", "The author of the map")}
				<label className="field-row" title="The size of the map in meters. It must be the size of the terrain.">Map size m <NumInput value={s.size} step={1024} min={1} onChange={(v) => set({ size: v })} /></label>
				<label className="field-row" title="Degrees, negative for the south. The sun and the shadows come from it. The tool writes the sign that the game uses.">Latitude <NumInput value={s.latitude} step={1} min={-90} max={90} onChange={(v) => set({ latitude: v })} /></label>
				<label className="field-row" title="Degrees, negative for the west. It also gives mapZone.">Longitude <NumInput value={s.longitude} step={1} min={-180} max={180} onChange={(v) => set({ longitude: v })} /></label>
				<label className="field-row" title="The map gets each value that it does not set (light, weather, clutter) from this world. CAWorld has no airport and no names.">
					Parent world
					<select value={s.world} onChange={(e) => set({ world: e.target.value })}>{PARENTS.map((p) => <option key={p}>{p}</option>)}</select>
				</label>
				<label className="field-row" title="The first layers of layers.cfg, with copies of the vanilla textures. Without layers, make layers.cfg later from the colors of a mask (Paint tab, layers.cfg, New).">
					Ground
					<select value={s.set} onChange={(e) => set({ set: e.target.value })}>
						{Object.entries(SETS).map(([k, x]) => <option key={k} value={k}>{x.label}</option>)}
						<option value="">No layers (make them from a mask later)</option>
					</select>
				</label>
				<label className="field-row" title="Class AmbientA3: the animals and the insects of a vanilla map">
					Ambient life
					<select value={s.ambient} disabled={!docs.length} onChange={(e) => set({ ambient: e.target.value })}>
						{AMBIENT.map((p) => <option key={p}>{p}</option>)}
						<option value="">None (from the parent world)</option>
					</select>
				</label>
				{made && made.missing.length > 0 && <div className="warn">These textures are not in the asset folders, so their layers are left out: {made.missing.join(", ")}. Add {workRoot()}a3 to the asset folders (Assets), then scan.</div>}
				{made && (
					<details className="section">
						<summary>{texts.length + copies.length} files in {root}</summary>
						<pre className="diff selectable">{[...texts.map((t) => t[0]), ...copies.map((c) => c.to)].map((p) => p.slice(root.length + 1)).join("\n")}{"\n\n"}{made.state.text}</pre>
					</details>
				)}
				{(err || (s.name && problem)) && <div className="warn">{err || problem}</div>}
				<div className="row">
					<Btn icon="folder-add-line" disabled={busy || !made} onClick={make} title="Write the files. The tool does not write over a file.">Make</Btn>
					<Btn icon="close-line" disabled={busy} onClick={onCancel}>Cancel</Btn>
				</div>
			</div>
		</div>
	);
}
