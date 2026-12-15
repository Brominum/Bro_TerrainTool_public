// Ridge tool in the 3D view (Populate tab): the cliff tool (clifftool.ts) with a ridge zone (ridge.ts). A click near a steep ridge
// makes a plan for the ridge: rocks along the crest line, and scree on the two sides. The outlines show the crest line in cyan.
// "Commit" puts the rocks into a new layer "Ridges <n>" (one undo step).
import type { CliffKind, CliffPlan, RockModel } from "./cliff";
import { CliffTool } from "./clifftool";
import type { Terrain } from "./data";
import { DEFAULT_RIDGE, ridgePlan, type RidgeSettings } from "./ridge";

export class RidgeTool extends CliffTool {
	protected override label = "Ridges";
	override settings: RidgeSettings = { ...DEFAULT_RIDGE, weights: { ...DEFAULT_RIDGE.weights }, seed: (Math.random() * 2 ** 31) >>> 0 };

	protected override makePlan(t: Terrain, p: number[] | null, rocks: (RockModel & { kind: CliffKind })[], stones: RockModel[], limit: number): CliffPlan {
		return ridgePlan(t, p, this.settings, rocks, stones, limit);
	}

	protected override noZone(): string {
		const s = this.settings;
		const what = `No ridge of ${s.minLength} m or more with flanks of ${s.minSlope}° or more (at ${s.reach} m from the crest)`;
		return s.whole ? `${what} on the map.` : `${what} within ${s.radius} m of the point. Click nearer to the crest, or use a smaller min flank slope.`;
	}
}
