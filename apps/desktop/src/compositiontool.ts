// Composition placement (Objects tab, Compositions > Place): place a composition file (.ttcomp), or one compound of it. A file with
// many compounds (see compound.ts) lists each compound with a plan from above. Options: a random compound after each Shift+click, a
// mirror, walls and ground decals that follow the terrain, and the deletion of the objects in the outline of the new composition.
// The object editor places the ghost (R or Alt+wheel turns it, and the turn stays for the next one; Shift+click places more). The
// placement and the deleted objects are one undo step.
import { readComposition } from "./composition";
import { kindOf, mirrored, splitCompounds, worldRing, type Compound } from "./compound";
import { readText } from "./data";
import type { CompItem, Editor } from "./editor";
import { hull } from "./footprints";

export interface CompositionSettings {
	// A random compound of the file after each Shift+click, else the same one again.
	random: boolean;
	mirror: "off" | "on" | "random";
	// Walls and ground decals turn to the slope of the terrain (else they stay upright).
	fit: boolean;
	// Delete the objects that are in the outline of the new composition (visible layers that are not locked).
	clear: boolean;
}

// The full composition as one compound: its outline is the convex hull of the object centers.
function whole(name: string, items: CompItem[]): Compound {
	const ring = hull(items.map((it) => [it.x, it.y]));
	const xs = ring.map((p) => p[0]);
	const ys = ring.map((p) => p[1]);
	const size = ring.length ? [Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)] : [0, 0];
	// Walls and ground objects without their own tilt follow the terrain, as in the compounds (see compound.ts).
	const fitted = items.map((it) => ((kindOf(it.model) === "wall" || kindOf(it.model) === "ground") && !it.pitch && !it.roll ? { ...it, fit: true } : it));
	return { name, items: fitted, ring, size, houses: items.filter((it) => kindOf(it.model) === "house").length, fenced: false };
}

export class CompositionTool {
	settings: CompositionSettings = { random: false, mirror: "off", fit: true, clear: false };
	// The full composition of the file, and its compounds (empty when the file has fewer than 2).
	full: Compound | null = null;
	list: Compound[] = [];
	file = "";
	// The part that follows the mouse: -1 for the full composition, else the index in the list.
	pick = -1;
	// The outline of the part that follows the mouse (mirrored when the part is), and the name of the placement in the editor.
	private ring?: number[][];
	private placing = "";
	onChange?: () => void;

	constructor(readonly ed: Editor) {}

	// True while a part of the file follows the mouse.
	placingNow(): boolean {
		return !!this.placing && this.ed.placing === this.placing;
	}

	// Read a composition file and start the placement of the full composition.
	async load(path: string) {
		const items = readComposition(await readText(path));
		const name = path.split(/[\\/]/).pop()!.replace(/\.ttcomp$/i, "");
		this.full = whole(name, items);
		const parts = splitCompounds(items);
		this.list = parts.length > 1 ? parts : [];
		this.file = path;
		this.start(-1);
	}

	// Start the placement of part k (-1: the full composition): its ghost follows the mouse.
	start(k: number) {
		const c0 = k < 0 ? this.full : this.list[k];
		if (!c0) return;
		const m = this.settings.mirror;
		const c = m === "on" || (m === "random" && Math.random() < 0.5) ? mirrored(c0) : c0;
		this.pick = k;
		this.ring = c.ring;
		const name = k < 0 ? c.name : `Compound ${k + 1}`;
		this.ed.startComposition(name, this.settings.fit ? c.items : c.items.map((it) => ({ ...it, fit: false })), (ids, at, more) => this.placed(ids, at, more));
		this.placing = this.ed.placing ?? "";
		this.onChange?.();
	}

	// After a click: delete the objects in the outline (the same undo step). After a Shift+click, start the next part.
	private placed(ids: number[], at: { x: number; y: number }, more: boolean) {
		if (this.settings.clear && this.ring && this.ring.length >= 3) {
			const depth = this.ed.depth - 1;
			this.ed.deleteInside(worldRing(this.ring, at, this.ed.placeYaw), new Set(ids));
			this.ed.merge(depth);
		}
		if (more) this.start(this.settings.random && this.list.length ? Math.floor(Math.random() * this.list.length) : this.pick);
		else this.onChange?.();
	}
}
