// The last settings of the tools. The project file keeps them (settings.tools), so a project opens with the tool settings of its last
// save. A tool class gives its fields (keepFields). A panel keeps its settings with useToolState: the settings stay also when the
// panel closes. A saved value replaces a value only when it has the same type (see merge), so an old or a changed file is safe.
import { useSyncExternalStore } from "react";

// Tool classes: read and set the saved fields.
const classes = new Map<string, { get: () => unknown; set: (v: unknown) => void }>();
// Panel settings, and saved panel settings that no panel has read yet (the panel gives the defaults when it opens).
const values = new Map<string, unknown>();
let pending: Record<string, unknown> = {};
const listeners = new Set<() => void>();

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

// The saved value on the current value: the same type only. Objects merge key by key; keys that only the saved value has stay (for
// example the weights of each rock kind). Arrays are taken as they are.
export function merge<T>(cur: T, saved: unknown): T {
	if (isObject(cur)) {
		if (!isObject(saved)) return cur;
		const out: Record<string, unknown> = { ...cur };
		for (const [k, v] of Object.entries(saved)) out[k] = k in cur ? merge(cur[k], v) : v;
		return out as T;
	}
	if (Array.isArray(cur)) return (Array.isArray(saved) ? saved : cur) as T;
	return (typeof saved === typeof cur ? saved : cur) as T;
}

// Keep fields of a tool object under a name.
export function keepFields<T extends object>(name: string, obj: T, keys: (keyof T & string)[]) {
	classes.set(name, {
		get: () => Object.fromEntries(keys.map((k) => [k, obj[k]])),
		set: (v) => {
			if (!isObject(v)) return;
			for (const k of keys) if (k in v) obj[k] = merge(obj[k], v[k]);
		},
	});
}

// The settings of a panel, as useState. `initial` gives the defaults when no value is kept yet.
export function useToolState<T>(name: string, initial: T): [T, (v: T | ((old: T) => T)) => void] {
	const get = (): T => {
		if (!values.has(name)) {
			values.set(name, name in pending ? merge(initial, pending[name]) : initial);
			delete pending[name];
		}
		return values.get(name) as T;
	};
	const v = useSyncExternalStore((f) => (listeners.add(f), () => listeners.delete(f)), get);
	const set = (n: T | ((old: T) => T)) => {
		values.set(name, typeof n === "function" ? (n as (old: T) => T)(get()) : n);
		for (const f of listeners) f();
	};
	return [v, set];
}

// All tool settings, for the project file.
export function toolStates(): Record<string, unknown> {
	const out: Record<string, unknown> = { ...pending };
	for (const [k, v] of values) out[k] = v;
	for (const [k, c] of classes) out[k] = c.get();
	return out;
}

// The settings with a palette index of the mask: one index (-1 is none), and lists of indices. "satBlend" has one entry for each index.
const LAYER_KEYS = new Set(["yardColor", "wornColor", "roadColor", "fieldColor", "cliffColor", "screeColor"]);
const LAYER_LISTS = new Set(["colors", "fill.colors", "exclude"]);
// The settings `v` (with the name `key`) after a change of the mask palette. `map`: the new index of each old index, null when the layer
// is gone (see paletteMap in ground.ts).
export function remapLayers<T>(v: T, map: (number | null)[], key = ""): T {
	const to = (i: unknown) => map[i as number] ?? -1;
	if (LAYER_KEYS.has(key)) return (typeof v === "number" && v >= 0 ? to(v) : v) as T;
	if (Array.isArray(v)) return (LAYER_LISTS.has(key) ? v.map(to).filter((i) => i >= 0) : v) as T;
	if (!isObject(v)) return v;
	if (key === "satBlend" && Array.isArray(v.layers)) {
		const layers: unknown[] = [];
		v.layers.forEach((l, i) => to(i) >= 0 && (layers[to(i)] = l));
		return { ...v, layers: Array.from(layers) } as T;
	}
	return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, remapLayers(x, map, k)])) as T;
}

// The same for the settings of all tools.
export function remapToolLayers(map: (number | null)[]) {
	loadToolStates(remapLayers(toolStates(), map));
}

// Set the tool settings of a project file. Tools without a saved value keep their settings.
export function loadToolStates(saved: unknown) {
	if (!isObject(saved)) return;
	for (const [k, v] of Object.entries(saved)) {
		const c = classes.get(k);
		if (c) c.set(v);
		else if (values.has(k)) values.set(k, merge(values.get(k), v));
		else pending[k] = v;
	}
	for (const f of listeners) f();
}
