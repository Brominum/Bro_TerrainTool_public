// Least-cost path panel (property panel of the Shapes tab while the path tool is on): the grid, the grade, the costs of slope, turns,
// water, and mask layers, the result, and Commit. A change of a setting calculates the path again (after a short wait).
import { useEffect, useRef, useState } from "react";
import type { MaskInfo } from "./data";
import { DEFAULT_PATH, PathTool, type PathToolSettings } from "./pathtool";
import { keyText } from "./keys";
import type { Say } from "./messages";

export function PathPanel({ pt, mask, redraw, onError }: { pt: PathTool; mask?: MaskInfo; redraw: () => void; onError: Say }) {
	const [, setTick] = useState(0);
	const s = pt.settings;
	const timer = useRef(0);
	useEffect(() => () => window.clearTimeout(timer.current), []);
	const set = (c: Partial<PathToolSettings>) => {
		Object.assign(pt.settings, c);
		setTick((n) => n + 1);
		window.clearTimeout(timer.current);
		// A wait, so that each key of a number does not start a calculation.
		timer.current = window.setTimeout(() => pt.points.length > 1 && pt.route(), 400);
		redraw();
	};
	const field = (label: string, k: keyof PathToolSettings, title: string, step = 1, min = 0) => (
		<label className="field-row" title={title}>
			{label}
			<input type="number" step={step} min={min} value={s[k] as number} onChange={(e) => set({ [k]: Math.max(min, Number(e.target.value) || 0) })} />
		</label>
	);
	const j = PathTool.join(pt.parts);
	const commit = () => pt.commit().then(redraw, (e) => onError(String(e), "error"));
	return (
		<>
			<b>Least-cost path</b>
			<div className="muted">Click two or more points on the terrain. The path goes from point 1 to point 2, then to point 3, and so on (orange). {keyText("tool.backPoint")} removes the last point. {keyText("tool.finish")} or Commit makes a line in the active layer. {keyText("tool.cancel")} stops.</div>
			{field("Grid step m", "step", "The distance between two nodes of the search grid. A smaller step gives a more exact path, but the calculation is slower (4 times the nodes for half the step).", 1, 1)}
			{field("Max grade %", "maxGrade", "The largest grade of the path. A steeper step is blocked.", 0.5, 0.5)}
			{field("Slope cost", "slope", "A step at the largest grade costs (1 + this value) times its length. The cost goes up with the square of the grade. 0: only the grade limit counts.", 0.5)}
			{field("Turn cost m", "turn", "The cost of a 45° turn, as meters of path. The cost goes up with the square of the turn. A higher value gives fewer turns.", 1)}
			{field("Max turn °", "maxTurn", "The largest turn from one grid step to the next. A sharp bend then needs some steps.", 5, 20)}
			{field("Search margin m", "margin", "The search area: the box of the two points, larger by this distance or by half the distance of the points. When no path is in it, the search uses the full map.", 50)}
			<label title="Water (below the sea level) costs a factor times its length (a bridge). Off: water blocks the path.">
				<input type="checkbox" checked={s.bridges} onChange={(e) => set({ bridges: e.target.checked })} />Bridges over water
			</label>
			{s.bridges && field("Water cost ×", "water", "The cost of water: this many times its length.", 0.5, 0.1)}
			<label className="field-row" title="The water level in meters. The nodes below it are water.">Sea level m
				<input type="number" step={0.5} value={s.sea} onChange={(e) => set({ sea: Number(e.target.value) || 0 })} />
			</label>
			<b>Mask layer costs</b>
			{!mask ? <div className="muted">Open a mask (Map tab) for the layer costs.</div> : (
				<>
					<div className="muted">The cost of a step on the layer: this many times its length. 0 blocks the layer. 1 is the normal cost.</div>
					{[...new Set(mask.names)].map((n) => (
						<label key={n} className="field-row" title={`The cost factor of ${n}`}>
							{n}
							<input type="number" step={0.5} min={0} value={s.layerCosts[n] ?? 1} onChange={(e) => set({ layerCosts: { ...s.layerCosts, [n]: Math.max(0, Number(e.target.value) || 0) } })} />
						</label>
					))}
				</>
			)}
			<b>Result</b>
			{field("Simplify °", "simplify", "The corners of the path where it turns less than this angle go (see Simplify in the ribbon). 0 keeps all corners.", 1)}
			<label title="The line is a smooth curve through its points (as the roads of TB)">
				<input type="checkbox" checked={s.smooth} onChange={(e) => set({ smooth: e.target.checked })} />Smooth curve
			</label>
			<div className="muted">
				{pt.points.length < 2 ? `${pt.points.length} point(s).` : !j ? "Calculating…" : typeof j === "string" ? j : `${pt.points.length} points, ${(j.length / 1000).toFixed(2)} km, largest grade ${j.maxGrade.toFixed(1)}%.`}
			</div>
			<div className="row">
				<button disabled={!j || typeof j === "string"} onClick={commit} title={`Make a new line of the path in the active layer (one undo step). ${keyText("tool.finish")} does the same.`}>Commit</button>
				<button disabled={!pt.points.length} onClick={() => ((pt.points = []), pt.route(), redraw())} title="Remove all points">Clear</button>
				<button onClick={() => set({ ...DEFAULT_PATH, layerCosts: {} })} title="Set all settings to the default values">Defaults</button>
			</div>
		</>
	);
}
