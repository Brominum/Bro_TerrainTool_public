// The controls of the active tool, in the status bar: each control as a key and what it does, the most important first. The list of all
// controls is the key sheet (F1).
import { chordName, keysOf, moveText } from "./keys";
import type { Stage } from "./ui";

export type Hint = [input: string, what: string];
// The first key of an action.
const k = (id: string) => (keysOf(id)[0] ? chordName(keysOf(id)[0]) : "");
// Keys of more than one action, for example "1 2 3".
const ks = (...ids: string[]) => ids.map(k).filter(Boolean).join(" ");

// What the hints need to know of the tools.
export interface HintState {
	stage: Stage;
	settings: boolean;
	brush: string | null;
	// Paint tab: the target, and the tool of the target.
	paint: string;
	// Objects tab: the active tool, "place" while a model follows the mouse, or "" (select).
	tool: string;
	// Shapes tab: "draw", "path", or "".
	shape: string;
	config: string;
}

export function hintsOf(s: HintState): Hint[] {
	const cam: Hint[] = [["Right mouse", "look"], [moveText(), "move"], [k("cam.map"), "map from above"]];
	const go: Hint[] = [[ks("go.objects", "go.terrain", "go.paint", "go.shapes"), "objects, terrain, paint, shapes"], [k("go.back"), "tab before"], [k("app.keySheet"), "all keys"]];
	const esc: Hint = [k("tool.cancel"), "stop"];
	const size: Hint = [`${ks("paint.smaller", "paint.larger")} or Ctrl+wheel`, "size"];
	const area: Hint[] = [["Click", "add a point"], [`${k("tool.finish")} or double-click`, "end the area"], [k("tool.backPoint"), "remove the last point"], [k("tool.cancel"), "cancel"]];
	if (s.settings) return [["Click a key button", "then push the new key"], [k("app.settings"), "close the settings"], [k("app.keySheet"), "all keys"]];
	switch (s.stage) {
		case "map":
			return [...cam, [k("cam.home"), "full map"], ...go];
		case "terrain":
			if (!s.brush) return [[`${k("brush.1")} to ${k("brush.8")}`, "select a brush"], [k("go.terrain"), "last brush"], [k("tool.pick"), "flatten to the height under the mouse"], ...cam, ...go];
			if (s.brush === "stamp") return [["Click", "put the stamp"], size, [`${k("brush.1")} to ${k("brush.8")}`, "brush"], ...go, ...cam];
			return [["Drag", s.brush], ["Shift+drag", "smooth"], ...(s.brush === "raise" || s.brush === "lower" ? [["Ctrl+drag", s.brush === "raise" ? "lower" : "raise"] as Hint] : []), ...(s.brush === "flatten" ? [["Ctrl+click", "pick the height"] as Hint] : s.brush === "plane" ? [["Ctrl+click", "pick 2 points"] as Hint] : s.brush === "blend" ? [["Ctrl+click", "set the offset"] as Hint] : []), size, [ks("brush.weaker", "brush.stronger"), "strength"], [`${k("brush.1")} to ${k("brush.8")}`, "brush"], ...go, ...cam];
		case "imagery":
			if (s.paint === "mask polygon") return [...area, [`Ctrl+click or ${k("tool.pick")}`, "pick a layer"], ...go];
			if (s.paint === "mask lasso") return [["Drag", "around the area"], [k("tool.cancel"), "cancel"], [k("tool.pick"), "pick a layer"], ...go];
			if (s.paint.startsWith("mask")) return [[s.paint === "mask fill" ? "Click" : "Drag", s.paint.slice(5) === "brush" ? "paint" : s.paint.slice(5)], ["Shift+drag", "erase"], [k("view.ground"), "show the mask"], [`Ctrl+click or ${k("tool.pick")}`, "pick a layer"], [`${k("layer.1")} to ${k("layer.9")}`, "layer"], size, [ks("brush.weaker", "brush.stronger"), "opacity"], ...go, ...cam];
			return [["Drag", s.paint.slice(4)], ...(s.paint === "sat clone" ? [["Alt+click", "set the source"] as Hint] : []), [`Ctrl+click or ${k("tool.pick")}`, "pick a color"], size, [ks("brush.weaker", "brush.stronger"), "opacity"], ...go, ...cam];
		case "shapes":
			if (s.shape === "path") return [["Click", "add a point"], [k("tool.finish"), "make the line"], [k("tool.backPoint"), "remove the last point"], esc, ...cam];
			if (s.shape === "draw") return [["Click", "add a point"], [`${k("tool.finish")} or double-click`, "end the shape"], [k("tool.backPoint"), "remove the last point"], ...cam];
			return [["Click", "select"], ["Drag a point", "move it"], ["Ctrl+click", "add a point"], ["Shift+click, drag a box", "select more"], ["Ctrl+drag a box", "select points"], [k("tool.delete"), "delete the points or the shape"], [k("view.focus"), "go to it"], ...go, ...cam];
		case "objects":
			if (s.tool === "place") return [["Click", "place"], ["Shift+click", "place more"], [`${k("tool.turn")} or Alt+wheel`, "turn"], esc, ...go, ...cam];
			if (s.tool === "scatter") return [["Drag", "paint objects"], ["Shift+drag", "remove objects"], size, [k("go.objects"), "select"], ...go, ...cam];
			if (s.tool === "fence") return [["Drag", "a rectangle or a line"], [k("tool.turn"), "turn"], [k("tool.cancel"), "cancel"], [k("go.objects"), "select"], ...cam];
			if (s.tool === "polygon") return [...area, ...cam];
			if (s.tool === "lasso") return [["Drag", "around the area"], [k("tool.cancel"), "cancel"], ...cam];
			if (s.tool === "measure") return [["Click", "2 points"], esc, ...cam];
			if (s.tool) return [["Click", s.tool === "road decals" ? "near a road" : "the place on the terrain"], ["Property panel", "settings, then Commit"], [k("go.objects"), "select"], ...cam];
			return [["Click", "select"], ["Drag", "box, or move the selection"], [ks("obj.move", "obj.rotate", "obj.scale"), "move, rotate, scale"], [k("tool.pick"), "place the model under the mouse"], [k("obj.again"), "place the last model"], [k("obj.duplicate"), "duplicate"], [k("tool.delete"), "delete"], [k("view.focus"), "go to it"], ...go, ...cam];
		case "config":
			if (s.config === "ground") return [["Click", "select the mask layer there"], ...cam, ...go];
			if (s.config === "runway") return [["Click", "the touchdown point, then a point down the runway"], esc];
			if (s.config === "taxi") return [["Click", "add a point at the end of the path"], ["Shift+drag", "move a point"], [k("tool.delete"), "remove the point"], esc];
			if (s.config === "name") return [["Click", "add a name"], ["Shift+drag", "move a name"], esc];
			return [["Click", "select a point"], ["Drag", "move it"], [k("tool.delete"), "remove the name or the taxi point"], [k("view.focus"), "go to it"], ...cam, ...go];
		case "export":
			return [...cam, ...go];
	}
}

export function Hints({ list }: { list: Hint[] }) {
	return (
		<span className="help" title={list.map(([a, b]) => `${a}: ${b}`).join("\n")}>
			{list.filter(([a]) => a).map(([a, b], i) => (
				<span key={i} className="hint"><kbd>{a}</kbd>{b}</span>
			))}
		</span>
	);
}
