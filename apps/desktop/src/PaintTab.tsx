// Paint tab: the ribbon (layers.cfg, mask colors, paint, tools), the mask layers (browser), and the brush settings.
import type { MaskInfo, SatTool, Terrain } from "./data";
import type { MaskTool, MaskView } from "./maskview";
import { Btn, Fold, Group, inTauri, NumInput, num, RBtn } from "./ui";
import { MaskBlendPanel } from "./MaskBlendPanel";
import { SatColorsPanel } from "./SatColorsPanel";
import { chordName, keysOf, keyText } from "./keys";
import type { Say } from "./messages";
import { badRules, NO_RULES, RULES, rulesActive } from "./paintrules";
import { useToolState } from "./toolstate";

export type MvChange = Partial<Pick<MaskView, "tool" | "color" | "radius" | "hardness" | "opacity" | "overlay" | "target" | "satTool" | "rgb" | "polyErase">>;
type Size = { width: number; height: number };
const SAT_HELP: Record<SatTool, string> = {
	color: "Paint a color. Ctrl+click picks the color under the cursor.",
	clone: "Alt+click sets the source. Then paint: the brush copies from the source with the same offset.",
	smooth: "Blur the image under the brush",
	texture: "Paint a repeated texture (PNG, BMP, or PAA)",
};
const MASK_ICON: Record<MaskTool, string> = { brush: "brush-line", erase: "eraser-line", fill: "paint-line", polygon: "shape-line", lasso: "pen-nib-line" };
const SAT_ICON: Record<SatTool, string> = { color: "palette-line", clone: "file-copy-line", smooth: "drop-line", texture: "image-line" };
const TOOL_HELP: Record<MaskTool, string> = {
	brush: "Paint the selected layer",
	erase: "Paint the pixels of the imported mask again",
	fill: "Fill the connected area of one color with the selected layer",
	polygon: `Click the points, then double-click or press ${keyText("tool.finish")}. The polygon gets the selected layer.`,
	lasso: "Drag around an area. The area gets the selected layer.",
};

export function PaintRibbon({ mv, mask, hasMaskSrc, sat, busy, setMv, reloadCfg, openRemap, openClean, openNewCfg, hasCfg }: {
	mv: MaskView;
	mask?: MaskInfo;
	hasMaskSrc: boolean;
	sat?: Size;
	busy: string;
	setMv: (c: MvChange) => void;
	reloadCfg: () => void;
	openRemap: () => void;
	openClean: () => void;
	openNewCfg: () => void;
	hasCfg: boolean;
}) {
	const busyOrNo = !inTauri || !!busy;
	return (
		<>
			<Group label="layers.cfg">
				<RBtn icon="refresh-line" label="Reload" disabled={busyOrNo || !hasCfg} onClick={reloadCfg} title="Read layers.cfg and the map config.cpp again from the disk. Use this after you change them in a different editor." />
				<RBtn icon="file-add-line" label="New" disabled={busyOrNo || !hasMaskSrc} onClick={openNewCfg} title="Make a new layers.cfg from the colors of the mask image" />
			</Group>
			<Group label="Mask colors">
				<RBtn icon="palette-line" label="Remap" disabled={busyOrNo || !mask} onClick={openRemap} title="Change layers of the open mask to other layers. The paint changes stay. One undo step." />
				<RBtn icon="magic-line" label="Clean" disabled={busyOrNo || !hasMaskSrc} onClick={openClean} title="Change near colors of the mask image to its main colors (soft edges from anti-aliasing, resampling, or JPEG). Layers.cfg is not necessary." />
			</Group>
			<Group label="Paint">
				<RBtn icon="stack-line" label="Mask" on={mv.target === "mask"} disabled={!mask} onClick={() => setMv({ target: "mask" })} title="Paint the mask (the layer that you select in the mask layers on the left)" />
				<RBtn icon="image-line" label="Satellite" on={mv.target === "sat"} disabled={!sat} onClick={() => setMv({ target: "sat" })} title="Paint the satellite image" />
			</Group>
			<Group label="Tools">
				{mv.target === "mask" && (["brush", "erase", "fill", "polygon", "lasso"] as MaskTool[]).map((t) => (
					<RBtn key={t} icon={MASK_ICON[t]} label={t[0].toUpperCase() + t.slice(1)} disabled={!mask} on={mv.tool === t} onClick={() => setMv({ tool: t })} title={TOOL_HELP[t]} />
				))}
				{mv.target === "sat" && (["color", "clone", "smooth", "texture"] as SatTool[]).map((t) => (
					<RBtn key={t} icon={SAT_ICON[t]} label={t[0].toUpperCase() + t.slice(1)} disabled={!sat} on={mv.satTool === t} onClick={() => setMv({ satTool: t })} title={SAT_HELP[t]} />
				))}
			</Group>
		</>
	);
}

// Browser: the mask layers (the paint color of the mask brush).
export function MaskBrowser({ mv, mask, setMv }: { mv: MaskView; mask?: MaskInfo; setMv: (c: MvChange) => void }) {
	return (
		<>
			<b>Mask layers</b>
			{!mask && <div className="muted">Open a mask (Map tab, Mask).</div>}
			<div className="list mask-list">
				{mask?.colors.map((c, i) => (
					<div key={i} className={`row${mv.color === i ? " active" : ""}`} onClick={() => setMv({ color: i, tool: mv.tool === "erase" ? "brush" : mv.tool })} title={`Color ${c.join(", ")}`}>
						<span className="swatch" style={{ background: `rgb(${c.join(",")})` }} />
						<span className="name">{mask.names[i]}</span>
						{i < 9 && <kbd title={`Key ${keyText(`layer.${i + 1}`)}`}>{keysOf(`layer.${i + 1}`)[0] ? chordName(keysOf(`layer.${i + 1}`)[0]) : ""}</kbd>}
					</div>
				))}
			</div>
		</>
	);
}

// The paint rules: where the terrain takes the paint (see paintrules.ts).
function RulesFold({ layer, lineLayers, disabled, paint }: { layer: string; lineLayers: string[]; disabled: boolean; paint: () => void }) {
	const [r, setR] = useToolState("paint.rules", NO_RULES);
	const active = rulesActive(r);
	const bad = badRules(r);
	const limit = (key: (typeof RULES)[number]["key"], i: number, step: number, min: number | undefined, title: string) => {
		const set = (v: number | null) => setR({ ...r, [key]: r[key].map((o, k) => (k === i ? v : o)) });
		return <NumInput value={r[key][i] ?? undefined} step={step} min={min} title={title} placeholder={i ? "to" : "from"} onChange={set} onClear={() => set(null)} />;
	};
	return (
		<Fold id="paint.rules" label={`Paint rules${active && r.tools ? " (on)" : ""}`}>
			<div className="muted">Paint only where the terrain agrees with all of these rules. An empty field is no limit.</div>
			{RULES.map((x) => (
				<label key={x.key} className="field-row rule" title={x.help}>
					<span>{x.label}</span>
					{limit(x.key, 0, x.step, x.min, `${x.label}: from this value. Empty: no limit.`)}
					{limit(x.key, 1, x.step, x.min, `${x.label}: to this value. Empty: no limit.`)}
				</label>
			))}
			<label className="field-row" title="The lines of the distance rule: all roads (lines with an ID in the layers that show), or the lines and the polygon edges of one shape layer. For example, the streams of Water courses in the Shapes tab.">
				Lines <select value={r.lineLayer} onChange={(e) => setR({ ...r, lineLayer: e.target.value })}>
					<option value="">Roads</option>
					{[...new Set([...lineLayers, ...(r.lineLayer ? [r.lineLayer] : [])])].map((g) => <option key={g} value={g}>{g}</option>)}
				</select>
			</label>
			<label className="field-row" title="Hollow or ridge: compare the height with the mean of the ground up to this distance. Small: ditches and bumps. Large: valleys and hills.">Ground around m <NumInput value={r.reliefRadius} step={10} min={5} onChange={(v) => setR({ ...r, reliefRadius: v })} /></label>
			<label className="field-row" title="The edge of the painted area goes in and out by this distance, so that it is not a straight line. 0: exact.">Ragged edge m <NumInput value={r.ragged} step={1} min={0} onChange={(v) => setR({ ...r, ragged: v })} /></label>
			<label title="On: the brush, the fill, the polygon, and the lasso paint only where the rules agree. An erase does not use the rules. Off: only the button below uses them."><input type="checkbox" checked={r.tools} onChange={(e) => setR({ ...r, tools: e.target.checked })} />Use the rules for the paint tools</label>
			{bad.length > 0 && <div className="error">{bad.join(", ")}: the first value is larger than the second value.</div>}
			<div className="row wrap">
				<button disabled={disabled || !active || bad.length > 0} onClick={paint} title="Paint the selected layer on all the mask where the terrain agrees with the rules. One undo step.">Paint {layer} on the whole mask</button>
				<Btn icon="refresh-line" onClick={() => setR(NO_RULES)} title="Remove all rules">Reset values</Btn>
			</div>
		</Fold>
	);
}

export function PaintPanel(p: {
	mv: MaskView;
	setMv: (c: MvChange) => void;
	mask?: MaskInfo;
	sat?: Size;
	terrain?: Terrain;
	busy: string;
	texture?: { path: string; size: number; info: string };
	openTexture: () => void;
	loadTexture: (path: string, size: number) => void;
	satFollow: { on: boolean; size: number; ragged: number };
	setSatFollow: (s: { on: boolean; size: number; ragged: number }) => void;
	hasTextures: boolean;
	// The shape layers with lines or polygons, for the distance rule.
	lineLayers: string[];
	paintByRules: () => void;
	satFromMaskAll: () => void;
	// The ground texture of each palette index ("" for none), for the satellite blend.
	textures: string[];
	onError: Say;
}) {
	const k = p.mv.metersPerPx();
	const [sixLayers, setSixLayers] = useToolState("paint.sixLayers", true);
	const { mv, setMv, mask, sat, terrain, busy, texture, openTexture, loadTexture, satFollow, setSatFollow, hasTextures, lineLayers, paintByRules, satFromMaskAll, textures, onError } = p;
	return (
		<>
			<b>Brush</b>
			{mv.target === "sat" && mv.satTool === "color" && (
				<label className="field-row" title="Brush color. Ctrl+click in the image picks a color.">Color <input type="color" value={`#${mv.rgb.map((v) => v.toString(16).padStart(2, "0")).join("")}`} onChange={(e) => setMv({ rgb: [1, 3, 5].map((i) => parseInt(e.target.value.slice(i, i + 2), 16)) })} /></label>
			)}
			{mv.target === "sat" && mv.satTool === "texture" && (
				<>
					<Btn icon="folder-open-line" disabled={!sat} onClick={openTexture} title={texture?.info ?? "Load a PNG, BMP, or PAA texture"}>{texture ? texture.path.split(/[\\/]/).pop() : "Load texture"}</Btn>
					<label className="field-row" title="One repeat of the texture covers this many pixels of the satellite image">Repeat px <NumInput min={1} step={8} value={texture?.size ?? 64} onChange={(v) => texture && loadTexture(texture.path, Math.round(v))} /></label>
				</>
			)}
			{mv.target === "mask" && (mv.tool === "polygon" || mv.tool === "lasso") && (
				<label title="On: the polygon or the lasso restores the imported mask inside the shape (the same as the eraser). Off: it paints the selected layer."><input type="checkbox" checked={mv.polyErase} onChange={(e) => setMv({ polyErase: e.target.checked })} />Erase inside</label>
			)}
			<label className="field-row" title={`Brush radius in meters${k ? ` (${+(mv.radius / k).toFixed(1)} px of the ${mv.target === "mask" ? "mask" : "satellite image"})` : ""}. Ctrl+wheel or the keys ${keyText("paint.smaller")} and ${keyText("paint.larger")}.`}>Radius m {num(mv.radius, (v) => setMv({ radius: Math.max(0.1, v) }), 1, 0.1)}</label>
			<label className="field-row" title="Part of the radius with full opacity. Mask: below 1, the edge is dithered, and each pixel keeps an exact palette color. Satellite: the edge blends.">Hardness <input type="range" min={0} max={1} step={0.05} value={mv.hardness} onChange={(e) => setMv({ hardness: Number(e.target.value) })} /></label>
			<label className="field-row" title="Mask: below 1, the brush sets only some pixels (dithered). Satellite: the strength of the blend. One stroke never goes above this value, except smooth.">Opacity <input type="range" min={0.05} max={1} step={0.05} value={mv.opacity} onChange={(e) => setMv({ opacity: Number(e.target.value) })} /></label>
			{mv.target === "mask" && <label title="The brush, the fill, the polygon, the lasso, and the paint rules do not add a layer to a game tile that already has 6 layers (a tile can have 6 at most). The tiles are the tiles of the Export tab. A message tells which tiles did not take the paint. An erase can always paint."><input type="checkbox" checked={sixLayers} onChange={(e) => setSixLayers(e.target.checked)} />Not more than 6 layers in a tile</label>}
			{mv.target === "mask" && mask && <>
				<Fold id="paint.sat" label="Satellite image" open>
					<label title={sat ? "Each mask change (brush, fill, polygon, paint rules, shape and building actions) also paints the satellite image under it with the ground texture of the layer, scaled to the size below, so it shows from far away. Erase gives back the imported satellite image. One undo step with the mask change." : "Open a satellite image first"}><input type="checkbox" checked={satFollow.on} disabled={!sat} onChange={(e) => setSatFollow({ ...satFollow, on: e.target.checked })} />Paint the satellite image too</label>
					<label className="field-row" title="The ground texture covers this many meters on the satellite image, and its parts mix so that no repeat shows. A large size gives the mean color with some variation. For the two satellite actions here.">Texture size m {num(satFollow.size, (v) => setSatFollow({ ...satFollow, size: Math.max(1, v) }), 16, 1)}</label>
					<label className="field-row" title="The borders between the layers go in and out by this distance, so that they look natural. For 'Paint satellite from mask' here, and for 'Satellite from mask inside' in the Shapes tab. 0: the exact borders of the mask. A value of half a road width or more makes gaps in the roads.">Ragged border m {num(satFollow.ragged, (v) => setSatFollow({ ...satFollow, ragged: Math.max(0, v) }), 0.5, 0)}</label>
					<button disabled={!sat || !hasTextures || !!busy} onClick={satFromMaskAll} title="Paint the whole satellite image with the ground texture of the mask layer of each pixel, as 'Paint the satellite image too' does for a mask change. Layers without a ground texture do not change. One undo step. For one area: select a polygon in the Shapes tab, then 'Satellite from mask inside'.">Paint satellite from mask (whole map)</button>
					{!hasTextures && <div className="muted">No ground textures: set layers.cfg on the Map tab (Map files) and scan the asset folders with the layer RVMAT files.</div>}
				</Fold>
				<RulesFold layer={mask.names[mv.color]} lineLayers={lineLayers} disabled={!terrain || !!busy} paint={paintByRules} />
			</>}
			{mv.target === "sat" && sat && (
				<>
					<SatColorsPanel mv={mv} mask={mask} terrain={terrain} busy={busy} onError={onError} />
					{mask && <MaskBlendPanel mv={mv} mask={mask} terrain={terrain} textures={textures} busy={busy} onError={onError} />}
				</>
			)}
			<b className="sub">View</b>
			<label className="field-row" title="Opacity of the mask over the satellite image">Mask overlay <input type="range" min={0} max={1} step={0.05} value={mv.overlay} onChange={(e) => setMv({ overlay: Number(e.target.value) })} /></label>
			<div className="muted">Push {keyText("view.ground")} to show the satellite image, the mask with it, or only the mask.</div>
		</>
	);
}
