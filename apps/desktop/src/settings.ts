// The settings of this PC (Settings tab), apart from the keys (keys.ts) and the theme. The tool keeps only the changed values
// (localStorage), so a new default of a later version comes through. The views read the values when they use them (setting), and
// onSettings tells them about a change. A value out of its range goes to the nearest limit, so an old or an edited file is safe.
import { useSyncExternalStore } from "react";

export type Settings = {
	uiScale: number;
	workDrive: string;
	// binarize_x64.exe and the glTF folder: the tool reads ODOL models from their glTF export (Settings tab, Paths).
	binarizeExe: string;
	gltfFolder: string;
	autosave: boolean;
	autosaveMinutes: number;
	openLast: boolean;
	recentCount: number;
	fov: number;
	contourStep: number;
	lookSpeed: number;
	invertY: boolean;
	fastFactor: number;
	fpsLimit: number;
	slowInBackground: boolean;
	shadowSize: number;
	clutterDensity: number;
	antialias: boolean;
	turnSnap: number;
	turnFine: number;
	dragPx: number;
	brushStep: number;
	objectUndoGb: number;
	satUndoGb: number;
	maskUndoGb: number;
	heightUndoGb: number;
};
export const DEFAULTS: Settings = {
	uiScale: 100,
	workDrive: "P:\\",
	binarizeExe: "",
	gltfFolder: "",
	autosave: true,
	autosaveMinutes: 5,
	openLast: false,
	recentCount: 5,
	fov: 60,
	contourStep: 10,
	lookSpeed: 1,
	invertY: false,
	fastFactor: 5,
	fpsLimit: 0,
	slowInBackground: false,
	shadowSize: 4096,
	clutterDensity: 100,
	antialias: true,
	turnSnap: 15,
	turnFine: 5,
	dragPx: 5,
	brushStep: 1.25,
	objectUndoGb: 2,
	satUndoGb: 4,
	maskUndoGb: 0.5,
	heightUndoGb: 0.5,
};
// The smallest and the largest value of each number setting.
export const LIMITS: { [K in keyof Settings]?: [number, number] } = {
	uiScale: [50, 200],
	autosaveMinutes: [1, 60],
	recentCount: [1, 20],
	fov: [30, 110],
	contourStep: [0.5, 500],
	lookSpeed: [0.2, 5],
	fastFactor: [1, 20],
	fpsLimit: [0, 240],
	shadowSize: [1024, 8192],
	clutterDensity: [10, 100],
	turnSnap: [1, 90],
	turnFine: [0.5, 45],
	dragPx: [1, 30],
	brushStep: [1.05, 2],
	objectUndoGb: [0.25, 16],
	satUndoGb: [0.25, 64],
	maskUndoGb: [0.125, 16],
	heightUndoGb: [0.125, 16],
};
// The shadow map sizes that the GPU uses well (powers of 2).
export const SHADOW_SIZES = [1024, 2048, 4096, 8192];

const STORE = "terrainTool.settings";
let changes: Partial<Settings> = {};
let version = 0;
const listeners = new Set<() => void>();
// A value of the right type, in its range. Else undefined.
function clean<K extends keyof Settings>(k: K, v: unknown): Settings[K] | undefined {
	const d = DEFAULTS[k];
	if (typeof v !== typeof d) return undefined;
	// The work drive: the root of a drive letter ("p", "P:", or "P:\\" give "P:\\").
	if (k === "workDrive") {
		const m = /^\s*([a-z])(:[\\/]?)?\s*$/i.exec(v as string);
		return m ? (`${m[1].toUpperCase()}:\\` as Settings[K]) : undefined;
	}
	if (typeof v === "number") {
		if (!Number.isFinite(v)) return undefined;
		const [lo, hi] = LIMITS[k] ?? [-Infinity, Infinity];
		let n = Math.min(hi, Math.max(lo, v));
		if (k === "shadowSize") n = SHADOW_SIZES.reduce((a, b) => (Math.abs(b - n) < Math.abs(a - n) ? b : a));
		return n as Settings[K];
	}
	return v as Settings[K];
}
const changed = () => {
	version++;
	for (const f of listeners) f();
};
// Read the changed values again (at the start and after an import of the settings).
export function loadSettings() {
	changes = {};
	try {
		const v = JSON.parse(localStorage.getItem(STORE) ?? "{}");
		for (const k of Object.keys(DEFAULTS) as (keyof Settings)[]) {
			const c = clean(k, v?.[k]);
			if (c !== undefined && c !== DEFAULTS[k]) (changes as Record<string, unknown>)[k] = c;
		}
	} catch {
		changes = {};
	}
	changed();
}
const save = () => {
	try {
		if (Object.keys(changes).length) localStorage.setItem(STORE, JSON.stringify(changes));
		else localStorage.removeItem(STORE);
	} catch {
		// The settings are not kept for the next start.
	}
	changed();
};
// The value of a setting now.
export const setting = <K extends keyof Settings>(k: K): Settings[K] => (changes[k] ?? DEFAULTS[k]) as Settings[K];
export const isDefault = (k: keyof Settings) => !(k in changes);
// Set a value. The default value removes the change.
export function setSetting<K extends keyof Settings>(k: K, v: Settings[K]) {
	const c = clean(k, v);
	if (c === undefined) return;
	if (c === DEFAULTS[k]) delete changes[k];
	else changes[k] = c;
	save();
}
// The default values for the given settings, or for all settings.
export function resetSettings(ks?: (keyof Settings)[]) {
	if (ks) for (const k of ks) delete changes[k];
	else changes = {};
	save();
}
export const onSettings = (f: () => void) => (listeners.add(f), () => void listeners.delete(f));
// React: draw again after a change of the settings.
export const useSettings = () => useSyncExternalStore(onSettings, () => version);
loadSettings();
