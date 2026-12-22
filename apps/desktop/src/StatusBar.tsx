// The status bar, and the messages at the top of the view. The cursor and the frame rate change many times a second, so they are not state of the app: only the
// parts that show them draw again.
import { useSyncExternalStore } from "react";
import type { Terrain } from "./data";
import type { Editor } from "./editor";
import { LEVEL_ICON, type Level } from "./messages";
import { Icon } from "./ui";
import type { Cursor } from "./viewer";

class Live<T> {
	private subs = new Set<() => void>();
	constructor(private value: T) {}
	set = (v: T) => {
		if (v === this.value) return;
		this.value = v;
		for (const f of this.subs) f();
	};
	private subscribe = (f: () => void) => {
		this.subs.add(f);
		return () => void this.subs.delete(f);
	};
	use = () => useSyncExternalStore(this.subscribe, () => this.value);
}

export const cursor = new Live<Cursor | null>(null);
export const stats = new Live({ fps: 0, tris: 0, drawn: 0 });

// `model`: the model of the selected objects. `layer`: the mask layer at a point (Paint tab).
export function ViewStatus({ terrain, ed, model, layer }: { terrain?: Terrain; ed: Editor | null; model: () => string; layer?: (x: number, y: number) => string | undefined }) {
	const c = cursor.use();
	const s = stats.use();
	const count = ed?.store.count;
	return (
		<>
			<span>{terrain ? `Grid ${terrain.ncols} x ${terrain.nrows}, cell ${terrain.cell} m, size ${terrain.ncols * terrain.cell} m` : "No heightmap"}</span>
			<span>{c && terrain ? `X ${(c.x + terrain.xll).toFixed(2)}  Y ${(c.y + terrain.yll).toFixed(2)}  Z ${c.h.toFixed(2)}${layer ? `  ${layer(c.x, c.y) ?? ""}` : ""}` : ""}</span>
			<span>{count ? `${s.drawn} of ${count} objects drawn, ${ed!.selection.size} selected` : ""}</span>
			{!!ed?.selection.size && <span className="model-name" title="Model (P3D) of the selected objects">{model()}</span>}
			<span>{`${s.fps.toFixed(0)} FPS, ${(s.tris / 1e6).toFixed(2)} M triangles`}</span>
		</>
	);
}

// The message at the top of the view: the last message in one line, or the log (the newest first).
export function MessageBar({ message, log, open, setOpen, close }: {
	message: { text: string; level: Level } | null;
	log: { time: string; text: string; level: Level }[];
	open: boolean;
	setOpen: (on: boolean) => void;
	close: () => void;
}) {
	const last = message ?? log[log.length - 1];
	return (
		<div className={`status-float${open ? " open" : ""}${message ? ` ${message.level}` : ""}`} role="status" aria-live="polite">
			<div className="row">
				<span className={`level ${last.level}`} title={last.level[0].toUpperCase() + last.level.slice(1)}><Icon name={LEVEL_ICON[last.level]} /></span>
				<span className={`text selectable${message ? "" : " muted"}`} title={last.text}>{last.text}</span>
				<button className="icon" onClick={() => setOpen(!open)} title={open ? "Show one line" : "Show the last messages"}><Icon name={open ? "arrow-up-s-line" : "arrow-down-s-line"} /></button>
				{message && <button className="icon" onClick={close} title="Close the message (the log keeps it)"><Icon name="close-line" /></button>}
			</div>
			{open && (
				<div className="log selectable">
					{[...log].reverse().map((m, i) => (
						<div key={log.length - i}><span className={`level ${m.level}`} title={m.level[0].toUpperCase() + m.level.slice(1)}><Icon name={LEVEL_ICON[m.level]} /></span> <span className="muted">{m.time}</span> {m.text}</div>
					))}
				</div>
			)}
		</div>
	);
}
