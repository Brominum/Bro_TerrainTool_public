// Satellite blend panel (Paint tab, satellite image): a staging layer of the ground textures of the mask layers over the satellite image,
// with an opacity and a blend mode for each mask layer and one opacity for all (see maskblend.rs in the core). The view
// show it while Preview is on. Apply paints it into the image (one undo step) and ends the preview. The project does not save the
// preview; the settings stay (see toolstate.ts).
import { useEffect, useState } from "react";
import { maskBlendApply, maskBlendSet, type BlendMode, type LayerBlend, type MaskInfo, type Terrain } from "./data";
import type { MaskView } from "./maskview";
import { useToolState } from "./toolstate";
import { Btn, Fold, num } from "./ui";
import { keyText } from "./keys";
import type { Say } from "./messages";

interface BlendSettings {
	// Percent. The opacity of the full layer.
	opacity: number;
	// One repeat of each ground texture in meters.
	size: number;
	// The blend of each palette index (opacity in percent).
	layers: LayerBlend[];
}

const MODES: { mode: BlendMode; name: string; title: string }[] = [
	{ mode: "normal", name: "Normal", title: "The texture color" },
	{ mode: "multiply", name: "Multiply", title: "The satellite color times the texture color: darker" },
	{ mode: "overlay", name: "Overlay", title: "More contrast: the dark parts of the satellite image get darker and the light parts lighter, with the texture" },
	{ mode: "softLight", name: "Soft light", title: "A gentle overlay" },
	{ mode: "detail", name: "Detail", title: "The satellite color with the light and dark of the texture" },
	{ mode: "color", name: "Color", title: "The texture color with the brightness of the satellite image" },
];

const DEFAULTS: BlendSettings = { opacity: 50, size: 256, layers: [] };
const LAYER: LayerBlend = { opacity: 100, mode: "normal" };

// True while the preview shows. A mask change then shows on the satellite image too (see App, onPainted).
let shown = false;
export const blendShown = () => shown;

export function MaskBlendPanel({ mv, mask, terrain, textures, busy, onError }: { mv: MaskView; mask: MaskInfo; terrain?: Terrain; textures: string[]; busy: string; onError: Say }) {
	const [s, setS] = useToolState("satBlend", DEFAULTS);
	// The preview is not a setting: it stays only while the tool runs (also when the panel closes).
	const [preview, setPreview] = useState(shown);
	const layers = mask.names.map((_, i) => s.layers[i] ?? LAYER);
	const set = (v: Partial<BlendSettings>) => setS({ ...s, layers, ...v });
	const setLayer = (i: number, v: Partial<LayerBlend>) => set({ layers: layers.map((l, k) => (k === i ? { ...l, ...v } : l)) });
	const sat = mv.sat;
	const repeat = sat && terrain ? (s.size * sat.width) / (terrain.ncols * terrain.cell) : 0;
	// The preview follows each change of the settings (after a short time, so typing a value does not start many jobs).
	const key = JSON.stringify([preview, s.opacity, repeat, layers, textures]);
	useEffect(() => {
		if (!sat || !repeat) return;
		if (!preview && !shown) return;
		const t = setTimeout(() => {
			maskBlendSet(textures, repeat, layers.map((l) => ({ opacity: l.opacity / 100, mode: l.mode })), s.opacity / 100, preview)
				.then((r) => {
					shown = preview;
					if (r) mv.satRefresh(r);
				})
				.catch((e) => {
					onError(String(e), "error");
					setPreview(false);
				});
		}, 250);
		return () => clearTimeout(t);
	}, [key]);
	const apply = async () => {
		try {
			await mv.satStep(() => maskBlendApply());
			await mv.idle();
			shown = false;
			setPreview(false);
			onError(`The satellite blend is on the satellite image (${keyText("edit.undo")} removes it).`);
		} catch (e) {
			onError(String(e), "error");
		}
	};
	const none = !textures.some(Boolean);
	return (
		<Fold id="paint.blend" label="Satellite blend">
			<div className="muted">A staging layer: the ground texture of each mask layer over the satellite image, with an opacity and a blend mode for each layer. The views show it while Preview is on. The image does not change until you click Apply.</div>
			{none && <div className="muted">No ground textures: set layers.cfg on the Map tab (Map files) and scan the asset folders with the layer RVMAT files.</div>}
			<label title="Show the blend over the satellite image in the view. A change of a value shows at once."><input type="checkbox" checked={preview} disabled={none || !sat} onChange={(e) => setPreview(e.target.checked)} />Preview</label>
			<label className="field-row" title="The opacity of the full blend, in percent">Opacity % {num(s.opacity, (v) => set({ opacity: Math.min(100, Math.max(0, v)) }), 5, 0)}</label>
			<label className="field-row" title="One repeat of each ground texture covers this many meters on the satellite image (a large size gives the mean color with some variation)">Texture size m {num(s.size, (v) => set({ size: Math.max(1, v) }), 16, 1)}</label>
			<div className="model-scroll blend-layers">
				{mask.names.map((n, i) => (
					<div key={i} className="row" title={textures[i] ? `${n}: ${textures[i]}` : `${n}: no ground texture (no change)`}>
						<span className="swatch" style={{ background: `rgb(${mask.colors[i].join(",")})` }} />
						<span className="name" style={{ opacity: textures[i] ? 1 : 0.5 }}>{n}</span>
						<select value={layers[i].mode} disabled={!textures[i]} onChange={(e) => setLayer(i, { mode: e.target.value as BlendMode })} title={MODES.find((m) => m.mode === layers[i].mode)?.title}>
							{MODES.map((m) => <option key={m.mode} value={m.mode} title={m.title}>{m.name}</option>)}
						</select>
						<span title="The opacity of this layer in percent (0: no change)">{num(layers[i].opacity, (v) => setLayer(i, { opacity: Math.min(100, Math.max(0, v)) }), 10, 0)}</span>
					</div>
				))}
			</div>
			<div className="row">
				<Btn icon="check-line" disabled={!preview || !!busy} onClick={() => void apply()} title="Paint the blend on the satellite image (one undo step), then end the preview">Apply</Btn>
				<Btn icon="refresh-line" onClick={() => set({ opacity: DEFAULTS.opacity, layers: mask.names.map(() => LAYER) })} title="All layers to Normal at 100 %, and the opacity to 50 %">Reset values</Btn>
			</div>
		</Fold>
	);
}
