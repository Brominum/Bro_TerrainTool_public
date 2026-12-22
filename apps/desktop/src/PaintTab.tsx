// Paint tab: the ribbon (layers.cfg, mask colors, paint, tools, export), the mask layers (browser), and the brush settings.
import type { MaskInfo, SatTool, Terrain } from "./data";
import type { MaskTool, MaskView } from "./maskview";
import { Btn, Group, inTauri, NumInput, num, RBtn } from "./ui";
import { MaskBlendPanel } from "./MaskBlendPanel";
import { keyText } from "./keys";
import type { Say } from "./messages";

export const NO_ADJUST = { hue: 0, saturation: 0, lightness: 0, brightness: 0, contrast: 0 };
export type Adjust = typeof NO_ADJUST;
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

export function PaintRibbon({ mv, mask, hasMaskSrc, sat, busy, setMv, reloadCfg, openRemap, openClean, openNewCfg, hasCfg, exportMask, exportSat }: {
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
	exportMask: () => void;
	exportSat: () => void;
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
			<Group label="Export">
				<RBtn icon="file-download-line" label="Mask PNG" disabled={busyOrNo || (!mask && !hasMaskSrc)} onClick={exportMask} title="Write the mask as one RGB PNG with the palette colors. Without layers.cfg: write the mask image (for example after Clean)." />
				<RBtn icon="file-download-line" label="Satellite PNG" disabled={busyOrNo || !sat} onClick={exportSat} title="Write the satellite image as one 8-bit RGB PNG" />
			</Group>
		</>
	);
}

// Browser: the mask layers (the paint color of the mask brush).
export function MaskBrowser({ mv, mask, setMv }: { mv: MaskView; mask?: MaskInfo; setMv: (c: MvChange) => void }) {
	return (
		<>
			<b>Mask layers</b>
			{!mask && <div className="muted">Open a mask (Map tab, Open, Mask).</div>}
			<div className="list mask-list">
				{mask?.colors.map((c, i) => (
					<div key={i} className={`row${mv.color === i ? " active" : ""}`} onClick={() => setMv({ color: i, tool: mv.tool === "erase" ? "brush" : mv.tool })} title={`Color ${c.join(", ")}`}>
						<span className="swatch" style={{ background: `rgb(${c.join(",")})` }} />
						<span className="name">{mask.names[i]}</span>
					</div>
				))}
			</div>
		</>
	);
}

export function PaintPanel(p: {
	mv: MaskView;
	setMv: (c: MvChange) => void;
	mask?: MaskInfo;
	sat?: Size;
	terrain?: Terrain;
	busy: string;
	adj: Adjust;
	setAdj: (a: Adjust) => void;
	applyAdjust: () => void;
	texture?: { path: string; size: number; info: string };
	openTexture: () => void;
	loadTexture: (path: string, size: number) => void;
	satFollow: { on: boolean; size: number };
	setSatFollow: (s: { on: boolean; size: number }) => void;
	hasTextures: boolean;
	byHeight: { h: number; above: boolean };
	setByHeight: (b: { h: number; above: boolean }) => void;
	paintByHeight: () => void;
	satFromMaskAll: () => void;
	// The ground texture of each palette index ("" for none), for the satellite blend.
	textures: string[];
	onError: Say;
}) {
	const k = p.mv.metersPerPx();
	const { mv, setMv, mask, sat, terrain, busy, adj, setAdj, applyAdjust, texture, openTexture, loadTexture, satFollow, setSatFollow, hasTextures, byHeight, setByHeight, paintByHeight, satFromMaskAll, textures, onError } = p;
	return (
		<>
			<b>Brush</b>
			{mv.target === "sat" && mv.satTool === "color" && (
				<label className="field-row" title="Brush color. Ctrl+click in the image picks a color.">Color <input type="color" value={`#${mv.rgb.map((v) => v.toString(16).padStart(2, "0")).join("")}`} onChange={(e) => setMv({ rgb: [1, 3, 5].map((i) => parseInt(e.target.value.slice(i, i + 2), 16)) })} /></label>
			)}
			{mv.target === "sat" && sat && (
				<>
					<b className="sub">Whole image</b>
					<div className="muted">Brightness and contrast, then hue, saturation, and lightness, on all pixels. One undo step.</div>
					<label className="field-row" title="Turn all colors around the color wheel, -180 to 180 degrees">Hue ° <NumInput value={adj.hue} onChange={(v) => setAdj({ ...adj, hue: Math.max(-180, Math.min(180, v)) })} step={5} min={-180} max={180} /></label>
					{(["saturation", "lightness", "brightness", "contrast"] as const).map((k) => (
						<label key={k} className="field-row" title={`-100 to 100 %. 0: no change.`}>{k[0].toUpperCase() + k.slice(1)} % <NumInput value={adj[k]} onChange={(v) => setAdj({ ...adj, [k]: Math.max(-100, Math.min(100, v)) })} step={5} min={-100} max={100} /></label>
					))}
					<div className="row wrap">
						<Btn icon="contrast-drop-2-line" disabled={!!busy || Object.values(adj).every((v) => v === 0)} onClick={applyAdjust} title={`Change the whole satellite image (${keyText("edit.undo")} gives it back)`}>Apply</Btn>
						<Btn icon="refresh-line" onClick={() => setAdj(NO_ADJUST)} title="Set all values to 0">Reset values</Btn>
					</div>
					{mask && <MaskBlendPanel mv={mv} mask={mask} terrain={terrain} textures={textures} busy={busy} onError={onError} />}
				</>
			)}
			{mv.target === "sat" && mv.satTool === "texture" && (
				<>
					<Btn icon="folder-open-line" disabled={!sat} onClick={openTexture} title={texture?.info ?? "Load a PNG, BMP, or PAA texture"}>{texture ? texture.path.split(/[\\/]/).pop() : "Load texture"}</Btn>
					<label className="field-row" title="One repeat of the texture covers this many pixels of the satellite image">Repeat px <input type="number" min={1} step={8} value={texture?.size ?? 64} onChange={(e) => texture && loadTexture(texture.path, Math.max(1, Math.round(Number(e.target.value) || 1)))} /></label>
				</>
			)}
			{mv.target === "mask" && (mv.tool === "polygon" || mv.tool === "lasso") && (
				<label title="On: the polygon or the lasso restores the imported mask inside the shape (the same as the eraser). Off: it paints the selected layer."><input type="checkbox" checked={mv.polyErase} onChange={(e) => setMv({ polyErase: e.target.checked })} />Erase inside</label>
			)}
			<label className="field-row" title={`Brush radius in meters${k ? ` (${+(mv.radius / k).toFixed(1)} px of the ${mv.target === "mask" ? "mask" : "satellite image"})` : ""}. Ctrl+wheel or the keys ${keyText("paint.smaller")} and ${keyText("paint.larger")}.`}>Radius m {num(mv.radius, (v) => setMv({ radius: Math.max(0.1, v) }), 1, 0.1)}</label>
			<label className="field-row" title="Part of the radius with full opacity. Mask: below 1, the edge is dithered, and each pixel keeps an exact palette color. Satellite: the edge blends.">Hardness <input type="range" min={0} max={1} step={0.05} value={mv.hardness} onChange={(e) => setMv({ hardness: Number(e.target.value) })} /></label>
			<label className="field-row" title="Mask: below 1, the brush sets only some pixels (dithered). Satellite: the strength of the blend. One stroke never goes above this value, except smooth.">Opacity <input type="range" min={0.05} max={1} step={0.05} value={mv.opacity} onChange={(e) => setMv({ opacity: Number(e.target.value) })} /></label>
			{mv.target === "mask" && mask && <>
				<b className="sub">Satellite image</b>
				<label title={sat ? "Each mask change (brush, fill, polygon, paint by height, shape and building actions) also paints the satellite image under it with the ground texture of the layer, scaled to the size below, so it shows from far away. Erase gives back the imported satellite image. One undo step with the mask change." : "Open a satellite image first"}><input type="checkbox" checked={satFollow.on} disabled={!sat} onChange={(e) => setSatFollow({ ...satFollow, on: e.target.checked })} />Paint the satellite image too</label>
				<label className="field-row" title="One repeat of the ground texture covers this many meters on the satellite image (a large size gives the mean color with some variation). For the two satellite actions here.">Texture size m {num(satFollow.size, (v) => setSatFollow({ ...satFollow, size: Math.max(1, v) }), 16, 1)}</label>
				<button disabled={!sat || !hasTextures || !!busy} onClick={satFromMaskAll} title="Paint the whole satellite image with the ground texture of the mask layer of each pixel, as 'Paint the satellite image too' does for a mask change. Layers without a ground texture do not change. One undo step. For one area: select a polygon in the Shapes tab, then 'Satellite from mask inside'.">Paint satellite from mask (whole map)</button>
				{!hasTextures && <div className="muted">No ground textures: set layers.cfg on the Map tab (Map files) and scan the asset folders with the layer RVMAT files.</div>}
				<b className="sub">Paint by height</b>
				<div className="muted">Paint the selected layer ({mask.names[mv.color]}) on all the mask where the terrain is above or below a height. One undo step.</div>
				<label className="field-row" title="Height in meters above sea level">Height m {num(byHeight.h, (v) => setByHeight({ ...byHeight, h: v }), 1)}</label>
				<div className="row">
					<label><input type="radio" checked={byHeight.above} onChange={() => setByHeight({ ...byHeight, above: true })} />Above</label>
					<label><input type="radio" checked={!byHeight.above} onChange={() => setByHeight({ ...byHeight, above: false })} />Below</label>
				</div>
				<button disabled={!terrain || !!busy} onClick={paintByHeight} title="Paint the selected layer where the terrain is at this height or above (Above), or lower than it (Below)">Paint {mask.names[mv.color]} {byHeight.above ? "above" : "below"} {byHeight.h} m</button>
			</>}
			<b className="sub">View</b>
			<label className="field-row" title="Opacity of the mask over the satellite image">Mask overlay <input type="range" min={0} max={1} step={0.05} value={mv.overlay} onChange={(e) => setMv({ overlay: Number(e.target.value) })} /></label>
			<div className="muted">The Ground group of the viewport panel (at the bottom) selects the satellite image, the mask, or both.</div>
		</>
	);
}
