// Colors panel (Paint tab, satellite image): hue, saturation, lightness, brightness, and contrast of the whole satellite image and of the
// pixels of each mask layer. The views show the change while Preview is on (LayerColors in maskblend.rs in the core). Apply paints it
// into the image (one undo step). The project keeps the soft border, but not the values.
import { useEffect, useState } from "react";
import { satColorsApply, satColorsSet, type MaskInfo, type Terrain } from "./data";
import { keyText } from "./keys";
import type { MaskView } from "./maskview";
import type { Say } from "./messages";
import { COLOR_KEYS, colorText, coreColors, NO_COLORS, pick, setColors, WHOLE, type Colors } from "./satcolors";
import { useToolState } from "./toolstate";
import { Btn, Fold, num, NumInput } from "./ui";

const HELP = {
	hue: "Turn the colors around the color wheel, -180 to 180 degrees",
	saturation: "-100: gray. 0: no change. 100: two times the saturation.",
	lightness: "-100: black. 0: no change. 100: white.",
	brightness: "Add the same amount to red, green, and blue. 0: no change.",
	contrast: "-100: flat gray. 0: no change. 100: two times the contrast.",
};

// The values and the selection stay when the panel closes (for example in a different tab), because the views show the change also then.
const kept = { colors: {} as Colors, sel: [WHOLE], preview: true };
// True while a change shows in the views. A mask change then shows on the satellite image too (see App, onPainted).
let shown = false;
export const colorsShown = () => shown;

export function SatColorsPanel({ mv, mask, terrain, busy, onError }: { mv: MaskView; mask?: MaskInfo; terrain?: Terrain; busy: string; onError: Say }) {
	const [colors, setC] = useState(kept.colors);
	const [picked, setSel] = useState(kept.sel);
	const [preview, setP] = useState(kept.preview);
	const targets = [{ id: WHOLE, name: "Whole image" }, ...(mask?.colors.map((c, i) => ({ id: c.join(), name: mask.names[i] })) ?? [])];
	// A layer that is gone is not selected.
	const there = picked.filter((t) => targets.some((x) => x.id === t));
	const sel = there.length ? there : [WHOLE];
	const set = (c: Colors) => setC((kept.colors = c));
	const v = colors[sel[0]] ?? NO_COLORS;
	const core = coreColors(colors, mask?.colors ?? []);
	const [soft, setSoft] = useToolState("satColors.soft", 2);
	const softPx = mv.sat && terrain ? (soft * mv.sat.width) / (terrain.ncols * terrain.cell) : 0;
	const show = preview && core.any;
	// The view follows each change of a value, after a short time, so that the movement of a slider does not start many jobs.
	const key = JSON.stringify([show, core.all, core.layers, softPx]);
	useEffect(() => {
		if (!mv.sat || (!show && !shown)) return;
		const t = setTimeout(() => {
			const off = coreColors({}, []);
			satColorsSet(...(show ? [core.all, core.layers, softPx] as const : [off.all, off.layers, 0] as const)).then(
				(r) => {
					shown = show;
					if (r) mv.satRefresh(r);
				},
				(e) => onError(String(e), "error"),
			);
		}, 120);
		return () => clearTimeout(t);
	}, [key]);
	const [working, setWorking] = useState(false);
	const apply = async () => {
		setWorking(true);
		try {
			await mv.satStep(() => satColorsApply(core.all, core.layers, softPx));
			await mv.idle();
			// The next effect then removes the preview, also when it started just before Apply.
			shown = true;
			set({});
			onError(`The satellite image has the new colors (${keyText("edit.undo")} gives the old colors back).`);
		} catch (e) {
			onError(String(e), "error");
		} finally {
			setWorking(false);
		}
	};
	return (
		<Fold id="paint.adjust" label="Colors">
			<div className="muted">Change the colors of the whole image, or only the pixels of a mask layer (for example all asphalt). The image does not change until you click Apply.</div>
			<div className="list mask-list color-targets">
				{targets.map((t, i) => (
					<div key={t.id} className={`row${sel.includes(t.id) ? " active" : ""}`} onClick={(e) => setSel((kept.sel = pick(sel, t.id, e.ctrlKey)))} title={i ? "The pixels of this mask layer. Ctrl+click selects more than one." : "All pixels. This change comes first, then the changes of the layers."}>
						{i ? <span className="swatch" style={{ background: `rgb(${t.id})` }} /> : null}
						<span className="name">{t.name}</span>
						<kbd>{colorText(colors[t.id])}</kbd>
					</div>
				))}
			</div>
			{COLOR_KEYS.map((k) => {
				const max = k === "hue" ? 180 : 100;
				const change = (n: number) => set(setColors(colors, sel, k, n));
				return (
					<label key={k} className="field-row slide colors" title={HELP[k]}>
						<span>{k[0].toUpperCase() + k.slice(1)} {k === "hue" ? "°" : "%"}</span>
						<input type="range" min={-max} max={max} value={v[k]} onChange={(e) => change(Number(e.target.value))} onDoubleClick={() => change(0)} />
						<NumInput value={v[k]} onChange={change} step={k === "hue" ? 5 : 1} min={-max} max={max} />
					</label>
				);
			})}
			<label className="field-row" title="The change of a layer fades out over this distance on the two sides of its border. 0: as sharp as the mask. Keep it below half a road width: a larger value also makes the change of the roads weaker. The whole image has no border.">Soft border m {num(soft, (n) => setSoft(Math.max(0, n)), 0.5, 0)}</label>
			<label title="Show the change in the views. Off: the views show the image without the change, to compare."><input type="checkbox" checked={preview} onChange={(e) => setP((kept.preview = e.target.checked))} />Preview</label>
			<div className="row wrap">
				<Btn icon="check-line" disabled={!!busy || working || !core.any || !mv.sat} onClick={() => void apply()} title="Change the satellite image for all targets with values (one undo step), then set the values to 0">Apply</Btn>
				<Btn icon="refresh-line" disabled={!core.any} onClick={() => set({})} title="Set all values of all targets to 0">Reset values</Btn>
			</div>
		</Fold>
	);
}
