// The map files panel (Map tab): one place for the paths of the map (see mapfiles.ts). Each row shows the path that the tool uses,
// where it comes from, and if it exists. An empty field is automatic: the gray text shows the automatic path.
import { open, save } from "@tauri-apps/plugin-dialog";
import { joinPath, type MapFiles, type MapKey, type MapSource, type Resolved } from "./mapfiles";
import { Icon, inTauri } from "./ui";

type Pick = "file" | "folder" | "new";
const ROWS: { key: MapKey; label: string; help: string; pick: Pick; ext?: string[] }[] = [
	{ key: "config", label: "Map config.cpp", help: "The config.cpp with the world class of the map (CfgWorlds). The Config tab edits it. The other paths come from it when they are empty", pick: "file", ext: ["cpp"] },
	{ key: "wrp", label: "WRP", help: "The WRP of the map. The export writes it. Automatic: worldName of config.cpp, else <folder>.wrp next to config.cpp", pick: "new", ext: ["wrp"] },
	{ key: "layersCfg", label: "layers.cfg", help: "The layers and the palette colors of the mask. Automatic: next to the roads folder of config.cpp (newRoadsShape), else data\\layers.cfg next to config.cpp", pick: "file", ext: ["cfg"] },
	{ key: "layersDir", label: "Layers folder", help: "The layer tiles (S_, M_) and the tile RVMAT files. The export writes them. Its game path goes into the RVMAT files and the WRP. Automatic: the layers folder next to layers.cfg", pick: "folder" },
	{ key: "roadsDir", label: "Roads folder", help: "roads.shp and RoadsLib.cfg (the road types). Automatic: the folder of newRoadsShape in config.cpp, else data\\roads next to config.cpp", pick: "folder" },
	{ key: "satout", label: "Satout", help: "The texture outside the map (OutsideTerrain satellite, PAA). The Outside page of the Config tab writes it. Automatic: the satellite of config.cpp, else data\\satout_co.paa next to config.cpp", pick: "new", ext: ["paa"] },
];
// The source images of a PAA picture that the PBO packer converts (picturemap_ca.png gives picturemap_ca.paa).
export const pictureSources = (paa: string) => (/\.paa$/i.test(paa) ? [".png", ".tga"].map((x) => paa.replace(/\.paa$/i, x)) : []);
const FROM: Record<MapSource, string> = { set: "", config: "from config.cpp", folder: "automatic", none: "" };

export function MapFilesPanel({ busy, set, res, exists, onSet, onNewFolder, notes }: {
	busy: string;
	set: Partial<MapFiles>;
	res: Resolved;
	// Each path of the panel: it exists (undefined: not checked yet).
	exists: Record<string, boolean>;
	onSet: (s: Partial<MapFiles>) => void;
	// Open the dialog for a new map folder (see NewFolder.tsx).
	onNewFolder: () => void;
	// Problems of the map files (for example a path that is not on P:).
	notes: string[];
}) {
	const off = !inTauri || !!busy;
	const status = (path: string) => (!path ? "subtract-line" : exists[path] === false ? "close-circle-line" : exists[path] ? "checkbox-circle-line" : "time-line");
	const browse = async (key: MapKey, pick: Pick, ext?: string[]) => {
		const start = res.files[key] || undefined;
		const filters = ext && [{ name: ext.join(", "), extensions: ext }];
		const p = pick === "folder" ? await open({ directory: true, multiple: false, defaultPath: start }) : pick === "new" ? await save({ defaultPath: start, filters }) : await open({ directory: false, multiple: false, defaultPath: start, filters });
		if (typeof p === "string") onSet({ ...set, [key]: p });
	};
	const pickFolder = async () => {
		const d = await open({ title: "Select the map folder (the folder with config.cpp)", directory: true, multiple: false });
		// The standard map folder: only config.cpp. All other paths are automatic.
		if (typeof d === "string") onSet({ config: joinPath(d, "config.cpp") });
	};
	const lib = res.files.roadsDir && joinPath(res.files.roadsDir, "RoadsLib.cfg");
	return (
		<>
			<b>Map files</b>
			<div className="muted">The files and folders of the map. They can be in different folders (for example one PBO for the config, one for the WRP, and one for the layers). An empty field is automatic: the gray text shows the path from config.cpp or from the standard map folder.</div>
			<button disabled={off} onClick={pickFolder} title="Set config.cpp of a standard map folder (config.cpp, <map>.wrp, and the data folder). All other paths become automatic.">
				<Icon name="folder-settings-line" /> Map folder
			</button>
			<button disabled={off} onClick={onNewFolder} title="Make the mod folder of a new map: config.cpp, layers.cfg with the first ground layers, and RoadsLib.cfg">
				<Icon name="folder-add-line" /> New map folder
			</button>
			{ROWS.map(({ key, label, help, pick, ext }) => {
				const path = res.files[key];
				const from = FROM[res.from[key]];
				return (
					<div key={key} className="mapfile" title={help}>
						<div className="mapfile-head">
							<Icon name={status(path)} />
							<span>{label}</span>
							{from && <span className="muted">({from})</span>}
							{key === "roadsDir" && path && exists[lib] === false && <span className="muted">(no RoadsLib.cfg)</span>}
							<span className="grow" />
							<button disabled={off} onClick={() => browse(key, pick, ext)} title={`Select the ${label}`}>…</button>
							<button disabled={off || !set[key]} onClick={() => onSet({ ...set, [key]: "" })} title="Make the path automatic again">
								<Icon name="arrow-go-back-line" />
							</button>
						</div>
						<input
							key={set[key] ?? ""}
							defaultValue={set[key] ?? ""}
							placeholder={path || "(not set)"}
							disabled={off}
							title={path || help}
							onBlur={(e) => e.target.value.trim() !== (set[key] ?? "") && onSet({ ...set, [key]: e.target.value.trim() })}
							onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
						/>
					</div>
				);
			})}
			{res.prefix && <div className="muted" title="The game path of the layers folder, in the RVMAT files and the WRP">Layers game path: {res.prefix}</div>}
			{res.pictures.map(({ key, path }) => {
				// The PBO packer can make the PAA from a PNG or TGA with the same name.
				const alt = [path, ...pictureSources(path)];
				const ok = alt.some((p) => exists[p]);
				const no = alt.every((p) => exists[p] === false);
				return (
					<div key={key} className="muted" title={`${key} of config.cpp: ${path}`}>
						<Icon name={ok ? "checkbox-circle-line" : no ? "close-circle-line" : "time-line"} /> {key}: {path.split("\\").pop()}
						{no ? " (not found)" : ""}
					</div>
				);
			})}
			{notes.map((n) => <div key={n} className="error">{n}</div>)}
		</>
	);
}
