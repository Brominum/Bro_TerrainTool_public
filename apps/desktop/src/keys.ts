// The key bindings: one list of all key actions of the tool, with their default keys. The user can change the keys in the Settings tab.
// The tool keeps only the changed keys (localStorage), so a new default of a later version comes through for the keys that the user did
// not change. A key is a "chord": the modifiers in the order Ctrl, Shift, Alt, then the KeyboardEvent.code of the key (for example
// "Ctrl+Shift+KeyS"). The code is the position of the key, not its letter, so W A S D stay at the same place on all keyboard layouts.
// The labels use the letters of the keyboard layout of the user.
import { useSyncExternalStore } from "react";

// The parts of the tool that read keys. Two actions can use the same key only when their scopes are never active at the same time.
export type Scope = "global" | "common" | "switch" | "camera" | "terrain" | "paint" | "objects";
export const SCOPES: { id: Scope; name: string; help: string }[] = [
	{ id: "global", name: "All tabs", help: "These keys work in all of the window." },
	{ id: "common", name: "Tools and views", help: "These keys work when the 3D view has the focus." },
	{ id: "switch", name: "Fast change of the task", help: "One key goes to a tab, and the tab has its last tool ready. Hold the key, paint or click in the view, then release it: you go back to the task before it." },
	{ id: "camera", name: "Camera", help: "These keys work when the 3D view has the focus." },
	{ id: "objects", name: "Objects", help: "The object editor: these keys work in the 3D view of the Objects tab while no other tool is active." },
	{ id: "terrain", name: "Terrain", help: "These keys work in the Terrain tab." },
	{ id: "paint", name: "Paint", help: "These keys work in the 3D view of the Paint tab." },
];
// A hold action works while the key stays down (the camera move). It has one key and no modifiers.
export type Action = { id: string; label: string; scope: Scope; keys: string[]; hold?: boolean };
// Each action has up to 2 keys.
export const SLOTS = 2;
// The names of the tabs, in the order of STAGES (ui.tsx). This file does not use ui.tsx, because the views that use it run in the tests too.
const TABS = ["Map", "Terrain", "Paint", "Shapes", "Objects", "Config", "Export"];
export const ACTIONS: Action[] = [
	{ id: "app.save", label: "Save the project", scope: "global", keys: ["Ctrl+KeyS"] },
	{ id: "app.saveAs", label: "Save the project as a new file", scope: "global", keys: ["Ctrl+Shift+KeyS"] },
	...TABS.map((name, i): Action => ({ id: `app.tab${i + 1}`, label: `Go to the ${name} tab`, scope: "global", keys: [`Ctrl+Digit${i + 1}`] })),
	{ id: "app.settings", label: "Open or close the settings", scope: "global", keys: ["Ctrl+Comma"] },
	{ id: "app.keySheet", label: "Show or hide the list of keys", scope: "global", keys: ["F1"] },
	{ id: "edit.undo", label: "Undo", scope: "global", keys: ["Ctrl+KeyZ"] },
	{ id: "edit.redo", label: "Redo", scope: "global", keys: ["Ctrl+KeyY"] },
	{ id: "tool.cancel", label: "Stop the tool, cancel the area, or clear the selection", scope: "common", keys: ["Escape"] },
	{ id: "tool.finish", label: "End the line, the polygon, or the area", scope: "common", keys: ["Enter", "NumpadEnter"] },
	{ id: "tool.backPoint", label: "Remove the last point", scope: "common", keys: ["Backspace"] },
	{ id: "tool.delete", label: "Delete the selection (objects, points, names)", scope: "common", keys: ["Delete"] },
	{ id: "tool.turn", label: "Turn the model, the composition, or the fence piece that you place", scope: "common", keys: ["KeyR"] },
	{ id: "view.focus", label: "Go to the selection", scope: "common", keys: ["KeyF"] },
	{ id: "view.focusNext", label: "Go to the next selected object (one at a time)", scope: "common", keys: ["Shift+KeyF"] },
	{ id: "view.focusPrev", label: "Go to the previous selected object (one at a time)", scope: "common", keys: ["Alt+KeyF"] },
	{ id: "go.objects", label: "Objects: the last tool or model (again: select)", scope: "switch", keys: ["KeyE"] },
	{ id: "go.terrain", label: "Terrain: the last brush", scope: "switch", keys: ["KeyT"] },
	{ id: "go.paint", label: "Paint: the last brush and layer", scope: "switch", keys: ["KeyB"] },
	{ id: "go.shapes", label: "Shapes", scope: "switch", keys: ["KeyG"] },
	{ id: "go.back", label: "Go back to the tab before", scope: "switch", keys: ["Backquote"] },
	{ id: "obj.again", label: "Place the last model again", scope: "switch", keys: ["KeyV"] },
	{ id: "tool.pick", label: "Pick under the mouse: the model to place, the mask layer or the color, the height to flatten", scope: "switch", keys: ["KeyC"] },
	{ id: "view.ground", label: "Show the satellite image, the mask, or both (again: the next one)", scope: "switch", keys: ["KeyN"] },
	{ id: "paint.smaller", label: "Make the active brush smaller", scope: "common", keys: ["BracketLeft"] },
	{ id: "paint.larger", label: "Make the active brush larger", scope: "common", keys: ["BracketRight"] },
	{ id: "brush.weaker", label: "Less strength (terrain) or opacity (paint)", scope: "common", keys: ["Shift+BracketLeft"] },
	{ id: "brush.stronger", label: "More strength (terrain) or opacity (paint)", scope: "common", keys: ["Shift+BracketRight"] },
	{ id: "cam.forward", label: "Move forward", scope: "camera", keys: ["KeyW"], hold: true },
	{ id: "cam.back", label: "Move back", scope: "camera", keys: ["KeyS"], hold: true },
	{ id: "cam.left", label: "Move left", scope: "camera", keys: ["KeyA"], hold: true },
	{ id: "cam.right", label: "Move right", scope: "camera", keys: ["KeyD"], hold: true },
	{ id: "cam.up", label: "Move up", scope: "camera", keys: ["KeyQ"], hold: true },
	{ id: "cam.down", label: "Move down", scope: "camera", keys: ["KeyZ"], hold: true },
	{ id: "cam.fast", label: "Move faster", scope: "camera", keys: ["Shift"], hold: true },
	{ id: "cam.home", label: "Show the full map", scope: "camera", keys: ["Home"] },
	{ id: "cam.map", label: "Map from above (again: go back)", scope: "camera", keys: ["KeyM"] },
	{ id: "obj.move", label: "Move tool", scope: "objects", keys: ["Digit1"] },
	{ id: "obj.rotate", label: "Rotate tool", scope: "objects", keys: ["Digit2"] },
	{ id: "obj.scale", label: "Scale tool", scope: "objects", keys: ["Digit3"] },
	{ id: "obj.axes", label: "World or local axes", scope: "objects", keys: ["KeyX", "Space"] },
	{ id: "obj.hide", label: "Hide the selected objects", scope: "objects", keys: ["KeyH"] },
	{ id: "obj.showAll", label: "Show all hidden objects", scope: "objects", keys: ["Alt+KeyH"] },
	{ id: "obj.copy", label: "Copy", scope: "objects", keys: ["Ctrl+KeyC"] },
	{ id: "obj.paste", label: "Paste at the cursor", scope: "objects", keys: ["Ctrl+KeyV"] },
	{ id: "obj.pasteSame", label: "Paste at the same place", scope: "objects", keys: ["Ctrl+Shift+KeyV"] },
	{ id: "obj.duplicate", label: "Duplicate", scope: "objects", keys: ["Ctrl+KeyD"] },
	...["Raise", "Lower", "Smooth", "Flatten", "Plane", "Noise", "Stamp", "Blend"].map((n, i): Action => ({ id: `brush.${i + 1}`, label: `${n} brush`, scope: "terrain", keys: [`Digit${i + 1}`] })),
	...Array.from({ length: 9 }, (_, i): Action => ({ id: `layer.${i + 1}`, label: `Mask layer ${i + 1} of the list`, scope: "paint", keys: [`Digit${i + 1}`] })),
];
const BY_ID = new Map(ACTIONS.map((a) => [a.id, a]));
// The mouse controls. They are fixed (the user cannot change them). The Settings tab and the list of keys show them.
export const MOUSE: { where: string; input: string; what: string }[] = [
	{ where: "Camera", input: "Right mouse", what: "Look around." },
	{ where: "Camera", input: "Wheel", what: "Change the camera speed (top-down view: zoom)." },
	{ where: "Camera", input: "Alt+left drag", what: "Orbit." },
	{ where: "Camera", input: "Middle click (map from above)", what: "Move the camera there." },
	{ where: "Terrain", input: "Left mouse", what: "Paint the terrain with the active brush." },
	{ where: "Terrain", input: "Ctrl+paint (Raise, Lower)", what: "Do the opposite: lower or raise." },
	{ where: "Terrain", input: "Shift+paint", what: "Smooth the terrain with any brush (not Stamp)." },
	{ where: "Terrain", input: "Ctrl+click", what: "Pick a height (Flatten), a plane point (Plane), or the offset of the reference (Blend)." },
	{ where: "Terrain", input: "Left drag (Blend, Place on)", what: "Move the reference (inside), scale it (corner), or turn it (outside). Shift: turn in steps of 15 degrees." },
	{ where: "Paint", input: "Shift+paint", what: "Erase: the imported mask comes back (mask)." },
	{ where: "Paint", input: "Ctrl+click", what: "Pick the mask layer, or the color of the satellite image." },
	{ where: "Paint", input: "Alt+click", what: "Set the clone source." },
	{ where: "Brushes", input: "Ctrl+wheel", what: "Make the active brush larger or smaller (terrain, paint, scatter)." },
	{ where: "Shapes", input: "Shift+click", what: "Select more shapes." },
	{ where: "Shapes", input: "Ctrl+click on the selected shape", what: "Add a point there." },
	{ where: "Shapes", input: "Ctrl+drag a box", what: "Select the points in the box (Ctrl+Shift+drag adds)." },
	{ where: "Objects", input: "Left mouse", what: "Select. Drag: box. Shift: add. Ctrl: toggle." },
	{ where: "Objects", input: "Shift+drag of the gizmo", what: "The change applies to copies. The originals stay." },
	{ where: "Objects", input: "Shift+click while you place", what: "Place more of the same model." },
	{ where: "Objects", input: "Alt+wheel while you place", what: "Turn the model or the composition." },
	{ where: "Objects", input: "Shift+paint", what: "Scatter brush: remove objects." },
	{ where: "Config", input: "Shift+drag", what: "Move a name or a taxi point while a tool is active." },
	{ where: "Lists", input: "Shift+click, Ctrl+click", what: "Select a range, add or remove one row." },
];

// Two scopes are active at the same time: the same scope, a global or common scope, or the camera with the object editor or the paint tools.
export const together = (a: Scope, b: Scope) => a === b || a === "global" || b === "global" || a === "common" || b === "common" || a === "switch" || b === "switch" || a === "camera" || b === "camera";

// The name of a key code in a chord: the left and the right modifier keys have one name.
export const codeName = (code: string) => (/^Shift/.test(code) ? "Shift" : /^(Control|Meta)/.test(code) ? "Ctrl" : /^Alt/.test(code) ? "Alt" : code);
export const isModifier = (code: string) => ["Shift", "Ctrl", "Alt"].includes(codeName(code));
type KeyInput = { code: string; ctrlKey: boolean; shiftKey: boolean; altKey: boolean; metaKey: boolean };
// The chord of a key event. A modifier key alone gives its name (for a hold action). `noShift`: the chord without Shift.
export function chordOf(e: KeyInput, noShift = false) {
	const c = codeName(e.code);
	if (isModifier(c)) return c;
	return [(e.ctrlKey || e.metaKey) && "Ctrl", e.shiftKey && !noShift && "Shift", e.altKey && "Alt", c].filter(Boolean).join("+");
}

// The keys that the user changed, by action. An empty list: the action has no key.
const STORE = "terrainTool.keys";
let changes: Record<string, string[]> = {};
// Chord to the actions that use it, made again after each change.
let users = new Map<string, string[]>();
let version = 0;
const listeners = new Set<() => void>();
const rebuild = () => {
	users = new Map();
	for (const a of ACTIONS) for (const k of keysOf(a.id)) users.set(k, [...(users.get(k) ?? []), a.id]);
};
const changed = () => {
	rebuild();
	version++;
	for (const f of listeners) f();
};
// Read the changed keys again (at the start and after an import of the settings).
export function loadKeys() {
	try {
		const v = JSON.parse(localStorage.getItem(STORE) ?? "{}");
		changes = Object.fromEntries(Object.entries(v).filter(([id, k]) => BY_ID.has(id) && Array.isArray(k) && k.every((x) => typeof x === "string")).map(([id, k]) => [id, (k as string[]).slice(0, SLOTS)]));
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
		// The keys are not kept for the next start.
	}
	changed();
};
export const actionOf = (id: string) => BY_ID.get(id);
// The keys of an action now: the changed keys, else the default keys.
export function keysOf(id: string): string[] {
	return changes[id] ?? BY_ID.get(id)?.keys ?? [];
}
export const isChanged = (id: string) => id in changes;
const sameList = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);
// Set the keys of an action. The default keys remove the change.
export function setKeys(id: string, keys: string[]) {
	const a = BY_ID.get(id);
	if (!a) return;
	const list = [...new Set(keys.filter(Boolean))].slice(0, SLOTS);
	if (sameList(list, a.keys)) delete changes[id];
	else changes[id] = list;
	save();
}
// The default keys for the given actions, or for all actions.
export function resetKeys(ids?: string[]) {
	if (ids) for (const id of ids) delete changes[id];
	else changes = {};
	save();
}
// The other actions that use a chord at the same time as the given action.
export function conflicts(id: string, chord: string): Action[] {
	const a = BY_ID.get(id);
	if (!a) return [];
	return (users.get(chord) ?? []).filter((x) => x !== id).map((x) => BY_ID.get(x)!).filter((b) => together(a.scope, b.scope));
}
// All chords that two actions use at the same time.
export function allConflicts(): Set<string> {
	const out = new Set<string>();
	for (const [chord, ids] of users) for (const x of ids) if (conflicts(x, chord).length) out.add(`${x}|${chord}`);
	return out;
}
// The key event is a key of the action. When Shift is down and no action uses the chord with Shift, the chord without Shift counts too
// (for example R turns the model also while Shift is down for more placements).
export function is(e: KeyInput, id: string) {
	const keys = keysOf(id);
	const c = chordOf(e);
	if (keys.includes(c)) return true;
	return e.shiftKey && !users.has(c) && keys.includes(chordOf(e, true));
}
// A hold action is active: one of its keys is in the set of the keys that are down (by codeName).
export const held = (down: Set<string>, id: string) => keysOf(id).some((k) => down.has(k));
// The action of a key event in a scope, or undefined.
export const actionFor = (e: KeyInput, scopes: Scope[]) => ACTIONS.find((a) => scopes.includes(a.scope) && !a.hold && is(e, a.id))?.id;

// The letters of the keyboard layout (Chromium: navigator.keyboard). Without it, the names of a US keyboard.
let layout: Map<string, string> | undefined;
export async function loadLayout() {
	try {
		const kb = (navigator as unknown as { keyboard?: { getLayoutMap: () => Promise<Map<string, string>> } }).keyboard;
		layout = kb && new Map(await kb.getLayoutMap());
		changed();
	} catch {
		// The US names stay.
	}
}
const NAMES: Record<string, string> = { Escape: "Esc", Enter: "Enter", NumpadEnter: "Num Enter", Backspace: "Backspace", Delete: "Delete", Insert: "Insert", Home: "Home", End: "End", PageUp: "Page Up", PageDown: "Page Down", Space: "Space", Tab: "Tab", ArrowUp: "Up", ArrowDown: "Down", ArrowLeft: "Left", ArrowRight: "Right", BracketLeft: "[", BracketRight: "]", Comma: ",", Period: ".", Slash: "/", Backslash: "\\", Semicolon: ";", Quote: "'", Minus: "-", Equal: "=", Backquote: "`", CapsLock: "Caps Lock", NumpadAdd: "Num +", NumpadSubtract: "Num -", NumpadMultiply: "Num *", NumpadDivide: "Num /", NumpadDecimal: "Num ." };
// The name of one key code.
export function keyName(code: string) {
	if (isModifier(code)) return codeName(code);
	if (/^Numpad\d$/.test(code)) return `Num ${code.slice(6)}`;
	const l = layout?.get(code);
	if (l && l.trim()) return l.length === 1 ? l.toUpperCase() : l;
	if (/^Key[A-Z]$/.test(code)) return code.slice(3);
	if (/^Digit\d$/.test(code)) return code.slice(5);
	return NAMES[code] ?? code;
}
// The name of a chord, for example "Ctrl+Shift+S".
export const chordName = (chord: string) => chord.split("+").map(keyName).join("+");
// The keys of an action for a text, for example "Ctrl+S or Ctrl+F12". "No key" when the action has no key.
export const keyText = (id: string) => keysOf(id).map(chordName).join(" or ") || "no key";
// The first keys of the 4 camera moves for a text, for example "W A S D".
export const moveText = () => ["cam.forward", "cam.left", "cam.back", "cam.right"].map((id) => chordName(keysOf(id)[0] ?? "-")).join(" ");
// The key of an action for a tooltip, for example " (Ctrl+S)". Empty when the action has no key.
export const tip = (id: string) => (keysOf(id).length ? ` (${keyText(id)})` : "");
// React: draw again after a change of the keys.
export const onKeys = (f: () => void) => (listeners.add(f), () => void listeners.delete(f));
export const useKeys = () => useSyncExternalStore(onKeys, () => version);
loadKeys();
