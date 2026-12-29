// Small UI parts: Remix Icon icons (https://remixicon.com) and tool bar buttons.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { pref, setPref } from "./pref";

export const Icon = ({ name }: { name: string }) => <i className={`ri-${name}`} aria-hidden="true" />;

// Tool bar button: the icon only. The tooltip gives the name and the key.
export function Tool({ icon, title, on, disabled, onClick }: { icon: string; title: string; on?: boolean; disabled?: boolean; onClick: () => void }) {
	return (
		<button className={`tool${on ? " on" : ""}`} title={title} aria-label={title} aria-pressed={on} disabled={disabled} onClick={onClick}>
			<Icon name={icon} />
		</button>
	);
}

// Panel button: an icon and a text.
export function Btn({ icon, children, title, on, disabled, onClick }: { icon: string; children: ReactNode; title?: string; on?: boolean; disabled?: boolean; onClick: () => void }) {
	return (
		<button className={on ? "on" : ""} title={title} disabled={disabled} onClick={onClick}>
			<Icon name={icon} /> {children}
		</button>
	);
}

// A thin line between groups of tool bar buttons.
export const Sep = () => <span className="sep" aria-hidden="true" />;

// Ribbon button: a large icon with its name below. The tooltip gives more help and the key.
export function RBtn({ icon, label, title, on, disabled, onClick }: { icon: string; label: string; title?: string; on?: boolean; disabled?: boolean; onClick: () => void }) {
	return (
		<button className={`rb${on ? " on" : ""}`} title={title ?? label} aria-pressed={on} disabled={disabled} onClick={onClick}>
			<Icon name={icon} />
			<span>{label}</span>
		</button>
	);
}

// Small ribbon button: a small icon with its name at the right. Put up to 3 in a Stack. Use it for the secondary actions of a group.
export function SBtn({ icon, label, title, on, disabled, onClick }: { icon: string; label: string; title?: string; on?: boolean; disabled?: boolean; onClick: () => void }) {
	return (
		<button className={`sb${on ? " on" : ""}`} title={title ?? label} aria-pressed={on} disabled={disabled} onClick={onClick}>
			<Icon name={icon} />
			<span>{label}</span>
		</button>
	);
}

// A column of up to 3 small buttons or fields, with the height of a large ribbon button.
export const Stack = ({ children }: { children: ReactNode }) => <div className="rstack">{children}</div>;

// Compact steps of a ribbon, as Office: when the groups do not fit in one row, the ribbon adds the classes fit1 to fitN, one at a time,
// until they fit (see styles.css): 1 less space, 2 large buttons show only the icon, 3 small buttons show only the icon, 4 no group
// names. The tooltips keep the names. The check runs again after a change of the width or of the buttons (another tab, a tool on).
const FIT_STEPS = 4;
export function Ribbon({ children }: { children: ReactNode }) {
	const ref = useRef<HTMLDivElement>(null);
	useEffect(() => {
		const el = ref.current!;
		const fits = () => {
			const groups = [...el.children].filter((c) => c.classList.contains("rgroup")) as HTMLElement[];
			return groups.every((g) => g.offsetTop === groups[0].offsetTop);
		};
		let frame = 0;
		let width = -1;
		const fit = () => {
			frame = 0;
			for (let n = 0; n <= FIT_STEPS; n++) {
				for (let k = 1; k <= FIT_STEPS; k++) el.classList.toggle(`fit${k}`, k <= n);
				if (fits()) break;
			}
		};
		const later = () => (frame ||= requestAnimationFrame(fit));
		// Only a change of the width counts: a new step changes the height, and that must not start the check again.
		const size = new ResizeObserver(() => el.clientWidth !== width && ((width = el.clientWidth), later()));
		// This runs before the next frame, so that a change of the tab does not show the ribbon in two rows first (the view changed its size).
		const content = new MutationObserver(fit);
		size.observe(el);
		content.observe(el, { childList: true, subtree: true });
		fit();
		return () => {
			size.disconnect();
			content.disconnect();
			cancelAnimationFrame(frame);
		};
	}, []);
	return (
		<div className="ribbon" ref={ref}>
			{children}
		</div>
	);
}

// A group of the ribbon with its name below.
export const Group = ({ label, children }: { label: string; children: ReactNode }) => (
	<div className="rgroup">
		<div className="ritems">{children}</div>
		<div className="rcap">{label}</div>
	</div>
);

// A part of a property panel that opens and closes. The tool keeps the open parts for the next start (`id`). `open`: the first time.
export function Fold({ id, label, title, open = false, children }: { id: string; label: string; title?: string; open?: boolean; children: ReactNode }) {
	const [on, setOn] = useState(() => pref(`fold.${id}`, open ? "1" : "0") === "1");
	return (
		<details className="fold" open={on} onToggle={(e) => {
			const now = e.currentTarget.open;
			if (now !== on) (setOn(now), setPref(`fold.${id}`, now ? "1" : "0"));
		}}>
			<summary title={title}>{label}</summary>
			<div className="fold-body">{children}</div>
		</details>
	);
}

// The ribbon tabs in the order of the work: each tab uses only the data of the tabs on its left. Ctrl+1 to Ctrl+7 select them.
// The rules for each ribbon:
// - The groups go from left to right in this order: tools, changes, show, check. The files come in on the Map tab and go out on the Export tab.
// - Large button (RBtn): a tool or a main action. Small button (SBtn in a Stack): a secondary action. A field or a check box goes in a Stack or an rcol.
// - A tool button shows "on" while the tool is active. A second click stops the tool.
// - Labels use sentence case. The tooltip gives the full help and the key.
// - Each tab must fit in one row at 1920 px. Narrower windows compact the ribbon (see Ribbon).
// The viewport settings are in a panel at the bottom.
export const STAGES = [
	{ id: "map", name: "Map", icon: "map-2-line", help: "1. All files that come in: map folder, new map, TB project, WRP, DEM, satellite image, mask, object text, mission, and SHP files" },
	{ id: "terrain", name: "Terrain", icon: "landscape-line", help: "2. Heightmap brushes and height offset" },
	{ id: "imagery", name: "Paint", icon: "paint-brush-line", help: "3. Paint and repair the mask and the satellite image" },
	{ id: "shapes", name: "Shapes", icon: "road-map-line", help: "4. Roads, lines, polygons, power lines, and building footprints" },
	{ id: "objects", name: "Objects", icon: "box-3-line", help: "5. Select, place, and change objects, object fill, scatter brush, fence, settlement, cliff, and ridge tools, delete, and map check" },
	{ id: "config", name: "Config", icon: "file-settings-line", help: "6. The map config.cpp: location names, airports (ILS), clutter and surfaces, and world values" },
	// The export is the last tab: it writes the files for the game from the work of all the other tabs.
	{ id: "export", name: "Export", icon: "upload-2-line", help: "7. All files that go out: the files for the game, and each part of the map as its own file" },
] as const;
export type Stage = (typeof STAGES)[number]["id"];

// The number of a text in a number field, or null when the text is not a number (for example empty or "-").
export function readNum(text: string): number | null {
	const v = Number(text);
	return text.trim() !== "" && Number.isFinite(v) ? v : null;
}
export const clampNum = (v: number, min = -Infinity, max = Infinity) => Math.min(max, Math.max(min, v));

// A number field. While the user types, the field keeps the text (for example "-", "1.", or empty), and sends only the numbers in the
// limits. When the field loses the focus or with Enter, a number out of the limits goes to the nearest limit, and a text that is not a
// number goes back to the last value. `late`: send the number only at that time (for a field that also changes a different field).
// `onClear`: an empty field is a value too (for example no limit).
export function NumInput({ value, onChange, step, min, max, title, disabled, late, onClear, placeholder }: { value: number | undefined; onChange: (v: number) => void; step?: number; min?: number; max?: number; title?: string; disabled?: boolean; late?: boolean; onClear?: () => void; placeholder?: string }) {
	// The text while the user types, else null: the field shows the value.
	const [text, setText] = useState<string | null>(null);
	const shown = useRef(value);
	const typed = useRef(false);
	// A change of the value that does not come from this field (undo, a preset, the mouse wheel) replaces the text.
	useEffect(() => {
		if (shown.current !== value && !typed.current) setText(null);
		shown.current = value;
		typed.current = false;
	});
	const commit = () => {
		if (text === null) return;
		const v = readNum(text);
		const to = v === null ? null : clampNum(v, min, max);
		// Without `late`, a number in the limits was sent while the user typed.
		if (to !== null && to !== value && (late || to !== v)) onChange(to);
		setText(null);
	};
	return (
		<input
			type="number"
			step={step}
			min={min}
			max={max}
			title={title}
			placeholder={placeholder}
			disabled={disabled}
			value={text ?? value ?? ""}
			onChange={(e) => {
				typed.current = true;
				setText(e.target.value);
				const v = readNum(e.target.value);
				// The field of a half typed number (for example "-") has no text too, but it is not valid.
				if (onClear && e.target.value === "" && !e.target.validity.badInput) onClear();
				if (!late && v !== null && v === clampNum(v, min, max)) onChange(v);
			}}
			onBlur={commit}
			onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
		/>
	);
}
// A row with a slider and a number field for the same value. The slider goes from `from` to `to`; the field takes also the values outside of
// it, in the limits `min` and `max`. curve: more than 1 gives the small values more of the slider (for a density, for example).
export function Slide({ label, title, value, onChange, from = 0, to, step = 1, min, max, curve = 1 }: { label: string; title?: string; value: number; onChange: (v: number) => void; from?: number; to: number; step?: number; min?: number; max?: number; curve?: number }) {
	return (
		<label className="field-row slide" title={title}>
			<span>{label}</span>
			<input type="range" min={0} max={1} step="any" aria-label={label} value={toSlide(value, from, to, curve)} onChange={(e) => {
				const v = fromSlide(Number(e.target.value), from, to, curve, step);
				if (v !== value) onChange(v);
			}} />
			<NumInput value={value} onChange={onChange} step={step} min={min} max={max} />
		</label>
	);
}
// The place of a value on a slider (0 to 1), and the value of a place, in whole steps.
export const toSlide = (v: number, from: number, to: number, curve: number) => clampNum((v - from) / (to - from), 0, 1) ** (1 / curve);
export const fromSlide = (t: number, from: number, to: number, curve: number, step: number) => +(from + Math.round(((to - from) * t ** curve) / step) * step).toFixed(6);

// Short form of NumInput for the panels.
export const num = (value: number, set: (v: number) => void, step = 1, min?: number) => <NumInput value={value} onChange={set} step={step} min={min} />;
// The tool runs in Tauri (not in a plain browser, for example the tests).
export const inTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
