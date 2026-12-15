// Dialogs of the mask import: remap the image colors to the palette of layers.cfg, and clean the image (snap near colors to the main colors).
import { useEffect, useMemo, useState } from "react";
import { save } from "@tauri-apps/plugin-dialog";
import { layersCfgWrite, maskCleanPlan, maskCounts, maskGroupPlan, vanillaLayerMaterials, type CfgInfo, type CleanPlan, type ColorMove, type MaskCheck, type MaskInfo, type RGB } from "./data";
import { Btn, NumInput } from "./ui";

// The remap dialog shows this many unknown colors. The other unknown colors go to their nearest palette color.
const ROWS = 200;
// More unknown colors than this: the image has soft edges, and the dialog tells the user to clean the image first.
const MANY = 50;

const css = (c: RGB) => `rgb(${c.join(",")})`;
const pct = (n: number, total: number) => `${((100 * n) / Math.max(1, total)).toFixed(n * 1000 < total ? 3 : 1)} %`;
const Swatch = ({ c }: { c: RGB }) => <span className="swatch" style={{ background: css(c) }} title={c.join(", ")} />;

// Remap: each image color that is not in layers.cfg gets a palette color. The nearest palette color (CIELAB) is the default.
// Group: merge the image colors into a number of groups first (see Source::group_plan). Then the dialog shows the colors again.
export function RemapDialog({ check, cfg, busy, onApply, onCancel, onClean, onGroup }: {
	check: MaskCheck;
	cfg: CfgInfo;
	busy: boolean;
	onApply: (moves: ColorMove[]) => void;
	onCancel: () => void;
	onClean: () => void;
	onGroup: (moves: ColorMove[]) => void;
}) {
	// The palette index of each unknown color.
	const [target, setTarget] = useState(() => check.unknown.map((u) => u.nearest));
	// One group for each layer of layers.cfg by default.
	const [groups, setGroups] = useState(() => new Set(cfg.names).size);
	const [error, setError] = useState("");
	// The colors of layers.cfg in the image do not move: two near layer colors stay two layers.
	const group = () =>
		maskGroupPlan(groups)
			.then((p) => onGroup(p.moves.filter((m) => !check.matched.some((c) => c.color.every((v, i) => v === m.from[i])))))
			.catch((e) => setError(String(e)));
	const unknownPx = useMemo(() => check.unknown.reduce((a, u) => a + u.count, 0), [check]);
	const hidden = check.unknown.slice(ROWS);
	const hiddenPx = hidden.reduce((a, u) => a + u.count, 0);
	const label = (i: number) => `${cfg.names[i]} (${cfg.colors[i].join(", ")})`;
	const apply = () => onApply(check.unknown.map((u, i) => ({ from: u.color, to: cfg.colors[target[i]], count: u.count })));
	return (
		<div className="dialog-back" onClick={onCancel}>
			<div className="dialog remap" role="dialog" aria-label="Remap mask colors" onClick={(e) => e.stopPropagation()}>
				<b>The mask has colors that are not in layers.cfg</b>
				<div className="muted">
					{check.matched.length} colors are in layers.cfg. {check.unknown.length} colors ({pct(unknownPx, check.total)} of the pixels) are not in layers.cfg.
					Select a layer for each color. The tool changes the colors in the mask image in memory. The file stays the same until you save the mask.
				</div>
				{check.unknown.length > MANY && (
					<div className="warn">
						The image has many colors. Possibly, the edges are soft (anti-aliasing, resampling, or JPEG). Use Clean mask first, then do the remap again.
						<div className="row"><Btn icon="magic-line" disabled={busy} onClick={onClean}>Clean mask</Btn></div>
					</div>
				)}
				<div className="row wrap">
					<label className="field-row" title="Number of color groups. Each group gets the most frequent color in it. Then you select a layer for each group.">Groups <NumInput value={groups} onChange={(v) => setGroups(Math.max(1, Math.min(255, Math.round(v))))} step={1} min={1} max={255} /></label>
					<Btn icon="collage-line" disabled={busy} onClick={group} title="Merge the similar colors of the mask image into the number of groups. The colors of layers.cfg do not change.">Group</Btn>
				</div>
				{error && <div className="warn">{error}</div>}
				{check.unused.length > 0 && <div className="muted">Layers that the image does not use: {check.unused.map((i) => cfg.names[i]).join(", ")}.</div>}
				<div className="row wrap">
					<Btn icon="focus-3-line" disabled={busy} onClick={() => setTarget(check.unknown.map((u) => u.nearest))} title="Set each color to its nearest layer color again">All to nearest</Btn>
				</div>
				<table className="remap-table">
					<thead>
						<tr>
							<th>Color</th>
							<th>Pixels</th>
							<th title="Distance to the nearest layer color (CIELAB delta E). Below approximately 10, the colors look almost the same.">ΔE</th>
							<th>Layer</th>
						</tr>
					</thead>
					<tbody>
						{check.unknown.slice(0, ROWS).map((u, i) => (
							<tr key={u.color.join(",")}>
								<td><Swatch c={u.color} /> {u.color.join(", ")}</td>
								<td title={u.count.toLocaleString()}>{pct(u.count, check.total)}</td>
								<td>{u.dist.toFixed(1)}</td>
								<td>
									<Swatch c={cfg.colors[target[i]]} />
									<select value={target[i]} disabled={busy} onChange={(e) => setTarget(target.map((t, j) => (j === i ? Number(e.target.value) : t)))}>
										{cfg.colors.map((_, p) => <option key={p} value={p}>{label(p)}{p === u.nearest ? " (nearest)" : ""}</option>)}
									</select>
								</td>
							</tr>
						))}
					</tbody>
				</table>
				{hidden.length > 0 && <div className="muted">{hidden.length} more colors ({pct(hiddenPx, check.total)} of the pixels) go to their nearest layer color.</div>}
				<div className="row">
					<button disabled={busy} onClick={apply} title="Change the colors in memory, then make the mask">Apply</button>
					<button disabled={busy} onClick={onCancel} title="Do not change the colors. The tool does not make the mask.">Cancel</button>
				</div>
			</div>
		</div>
	);
}

// Clean mask: the colors with a minimum part of the pixels are the main colors. Each other color near a main color changes to it.
// Layers.cfg is not necessary.
export function CleanDialog({ busy, hasCfg, onApply, onCancel }: { busy: boolean; hasCfg: boolean; onApply: (moves: ColorMove[]) => void; onCancel: () => void }) {
	const [tolerance, setTolerance] = useState(12);
	// Minimum part of the pixels for a main color, in percent.
	const [share, setShare] = useState(0.05);
	const [plan, setPlan] = useState<CleanPlan>();
	const [error, setError] = useState("");
	useEffect(() => {
		let live = true;
		// Wait for the user to stop the change of a value.
		const t = setTimeout(() => {
			maskCleanPlan(tolerance, share / 100)
				.then((p) => live && (setPlan(p), setError("")))
				.catch((e) => live && setError(String(e)));
		}, 250);
		return () => {
			live = false;
			clearTimeout(t);
		};
	}, [tolerance, share]);
	const total = plan ? plan.main.reduce((a, m) => a + m[1], 0) + plan.moves.reduce((a, m) => a + m.count, 0) + plan.kept_px : 1;
	const movedPx = plan?.moves.reduce((a, m) => a + m.count, 0) ?? 0;
	return (
		<div className="dialog-back" onClick={onCancel}>
			<div className="dialog" role="dialog" aria-label="Clean mask" onClick={(e) => e.stopPropagation()}>
				<b>Clean mask</b>
				<div className="muted">
					A color with the minimum part of the pixels is a main color. Each other color in the tolerance of a main color changes to the nearest main
					color. The tool changes the mask image in memory. The file stays the same until you save the mask.
				</div>
				<label className="field-row" title="Maximum CIELAB distance (delta E) from a main color. Below approximately 10, the colors look almost the same.">Tolerance ΔE <NumInput value={tolerance} onChange={(v) => setTolerance(Math.max(0, Math.min(200, v)))} step={1} min={0} max={200} /></label>
				<label className="field-row" title="A color with this part of the pixels or more is a main color">Main color min. % <NumInput value={share} onChange={(v) => setShare(Math.max(0, Math.min(100, v)))} step={0.01} min={0} max={100} /></label>
				{error && <div className="warn">{error}</div>}
				{plan && (
					<>
						<b className="sub">{plan.main.length} main colors</b>
						<div className="clean-main">
							{plan.main.slice(0, 64).map(([c, n]) => (
								<span key={c.join(",")} className="chip" title={`${c.join(", ")}: ${n.toLocaleString()} px`}><Swatch c={c} /> {pct(n, total)}</span>
							))}
							{plan.main.length > 64 && <span className="muted">and {plan.main.length - 64} more</span>}
						</div>
						<div>{plan.moves.length} colors ({pct(movedPx, total)} of the pixels) change to a main color.</div>
						{plan.kept > 0 && <div className="muted">{plan.kept} colors ({pct(plan.kept_px, total)} of the pixels) are farther than the tolerance from all main colors. They do not change.</div>}
						{hasCfg && <div className="muted">After the clean, the tool compares the colors with layers.cfg again.</div>}
					</>
				)}
				<div className="row">
					<button disabled={busy || !plan?.moves.length} onClick={() => plan && onApply(plan.moves)}>Apply</button>
					<button disabled={busy} onClick={onCancel}>Cancel</button>
				</div>
			</div>
		</div>
	);
}

// New layers.cfg: group the colors of the mask image, then give each group a layer name and a material. Save writes layers.cfg. Then
// `onSaved` changes each image color to the main color of its group and loads layers.cfg (the tool then makes the mask).
export function NewCfgDialog({ busy, defaultPath, onSaved, onCancel }: { busy: boolean; defaultPath?: string; onSaved: (path: string, moves: ColorMove[]) => void; onCancel: () => void }) {
	// 0 until the default is known: the number of colors with 0.05 % of the pixels or more.
	const [groups, setGroups] = useState(0);
	const [plan, setPlan] = useState<CleanPlan>();
	const [rows, setRows] = useState<{ name: string; material: string }[]>([]);
	const [mats, setMats] = useState<string[]>([]);
	const [error, setError] = useState("");
	useEffect(() => {
		vanillaLayerMaterials().then(setMats, (e) => setError(String(e)));
		maskCleanPlan(0, 0.0005).then((p) => setGroups(Math.max(1, Math.min(255, p.main.length))), (e) => setError(String(e)));
	}, []);
	useEffect(() => {
		if (!groups) return;
		let live = true;
		// Wait for the user to stop the change of the value.
		const t = setTimeout(() => {
			maskGroupPlan(groups)
				.then((p) => live && (setPlan(p), setRows((r) => p.main.map((_, i) => r[i] ?? { name: `layer_${String(i + 1).padStart(2, "0")}`, material: "" })), setError("")))
				.catch((e) => live && setError(String(e)));
		}, 250);
		return () => {
			live = false;
			clearTimeout(t);
		};
	}, [groups]);
	// The pixels of each group: its main color and the colors that move to it.
	const px = useMemo(() => {
		const m = new Map(plan?.main.map(([c, n]) => [c.join(","), n]));
		for (const mv of plan?.moves ?? []) m.set(mv.to.join(","), (m.get(mv.to.join(",")) ?? 0) + mv.count);
		return m;
	}, [plan]);
	const total = [...px.values()].reduce((a, n) => a + n, 0);
	const setRow = (i: number, r: { name?: string; material?: string }) => setRows(rows.map((x, j) => (j === i ? { ...x, ...r } : x)));
	// A vanilla material also gives its file name to a layer that has the default name.
	const setMaterial = (i: number, material: string) => {
		const stem = mats.includes(material) ? material.split("\\").pop()!.replace(/\.rvmat$/i, "") : "";
		setRow(i, stem && /^layer_\d+$/.test(rows[i].name) ? { material, name: stem } : { material });
	};
	const saveCfg = async () => {
		const path = await save({ title: "Save the new layers.cfg", defaultPath: defaultPath || "layers.cfg", filters: [{ name: "layers.cfg", extensions: ["cfg"] }] });
		if (!path || !plan) return;
		// An empty material: the game path of the layers.cfg folder (the path without the drive), then the layer name.
		const dir = path.replace(/[\\/][^\\/]*$/, "").replace(/^[A-Za-z]:[\\/]*/, "").replace(/\//g, "\\");
		try {
			await layersCfgWrite(path, plan.main.map(([c], i) => ({ name: rows[i].name.trim(), material: rows[i].material.trim() || `${dir}\\${rows[i].name.trim()}.rvmat`, colors: [c] })));
			onSaved(path, plan.moves);
		} catch (e) {
			setError(String(e));
		}
	};
	return (
		<div className="dialog-back" onClick={onCancel}>
			<div className="dialog remap" role="dialog" aria-label="New layers.cfg" onClick={(e) => e.stopPropagation()}>
				<b>New layers.cfg from the mask image</b>
				<div className="muted">
					The tool merges the similar colors of the mask image into groups. Each group is one layer, with the most frequent color in it as its legend color.
					Save writes layers.cfg, changes the colors of the mask image in memory to the group colors, and makes the mask.
				</div>
				<label className="field-row" title="Number of layers. A low number can merge a small layer (for example roads) into a near color.">Groups <NumInput value={groups} onChange={(v) => setGroups(Math.max(1, Math.min(255, Math.round(v))))} step={1} min={1} max={255} /></label>
				{error && <div className="warn">{error}</div>}
				<datalist id="vanilla-layer-materials">{mats.map((m) => <option key={m} value={m} />)}</datalist>
				{plan && (
					<table className="remap-table">
						<thead>
							<tr>
								<th>Color</th>
								<th>Pixels</th>
								<th title="Class name in layers.cfg: letters, digits, and _">Layer name</th>
								<th title="Game path of the layer RVMAT. Select a vanilla material, or type a path. Empty: the folder of layers.cfg and the layer name.">Material</th>
							</tr>
						</thead>
						<tbody>
							{plan.main.map(([c], i) => (
								<tr key={c.join(",")}>
									<td><Swatch c={c} /> {c.join(", ")}</td>
									<td>{pct(px.get(c.join(",")) ?? 0, total)}</td>
									<td><input value={rows[i]?.name ?? ""} disabled={busy} onChange={(e) => setRow(i, { name: e.target.value })} /></td>
									<td><input list="vanilla-layer-materials" value={rows[i]?.material ?? ""} placeholder={`<layers.cfg folder>\\${rows[i]?.name ?? ""}.rvmat`} disabled={busy} onChange={(e) => setMaterial(i, e.target.value)} /></td>
								</tr>
							))}
						</tbody>
					</table>
				)}
				{!mats.length && <div className="muted">No vanilla materials: add P:\a3 to the model folders (Objects tab, Models), then scan.</div>}
				<div className="row">
					<button disabled={busy || !plan || rows.length !== plan.main.length} onClick={saveCfg} title="Write layers.cfg, change the colors of the mask image, then make the mask">Save</button>
					<button disabled={busy} onClick={onCancel} title="Close the dialog. Nothing changes.">Cancel</button>
				</div>
			</div>
		</div>
	);
}

// Remap layers: change each layer of the open mask to another layer. The paint changes stay. One undo step.
export function LayerRemapDialog({ mask, busy, onApply, onCancel }: { mask: MaskInfo; busy: boolean; onApply: (map: number[]) => void; onCancel: () => void }) {
	// The new palette index of each palette index.
	const [map, setMap] = useState(() => mask.colors.map((_, i) => i));
	const [counts, setCounts] = useState<number[]>();
	const [error, setError] = useState("");
	useEffect(() => {
		maskCounts().then(setCounts, (e) => setError(String(e)));
	}, []);
	const total = counts?.reduce((a, n) => a + n, 0) ?? 1;
	const label = (i: number) => `${mask.names[i]} (${mask.colors[i].join(", ")})`;
	return (
		<div className="dialog-back" onClick={onCancel}>
			<div className="dialog remap" role="dialog" aria-label="Remap layers" onClick={(e) => e.stopPropagation()}>
				<b>Remap the layers of the mask</b>
				<div className="muted">Select a new layer for each layer. The paint changes stay. One undo step. Erase still gives back the mask as you opened it.</div>
				{error && <div className="warn">{error}</div>}
				<table className="remap-table">
					<thead>
						<tr>
							<th>Layer</th>
							<th>Pixels</th>
							<th>New layer</th>
						</tr>
					</thead>
					<tbody>
						{mask.colors.map((c, i) => (
							<tr key={i}>
								<td><Swatch c={c} /> {mask.names[i]}</td>
								<td title={counts?.[i].toLocaleString()}>{counts ? pct(counts[i], total) : ""}</td>
								<td>
									<Swatch c={mask.colors[map[i]]} />
									<select value={map[i]} disabled={busy} onChange={(e) => setMap(map.map((t, j) => (j === i ? Number(e.target.value) : t)))}>
										{mask.colors.map((_, p) => <option key={p} value={p}>{label(p)}</option>)}
									</select>
								</td>
							</tr>
						))}
					</tbody>
				</table>
				<div className="row">
					<button disabled={busy || map.every((t, i) => t === i)} onClick={() => onApply(map)} title="Change the layers of the mask">Apply</button>
					<button disabled={busy} onClick={onCancel} title="Close the dialog. Nothing changes.">Cancel</button>
				</div>
			</div>
		</div>
	);
}
