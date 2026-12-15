// Composition files (.ttcomp): JSON with the objects relative to their center. See Editor.composition and Editor.startComposition.
import type { CompItem } from "./editor";

// A composition file (see Editor.composition). Throws a message when the file is not a composition.
export function readComposition(text: string): CompItem[] {
	const j = JSON.parse(text);
	if (j?.format !== "terrain-tool-composition" || !Array.isArray(j.objects)) throw "not a Terrain Tool composition";
	const keys = ["x", "y", "z", "yaw", "pitch", "roll", "scale"] as const;
	return j.objects.map((o: CompItem) => {
		if (typeof o?.model !== "string" || !keys.every((k) => Number.isFinite(o[k]))) throw "an object of the composition is not complete";
		return { model: o.model, ...Object.fromEntries(keys.map((k) => [k, o[k]])) } as CompItem;
	});
}
