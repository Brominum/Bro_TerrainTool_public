// Small UI parts: Remix Icon icons (https://remixicon.com) and tool bar buttons.
import { useEffect, useRef, useState, type ReactNode } from "react";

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
		const content = new MutationObserver(later);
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

// The ribbon tabs in the order of the work: each tab uses only the data of the tabs on its left. Ctrl+1 to Ctrl+8 select them.
// The rules for each ribbon:
// - The groups go from left to right in this order: files in, tools, changes, show, check, files out.
// - Large button (RBtn): a tool or a main action. Small button (SBtn in a Stack): a secondary action. A field or a check box goes in a Stack or an rcol.
// - A tool button shows "on" while the tool is active. A second click stops the tool.
// - Labels use sentence case. The tooltip gives the full help and the key.
// - Each tab must fit in one row at 1920 px. Narrower windows compact the ribbon (see Ribbon).
// The viewport settings are in a panel at the bottom.
export const STAGES = [
	{ id: "map", name: "Map", icon: "map-2-line", help: "1. Map folder, new map, and open a DEM, a TB project, or a WRP" },
	{ id: "terrain", name: "Terrain", icon: "landscape-line", help: "2. Deformer import, heightmap brushes, height offset, and ASC and Terragen export" },
	{ id: "imagery", name: "Paint", icon: "paint-brush-line", help: "3. Open, repair, paint, and export the satellite image and the mask" },
	{ id: "shapes", name: "Shapes", icon: "road-map-line", help: "4. SHP files, roads, lines, polygons, power lines, and building footprints" },
	{ id: "objects", name: "Objects", icon: "box-3-line", help: "5. Object import, selection, transform, edit, compositions, and map check" },
	{ id: "populate", name: "Populate", icon: "plant-line", help: "6. Object fill, scatter brush, building, fence, settlement, cliff, and ridge tools, and delete in an area" },
	{ id: "config", name: "Config", icon: "file-settings-line", help: "7. The map config.cpp: location names, airports (ILS), clutter and surfaces, and world values" },
	// The export is the last tab: it writes the files for the game from the work of all the other tabs.
	{ id: "export", name: "Export", icon: "upload-2-line", help: "8. Tiles, RVMAT files, WRP, and roads.shp for the game" },
] as const;
export type Stage = (typeof STAGES)[number]["id"];

// A number field that keeps the text while the user types (for example "-" or "1."). It sends only valid numbers.
export function NumInput({ value, onChange, step, min, max }: { value: number; onChange: (v: number) => void; step?: number; min?: number; max?: number }) {
	const [text, setText] = useState(String(value));
	useEffect(() => {
		if (Number(text) !== value) setText(String(value));
	}, [value]);
	return (
		<input
			type="number"
			step={step}
			min={min}
			max={max}
			value={text}
			onChange={(e) => {
				setText(e.target.value);
				const v = Number(e.target.value);
				if (e.target.value.trim() !== "" && Number.isFinite(v)) onChange(v);
			}}
		/>
	);
}
// Short form of NumInput for the panels.
export const num = (value: number, set: (v: number) => void, step = 1, min?: number) => <NumInput value={value} onChange={set} step={step} min={min} />;
// The tool runs in Tauri (not in a plain browser, for example the tests).
export const inTauri = "__TAURI_INTERNALS__" in window;
