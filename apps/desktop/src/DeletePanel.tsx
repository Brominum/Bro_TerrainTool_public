// Delete page (Objects tab, property panel): all the ways to delete objects in one place: the selected objects, the objects in an area that
// you draw, the objects around the selected objects, and the objects at the selected shapes. Each one is one undo step.
import type { EraseArea } from "./area";
import type { ClearTest } from "./clearbox";
import type { Editor } from "./editor";
import { keyText } from "./keys";
import type { Say } from "./messages";
import { hasInside } from "./shapes";
import type { ShapeEditor } from "./shapeview";
import { useToolState } from "./toolstate";
import { Btn, num } from "./ui";

export function DeletePanel({ ed, se, erase, toolOn, busy, onMessage }: {
	ed: Editor;
	se: ShapeEditor | null;
	// The polygon and the lasso tools.
	erase: (EraseArea | null)[];
	toolOn: (t: EraseArea | null) => void;
	busy: string;
	onMessage: Say;
}) {
	const [clear, setClear] = useToolState<{ dist: number; test: ClearTest; other: boolean }>("objects.clear", { dist: 1, test: "under", other: true });
	const [dist, setDist] = useToolState("objects.shapeDistance", 5);
	const none = !ed.selection.size;
	const shapes = se?.selectedShapes() ?? [];
	const closed = shapes.filter(hasInside).length;
	const done = (n: number, text: string) => onMessage(`${n.toLocaleString()} object(s) ${text} deleted (${keyText("edit.undo")} gives them back).`);
	return (
		<>
			<b>Delete objects</b>
			<div className="muted">Objects in hidden or locked layers stay. Each action is one undo step.</div>
			<Btn icon="delete-bin-line" disabled={none} onClick={() => ed.deleteSelection()} title={`Delete the selected objects (${keyText("tool.delete")})`}>Selected ({ed.selection.size.toLocaleString()})</Btn>
			<b className="sub">In an area</b>
			<div className="row">
				{erase.map((x, i) => (
					<Btn key={i} icon={i === 0 ? "shape-line" : "pen-nib-line"} on={!!x?.enabled} onClick={() => toolOn(x)} title={i === 0 ? `Click the points of the area. ${keyText("tool.finish")} or a double-click ends it, ${keyText("tool.backPoint")} removes the last point, ${keyText("tool.cancel")} cancels it. Click here again to stop.` : `Drag around the area. ${keyText("tool.cancel")} cancels it. Click here again to stop.`}>{i === 0 ? "Polygon" : "Lasso"}</Btn>
				))}
			</div>
			<b className="sub">Around the selected objects</b>
			<label className="field-row" title="The distance from each selected object: from its faces (Under the model) or from its bounding box (0: in the model or the box only)">Within m {num(clear.dist, (v) => setClear({ ...clear, dist: Math.max(0, v) }), 0.5, 0)}</label>
			<label className="field-row" title="Under the model: the bottom center of an object (the foot of a tree trunk) must be in or under the faces of a selected model, not only in its box. Use it for large rocks: their boxes are much larger than the rocks. Base point: the bottom center must be near the box. Some trees can stay with their crowns over the box. Any part: a part of the object box must be near the box (more objects).">Test <select value={clear.test} onChange={(e) => setClear({ ...clear, test: e.target.value as ClearTest })}>
				<option value="under">Under the model</option>
				<option value="base">Base point</option>
				<option value="box">Any part</option>
			</select></label>
			<label title="On: the objects in the layers of the selected objects stay (for example the scree stones of the cliff layer)"><input type="checkbox" checked={clear.other} onChange={(e) => setClear({ ...clear, other: e.target.checked })} />Other layers only</label>
			<Btn icon="eraser-line" disabled={none || !!busy} onClick={async () => done(await ed.clearAround(clear.dist, clear.test, clear.other), "near the selected objects")} title="Delete the objects near the selected objects (for example trees that clip into cliff rocks). The selected objects stay.">Clear around</Btn>
			<b className="sub">At the selected shapes</b>
			<div className="muted">{shapes.length ? `${shapes.length} selected: ${shapes.slice(0, 3).map((s) => s.name).join(", ")}${shapes.length > 3 ? ", ..." : ""}` : "Select shapes in the Shapes tab first. They stay selected here."}</div>
			<label className="field-row" title="Distance in meters from the line, the road edge, the point, or the polygon edge (for Near)">Distance m {num(dist, (v) => setDist(Math.max(0, v)), 1, 0)}</label>
			<div className="row">
				<Btn icon="route-line" disabled={!shapes.length} onClick={() => done(se!.clearNear(dist), `near ${shapes.length} shape(s)`)} title="Delete the objects within the distance of a line, of a road edge (half the road width is added), of a point, or of a polygon edge, and inside polygons">Near</Btn>
				<Btn icon="shape-fill" disabled={!closed} onClick={() => done(se!.clearInside(), `inside ${closed} shape(s)`)} title="Delete the objects inside the selected polygons and closed lines. The distance does not apply.">Inside</Btn>
			</div>
		</>
	);
}
