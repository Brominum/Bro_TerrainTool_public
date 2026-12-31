// The Ground page of the Config tab: one row for each layer of layers.cfg (a color of the mask). The panel sets the color and the name, the
// ground texture, the surface of config.cpp (sounds, dust), and the clutter. See ground.ts. The 3D view shows the texture and the clutter
// before the save.
import { useEffect, useMemo, useRef, useState } from "react";
import { fmtNum } from "./cfgtext";
import type { ClutterItem } from "./clutter";
import { ClutterStudio } from "./clutterstudio";
import type { ConfigDoc } from "./configdoc";
import { groundTextures, maskCounts, textureThumb, type MaskInfo, type RGB } from "./data";
import { Field, NumField, Row } from "./fields";
import { addLayer, freshColor, mapNameOf, newLayerName, paletteMap, pickTexture, removeLayer, renameLayer, sameGame, setColor, stemOf, stemProblem, type DocState, type GroundTexture, type LayersCfg } from "./ground";
import {
	addClutter, classValueText, MAX_SUM, clutterForModel, copyVanillaClutter, editClutter, layerClutter, layerPattern, makeSurface, ownCharacter, readConfig, removeClutter, retemplate, scaleItems, setCharacter, setSurfaceValue, setWorldValue, SURFACE_KEYS, uniqueClass, worldClutter, worldValueText,
	type LayerFiles,
} from "./mapconfig";
import { dirOf, gamePath, nameOf } from "./mapfiles";
import { Btn, Icon } from "./ui";

const css = (c?: RGB) => (c ? `rgb(${c.join(",")})` : "transparent");
const hexOf = (c: RGB) => `#${c.map((v) => v.toString(16).padStart(2, "0")).join("")}`;
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const NO_VANILLA = { surfaces: [], characters: [], clutter: [], worlds: [] };

// The small pictures of the textures, by game path. A save can write a new texture at the same path: dropThumbs.
const thumbs = new Map<string, Promise<ImageData | null>>();
export const dropThumbs = () => thumbs.clear();
function Thumb({ path, size }: { path: string; size: number }) {
	const ref = useRef<HTMLCanvasElement>(null);
	useEffect(() => {
		let live = true;
		if (!thumbs.has(path)) thumbs.set(path, textureThumb(path, 128).catch(() => null));
		thumbs.get(path)!.then((d) => {
			const c = ref.current;
			if (!live || !c) return;
			c.width = d?.width ?? 1;
			c.height = d?.height ?? 1;
			if (d) c.getContext("2d")!.putImageData(d, 0, 0);
		});
		return () => void (live = false);
	}, [path]);
	return <canvas ref={ref} className="thumb" style={{ width: size, height: size }} />;
}

// The part of the mask pixels of each layer (by its name in lower case), or undefined without a mask. The mask gets the names and the
// colors of the tool at the save: until then, paletteMap finds the layer of each mask color.
function useShares(mask: MaskInfo | undefined, cfg: LayersCfg | undefined): Map<string, number> | undefined {
	const [counts, setCounts] = useState<number[]>();
	useEffect(() => {
		if (!mask) return setCounts(undefined);
		let live = true;
		maskCounts().then((n) => live && setCounts(n), () => {});
		return () => void (live = false);
	}, [mask]);
	return useMemo(() => {
		if (!mask || !counts || !cfg) return undefined;
		const total = counts.reduce((a, b) => a + b, 0) || 1;
		const m = new Map<string, number>();
		paletteMap(mask, cfg.palette).forEach((k, i) => {
			const name = k === null ? "" : cfg.palette.names[k].toLowerCase();
			m.set(name, (m.get(name) ?? 0) + (counts[i] ?? 0) / total);
		});
		return m;
	}, [mask, counts, cfg]);
}
const pct = (v: number) => (v === 0 ? "0 %" : v < 0.001 ? "< 0.1 %" : `${(v * 100).toFixed(1)} %`);

export function GroundBrowser({ doc, layers, mask, redraw }: { doc: ConfigDoc; layers: LayerFiles[]; mask?: MaskInfo; redraw: () => void }) {
	const shares = useShares(mask, doc.layers);
	const lc = useMemo(() => (doc.cfg ? layerClutter(doc.cfg, layers, doc.vanilla) : []), [doc.cfg, layers, doc.vanilla]);
	if (!doc.layers) return <div className="muted">No layers.cfg is open. Set it on the Map tab (Map files), or make one from the colors of a mask (Paint tab, layers.cfg, New).</div>;
	return (
		<>
			<ul className="list ground-list">
				{doc.layers.layers.map((l, i) => {
					const f = layers.find((x) => same(x.name, l.name));
					const c = lc.find((x) => same(x.layer.name, l.name));
					const sum = c?.character?.items.reduce((a, x) => a + x.p, 0) ?? 0;
					const bad = !f?.picture ? "This layer has no texture" : f.noRvmat ? `The RVMAT ${l.material} is not on the disk` : doc.cfg?.world && (!c?.surface ? "No surface matches the texture" : c.classes.some((x) => !x) ? "Clutter classes are missing" : sum > MAX_SUM ? "The clutter probabilities add up to more than 1" : "");
					return (
						<li key={l.name} className={doc.layer === i ? "active" : ""} onClick={() => ((doc.layer = i), redraw())} title={bad || l.material}>
							<span className="swatch" style={{ background: css(l.colors[0]) }} />
							{f?.picture ? <Thumb path={f.picture} size={28} /> : <span className="thumb none" />}
							<span className="name">{l.name}</span>
							{c?.from === "vanilla" && !!c.character?.items.length && <span className="muted" title={`Vanilla clutter (${c.character.name})`}><Icon name="plant-line" /></span>}
							{bad && <Icon name="error-warning-line" />}
							<span className="muted">{shares ? pct(shares.get(l.name.toLowerCase()) ?? 0) : ""}</span>
						</li>
					);
				})}
			</ul>
			<Btn
				icon="add-line"
				onClick={() => {
					const cfg = doc.layers!;
					const dir = gamePath(dirOf(doc.layersPath!));
					const name = uniqueClass(newLayerName(cfg.layers.map((l) => l.name), mapNameOf(doc.cfg?.world?.name, dir)), cfg.layers.map((l) => l.name));
					if (doc.editAll("Add layer", (s) => ({ ...s, layers: addLayer(s.layers, name, `${dir}\\${name.toLowerCase()}.rvmat`, freshColor(cfg.palette.colors)) }))) doc.layer = cfg.layers.length;
					redraw();
				}}
				title="Add a layer with a new mask color to layers.cfg"
			>
				Add layer
			</Btn>
			<div className="muted">{mask ? "Click the terrain to select the layer of that point. Save before you paint a new layer." : "No mask is open (Map tab, Mask)."}</div>
		</>
	);
}

// How the ground layers look: the texture repeat and the diffuse of the layer RVMAT files, and the meters of one repeat.
export interface GroundLook {
	repeat: number;
	diffuse: number;
	meters: number;
}

type EditAll = (label: string, f: (s: DocState) => DocState) => void;

export function GroundProps({ doc, layers, mask, shown, look, models, redraw }: { doc: ConfigDoc; layers: LayerFiles[]; mask?: MaskInfo; shown?: string; look: GroundLook; models: string[]; redraw: () => void }) {
	// The open class in the list of the clutter classes.
	const [cls, setCls] = useState<string | null>(null);
	const shares = useShares(mask, doc.layers);
	// The page needs the vanilla surfaces for the templates and the clutter.
	useEffect(() => {
		doc.loadVanilla().then(redraw, (e) => doc.onError?.(String(e), "warning"));
	}, []);
	const editAll: EditAll = (label, f) => {
		doc.editAll(label, f);
		redraw();
	};
	const l = doc.layer !== null ? doc.layers?.layers[doc.layer] : undefined;
	const file = l && layers.find((x) => same(x.name, l.name));
	const share = shares?.get(l?.name.toLowerCase() ?? "") ?? 0;
	return (
		<>
			{!l && doc.layers && <div className="muted">Select a layer in the list, or click the terrain.</div>}
			{l && (
				<>
					<b>Layer {l.name}</b>
					<Row label="Name" title="The class name in layers.cfg (letters, digits, and _)">
						<Field value={l.name} onCommit={(v) => editAll("Rename layer", (s) => ({ ...s, layers: renameLayer(s.layers, l.name, v.trim()) }))} />
					</Row>
					{l.colors.map((c, k) => (
						<Row key={k} label={l.colors.length > 1 ? `Mask color ${k + 1}` : "Mask color"} title={`The color of the layer in the mask image: ${c.join(", ")}. The save changes the color in the open mask too.`}>
							<ColorField value={c} onCommit={(v) => editAll("Layer color", (s) => ({ ...s, layers: setColor(s.layers, l.name, k, v) }))} />
						</Row>
					))}
					<div className="row">
						<Btn icon="delete-bin-line" disabled={(doc.layers?.layers.length ?? 0) < 2 || share > 0} onClick={() => (editAll("Delete layer", (s) => ({ ...s, layers: removeLayer(s.layers, l.name) })), (doc.layer = null), redraw())} title={share > 0 ? "The mask has pixels of this layer. Give them to a different layer first (Paint tab, Mask colors, Remap)." : "Delete the layer from layers.cfg. Its RVMAT and its surface stay."}>Delete layer</Btn>
					</div>
					<TexturePart key={doc.layer} doc={doc} layer={l.name} material={l.material} file={file} look={look} editAll={editAll} />
					{doc.cfg?.world && file && (
						<>
							<SurfacePart doc={doc} file={file} editAll={editAll} />
							<ClutterPart key={`clutter ${doc.layer}`} doc={doc} layers={layers} file={file} models={models} meters={look.meters} editAll={editAll} openClass={setCls} />
						</>
					)}
				</>
			)}
			{doc.cfg?.world && <ClutterClasses doc={doc} shown={shown} open={cls} setOpen={setCls} editAll={editAll} />}
			{doc.cfg?.world && <WorldClutterValues doc={doc} editAll={editAll} />}
		</>
	);
}

// A color picker that changes the config one time, when it closes.
function ColorField({ value, onCommit }: { value: RGB; onCommit: (c: RGB) => void }) {
	const [t, setT] = useState(hexOf(value));
	useEffect(() => setT(hexOf(value)), [value.join()]);
	return <input type="color" value={t} onChange={(e) => setT(e.target.value)} onBlur={() => t !== hexOf(value) && onCommit([1, 3, 5].map((i) => parseInt(t.slice(i, i + 2), 16)) as RGB)} />;
}

function TexturePart({ doc, layer, material, file, look, editAll }: { doc: ConfigDoc; layer: string; material: string; file?: LayerFiles; look: GroundLook; editAll: EditAll }) {
	const dir = gamePath(dirOf(doc.layersPath!));
	const [open, setOpen] = useState(!file?.picture);
	const [copy, setCopy] = useState(true);
	// The file name that the user typed, else the automatic name.
	const [typed, setTyped] = useState<string>();
	const stem = typed ?? stemOf(layer, material, dir, mapNameOf(doc.cfg?.world?.name, dir));
	const [list, setList] = useState<GroundTexture[]>();
	const [filter, setFilter] = useState("");
	useEffect(() => {
		if (open && !list) groundTextures().then(setList, (e) => doc.onError?.(String(e), "error"));
	}, [open]);
	const bad = copy ? stemProblem(stem, dir, layer, doc.layers!, doc.vanilla) : "";
	const words = filter.toLowerCase().split(/\s+/).filter(Boolean);
	const found = list?.filter((t) => words.every((w) => t.co.includes(w)) && (copy || t.rvmat)) ?? [];
	const pick = (t: GroundTexture) => {
		let missing: string[] = [];
		editAll(`Texture of ${layer}`, (s) => {
			const r = pickTexture(s, { layer, texture: t, stem: copy ? stem : null, dir, repeat: look.repeat, diffuse: look.diffuse }, doc.vanilla);
			missing = r.missing;
			return r.state;
		});
		if (missing.length) doc.onError?.(`No vanilla clutter class ${missing.join(", ")}. Add these classes, or remove them from the clutter of the layer.`, "warning");
	};
	const pending = doc.copies.some((c) => sameGame(c.material, material));
	return (
		<>
			<b className="sub">Texture</b>
			<div className="row ground-texture">
				{file?.picture ? <Thumb path={file.picture} size={72} /> : <span className="thumb none" style={{ width: 72, height: 72 }} />}
				<div className="selectable muted">
					{file?.picture ? file.files[0] : `No texture. The RVMAT ${material || "(empty)"} is not on the disk.`}
					{pending && file?.picture && <div>Copy of {file.picture}. Save writes the files.</div>}
					{file?.noRvmat && <div className="warn-text">The RVMAT {material} is not on the disk. The view uses the texture with the same name. The tile export needs the RVMAT: write the correct path in layers.cfg, or use Change texture.</div>}
				</div>
			</div>
			<Btn icon="image-edit-line" on={open} onClick={() => setOpen(!open)} title="Select a ground texture from the asset folders. The 3D view shows it at once.">Change texture</Btn>
			{open && (
				<>
					<label title="On: the texture and an RVMAT are copied into this map with their own name, so that the surface and the clutter of the layer do not change other maps. Off: the layer uses the RVMAT of the texture as it is.">
						<input type="checkbox" checked={copy} onChange={(e) => setCopy(e.target.checked)} /> Copy for this map
					</label>
					{copy && (
						<Row label="File name" title={`The name of the new files in ${dir}: <name>_co.paa, <name>_nopx.paa, and <name>.rvmat`}>
							<input value={stem} onChange={(e) => setTyped(e.target.value.trim())} />
						</Row>
					)}
					{bad && <div className="warn-text">{bad}</div>}
					<input placeholder="Filter (for example grass, enoch, or oregon)" value={filter} onChange={(e) => setFilter(e.target.value)} />
					<div className="gallery">
						{found.map((t) => (
							<button key={t.co} className={file?.picture && sameGame(file.picture, t.co) ? "on" : ""} disabled={!!bad} onClick={() => pick(t)} title={t.co}>
								<Thumb path={t.co} size={64} />
								<span>{nameOf(t.co).replace(/^gdt_|_co\.paa$/g, "")}</span>
							</button>
						))}
					</div>
					{list && !found.length && <div className="muted">No ground textures{list.length ? " with this filter" : ". Add P:\\a3 to the asset folders (the Assets button of the top bar), then scan"}.</div>}
				</>
			)}
		</>
	);
}

function SurfacePart({ doc, file, editAll }: { doc: ConfigDoc; file: LayerFiles; editAll: EditAll }) {
	const cfg = doc.cfg!;
	const v = doc.vanilla;
	const l = layerClutter(cfg, [file], v)[0];
	const [template, setTemplate] = useState("");
	const edit = (label: string, f: (t: string) => string) => editAll(label, (s) => ({ ...s, text: f(s.text) }));
	const run = (label: string, f: (t: string) => { text: string; missing: string[] }) => {
		let missing: string[] = [];
		edit(label, (t) => {
			const r = f(t);
			missing = r.missing;
			return r.text;
		});
		if (missing.length) doc.onError?.(`No vanilla clutter class ${missing.join(", ")}. Add these classes, or remove them from the clutter of the layer.`, "warning");
	};
	const own = l.surface && l.from === "own";
	const templates = [...cfg.surfaces.filter((s) => s !== l.surface).map((s) => [s.cls, `${s.cls} (this map)`]), ...(v?.surfaces ?? []).filter((s) => /^gdt_/i.test(s.files)).map((s) => [s.cls, `${s.cls} (${s.file})`])];
	return (
		<>
			<b className="sub">Surface {l.surface?.cls ?? "(none)"}</b>
			{!l.surface && file.picture && <div className="warn-text">No surface matches the texture of this layer. The game uses the default surface (no clutter, default sounds).</div>}
			{l.from === "vanilla" && <div className="muted">A vanilla surface. All maps use it, so the tool does not change it. To change the sounds or the clutter, use Change texture with "Copy for this map".</div>}
			{(own || !l.surface) && (
				<>
					<Row label="Values of" title="The surface values and the clutter come from this surface">
						<select value={template} onChange={(e) => setTemplate(e.target.value)}>
							<option value="">{l.surface ? "Select a surface..." : "Default (dirt, no clutter)"}</option>
							{templates.map(([c, label]) => <option key={c + label} value={c}>{label}</option>)}
						</select>
					</Row>
					{own ? (
						<Btn icon="file-copy-line" disabled={!template} onClick={() => run("Surface values", (t) => retemplate(t, l.surface!.cls, template, v))} title="Replace the values and the clutter of this surface with the values and the clutter of the selected surface">Copy values and clutter</Btn>
					) : (
						<Btn icon="add-line" onClick={() => run("Make surface", (t) => makeSurface(t, uniqueClass(file.name, [...cfg.surfaces, ...(v?.surfaces ?? [])].map((x) => x.cls)), layerPattern(file), template || undefined, v))} title={`Add a surface to config.cpp with files "${layerPattern(file)}"`}>Make surface</Btn>
					)}
				</>
			)}
			{own && (
				<details className="section">
					<summary>Surface values</summary>
					<div className="muted">files "{l.surface!.files}"</div>
					{SURFACE_KEYS.map(([k, help]) => (
						<Row key={k} label={k} title={help}>
							<Field value={classValueText(cfg, ["CfgSurfaces"], l.surface!.cls, k) ?? ""} placeholder="parent" onCommit={(x) => edit(`Surface ${k}`, (t) => setSurfaceValue(t, l.surface!.cls, k, x.trim() ? x : undefined))} />
						</Row>
					))}
				</details>
			)}
		</>
	);
}

// The number of a slider. The config changes one time, when the user lets the slider go.
function ProbabilitySlider({ value, onCommit }: { value: number; onCommit: (v: number) => void }) {
	const [t, setT] = useState(value);
	useEffect(() => setT(value), [value]);
	const commit = () => t !== value && onCommit(t);
	// The square of the slider: small probabilities have more space.
	return <input type="range" min={0} max={1} step={0.005} value={Math.sqrt(t)} title={`${fmtNum(t, 3)}: the probability in each clutter cell`} onChange={(e) => setT(Number((Number(e.target.value) ** 2).toFixed(3)))} onPointerUp={commit} onKeyUp={commit} onBlur={commit} />;
}

// The studio starts with the first Ground page, and stays.
let studio: ClutterStudio | undefined;
const getStudio = () => (studio ??= new ClutterStudio());
// Pictures of the models are made again after a scan of the asset folders.
export const resetStudio = () => studio?.reset();

function ModelThumb({ model, size }: { model: string; size: number }) {
	const ref = useRef<HTMLCanvasElement>(null);
	useEffect(() => {
		let live = true;
		// Only a picture that the user can see is made.
		const seen = new IntersectionObserver((e) => {
			if (!e.some((x) => x.isIntersecting)) return;
			seen.disconnect();
			getStudio().thumb(model).then((p) => {
				const c = ref.current;
				if (!live || !c || !p) return;
				c.width = p.width;
				c.height = p.height;
				c.getContext("2d")!.drawImage(p, 0, 0);
			});
		});
		seen.observe(ref.current!);
		return () => {
			live = false;
			seen.disconnect();
		};
	}, [model]);
	return <canvas ref={ref} className="thumb model" style={{ width: size, height: size }} />;
}

// The test patch: the texture and the clutter of the layer on 12 x 12 m, also without a mask. Drag to turn.
function Patch({ texture, repeat, items, grid }: { texture?: string; repeat: number; items: ClutterItem[]; grid: number }) {
	const ref = useRef<HTMLCanvasElement>(null);
	const draw = useRef<((yaw: number, to: HTMLCanvasElement) => void) | null>(null);
	const yaw = useRef(0.6);
	const key = JSON.stringify([texture, repeat, items, grid]);
	useEffect(() => {
		let live = true;
		getStudio().look({ texture, repeat, items, grid }).then((f) => {
			if (!live || !f || !ref.current) return;
			draw.current = f;
			f(yaw.current, ref.current);
		}, () => {});
		return () => void (live = false);
	}, [key]);
	return (
		<canvas
			ref={ref}
			className="patch"
			title="The texture and the clutter of the layer on 12 x 12 m. Drag to turn."
			onPointerDown={(e) => e.currentTarget.setPointerCapture(e.pointerId)}
			onPointerMove={(e) => {
				if (!e.buttons) return;
				yaw.current -= e.movementX * 0.01;
				draw.current?.(yaw.current, e.currentTarget);
			}}
		/>
	);
}

function ClutterPart({ doc, layers, file, models, meters, editAll, openClass }: { doc: ConfigDoc; layers: LayerFiles[]; file: LayerFiles; models: string[]; meters: number; editAll: EditAll; openClass: (name: string) => void }) {
	const cfg = doc.cfg!;
	const v = doc.vanilla;
	const [open, setOpen] = useState(false);
	const [filter, setFilter] = useState("");
	const l = layerClutter(cfg, [file], v)[0];
	const own = !!l.surface && l.from === "own";
	const items = l.character?.items ?? [];
	const all = worldClutter(cfg, v);
	const sum = items.reduce((a, x) => a + x.p, 0);
	const grid = Number(worldValueText(cfg, "clutterGrid")) || 1.1;
	const edit = (label: string, f: (t: string) => string) => editAll(label, (s) => ({ ...s, text: f(s.text) }));
	const put = (t: string, next: { name: string; p: number }[]) => {
		// The character is vanilla (or there is none): the surface gets its own character first (one undo step).
		const now = layerClutter(readConfig(t), [file], v)[0];
		if (now.characterFrom === "own") return setCharacter(t, now.character!.name, next);
		const r = ownCharacter(t, now.surface!.cls, v ?? NO_VANILLA);
		return setCharacter(r.text, r.name, next);
	};
	const setItems = (label: string, next: { name: string; p: number }[]) => edit(label, (t) => put(t, next));
	// New classes get the start of the class names of the map (Oregon_GrassGreen: Oregon_).
	const prefix = /^[A-Za-z0-9]+_/.exec(cfg.clutter[0]?.name ?? "")?.[0] ?? `${cfg.world!.name}_`;
	const same = (a: string, b: string) => a.replace(/^\\+/, "").toLowerCase() === b.replace(/^\\+/, "").toLowerCase();
	const at = (model: string) => l.classes.findIndex((c) => c && same(c.model, model));
	const toggle = (model: string) => {
		const i = at(model);
		if (i >= 0) return setItems("Remove clutter item", items.filter((_, k) => k !== i));
		edit("Add clutter item", (t) => {
			const r = clutterForModel(t, model, prefix, v);
			return put(r.text, [...items, { name: r.name, p: Math.max(0, Number(Math.min(0.05, 1 - sum).toFixed(3))) }]);
		});
	};
	const mixes = (v?.characters ?? []).filter((c) => c.items.length);
	const words = filter.toLowerCase().split(/\s+/).filter(Boolean);
	const found = [...new Set([...models, ...all.map((c) => c.model.replace(/^\\+/, "").toLowerCase())])].filter((m) => words.every((w) => m.includes(w))).sort();
	return (
		<>
			<b className="sub">Clutter</b>
			{l.from === "vanilla" && <div className="muted">{items.length ? `Using vanilla clutter (${l.character!.name}): config.cpp has no surface for this texture.` : `The vanilla surface ${l.surface!.cls} has no clutter.`}</div>}
			<Patch texture={file.picture} repeat={meters} grid={grid} items={items.flatMap((it, i) => (l.classes[i] ? [{ model: l.classes[i].model, probability: it.p, scaleMin: l.classes[i].scaleMin, scaleMax: l.classes[i].scaleMax }] : []))} />
			{items.map((it, i) => (
				<div key={i} className="clutter-row">
					{l.classes[i] ? <ModelThumb model={l.classes[i].model} size={52} /> : <span className="thumb none" />}
					<div className="clutter-item">
						<div className="row">
							<select value={it.name} disabled={!own} onChange={(e) => setItems("Clutter item", items.map((x, k) => (k === i ? { ...x, name: e.target.value } : x)))} title={l.classes[i]?.model ?? `The world ${cfg.world!.name} has no clutter class with this name`}>
								{!l.classes[i] && <option value={it.name}>{it.name} (missing)</option>}
								{all.map((c) => <option key={c.name} value={c.name}>{c.name}</option>)}
							</select>
							{own && cfg.clutter.some((c) => c.name === it.name) && <button className="icon" title="Change the scale and the wind of the clutter class" onClick={() => openClass(it.name)}><Icon name="equalizer-line" /></button>}
							{own && <button className="icon" title="Remove the item" onClick={() => setItems("Remove clutter item", items.filter((_, k) => k !== i))}><Icon name="close-line" /></button>}
						</div>
						<div className="row">
							{own && <ProbabilitySlider value={it.p} onCommit={(p) => setItems("Clutter probability", items.map((x, k) => (k === i ? { ...x, p } : x)))} />}
							{own ? <NumField value={it.p} step={0.01} title="The probability in each clutter cell" onCommit={(p) => setItems("Clutter probability", items.map((x, k) => (k === i ? { ...x, p: Math.max(0, p) } : x)))} /> : <span className="muted">Probability {it.p}</span>}
						</div>
					</div>
				</div>
			))}
			{own && items.length > 0 && (
				<Row label="Cells with clutter %" title="The sum of the probabilities. A change scales all items, and their ratios stay. The other cells stay empty.">
					<NumField value={Number((sum * 100).toFixed(1))} step={5} onCommit={(x) => setItems("Clutter density", scaleItems(items, Math.min(100, Math.max(0, x)) / 100))} />
				</Row>
			)}
			{sum > MAX_SUM && <div className="warn-text">The probabilities add up to {fmtNum(sum, 3)}. The maximum is 1.</div>}
			{l.classes.some((c) => !c) && (
				<Btn icon="file-copy-line" disabled={!v} onClick={() => {
					let missing: string[] = [];
					edit("Copy vanilla clutter", (t) => {
						const r = copyVanillaClutter(t, layerClutter(cfg, layers, v).flatMap((x) => (x.character?.items ?? []).filter((_, i) => !x.classes[i]).map((i) => i.name)), v!);
						missing = r.missing;
						return r.text;
					});
					if (missing.length) doc.onError?.(`The vanilla configs have no clutter class ${missing.join(", ")}.`, "warning");
				}} title="Copy the missing clutter classes of all layers from the vanilla configs into the clutter class of the world">Copy missing clutter classes</Btn>
			)}
			{own && (
				<>
					<Btn icon="plant-line" on={open} onClick={() => setOpen(!open)} title="Show the clutter models of the asset folders. Click a model to add it to the layer or to remove it.">Add clutter</Btn>
					{open && (
						<>
							<Row label="Mix of" title="Replace the clutter of the layer with the clutter of a vanilla surface">
								<select value="" onChange={(e) => {
									const c = mixes.find((x) => x.name === e.target.value);
									if (c) edit(`Clutter mix ${c.name}`, (t) => put(copyVanillaClutter(t, c.items.map((x) => x.name), v!).text, c.items));
								}}>
									<option value="">Select a vanilla mix...</option>
									{mixes.map((c) => <option key={c.name} value={c.name}>{c.name} ({c.file})</option>)}
								</select>
							</Row>
							<input placeholder="Filter (for example grass, enoch, or flower)" value={filter} onChange={(e) => setFilter(e.target.value)} />
							<div className="gallery">
								{found.map((m) => (
									<button key={m} className={at(m) >= 0 ? "on" : ""} onClick={() => toggle(m)} title={m}>
										<ModelThumb model={m} size={64} />
										<span>{nameOf(m).replace(/^c_|\.p3d$/gi, "")}</span>
									</button>
								))}
							</div>
							{!found.length && <div className="muted">No clutter models{filter ? " with this filter" : ". Add P:\\a3 to the asset folders (the Assets button of the top bar), then scan"}.</div>}
						</>
					)}
				</>
			)}
		</>
	);
}

function ClutterClasses({ doc, shown, open, setOpen, editAll }: { doc: ConfigDoc; shown?: string; open: string | null; setOpen: (name: string | null) => void; editAll: EditAll }) {
	const cfg = doc.cfg!;
	const edit = (label: string, f: (t: string) => string) => editAll(label, (s) => ({ ...s, text: f(s.text) }));
	const box = useRef<HTMLDetailsElement>(null);
	// The class of a clutter item of the layer: open the list and show it.
	useEffect(() => {
		if (!open || !box.current) return;
		box.current.open = true;
		box.current.scrollIntoView({ block: "nearest" });
	}, [open]);
	const c = cfg.clutter.find((x) => x.name === open);
	const add = () => {
		const model = shown!;
		const base = (model.split(/[\\/]/).pop() ?? "clutter").replace(/\.p3d$/i, "");
		const name = uniqueClass(`${cfg.world!.name}_${base}`, cfg.clutter.map((x) => x.name));
		edit("Add clutter class", (t) => addClutter(t, { name, model, wind: 0.5, sw: 1, scaleMin: 0.8, scaleMax: 1.2 }));
		setOpen(name);
	};
	return (
		<details className="section" ref={box}>
			<summary>Clutter classes of the map ({cfg.clutter.length})</summary>
			<select value={open ?? ""} onChange={(e) => setOpen(e.target.value || null)}>
				<option value="">Select a clutter class...</option>
				{cfg.clutter.map((x) => (
					<option key={x.name} value={x.name}>{x.name}</option>
				))}
			</select>
			{c && (
				<>
					<Row label="Class">
						<Field value={c.name} onCommit={(v) => {
							const name = v.replace(/[^A-Za-z0-9_]/g, "_");
							edit("Rename clutter class", (t) => editClutter(t, c.name, { name }));
							setOpen(name);
						}} />
					</Row>
					<div className="field" title="The model of the clutter (game path)">
						<span>model</span>
						<Field wide value={c.model} onCommit={(v) => edit("Clutter model", (t) => editClutter(t, c.name, { model: v }))} />
					</div>
					{shown && shown !== c.model && <Btn icon="box-3-line" onClick={() => edit("Clutter model", (t) => editClutter(t, c.name, { model: shown }))} title={shown}>Use the model of the preview</Btn>}
					<Row label="affectedByWind" title="How much the wind moves the clutter (0 to 1)">
						<NumField value={c.wind} step={0.05} onCommit={(v) => edit("Clutter wind", (t) => editClutter(t, c.name, { wind: v }))} />
					</Row>
					<label title="swLighting: 1 for grass (the light of the clutter is as the light of the ground)">
						<input type="checkbox" checked={!!c.sw} onChange={(e) => edit("Clutter lighting", (t) => editClutter(t, c.name, { sw: e.target.checked ? 1 : 0 }))} /> swLighting
					</label>
					<Row label="scaleMin">
						<NumField value={c.scaleMin} step={0.05} onCommit={(v) => edit("Clutter scale", (t) => editClutter(t, c.name, { scaleMin: v }))} />
					</Row>
					<Row label="scaleMax">
						<NumField value={c.scaleMax} step={0.05} onCommit={(v) => edit("Clutter scale", (t) => editClutter(t, c.name, { scaleMax: v }))} />
					</Row>
					<Btn icon="delete-bin-line" onClick={() => (edit("Delete clutter class", (t) => removeClutter(t, c.name)), setOpen(null))} title="Delete the clutter class (the characters that use it then have a missing item)">Delete</Btn>
				</>
			)}
			<Btn icon="add-line" disabled={!shown} onClick={add} title={shown ? `Add a clutter class with ${shown}` : "Show a model in the model list (Objects tab) first"}>New class from the preview model</Btn>
		</details>
	);
}

function WorldClutterValues({ doc, editAll }: { doc: ConfigDoc; editAll: EditAll }) {
	const keys = [
		["clutterGrid", "Meters between the clutter cells (smaller: more clutter)"],
		["clutterDist", "The distance of the clutter (meters)"],
		["noDetailDist", "The distance where the ground detail texture ends"],
		["fullDetailDist", "The distance of the full ground detail"],
	];
	return (
		<details className="section">
			<summary>Distances of the map</summary>
			{keys.map(([k, help]) => (
				<Row key={k} label={k} title={help}>
					<Field value={worldValueText(doc.cfg!, k) ?? ""} placeholder="parent" onCommit={(x) => editAll(`World ${k}`, (s) => ({ ...s, text: setWorldValue(s.text, k, x.trim() ? x : undefined) }))} />
				</Row>
			))}
		</details>
	);
}
