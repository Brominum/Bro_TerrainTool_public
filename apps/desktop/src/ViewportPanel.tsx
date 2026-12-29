// Viewport settings: the panel at the bottom, in all tabs. The groups go from what shows, to the camera, to the light and the air,
// to the ground detail and the effects.
import type { Terrain } from "./data";
import { DEFAULT_ENV, hhmm, presets, type Environment } from "./env";
import { setting } from "./settings";
import type { ShapeEditor } from "./shapeview";
import type { Viewer } from "./viewer";
import { Group, NumInput, num, RBtn, SBtn, Stack } from "./ui";
import { keyText, moveText } from "./keys";

type Ground = "sat" | "mask" | "both";

export function ViewportGroups({ env, setEnv, terrain, viewer, redraw, drawDist, setDrawDistance, se, ground, setGround, hasMask, groundOn, showObjects, toggleObjects }: {
	env: Environment;
	setEnv: (e: Environment) => void;
	terrain?: Terrain;
	viewer: { current: Viewer | null };
	redraw: () => void;
	drawDist: number;
	setDrawDistance: (v: number) => void;
	se: ShapeEditor | null;
	ground: Ground;
	setGround: (g: Ground) => void;
	hasMask: boolean;
	// False in the Export tab.
	groundOn: boolean;
	showObjects: boolean;
	toggleObjects: () => void;
}) {
	const envSet = (c: Partial<Environment>) => setEnv({ ...env, ...c });
	const v = viewer.current;
	const lat = v?.mapLatitude;
	const pre = presets(lat ?? -40, env.month, env.day);
	const sunUp = v ? v.sunHeight(env) : 0;
	const date = `2035-${String(env.month).padStart(2, "0")}-${String(env.day).padStart(2, "0")}`;
	const shapes = (f: (s: ShapeEditor) => void) => () => {
		if (!se) return;
		f(se);
		se.draw();
		redraw();
	};
	return (
		<>
			<Group label="Ground">
				<Stack>
					{([["sat", "image-line", "Satellite", "The satellite image (or the height colors without one)"], ["mask", "stack-line", "Mask", "The mask colors"], ["both", "contrast-drop-2-line", "Both", "The mask over the satellite image, with the mask overlay opacity of the Paint tab"]] as const).map(([k, icon, label, help]) => (
						<SBtn key={k} icon={icon} label={label} on={ground === k} disabled={!groundOn || (k !== "sat" && !hasMask)} onClick={() => setGround(k)} title={k === "sat" || hasMask ? `${help}. ${keyText("view.ground")} changes to the next one.` : "Open a mask first"} />
					))}
				</Stack>
			</Group>
			<Group label="Show">
				<RBtn icon={showObjects ? "eye-line" : "eye-off-line"} label="Objects" on={showObjects} onClick={toggleObjects} title={showObjects ? "Hide the objects (all tabs)" : "Show the objects"} />
				<Stack>
					<SBtn icon="road-map-line" label="Roads" on={!!se?.showRoads} disabled={!se} onClick={shapes((s) => (s.showRoads = !s.showRoads))} title="Show or hide the road bands (lines with an ID of RoadsLib.cfg)" />
					<SBtn icon="route-line" label="Lines" on={!!se?.showLines} disabled={!se} onClick={shapes((s) => (s.showLines = !s.showLines))} title="Show or hide the shape lines (also the center lines of the roads). The selected shapes always show their lines." />
					<SBtn icon="error-warning-line" label="Road gaps" on={!!se && se.gapCheck > 0} disabled={!se} onClick={shapes((s) => (s.gapCheck = s.gapCheck ? 0 : 3))} title="Red markers at road ends that are 0.01 to 3 m from another road, but not on one of its points. Arma connects two roads only at a point that both lines have. Snap ends (Shapes tab) repairs them." />
				</Stack>
				<Stack>
					<SBtn icon="drop-line" label="Sea" on={env.sea} onClick={() => envSet({ sea: !env.sea })} title="Show the sea at 0 m (the sea level of Arma 3)" />
					<label title="Object draw distance in meters (10 to 10000). All objects show up to this distance, none after it. Higher values are slower.">Draw m <NumInput value={drawDist} onChange={setDrawDistance} step={100} min={10} max={10000} /></label>
				</Stack>
			</Group>
			<Group label="Overlays">
				<RBtn icon="landscape-line" label="Contours" on={env.contours} onClick={() => envSet({ contours: !env.contours })} title={`Show contour lines each ${setting("contourStep")} m of height (Settings tab, View). Each fifth line (${setting("contourStep") * 5} m) is darker.`} />
				<RBtn icon="alert-line" label="Slope" on={env.slope} onClick={() => envSet({ slope: !env.slope })} title="Show in red the ground with a slope in the range (cliffs and steep ground)" />
				<Stack>
					<label title="Smallest slope angle in degrees (0 is flat, 90 is vertical)">From ° <NumInput value={env.slopeMin} onChange={(x) => envSet({ slopeMin: Math.max(0, Math.min(90, x)) })} step={1} min={0} max={90} /></label>
					<label title="Largest slope angle in degrees (0 is flat, 90 is vertical)">To ° <NumInput value={env.slopeMax} onChange={(x) => envSet({ slopeMax: Math.max(0, Math.min(90, x)) })} step={1} min={0} max={90} /></label>
				</Stack>
			</Group>
			<Group label="Camera">
				<RBtn icon="fullscreen-line" label="Reset" disabled={!terrain} onClick={() => v!.resetCamera()} title={`Show the whole map (${keyText("cam.home")})`} />
				<RBtn icon="map-2-line" label="Top-down" on={!!v?.ortho} onClick={() => (v!.setOrtho(!v!.ortho), redraw())} title={`Orthographic view from above, with the heading of the 3D camera. ${moveText()} or right drag: pan. Wheel: zoom. Click again for the normal view.`} />
			</Group>
			<Group label="Sun">
				<Stack>
					{pre.slice(0, 2).map((p) => <SBtn key={p.name} icon={p.icon} label={p.name} on={env.hour === p.hour} onClick={() => envSet({ hour: p.hour })} title={`${p.name}: ${hhmm(p.hour)}`} />)}
				</Stack>
				<Stack>
					{pre.slice(2).map((p) => <SBtn key={p.name} icon={p.icon} label={p.name} on={env.hour === p.hour} onClick={() => envSet({ hour: p.hour })} title={`${p.name}: ${hhmm(p.hour)}`} />)}
				</Stack>
				<div className="rcol">
					<label title={`Hour of the day (local solar time, as the in-game time). The sun is ${sunUp.toFixed(0)}° above the horizon.`}>Time {hhmm(env.hour)} <span className="muted">sun {sunUp.toFixed(0)}°</span></label>
					<input type="range" min={0} max={24} step={1 / 12} value={env.hour} onChange={(e) => envSet({ hour: Number(e.target.value) })} />
					<label title={`Date (the year does not change the sun). With the latitude of the map config (${lat === undefined || lat === null ? "none: -40" : lat}; negative is north), it gives the sun path as in Arma 3.`}>Date <input type="date" value={date} onChange={(e) => {
						const [, m, d] = e.target.value.split("-").map(Number);
						if (m && d) envSet({ month: m, day: d });
					}} /></label>
				</div>
			</Group>
			<Group label="Light">
				<RBtn icon="contrast-2-line" label="Shadows" on={env.shadows} onClick={() => envSet({ shadows: !env.shadows })} title="Shadows of the sun (or moon): of all objects near the camera, and of the terrain on the whole map (far hills and valleys). Off is faster." />
				<div className="rcol">
					<label title={`Exposure change in EV (stops). 0 is the brightness of the game (the lighting table of ${v?.lightSource ?? "CAWorld"}). +1 is two times brighter. Use it for dawn and night.`}>Exposure {env.ev > 0 ? "+" : ""}{env.ev.toFixed(2)} EV</label>
					<input type="range" min={-3} max={5} step={0.25} value={env.ev} onChange={(e) => envSet({ ev: Number(e.target.value) })} />
				</div>
				<Stack>
					<SBtn icon="sun-cloudy-line" label="Vanilla light" on={env.defaultLight} onClick={() => envSet({ defaultLight: !env.defaultLight })} title="Use the lighting table and the haze of CAWorld (vanilla Arma 3, the same as Altis), not the ones of the map config. Use it when a custom lighting config of the map gives a black or wrong 3D view. The latitude of the map stays." />
					<SBtn icon="refresh-line" label="Defaults" onClick={() => setEnv({ ...DEFAULT_ENV, hour: env.hour, month: env.month, day: env.day })} title="All viewport settings to the defaults (the time and the date stay): shadows and ambient occlusion on, bloom off, satellite color off, exposure 0, map lighting (Vanilla light off), haze on, no fog" />
				</Stack>
			</Group>
			<Group label="Air">
				<Stack>
					<SBtn icon="haze-2-line" label="Haze" on={env.haze} onClick={() => envSet({ haze: !env.haze })} title="The haze of the air, as Arma 3: far ground goes to the horizon color (fogColor of the lighting table). It uses hazeBaseBeta0 and hazeDensityDecay of the world, and the Rayleigh values of the table" />
				</Stack>
				<div className="rcol">
					<label title="Fog density as in 3DEN, 0 to 10 %">Fog {env.fogDensity.toFixed(1)} % <input type="range" min={0} max={10} step={0.1} value={env.fogDensity} onChange={(e) => envSet({ fogDensity: Number(e.target.value) })} /></label>
					<label title="The fog decay starts at this altitude in meters (can be below 0, as in Arma 3). Below it, the fog has its full density.">Base m {num(env.fogBase, (x) => envSet({ fogBase: x }), 10)}</label>
					<label title="Fog decay as in 3DEN, 0 to 1 %: how fast the fog becomes thinner for each meter above the base altitude. 0: the same density at all altitudes.">Decay {env.fogDecay.toFixed(3)} % <input type="range" min={0} max={1} step={0.005} value={env.fogDecay} onChange={(e) => envSet({ fogDecay: Number(e.target.value) })} /></label>
				</div>
			</Group>
			<Group label="Ground detail">
				<Stack>
					<SBtn icon="grid-line" label="Show" on={env.detail} onClick={() => envSet({ detail: !env.detail })} title="Ground detail: the ground textures of layers.cfg near the camera (from the mask), the satellite image further away. Needs the mask and the layer RVMAT files in the asset folders." />
					<SBtn icon="palette-line" label="Satellite color" on={env.detailTint} onClick={() => envSet({ detailTint: !env.detailTint })} title="Satellite color. Off: as in Arma 3, the ground textures show near the camera, and the satellite image only makes them darker or brighter. On: the satellite image gives the color near the camera, and the ground textures give only the detail (light and dark). Use it when you paint the satellite image." />
				</Stack>
				<Stack>
					<label title="The ground detail textures are full up to this distance (meters), then fade to the satellite image">From m <NumInput value={env.detailStart} onChange={(x) => envSet({ detailStart: Math.max(0, x) })} step={5} min={0} /></label>
					<label title="The ground detail textures are gone at this distance (meters)">To m <NumInput value={env.detailEnd} onChange={(x) => envSet({ detailEnd: Math.max(1, x) })} step={5} min={1} /></label>
					<label title="The clutter of the ground layers (CfgSurfaces and CfgSurfaceCharacters in the map config.cpp) shows to this distance (meters). 0: no clutter.">Clutter m <NumInput value={env.clutterEnd} onChange={(x) => envSet({ clutterEnd: Math.max(0, Math.min(200, x)) })} step={10} min={0} /></label>
				</Stack>
			</Group>
			<Group label="Effects">
				<Stack>
					<SBtn icon="shadow-line" label="Ambient occlusion" on={env.ao} onClick={() => envSet({ ao: !env.ao })} title="Ambient occlusion: soft shadows in corners, under trees, and at the foot of walls (screen space, GTAO). Costs some FPS." />
					<SBtn icon="sparkling-line" label="Bloom" on={env.bloom} onClick={() => envSet({ bloom: !env.bloom })} title="Bloom: a gentle glow around the brightest parts of the view" />
					<SBtn icon="flip-horizontal-line" label="Water reflections" on={env.reflect} onClick={() => envSet({ reflect: !env.reflect })} title="Water reflections: the sea reflects the terrain and the objects. This draws the scene one more time at half size. Off: the sea reflects the sky color only." />
				</Stack>
			</Group>
		</>
	);
}
