// The color changes of the satellite image in the Paint tab: one for the whole image, and one for each mask layer.
import type { SatAdjust } from "./data";

// Hue in degrees (-180 to 180), the others in percent (-100 to 100).
export const NO_COLORS: SatAdjust = { hue: 0, saturation: 0, lightness: 0, brightness: 0, contrast: 0 };
export const COLOR_KEYS = ["hue", "saturation", "lightness", "brightness", "contrast"] as const;
// The change of each target: "" is the whole image, else the mask color ("r,g,b"). The color stays when the order of the layers changes.
export type Colors = Record<string, SatAdjust>;
export const WHOLE = "";

export const changes = (a: SatAdjust | undefined) => !!a && COLOR_KEYS.some((k) => a[k] !== 0);

// Set one value of all the selected targets.
export function setColors(c: Colors, targets: string[], k: keyof SatAdjust, v: number): Colors {
	const max = k === "hue" ? 180 : 100;
	const n = Math.max(-max, Math.min(max, v));
	return { ...c, ...Object.fromEntries(targets.map((t) => [t, { ...(c[t] ?? NO_COLORS), [k]: n }])) };
}

// The values for the core: the whole image, and one value for each mask color.
export function coreColors(c: Colors, palette: number[][]): { all: SatAdjust; layers: SatAdjust[]; any: boolean } {
	const core = (a: SatAdjust = NO_COLORS): SatAdjust => ({ hue: a.hue, saturation: a.saturation / 100, lightness: a.lightness / 100, brightness: a.brightness / 100, contrast: a.contrast / 100 });
	const layers = palette.map((p) => c[p.join()]);
	return { all: core(c[WHOLE]), layers: layers.map(core), any: [c[WHOLE], ...layers].some(changes) };
}

// The changed values as a short text, for example "H +20, L -5".
export const colorText = (a: SatAdjust | undefined) =>
	a
		? COLOR_KEYS.filter((k) => a[k] !== 0)
				.map((k) => `${k[0].toUpperCase()} ${a[k] > 0 ? "+" : ""}${a[k]}`)
				.join(", ")
		: "";

// The selection after a click on a target. With Ctrl, the target goes in or out, but one target always stays.
export function pick(sel: string[], t: string, ctrl: boolean): string[] {
	if (!ctrl) return [t];
	const rest = sel.filter((x) => x !== t);
	return rest.length === sel.length ? [...sel, t] : rest.length ? rest : sel;
}
