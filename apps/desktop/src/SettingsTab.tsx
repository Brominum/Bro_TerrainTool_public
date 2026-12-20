// The Settings tab: the settings of this PC (not of the project). It is not a stage of the work, so it has no number and no tab key.
// Its button (Settings, with a gear) is at the right end of the top bar. The project file keeps the tool settings; this tab keeps the rest (localStorage).
// Keys: each action has up to 2 keys. Click a key button, then push the new key. A key that another action uses at the same time shows
// a question: replace (the other action loses the key), swap (the other action gets the old key), or cancel.
import { useEffect, useState, type ReactNode } from "react";
import { ask, open, save } from "@tauri-apps/plugin-dialog";
import { capabilities, defaultBinarize, dirExists, readText, writeText } from "./data";
import { DEFAULTS, LIMITS, SHADOW_SIZES, isDefault, resetSettings, setSetting, setting, useSettings, type Settings } from "./settings";
import { ACTIONS, MOUSE, SCOPES, SLOTS, actionOf, allConflicts, chordName, chordOf, codeName, conflicts, isChanged, isModifier, keysOf, keyText, resetKeys, setKeys, useKeys, type Action } from "./keys";
import { Icon, inTauri } from "./ui";
import { gltfFolderOf } from "./mapfiles";

// A question with OK and Cancel: the Tauri dialog in the tool, the browser dialog in a plain browser.
export const confirmed = (text: string) => (inTauri ? ask(text, { title: "Terrain Tool", kind: "warning" }) : Promise.resolve(window.confirm(text)));

// Put a chord into a slot of an action. An empty chord removes the key of the slot.
function setSlot(id: string, slot: number, chord: string) {
	const k = [...keysOf(id)];
	k[slot] = chord;
	setKeys(id, k.filter(Boolean));
}

type Question = { id: string; slot: number; chord: string; others: Action[] };

function KeyRow({ a, capture, setCapture, put, bad }: { a: Action; capture: { id: string; slot: number } | null; setCapture: (c: { id: string; slot: number } | null) => void; put: (id: string, slot: number, chord: string) => void; bad: Set<string> }) {
	const keys = keysOf(a.id);
	const def = a.keys.map(chordName).join(" or ") || "no key";
	return (
		<div className="key-row">
			<span className="key-label">{a.label}{a.hold && <span className="muted"> (hold)</span>}</span>
			{Array.from({ length: SLOTS }, (_, s) => {
				const k = keys[s];
				const on = capture?.id === a.id && capture.slot === s;
				const clash = k && bad.has(`${a.id}|${k}`) ? conflicts(a.id, k).map((o) => o.label).join(", ") : "";
				return (
					<span key={s} className="key-slot-box">
						<button className={`key-slot${on ? " on" : ""}${clash ? " bad" : ""}`} onClick={() => setCapture(on ? null : { id: a.id, slot: s })} title={on ? "Push the new key. Click again to cancel." : clash ? `This key is also the key of: ${clash}` : a.hold ? "Click, then push the new key (one key, no Ctrl)" : "Click, then push the new key (with Ctrl, Shift, or Alt if necessary)"}>
							{on ? "Push a key" : k ? chordName(k) : "-"}
						</button>
						{on && k && <button className="icon" onClick={() => (setCapture(null), put(a.id, s, ""))} title="Remove this key"><Icon name="close-line" /></button>}
					</span>
				);
			})}
			<button className="icon" disabled={!isChanged(a.id)} onClick={() => resetKeys([a.id])} title={`Default key: ${def}`}><Icon name="arrow-go-back-line" /></button>
		</div>
	);
}

function KeysSection() {
	useKeys();
	const [find, setFind] = useState("");
	const [capture, setCapture] = useState<{ id: string; slot: number } | null>(null);
	const [question, setQuestion] = useState<Question | null>(null);
	const bad = allConflicts();
	const put = (id: string, slot: number, chord: string) => {
		const others = chord ? conflicts(id, chord) : [];
		if (others.length) return setQuestion({ id, slot, chord, others });
		setSlot(id, slot, chord);
	};
	// The next key goes into the slot. The listener is first (capture) and stops the key: no other action gets it.
	useEffect(() => {
		if (!capture) return;
		const a = actionOf(capture.id)!;
		const key = (e: KeyboardEvent) => {
			e.preventDefault();
			e.stopImmediatePropagation();
			// A hold key is one key. Ctrl cannot be a hold key: the camera does not move while Ctrl is down.
			if (a.hold ? codeName(e.code) === "Ctrl" : isModifier(e.code)) return;
			setCapture(null);
			put(capture.id, capture.slot, a.hold ? codeName(e.code) : chordOf(e));
		};
		window.addEventListener("keydown", key, true);
		return () => window.removeEventListener("keydown", key, true);
	}, [capture]);
	const answer = (how: "replace" | "swap") => {
		const q = question!;
		const old = keysOf(q.id)[q.slot];
		for (const o of q.others) setKeys(o.id, keysOf(o.id).map((k) => (k === q.chord ? (how === "swap" ? old : "") : k)));
		setSlot(q.id, q.slot, q.chord);
		setQuestion(null);
	};
	const f = find.trim().toLowerCase();
	const shown = (a: Action) => !f || a.label.toLowerCase().includes(f) || keyText(a.id).toLowerCase().includes(f);
	const canSwap = (q: Question) => {
		const old = keysOf(q.id)[q.slot];
		return !!old && q.others.length === 1 && (!q.others[0].hold || !old.includes("+"));
	};
	return (
		<>
			<div className="settings-head">
				<input className="settings-find" placeholder="Find an action or a key" value={find} onChange={(e) => setFind(e.target.value)} />
				<button disabled={!ACTIONS.some((a) => isChanged(a.id))} onClick={async () => (await confirmed("Set all keys to their default keys?")) && resetKeys()} title="Set all keys to their default keys"><Icon name="arrow-go-back-line" /> Default for all keys</button>
			</div>
			{bad.size > 0 && <div className="settings-warn"><Icon name="error-warning-line" /> Some keys have more than one action at the same time (red). Only one of the actions works.</div>}
			{SCOPES.map((sc) => {
				const list = ACTIONS.filter((a) => a.scope === sc.id && shown(a));
				if (!list.length) return null;
				return (
					<section key={sc.id} className="settings-group">
						<div className="settings-group-head">
							<b>{sc.name}</b>
							<span className="muted">{sc.help}</span>
							<span className="spacer" />
							<button className="icon" disabled={!list.some((a) => isChanged(a.id))} onClick={() => resetKeys(list.map((a) => a.id))} title={`Set the keys of "${sc.name}" to their default keys`}><Icon name="arrow-go-back-line" /></button>
						</div>
						{list.map((a) => (
							<div key={a.id}>
								<KeyRow a={a} capture={capture} setCapture={setCapture} put={put} bad={bad} />
								{question?.id === a.id && (
									<div className="key-question">
										<span><b>{chordName(question.chord)}</b> is the key of: {question.others.map((o) => o.label).join(", ")}.</span>
										<button onClick={() => answer("replace")} title="This action gets the key. The other action loses it.">Replace</button>
										{canSwap(question) && <button onClick={() => answer("swap")} title={`This action gets the key. The other action gets ${chordName(keysOf(question.id)[question.slot])}.`}>Swap</button>}
										<button onClick={() => setQuestion(null)}>Cancel</button>
									</div>
								)}
							</div>
						))}
					</section>
				);
			})}
			<section className="settings-group">
				<div className="settings-group-head">
					<b>Mouse</b>
					<span className="muted">You cannot change the mouse controls.</span>
				</div>
				{MOUSE.filter((m) => !f || `${m.where} ${m.input} ${m.what}`.toLowerCase().includes(f)).map((m, i) => (
					<div key={i} className="key-row">
						<span className="key-where muted">{m.where}</span>
						<span className="key-input">{m.input}</span>
						<span className="key-label">{m.what}</span>
					</div>
				))}
			</section>
		</>
	);
}

// The UI sizes in the list, in percent.
const UI_SIZES = [75, 80, 90, 100, 110, 125, 150, 175, 200];
// What the pages need from the window.
type AppLink = { theme: string; setTheme: (t: string) => void; recent: number; clearRecent: () => void; mayDiscard: () => Promise<boolean>; onMessage: (t: string) => void };
type NumKey = { [K in keyof Settings]: Settings[K] extends number ? K : never }[keyof Settings];
type BoolKey = { [K in keyof Settings]: Settings[K] extends boolean ? K : never }[keyof Settings];
const UNITS: Partial<Record<keyof Settings, string>> = { uiScale: "%", autosaveMinutes: "min", fov: "°", contourStep: "m", lookSpeed: "x", fastFactor: "x", fpsLimit: "FPS", shadowSize: "px", clutterDensity: "%", turnSnap: "°", turnFine: "°", dragPx: "px", brushStep: "x", objectUndoGb: "GB", satUndoGb: "GB", maskUndoGb: "GB", heightUndoGb: "GB" };
// The default value of a setting for a tooltip.
const shown = (k: keyof Settings) => {
	const d = DEFAULTS[k];
	return typeof d === "boolean" ? (d ? "on" : "off") : `${d}${UNITS[k] ? ` ${UNITS[k]}` : ""}`;
};

// A row of a settings page: the name and the help, the control, and the button for the default value.
function Row({ name, help, k, children }: { name: string; help: string; k?: keyof Settings; children: ReactNode }) {
	return (
		<div className="set-row">
			<div className="set-name"><span>{name}</span><span className="muted">{help}</span></div>
			<div className="set-control">{children}</div>
			{k ? <button className="icon" disabled={isDefault(k)} onClick={() => resetSettings([k])} title={`Default: ${shown(k)}`}><Icon name="arrow-go-back-line" /></button> : <span className="set-gap" />}
		</div>
	);
}
const Check = ({ k }: { k: BoolKey }) => <input type="checkbox" checked={setting(k)} onChange={(e) => setSetting(k, e.target.checked)} />;
// A number field: the value applies when the field loses the focus or with Enter, so a part of a number (for example 7 of 75) does not go to
// the limit while the user types.
function SetNum({ k, step }: { k: NumKey; step: number }) {
	const v = setting(k);
	const [text, setText] = useState(String(v));
	useEffect(() => setText(String(v)), [v]);
	const [lo, hi] = LIMITS[k]!;
	const commit = () => {
		const n = Number(text);
		if (text.trim() !== "" && Number.isFinite(n)) setSetting(k, n);
		setText(String(setting(k)));
	};
	return (
		<span className="set-num" title={`${lo} to ${hi}`}>
			<input type="number" step={step} min={lo} max={hi} value={text} onChange={(e) => setText(e.target.value)} onBlur={commit} onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()} />
			{UNITS[k] && <span className="muted">{UNITS[k]}</span>}
		</span>
	);
}
const Group = ({ name, children }: { name: string; children: ReactNode }) => (
	<section className="settings-group">
		<div className="settings-group-head"><b>{name}</b></div>
		{children}
	</section>
);

function GeneralSection({ app }: { app: AppLink }) {
	return (
		<>
			<Group name="Window">
				<Row name="Theme" help="The colors of the window. The sun or moon button at the top right also changes it.">
					<select value={app.theme} onChange={(e) => app.setTheme(e.target.value)}>
						<option value="dark">Dark</option>
						<option value="light">Light</option>
					</select>
				</Row>
				<Row name="UI size" k="uiScale" help="Make all parts of the window larger or smaller: the text, the buttons, and the panels.">
					<select value={setting("uiScale")} onChange={(e) => setSetting("uiScale", Number(e.target.value))}>
						{[...new Set([...UI_SIZES, setting("uiScale")])].sort((a, b) => a - b).map((n) => <option key={n} value={n}>{n}%</option>)}
					</select>
				</Row>
			</Group>
			<Group name="Projects">
				<Row name="Autosave" k="autosave" help="Save the project to <name>.autosave.ttproj at an interval. Only after the first save, and only with new changes. Your project file stays as it is.">
					<Check k="autosave" />
				</Row>
				<Row name="Autosave interval" k="autosaveMinutes" help="The time between two autosaves.">
					<SetNum k="autosaveMinutes" step={1} />
				</Row>
				<Row name="Open the last project at the start" k="openLast" help="The tool opens the newest project of the recent list when it starts.">
					<Check k="openLast" />
				</Row>
				<Row name="Recent projects" k="recentCount" help="The number of projects in the recent list (the clock button at the top left).">
					<SetNum k="recentCount" step={1} />
					<button disabled={!app.recent} onClick={app.clearRecent} title="Remove all projects from the recent list. The files stay.">Clear the list</button>
				</Row>
			</Group>
		</>
	);
}

// The work drive: a drive letter. The row shows if the drive is there.
function WorkDriveRow() {
	const v = setting("workDrive");
	const [text, setText] = useState(v);
	const [found, setFound] = useState<boolean | null>(null);
	useEffect(() => setText(v), [v]);
	useEffect(() => {
		if (inTauri) dirExists(v).then(setFound, () => setFound(false));
	}, [v]);
	const commit = () => {
		setSetting("workDrive", text);
		setText(setting("workDrive"));
	};
	return (
		<Row name="Work drive" k="workDrive" help="The drive whose root is the game root (Arma 3 Tools: Mount the Project Drive). The game paths of models, textures, and map files start at its root. Type the drive letter, for example P. After a change, scan the asset folders again.">
			<input className="set-short" value={text} onChange={(e) => setText(e.target.value)} onBlur={commit} onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()} />
			{found !== null && <span className={found ? "muted" : "set-bad"}>{found ? "Found" : "Not found"}</span>}
		</Row>
	);
}

// A file or folder path. The value applies when the field loses the focus or with Enter. The button opens a dialog.
function PathRow({ k, name, help, folder }: { k: "binarizeExe" | "gltfFolder"; name: string; help: string; folder?: boolean }) {
	const v = setting(k);
	const [text, setText] = useState(v);
	useEffect(() => setText(v), [v]);
	// An empty binarize field uses the binarize of the Arma 3 Tools in Steam: the field shows it.
	const [found, setFound] = useState("");
	useEffect(() => {
		if (k === "binarizeExe" && inTauri) defaultBinarize().then(setFound, () => {});
	}, [k]);
	const placeholder = k === "gltfFolder" ? gltfFolderOf("") : found || "Not found in Steam. Set the path of binarize_x64.exe.";
	const pick = async () => {
		const p = await open({ multiple: false, directory: !!folder, defaultPath: v || (k === "binarizeExe" ? found : "") || undefined, filters: folder ? undefined : [{ name: "binarize_x64", extensions: ["exe"] }] });
		if (typeof p === "string") setSetting(k, p);
	};
	return (
		<Row name={name} k={k} help={help}>
			<input className="set-path" value={text} placeholder={placeholder} onChange={(e) => setText(e.target.value)} onBlur={() => setSetting(k, text.trim())} onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()} />
			<button onClick={pick}>…</button>
		</Row>
	);
}

function PathsSection() {
	// The glTF settings show only when the tool reads binarized models from the glTF export (see capabilities).
	const [binarized, setBinarized] = useState(true);
	useEffect(() => void capabilities().then((c) => setBinarized(c.binarized)), []);
	return (
		<>
			<Group name="Folders">
				<WorkDriveRow />
			</Group>
			{!binarized && (
				<Group name="Binarized models">
					<PathRow k="binarizeExe" name="binarize" help="binarize_x64.exe of the Arma 3 Tools (Binarize folder). The tool uses it to export binarized models (as the vanilla models) to glTF. An empty field uses the Arma 3 Tools in Steam (the field shows that path)." />
					<PathRow k="gltfFolder" folder name="glTF folder" help="The folder for the exported models. Empty: bro_terraintool on the work drive. A model goes to the same path as on the work drive, for example a3\structures\house.gltf and house.bin. You can delete the folder at any time: the tool exports the models again when it needs them." />
				</Group>
			)}
		</>
	);
}

function ViewSection() {
	return (
		<>
			<Group name="Camera">
				<Row name="Field of view" k="fov" help="The vertical angle of the 3D view. A larger angle shows more, with more distortion at the edges.">
					<SetNum k="fov" step={1} />
				</Row>
				<Row name="Look speed" k="lookSpeed" help="How fast the camera turns with the right mouse.">
					<SetNum k="lookSpeed" step={0.1} />
				</Row>
				<Row name="Invert the look up and down" k="invertY" help="Move the mouse up to look down.">
					<Check k="invertY" />
				</Row>
				<Row name="Fast move" k="fastFactor" help={`The camera moves this many times faster while you hold ${keyText("cam.fast")}.`}>
					<SetNum k="fastFactor" step={1} />
				</Row>
			</Group>
			<Group name="Overlays">
				<Row name="Contour line step" k="contourStep" help="The height between two contour lines (viewport panel, Contours). Each fifth line is darker.">
					<SetNum k="contourStep" step={1} />
				</Row>
			</Group>
		</>
	);
}

function PerformanceSection() {
	return (
		<Group name="3D view">
			<Row name="Frame rate limit" k="fpsLimit" help="The largest number of frames each second. 0: no limit (the frame rate of the monitor). A limit uses less GPU power and makes less heat.">
				<SetNum k="fpsLimit" step={10} />
			</Row>
			<Row name="Slow when not active" k="slowInBackground" help="10 frames each second while you use another window.">
				<Check k="slowInBackground" />
			</Row>
			<Row name="Shadow quality" k="shadowSize" help="The size of the sun shadow map. Larger: sharper shadows, more GPU memory and time.">
				<select value={setting("shadowSize")} onChange={(e) => setSetting("shadowSize", Number(e.target.value))}>
					{SHADOW_SIZES.map((n, i) => <option key={n} value={n}>{["Low", "Medium", "High", "Very high"][i]} ({n} px)</option>)}
				</select>
			</Row>
			<Row name="Antialiasing" k="antialias" help="Smooth edges. A change applies at the next start of the tool.">
				<Check k="antialias" />
			</Row>
			<Row name="Clutter density" k="clutterDensity" help="Less clutter (grass, small plants) in the 3D view for a faster view. 100%: as in the game. The game is not changed.">
				<select value={setting("clutterDensity")} onChange={(e) => setSetting("clutterDensity", Number(e.target.value))}>
					{[...new Set([10, 25, 50, 75, 100, setting("clutterDensity")])].sort((a, b) => a - b).map((n) => <option key={n} value={n}>{n}%</option>)}
				</select>
			</Row>
		</Group>
	);
}

function EditingSection() {
	return (
		<>
			<Group name="Turn and move">
				<Row name="Rotate step" k="turnSnap" help={`The step of the rotate gizmo with "steps" on (Objects tab, Snap), and of ${keyText("tool.turn")} and Alt+wheel while you place with steps on.`}>
					<SetNum k="turnSnap" step={1} />
				</Row>
				<Row name="Fine turn step" k="turnFine" help={`The step of ${keyText("tool.turn")} and Alt+wheel while you place with steps off.`}>
					<SetNum k="turnFine" step={0.5} />
				</Row>
				<Row name="Drag distance" k="dragPx" help="The mouse must move this far before a press becomes a drag (box selection, object move, Shift copies).">
					<SetNum k="dragPx" step={1} />
				</Row>
			</Group>
			<Group name="Paint">
				<Row name="Brush size step" k="brushStep" help={`${keyText("paint.smaller")} and ${keyText("paint.larger")} divide or multiply the brush radius by this value (2D painter).`}>
					<SetNum k="brushStep" step={0.05} />
				</Row>
			</Group>
			<Group name="Undo">
				<Row name="Object undo memory" k="objectUndoGb" help="The memory for the object changes of the undo list. At the limit, the oldest steps go. 2 GB is about 30 million objects.">
					<SetNum k="objectUndoGb" step={0.25} />
				</Row>
				<Row name="Satellite undo memory" k="satUndoGb" help="The memory for the satellite image changes of the undo list. A satellite tile has 768 KB: 4 GB keeps about 5000 changed tiles. A change applies at the next paint.">
					<SetNum k="satUndoGb" step={0.5} />
				</Row>
				<Row name="Mask undo memory" k="maskUndoGb" help="The memory for the mask changes of the undo list. A change applies at the next paint.">
					<SetNum k="maskUndoGb" step={0.125} />
				</Row>
				<Row name="Height undo memory" k="heightUndoGb" help="The memory for the height changes of the undo list. A change applies at the next height change.">
					<SetNum k="heightUndoGb" step={0.125} />
				</Row>
			</Group>
		</>
	);
}

// The saved data of this PC: all localStorage keys of the tool. The recent list stays out of a settings file: its paths are of this PC.
const PREFIX = "terrainTool.";
const LOCAL = [`${PREFIX}recent`];
const FORMAT = "terrain-tool-settings";
function savedData() {
	const out: Record<string, string> = {};
	for (let i = 0; i < localStorage.length; i++) {
		const k = localStorage.key(i)!;
		if (k.startsWith(PREFIX) && !LOCAL.includes(k)) out[k.slice(PREFIX.length)] = localStorage.getItem(k)!;
	}
	return out;
}
function clearData() {
	for (const k of Object.keys(localStorage)) if (k.startsWith(PREFIX) && !LOCAL.includes(k)) localStorage.removeItem(k);
}

function MaintenanceSection({ app }: { app: AppLink }) {
	const filters = [{ name: "Terrain Tool settings", extensions: ["json"] }];
	const run = (f: () => Promise<void>) => f().catch((e) => app.onMessage(String(e)));
	const exportFile = () => run(async () => {
		const path = await save({ defaultPath: "TerrainTool.settings.json", filters });
		if (!path) return;
		await writeText(path, JSON.stringify({ format: FORMAT, version: 1, values: savedData() }, null, "\t"));
		app.onMessage(`The settings are in ${path}.`);
	});
	const importFile = () => run(async () => {
		const path = await open({ multiple: false, directory: false, filters });
		if (typeof path !== "string") return;
		const j = JSON.parse(await readText(path));
		if (j?.format !== FORMAT || typeof j.values !== "object" || !j.values) throw `${path} is not a Terrain Tool settings file.`;
		if (!(await confirmed("Replace the settings of this PC with the settings of the file? The tool starts again: the open project closes."))) return;
		if (!(await app.mayDiscard())) return;
		clearData();
		for (const [k, v] of Object.entries(j.values)) if (typeof v === "string" && !LOCAL.includes(PREFIX + k)) localStorage.setItem(PREFIX + k, v);
		location.reload();
	});
	const clearAll = () => run(async () => {
		if (!(await confirmed("Remove all saved settings of this PC: the keys, the settings, the theme, the panels, the asset folders, and the draw distance? The recent list stays. The tool starts again: the open project closes."))) return;
		if (!(await app.mayDiscard())) return;
		clearData();
		location.reload();
	});
	return (
		<>
			<Group name="Settings file">
				<Row name="Export" help="Write all settings of this PC (keys included) to a file, for example for another PC. The recent list is not in the file.">
					<button disabled={!inTauri} onClick={exportFile}><Icon name="upload-2-line" /> Export settings</button>
				</Row>
				<Row name="Import" help="Replace the settings of this PC with the settings of a file. The tool starts again.">
					<button disabled={!inTauri} onClick={importFile}><Icon name="download-2-line" /> Import settings</button>
				</Row>
			</Group>
			<Group name="Defaults">
				<Row name="Default settings" help="The default values for the General, Paths, View, Performance, and Editing pages. The keys stay.">
					<button onClick={async () => (await confirmed("Set the settings (not the keys) to their default values?")) && resetSettings()}><Icon name="arrow-go-back-line" /> Default settings</button>
				</Row>
				<Row name="Remove all saved settings" help="As a new installation: the keys, the settings, the theme, the panels, the asset folders, and the draw distance go. The tool starts again.">
					<button onClick={clearAll}><Icon name="delete-bin-line" /> Remove all</button>
				</Row>
			</Group>
		</>
	);
}

// The pages of the Settings tab.
const SECTIONS = [
	{ id: "keys", name: "Keys", icon: "keyboard-line" },
	{ id: "general", name: "General", icon: "settings-3-line" },
	{ id: "paths", name: "Paths", icon: "folder-line" },
	{ id: "view", name: "View", icon: "camera-3-line" },
	{ id: "performance", name: "Performance", icon: "speed-up-line" },
	{ id: "editing", name: "Editing", icon: "edit-2-line" },
	{ id: "maintenance", name: "Maintenance", icon: "tools-line" },
] as const;
type Section = (typeof SECTIONS)[number]["id"];

export function SettingsPage(app: AppLink) {
	useSettings();
	const [section, setSection] = useState<Section>("keys");
	return (
		<div className="settings-page">
			<nav className="settings-nav">
				{SECTIONS.map((s) => (
					<button key={s.id} className={section === s.id ? "on" : ""} onClick={() => setSection(s.id)}><Icon name={s.icon} /> {s.name}</button>
				))}
			</nav>
			<div className="settings-body">
				{section === "keys" && <KeysSection />}
				{section === "general" && <GeneralSection app={app} />}
				{section === "paths" && <PathsSection />}
				{section === "view" && <ViewSection />}
				{section === "performance" && <PerformanceSection />}
				{section === "editing" && <EditingSection />}
				{section === "maintenance" && <MaintenanceSection app={app} />}
			</div>
		</div>
	);
}

// The list of all keys and mouse controls, on the view. The sheet key (F1) or Escape closes it.
export function KeySheet({ onClose }: { onClose: () => void }) {
	useKeys();
	useEffect(() => {
		const key = (e: KeyboardEvent) => {
			if (e.code !== "Escape") return;
			e.preventDefault();
			e.stopImmediatePropagation();
			onClose();
		};
		window.addEventListener("keydown", key, true);
		return () => window.removeEventListener("keydown", key, true);
	}, []);
	return (
		<div className="key-sheet" onClick={onClose}>
			<div className="key-sheet-card" onClick={(e) => e.stopPropagation()}>
				<div className="settings-group-head">
					<b>Keys</b>
					<span className="muted">To change a key: Settings (top right), Keys. {keyText("app.keySheet")} or Esc closes this list.</span>
					<span className="spacer" />
					<button className="icon" onClick={onClose} title="Close"><Icon name="close-line" /></button>
				</div>
				<div className="key-sheet-cols">
					{SCOPES.map((sc) => (
						<div key={sc.id} className="key-sheet-group">
							<b>{sc.name}</b>
							{ACTIONS.filter((a) => a.scope === sc.id).map((a) => (
								<div key={a.id} className="key-sheet-row"><kbd>{keyText(a.id)}</kbd><span>{a.label}</span></div>
							))}
						</div>
					))}
					<div className="key-sheet-group wide">
						<b>Mouse</b>
						{MOUSE.map((m, i) => (
							<div key={i} className="key-sheet-row"><kbd>{m.input}</kbd><span>{m.where}: {m.what}</span></div>
						))}
					</div>
				</div>
			</div>
		</div>
	);
}
