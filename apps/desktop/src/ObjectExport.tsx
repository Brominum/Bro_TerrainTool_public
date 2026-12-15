// Object export (Objects tab, property panel): write the objects as TB object text. From all layers or from the checked layers, in
// one file or in one file for each layer. An imported object that is not changed keeps its original line (see Editor.exportText).
import { open, save } from "@tauri-apps/plugin-dialog";
import { useMemo, useState } from "react";
import { useToolState } from "./toolstate";
import { writeText } from "./data";
import type { Editor } from "./editor";
import { fileName, layerFiles } from "./objtext";
import { join } from "./project";
import { Icon, inTauri } from "./ui";

export function ObjectExport({ ed, relative, setRelative, onError, onBusy }: { ed: Editor; relative: boolean; setRelative: (v: boolean) => void; onError: (e: string) => void; onBusy: (label: string) => void }) {
	const st = ed.store;
	const [scope, setScope] = useToolState<"all" | "layers">("objectExport.scope", "all");
	const [picked, setPicked] = useState<Set<number>>(() => new Set([ed.activeLayer]));
	const [split, setSplit] = useToolState("objectExport.split", false);
	// The object count of each layer.
	const counts = useMemo(() => {
		const c = new Map<number, number>();
		for (const id of st.ids()) c.set(st.layer[id], (c.get(st.layer[id]) ?? 0) + 1);
		return c;
	}, [st, ed.version, st.count]);
	const layers = st.shown();
	const chosen = (scope === "all" ? layers : layers.filter((l) => picked.has(l))).filter((l) => counts.get(l));
	const total = chosen.reduce((n, l) => n + (counts.get(l) ?? 0), 0);
	const toggle = (l: number) => {
		const n = new Set(picked);
		if (!n.delete(l)) n.add(l);
		setPicked(n);
	};
	const run = async () => {
		let lines: string[];
		if (split) {
			const dir = await open({ title: "Select the folder for the object text files (one file for each layer)", directory: true, multiple: false });
			if (typeof dir !== "string") return;
			onBusy("Exporting objects");
			try {
				const names = layerFiles(chosen.map((l) => st.layers[l].name));
				for (let i = 0; i < chosen.length; i++) await writeText(join(dir, names[i]), await ed.exportText([chosen[i]], relative));
				lines = [`Wrote ${total.toLocaleString()} objects in ${chosen.length} files to ${dir}.`];
			} finally {
				onBusy("");
			}
		} else {
			const one = chosen.length === 1 ? fileName(st.layers[chosen[0]].name) : "objects";
			const path = await save({ defaultPath: `${one}.txt`, filters: [{ name: "Object text", extensions: ["txt"] }] });
			if (!path) return;
			onBusy("Exporting objects");
			try {
				await writeText(path, await ed.exportText(chosen, relative));
				lines = [`Wrote ${total.toLocaleString()} objects to ${path}.`];
			} finally {
				onBusy("");
			}
		}
		onError(lines.join(" "));
	};
	return (
		<>
			<b>Object export</b>
			<div className="muted">Write the objects as object text (the layer import of TB). Unchanged imported objects keep their original line.</div>
			<label title="The objects of all layers, also the hidden layers"><input type="radio" checked={scope === "all"} onChange={() => setScope("all")} />All objects on the map</label>
			<label title="The objects of the layers that you check below"><input type="radio" checked={scope === "layers"} onChange={() => setScope("layers")} />Checked layers</label>
			{scope === "layers" && (
				<>
					<div className="row">
						<button onClick={() => setPicked(new Set(layers))} title="Check all layers">All</button>
						<button onClick={() => setPicked(new Set())} title="Clear all check boxes">None</button>
					</div>
					<div className="model-scroll">
						{layers.map((l) => (
							<label key={l} className="row model-row" title={st.layers[l].visible ? "" : "This layer is hidden"}>
								<input type="checkbox" checked={picked.has(l)} onChange={() => toggle(l)} />
								<span className="name">{st.layers[l].name}</span>
								{!st.layers[l].visible && <Icon name="eye-off-line" />}
								<span className="muted">({(counts.get(l) ?? 0).toLocaleString()})</span>
							</label>
						))}
					</div>
				</>
			)}
			<b className="sub">Settings</b>
			<label title="Z of the object text: relative (above the terrain)"><input type="radio" checked={relative} onChange={() => setRelative(true)} />Relative z</label>
			<label title="Z of the object text: absolute (above sea level)"><input type="radio" checked={!relative} onChange={() => setRelative(false)} />Absolute z</label>
			<label title="Write one file for each layer, with the layer name, in a folder that you select. Off: one file with all the objects."><input type="checkbox" checked={split} onChange={(e) => setSplit(e.target.checked)} />One file for each layer</label>
			<div className="muted">{total.toLocaleString()} objects in {chosen.length} layers.</div>
			<button disabled={!inTauri || !total} onClick={() => run().catch((e) => onError(String(e)))} title={split ? "Select a folder, then write one file for each layer" : "Select the file, then write the objects"}>
				<Icon name="file-download-line" /> Export
			</button>
		</>
	);
}
