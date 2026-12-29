// Prop scenes of the settlement generator: small groups of props that belong together, and the places where they can stand (see plot.ts).
// The places and the directions come from the official maps: for example, 96 % of the firewood piles are parallel to a wall or a fence,
// and half of them are less than 0.3 m from it.
import type { Part } from "./settlestyles";

// What a plot is used for.
export type Use = "home" | "block" | "shop" | "civic" | "farm" | "hall" | "orchard";
// The work of a household: it selects the sheds and the scenes of its yard.
export type Job = "family" | "garden" | "animals" | "wood" | "repair" | "build" | "trade";

// house: a wall of the main building. shed: a wall of an outbuilding. fence: the inner side of the fence. street: the outer side of the
// front fence. yard: a free place in the yard.
export type Anchor = "house" | "shed" | "fence" | "street" | "yard";

export interface Scene {
	at: Anchor[];
	main: Part;
	// The props next to the main prop: `count` (smallest, largest) picks of `more`, along the wall. `around`: they stand around the main
	// prop and look at it.
	more?: Part[];
	count?: [number, number];
	around?: boolean;
	weight: number;
	uses?: Use[];
	jobs?: Job[];
	// The wealth and the condition (0 to 1) of the households that have the scene.
	wealth?: [number, number];
	condition?: [number, number];
	// The largest number in one plot (default 1).
	max?: number;
}

const HOMES: Use[] = ["home", "farm"];

export const SCENES: Scene[] = [
	{ at: ["house", "shed", "fence"], main: "firewood", more: ["firewood"], count: [0, 2], weight: 10, uses: HOMES, max: 2 },
	{ at: ["shed", "fence"], main: "logs", more: ["logs", "firewood"], count: [0, 2], weight: 5, uses: HOMES, jobs: ["wood"], max: 2 },
	{ at: ["street", "house", "fence"], main: "bin", more: ["bin"], count: [0, 1], weight: 10, uses: ["home", "farm", "shop", "block"] },
	{ at: ["street"], main: "meter", weight: 6, uses: ["home", "block", "shop"], wealth: [0.3, 1] },
	{ at: ["street"], main: "mail", weight: 9, uses: ["home"] },
	{ at: ["yard"], main: "well", weight: 6, uses: HOMES, jobs: ["garden", "animals"], wealth: [0, 0.75] },
	{ at: ["fence", "shed"], main: "coop", weight: 5, uses: HOMES, jobs: ["animals"], wealth: [0, 0.8], max: 2 },
	{ at: ["fence", "shed"], main: "hutch", weight: 5, uses: HOMES, jobs: ["animals"], wealth: [0, 0.8] },
	{ at: ["fence", "yard"], main: "glass", weight: 2, uses: HOMES, jobs: ["garden"], max: 2 },
	{ at: ["fence"], main: "toilet", weight: 3, uses: HOMES, wealth: [0, 0.45] },
	{ at: ["fence"], main: "toilet", weight: 2, uses: ["hall"], condition: [0, 0.8] },
	{ at: ["house"], main: "bench", weight: 9, uses: ["home", "farm", "shop", "block", "civic"], max: 2 },
	{ at: ["house", "yard"], main: "table", more: ["chair"], count: [1, 4], around: true, weight: 4, uses: ["home", "farm", "block"], jobs: ["family"] },
	{ at: ["yard"], main: "picnic", weight: 4, uses: ["home"], jobs: ["family"], wealth: [0.35, 1] },
	{ at: ["yard"], main: "fire", more: ["seat"], count: [1, 3], around: true, weight: 1.5, uses: ["home", "farm"], jobs: ["family"] },
	{ at: ["yard"], main: "line", weight: 3, uses: ["home"], jobs: ["family"] },
	{ at: ["house", "shed"], main: "dog", weight: 4, uses: HOMES },
	{ at: ["shed", "fence"], main: "cart", more: ["sacks", "crate"], count: [0, 1], weight: 3, uses: HOMES, jobs: ["garden", "trade"] },
	{ at: ["shed", "fence"], main: "tyre", more: ["tyre", "barrel"], count: [1, 3], weight: 2, uses: ["home", "hall"], jobs: ["repair"], condition: [0, 0.8] },
	{ at: ["fence", "shed"], main: "tyres", more: ["tyre"], count: [0, 2], weight: 1.5, uses: ["home", "hall"], jobs: ["repair"], condition: [0, 0.6] },
	{ at: ["shed", "house", "fence"], main: "barrel", more: ["barrel", "crate"], count: [0, 2], weight: 4, uses: ["home", "farm", "hall", "shop"], jobs: ["repair", "trade"], max: 2 },
	{ at: ["shed", "house"], main: "crate", more: ["crate", "sacks"], count: [1, 2], weight: 3, uses: ["home", "shop", "hall", "block"], jobs: ["trade"], max: 3 },
	{ at: ["shed", "house"], main: "sacks", more: ["sacks", "crate"], count: [0, 2], weight: 3, uses: ["home", "farm", "shop"], jobs: ["garden", "trade"], max: 2 },
	{ at: ["shed", "fence", "house"], main: "pallet", more: ["pallet", "crate"], count: [0, 2], weight: 2, uses: ["home", "hall", "shop"], jobs: ["build", "trade"], max: 3 },
	{ at: ["fence", "shed"], main: "bricks", more: ["bricks", "bricks", "pallet"], count: [1, 3], weight: 2, uses: ["home", "hall"], jobs: ["build"], max: 2 },
	{ at: ["fence", "shed"], main: "planks", weight: 1.5, uses: ["home", "hall"], jobs: ["build", "wood"] },
	{ at: ["fence"], main: "timber", more: ["timber"], count: [0, 1], weight: 1, uses: ["home", "hall"], jobs: ["wood"], max: 2 },
	{ at: ["fence", "shed"], main: "pipes", more: ["pipes"], count: [0, 1], weight: 1, uses: ["home", "hall"], jobs: ["build"], max: 2 },
	{ at: ["fence", "shed"], main: "tank", more: ["barrel"], count: [0, 1], weight: 2, uses: ["home", "farm", "hall"], max: 1 },
	{ at: ["house", "yard"], main: "shade", more: ["sacks", "crate"], count: [0, 2], weight: 4, uses: ["home", "shop", "block"], jobs: ["trade"] },
	{ at: ["house", "street"], main: "stall", more: ["crate", "sacks"], count: [0, 2], weight: 8, uses: ["shop"], max: 3 },
	{ at: ["fence", "shed"], main: "scrap", more: ["tyre", "scrap"], count: [0, 2], weight: 4, uses: ["home", "farm", "hall", "block"], condition: [0, 0.45], max: 2 },
	{ at: ["fence", "yard"], main: "wreck", weight: 1.2, uses: ["home", "farm", "hall"], jobs: ["repair"], condition: [0, 0.35] },
	{ at: ["shed", "fence", "house"], main: "container", more: ["container", "scrap"], count: [0, 1], weight: 7, uses: ["shop", "block", "hall"], max: 2 },
	{ at: ["fence"], main: "cargo", more: ["cargo"], count: [0, 1], weight: 4, uses: ["hall"], max: 2 },
	{ at: ["shed", "fence"], main: "hay", more: ["hay"], count: [1, 4], weight: 8, uses: ["farm"], max: 3 },
	{ at: ["shed", "fence"], main: "hay", more: ["hay"], count: [0, 2], weight: 1, uses: ["home"], jobs: ["animals"] },
	{ at: ["fence", "yard"], main: "haystack", weight: 4, uses: ["farm"], max: 2 },
	{ at: ["fence"], main: "manure", weight: 4, uses: ["farm"] },
	{ at: ["shed", "fence"], main: "trough", weight: 5, uses: ["farm"], max: 2 },
];

export const JOBS: [Job, number][] = [["family", 24], ["garden", 22], ["animals", 18], ["wood", 14], ["repair", 9], ["build", 7], ["trade", 6]];

// The side of a prop (degrees clockwise from its +z) that looks away from the wall behind it, or to the road for a street lamp. Measured
// on the official maps. A prop that is not here: 180, or 90 when its long side is along z.
export const FACE: Record<string, number> = {
	chickencoop_01_f: 0, hutch_01_f: 0, gasmetercabinet_01_f: 0, garbagecontainer_closed_f: 0, garbagecontainer_open_f: 0, lampshabby_f: 0, lamp_small_ep1: 0, lavicka_1: 0, lavicka_2: 0, lavicka_4: 0, pumpa: 0,
	covering_hut_big_ep1: 0, kontejner: 90, psi_bouda: 90, fuel_tank_small: 90, misc_postbox: 270, lampstreet_02_f: 270, lampstreet_02_off_f: 270, lampa_sidl: 270, busstop_02_shelter_f: 180, busstop_village: 180,
	misc_chickencoop: 180, misc_hutch: 180, toiletbox_f: 180, kbud: 180, drytoilet_01_f: 180, shed_04_f: 180,
};
