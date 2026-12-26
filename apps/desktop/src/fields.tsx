// Fields of the Config tab and the shape properties: a change goes to the data on Enter or when the field loses the focus.
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";

// A text field that changes the data only on Enter or when it loses the focus (one undo step, not one step for each key).
export function Field({ value, onCommit, title, list, placeholder, wide, className }: { value: string; onCommit: (v: string) => void; title?: string; list?: string; placeholder?: string; wide?: boolean; className?: string }) {
	const [t, setT] = useState(value);
	useLayoutEffect(() => setT(value), [value]);
	// A click in the 3D view can remove the field before it loses the focus: then its text goes to the data here.
	const last = useRef<() => void>(undefined);
	const typed = useRef(false);
	useEffect(() => {
		last.current = () => {
			if (typed.current && t !== value) onCommit(t);
			typed.current = false;
		};
	});
	useEffect(() => () => last.current?.(), []);
	return (
		<input
			className={className ?? (wide ? "wide" : undefined)}
			value={t}
			title={title}
			list={list}
			placeholder={placeholder}
			onChange={(e) => ((typed.current = true), setT(e.target.value))}
			// A text that the data does not take goes back to the value.
			onBlur={() => (last.current?.(), setT(value))}
			onKeyDown={(e) => {
				if (e.key === "Enter") (e.target as HTMLInputElement).blur();
				if (e.key === "Escape") setT(value);
			}}
		/>
	);
}

// A number field of the same kind. A text that is not a number does not change the config.
export function NumField({ value, onCommit, step, title }: { value: number; onCommit: (v: number) => void; step?: number; title?: string }) {
	const [t, setT] = useState(String(value));
	useEffect(() => setT(String(value)), [value]);
	const commit = () => {
		const v = Number(t);
		if (t.trim() !== "" && Number.isFinite(v) && v !== value) onCommit(v);
		else setT(String(value));
	};
	return <input type="number" step={step} value={t} title={title} onChange={(e) => setT(e.target.value)} onBlur={commit} onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()} />;
}

export const Row = ({ label, title, children }: { label: string; title?: string; children: ReactNode }) => (
	<label className="field-row" title={title}>
		{label} {children}
	</label>
);
