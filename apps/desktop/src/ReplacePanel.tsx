// Replace panel (Objects tab, property panel): the models, the amount, and the overhang, with a preview of the plan (replacetool.ts).
import { useEffect, useState } from "react";
import type { ReplaceTool } from "./replacetool";
import { Icon, num } from "./ui";
import { keyText } from "./keys";
import type { Say } from "./messages";

export function ReplacePanel({ rt, picked, shown, redraw, onError }: { rt: ReplaceTool; picked: string[]; shown?: string; redraw: () => void; onError: Say }) {
	const [busy, setBusy] = useState(false);
	const ed = rt.ed;
	const s = rt.settings;
	const r = rt.result;
	const run = async (f: () => Promise<unknown>) => {
		setBusy(true);
		try {
			await f();
		} catch (e) {
			onError(String(e), "error");
		} finally {
			setBusy(false);
			redraw();
		}
	};
	useEffect(() => {
		rt.setEnabled(true);
		return () => rt.setEnabled(false);
	}, []);
	// A new plan after a change of the selection, the map, or the settings.
	let sum = 0;
	for (const id of ed.selection) sum = (sum * 31 + id) | 0;
	useEffect(() => {
		const t = setTimeout(() => void run(() => rt.plan()), 200);
		return () => clearTimeout(t);
	}, [ed.selection.size, sum, ed.version, s.models.join("|"), s.amount, s.over]);
	const set = (c: Partial<ReplaceTool["settings"]>) => (Object.assign(s, c), redraw());
	const toAdd = (picked.length ? picked : shown ? [shown] : []).filter((n) => !s.models.includes(n));
	const state = () => {
		if (rt.committed && !r) return "Replaced. The new buildings are selected. Generate again puts the old buildings back and makes a new plan.";
		if (!s.models.length) return "Add the new models first.";
		if (!ed.selection.size) return "Select the buildings to replace.";
		if (!r) return "Making the plan.";
		if (!r.total) return "The selection has no buildings.";
		return `${r.houses.length.toLocaleString()} of ${r.total.toLocaleString()} selected buildings get a new model. No model fits ${r.none.toLocaleString()}.`;
	};
	return (
		<>
			<b>Replace buildings</b>
			<div className="muted">A random part of the selected buildings gets models of the list. The tool spreads them evenly and keeps copies of a model apart. The walls stay parallel, the door stays on its side, and the height stays. Outlines: yellow is a new building (red line to its door side), red is a building that no model fits.</div>
			<b className="sub">New models</b>
			<div className="model-scroll">
				{s.models.map((m) => (
					<div key={m} className="row">
						<span className="name" title={rt.failed.includes(m) ? `${m}: the model did not load` : m}>{m}</span>
						{rt.failed.includes(m) ? <Icon name="error-warning-line" /> : r && <span className="muted" title="The number of new buildings with this model in the plan">{r.used.get(m) ?? 0}</span>}
						<button title="Remove" onClick={() => set({ models: s.models.filter((x) => x !== m) })}>x</button>
					</div>
				))}
			</div>
			<div className="row wrap">
				<button disabled={!toAdd.length} onClick={() => set({ models: [...s.models, ...toAdd] })} title="Add the models that you picked in the model list (Ctrl+click or Shift+click there picks more)"><Icon name="add-line" /> Add picked models</button>
				<button disabled={!s.models.length} onClick={() => set({ models: [] })} title="Remove all models from this list"><Icon name="eraser-line" /> Clear</button>
			</div>
			<b className="sub">Plan</b>
			<label className="field-row" title="The part of the selected buildings to replace. Buildings that no model fits do not count.">Amount % {num(s.amount, (v) => set({ amount: Math.min(100, Math.max(0, v)) }), 5, 0)}</label>
			<label className="field-row" title="The largest distance that a new building goes past each side of the old building. A larger value lets more models fit.">Max overhang m {num(s.over, (v) => set({ over: Math.max(0, v) }), 0.25, 0)}</label>
			<div className="muted">{state()}</div>
			<div className="row wrap">
				<button disabled={busy || !s.models.length || (!ed.selection.size && !rt.committed)} onClick={() => run(() => rt.plan(true))} title="A new plan: other buildings and other models. When the last commit is the last change, the old buildings come back first."><Icon name="refresh-line" /> Generate again</button>
				<button disabled={busy || !r?.houses.length} onClick={() => run(async () => {
					const text = await rt.commit();
					if (text) onError(text, "result");
				})} title={`Replace the buildings (one undo step, ${keyText("edit.undo")}). The new buildings are then selected.`}><Icon name="check-line" /> Commit</button>
			</div>
		</>
	);
}
