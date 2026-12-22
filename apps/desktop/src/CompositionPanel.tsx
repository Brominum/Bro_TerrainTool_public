// Composition panel (property panel of the Objects tab after Compositions > Place): the file, the options, the full composition, and
// the compounds of the file with a plan of each one. Click a row to place it.
import { open } from "@tauri-apps/plugin-dialog";
import { kindOf, type Compound } from "./compound";
import type { CompositionSettings, CompositionTool } from "./compositiontool";
import { keyText } from "./keys";
import type { Say } from "./messages";

// Open a composition file and start its placement. Returns a message for the status line.
export async function openComposition(ct: CompositionTool): Promise<string | null> {
	const path = await open({ title: "Place a composition", multiple: false, directory: false, filters: [{ name: "Terrain Tool composition", extensions: ["ttcomp"] }] });
	if (typeof path !== "string") return null;
	try {
		await ct.load(path);
		return `Click to place the composition (${ct.full?.items.length ?? 0} objects). Shift+click: place more. ${keyText("tool.turn")} or Alt+wheel turns it.${ct.list.length ? ` The file has ${ct.list.length} compounds: pick one in the property panel.` : ""}`;
	} catch (e) {
		return `${path}: ${e}`;
	}
}

export function CompositionPanel({ ct, redraw, onMessage }: { ct: CompositionTool; redraw: () => void; onMessage: Say }) {
	const s = ct.settings;
	// A change of an option starts the part again (the mirror and the terrain fit change its objects).
	const set = (c: Partial<CompositionSettings>) => {
		Object.assign(s, c);
		if (ct.placingNow()) ct.start(ct.pick);
		redraw();
	};
	const active = ct.placingNow();
	const row = (c: Compound, k: number, label: string, title: string) => (
		<div key={k} className={`row model-row${active && ct.pick === k ? " active" : ""}`} onClick={() => (ct.start(k), redraw())} title={title}>
			<Plan c={c} />
			<span className="name">{label}</span>
			<span className="muted">{Math.round(c.size[0])} x {Math.round(c.size[1])} m</span>
		</div>
	);
	return (
		<>
			<b>Composition</b>
			<div className="row">
				<button onClick={async () => (onMessage((await openComposition(ct)) ?? ""), redraw())} title="Open another composition (.ttcomp). A file with many compounds lists each compound: each wall ring with the objects in it, and each house plot without a fence. Street lamps and the objects that are not near a compound are not in the list.">Open composition</button>
			</div>
			<div className="muted">{ct.file ? `${ct.file.split(/[\\/]/).pop()}: ${ct.full?.items.length ?? 0} objects${ct.list.length ? `, ${ct.list.length} compounds` : ""}` : "No composition. To make one, select objects and use Compositions > Save."}</div>
			<label className="field-row" title="Mirror the composition left to right. The models do not flip: each model turns to the mirrored direction.">Mirror <select value={s.mirror} onChange={(e) => set({ mirror: e.target.value as CompositionSettings["mirror"] })}>
				<option value="off">Off</option>
				<option value="on">On</option>
				<option value="random">Random</option>
			</select></label>
			<label title="Walls, fences, and ground decals turn to the slope of the terrain. The other objects keep their angles."><input type="checkbox" checked={s.fit} onChange={(e) => set({ fit: e.target.checked })} />Walls and decals follow the terrain</label>
			<label title="Delete the objects in the outline of the new composition (visible layers that are not locked), for example trees. A compound uses its wall ring, the full composition the outline around its objects. The same undo step as the composition."><input type="checkbox" checked={s.clear} onChange={(e) => set({ clear: e.target.checked })} />Delete the objects in the composition</label>
			<label title={ct.list.length ? "On: after each Shift+click, a random compound of the file follows the mouse. Off: the same part again." : "The file has no compounds"}><input type="checkbox" checked={s.random} disabled={!ct.list.length} onChange={(e) => set({ random: e.target.checked })} />Random compound after each Shift+click</label>
			{ct.full && <div className="muted">Click a row, then click on the terrain. Shift+click places more. {keyText("tool.turn")} or Alt+wheel turns it. The front (gate) of each compound is at the bottom of its plan. {keyText("tool.cancel")} stops the placement.</div>}
			<div className="model-scroll">
				{ct.full && row(ct.full, -1, `Full composition (${ct.full.items.length} objects)`, "All the objects of the file. Click to place it.")}
				{ct.list.map((c, k) => row(c, k, `${k + 1}. ${c.name}`, `${c.fenced ? "Wall ring" : "House plot without a fence"}: ${c.houses} house(s), ${c.items.length} objects. Click to place it.`))}
			</div>
		</>
	);
}

// The plan of a composition from above (north up): wall pieces, houses (accent color), and the other objects.
function Plan({ c }: { c: Compound }) {
	const pts = c.ring.length ? c.ring : c.items.map((it) => [it.x, it.y]);
	const xs = pts.map((p) => p[0]);
	const ys = pts.map((p) => p[1]);
	const size = Math.max(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys), 1) + 4;
	const [cx, cy] = [(Math.max(...xs) + Math.min(...xs)) / 2, (Math.max(...ys) + Math.min(...ys)) / 2];
	return (
		<svg width={40} height={40} viewBox={`${cx - size / 2} ${-cy - size / 2} ${size} ${size}`} style={{ flexShrink: 0 }}>
			{c.items.map((it, i) => {
				const k = kindOf(it.model);
				return <circle key={i} cx={it.x} cy={-it.y} r={size * (k === "house" ? 0.07 : k === "wall" ? 0.025 : 0.018)} fill={k === "house" ? "var(--accent)" : k === "wall" ? "var(--text)" : "var(--muted)"} />;
			})}
		</svg>
	);
}
