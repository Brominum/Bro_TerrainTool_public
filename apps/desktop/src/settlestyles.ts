// Styles of the settlement generator: the buildings, walls, props, and plants of a region. Each entry is a model file name without .p3d
// and a weight. The weights of the buildings and the walls are about their counts on the official map of the region (measured near the
// houses of the map). The names are the only link to a game folder: a model that is not in the model folders is left out.
import type { BuildingInfo } from "./data";

// The buildings of a style. house: one family. block: a town house at the street. shed, garage: outbuildings of a yard. barn: a farm
// building. shop, civic (church, police, clinic): at most some in a settlement. hall: a building of an industrial plot.
export type Role = "house" | "block" | "shed" | "garage" | "barn" | "shop" | "civic" | "hall";

// The props of a style, by their function (see SCENES in settlescenes.ts).
export type Part = "bench" | "table" | "picnic" | "chair" | "firewood" | "logs" | "bin" | "container" | "well" | "coop" | "hutch" | "glass" | "toilet" | "tyre" | "tyres" | "barrel" | "crate" | "pallet"
	| "bricks" | "planks" | "timber" | "hay" | "haystack" | "manure" | "trough" | "cart" | "tank" | "line" | "scrap" | "sacks" | "wreck" | "meter" | "dog" | "mail" | "pipes" | "shade" | "fire" | "seat" | "stall" | "cargo" | "lamp" | "busstop";

export type Weights = [string, number][];

// A wall family. `pitch` is the distance between two panels on the official map (a pole closes the gap of a wooden fence). `gate` is one
// model, or the left and the right leaf. Without a gate model, the gate is a gap. `wealth`: the households that use it (0 to 1).
// `short`: a shorter panel and its length (a whole part of the pitch), for the rest of a side. `opening`: the place of the gate, when it is
// not the width of the gate model (the foot of a mud wall is longer than its place). `out`: the +z side of the panels looks outside (the
// arm with the barbed wire), else into the yard.
export interface Wall {
	weight: number;
	pitch: number;
	panels: string[];
	bad?: string[];
	pole?: string;
	gate?: string[];
	opening?: number;
	short?: [string, number];
	corner?: Corner;
	out?: boolean;
	// A set of pieces that fit only on a grid: the pieces have no overlap and no gap, and all corners are 90 degrees. The ends of the mud
	// wall are wider at the ground (0.68 m past the joint) than at the top (0.07 m), so each other distance or angle shows. On Takistan and
	// Zargabad, 8500 joints have 0.00 m between the pieces.
	grid?: boolean;
	door?: string;
	wealth?: [number, number];
}

// A piece for a corner of 90 degrees. `at`: its corner point (x, z). `arms`: the distance from there to the first panel, for the arm to the
// corner before it and for the arm to the next one (counterclockwise around the yard, seen from above). `first`: the direction of the
// first arm in the model (degrees clockwise from +z). The second arm is 90 degrees clockwise from it. The numbers are measured at the
// corners of the official maps.
export interface Corner {
	name: string;
	at: [number, number];
	arms: [number, number];
	first: number;
}

// A flat decal with its size (width along x, length along z): the geometry of a decal gives no size.
export interface Flat {
	name: string;
	width: number;
	length: number;
}

export interface Style {
	id: string;
	label: string;
	// The mod that the models come from ("" for the vanilla game), for the text of a style without models.
	needs: string;
	roles: Partial<Record<Role, Weights>>;
	parts: Partial<Record<Part, Weights>>;
	// The walls of the homes, and of the farms and the industrial plots.
	walls: Wall[];
	site: Wall[];
	// The low walls in the yards of the compounds and around the fields, and the plants of the fields.
	inner?: Wall[];
	field?: Wall[];
	crops?: Weights;
	// The entrance side (degrees clockwise from +z) of models without door data.
	front?: Record<string, number>;
	fruit: Weights;
	trees: Weights;
	bushes: Weights;
	// The usual number of bushes in a yard.
	green: number;
	drive: Flat[];
	path: Flat[];
	// Walled compounds: the buildings stand in the wall line with the entrance to the yard, and more than one family can have the same yard
	// (Takistan, see walled.ts). Else the houses stand free.
	walled?: boolean;
	// The distance from the road edge to the front fence, and from the front fence to a house (meters: smallest, largest).
	verge: [number, number];
	setback: [number, number];
}

// "name weight, name weight" (weight 1 when it is left out).
const w = (text: string): Weights =>
	text.split(",").map((e) => {
		const [n, k] = e.trim().split(/\s+/);
		return [n, Number(k ?? 1)];
	});

const DIRT: Flat[] = [1, 2, 3, 4, 5].map((n) => ({ name: `dirt_road_damage_long_0${n}_f`, width: 4.6, length: 9.7 }));
const PANELS: Flat[] = ["v1", "v2", "dmg"].map((n) => ({ name: `concretepanels_02_single_${n}_f`, width: 1.95, length: 3.95 }));
const PAVING: Flat[] = [{ name: "gardenpavement_02_f", width: 1.5, length: 3.7 }];

// Props of the vanilla game that more than one style uses.
const COMMON: Style["parts"] = {
	bench: w("bench_01_f 3, bench_02_f 2"),
	table: w("woodentable_large_f 2, tableplastic_01_f"),
	chair: w("chairplastic_f 3, chairwood_f"),
	container: w("garbagecontainer_closed_f 2, garbagecontainer_open_f"),
	tyre: w("tyre_f"),
	tyres: w("tyres_f"),
	barrel: w("metalbarrel_f, metalbarrel_empty_f, barrelempty_f, waterbarrel_f"),
	pallet: w("pallets_stack_f 2, pallets_f, pallet_f"),
	bricks: w("bricks_v1_f, bricks_v2_f, bricks_v3_f, bricks_v4_f, cinderblocks_f"),
	pipes: w("pipes_large_f 2, pipes_small_f, ironpipes_f"),
	cart: w("wheelcart_f"),
	fire: w("campfire_f"),
	scrap: w("garbagebags_f 2, garbagewashingmachine_f"),
	lamp: w("lampshabby_f"),
};

const MED: Style["parts"] = {
	...COMMON,
	seat: w("bench_f"),
	chair: w("chairplastic_f 3, campingchair_v2_f 2"),
	bin: w("garbagebin_01_f"),
	crate: w("cratesshabby_f 2, crateswooden_f 2, cratesplastic_f, cages_f, woodenbox_f"),
	sacks: w("sacks_heap_f, sacks_goods_f, sack_f"),
	cart: w("wheelcart_f 2, woodencart_f"),
	tank: w("watertank_f, waterbarrel_f"),
	toilet: w("toiletbox_f, fieldtoilet_f"),
	shade: w("sunshade_04_f"),
	well: w("stonewell_01_f, stallwater_f"),
	firewood: w("woodpile_f"),
	planks: w("workstand_f, pallet_vertical_f"),
	cargo: w("cargo20_blue_f, cargo20_grey_f, cargo20_brick_red_f"),
	lamp: w("lampshabby_f 2, lampstreet_small_f"),
	wreck: w("wreck_car3_f, wreck_car_f, wreck_car2_f"),
};

const stoneWalls: Wall[] = [
	{ weight: 90, pitch: 4, panels: ["stone_4m_f"], pole: "stone_pillar_f", gate: ["stone_gate_f"], wealth: [0, 0.8] },
	{ weight: 50, pitch: 7, panels: ["city_8m_f"], bad: ["city_8md_f"], pole: "city_pillar_f", gate: ["city_gate_f"], wealth: [0.35, 1] },
	{ weight: 35, pitch: 7, panels: ["city2_8m_f"], bad: ["city2_8md_f"], pole: "city2_pillard_f", gate: ["city_gate_f"], wealth: [0.4, 1] },
	{ weight: 35, pitch: 4, panels: ["wall_tin_4_2"], pole: "wall_tin_pole", wealth: [0, 0.4] },
];
const greekSite: Wall[] = [
	{ weight: 55, pitch: 6, panels: ["wall_indcnc_4_f"], bad: ["wall_indcnc_4_d_f"], pole: "wall_indcnc_pole_f", gate: ["pipefence_04_m_gate_l_f", "pipefence_04_m_gate_r_f"] },
	{ weight: 30, pitch: 8, panels: ["net_fence_8m_f"], bad: ["net_fenced_8m_f"], pole: "net_fence_pole_f", gate: ["net_fence_gate_f"] },
];

// The mud wall of Takistan.
const MUD: Partial<Wall> = { grid: true, short: ["wall_l_2m5_ep1", 2.5], corner: { name: "wall_l_2m5_corner_ep1", at: [-0.975, 0.975], arms: [1.53, 1.53], first: 90 } };

export const STYLES: Style[] = [
	{
		id: "livonia",
		label: "Livonia",
		needs: "",
		roles: {
			house: w("house_1w03_f 83, house_1w04_f 77, house_1w09_f 75, house_1w11_f 74, house_1w10_f 72, house_1w08_f 59, house_1w05_f 57, house_1w13_f 50, house_1w01_f 46, house_1w06_f 42, house_1w02_f 41, house_1w07_f 33, house_1w12_f 29, house_2w01_f 30, house_1b01_f 19, house_2w02_f 12"),
			block: w("house_2b04_f 36, house_2b01_f 33, house_2w02_f 24, house_2b03_f 23, house_2w04_f 23, house_2w03_f 21, house_2w01_f 20, house_2b02_f 20"),
			shed: w("shed_09_f 156, shed_11_f 140, shed_10_f 133, shed_14_f 60, shed_12_f 53, shed_13_f 20"),
			garage: w("workshop_01_f 60, workshop_02_f 40, metal_shed_f 10"),
			barn: w("barn_02_f 48, barn_03_small_f 46, barn_03_large_f 20, shed_14_f 30, cowshed_01_a_f 8"),
			shop: w("villagestore_01_f"),
			civic: w("church_04_yellow_f, church_04_white_f, church_05_f, policestation_01_f, healthcenter_01_f"),
			hall: w("garagerow_01_small_f 68, workshop_03_f 57, workshop_04_f 53, workshop_05_f 49, i_shed_ind_old_f 35, industrialshed_01_f 21, garagerow_01_large_f 16, garageoffice_01_f 14"),
		},
		parts: {
			...COMMON,
			bench: w("bench_01_f 5, bench_02_f 3, bench_03_f 3"),
			picnic: w("woodentable_02_large_f"),
			seat: w("bench_05_f 2, woodenlog_02_f"),
			firewood: w("firewoodpile_01_f"),
			logs: w("woodpile_02_f 3, woodpile_03_f 2, woodpile_04_f"),
			bin: w("garbagebin_03_f"),
			well: w("concretewell_02_f 10, stonewell_01_f"),
			coop: w("chickencoop_01_f"),
			hutch: w("hutch_01_f"),
			glass: w("greenhouse_01_f"),
			toilet: w("drytoilet_01_f"),
			crate: w("woodenbox_02_f 2, woodencrate_01_f"),
			bricks: w("cinderblocks_01_f 3, bricks_v1_f, bricks_v2_f, bricks_v3_f, bricks_v4_f"),
			planks: w("woodenplanks_01_messy_pine_f, woodenplanks_01_pine_f, workstand_f"),
			timber: w("timberpile_05_f 3, timberpile_04_f 2, timberpile_02_f"),
			hay: w("haybale_01_f 3, haybale_01_packed_f 4, haybale_01_decayed_f"),
			haystack: w("haybale_01_stack_f 2, strawstack_01_f"),
			manure: w("manurepile_01_f"),
			trough: w("trough_01_f"),
			line: w("clothesline_01_short_f, clothesline_01_full_f"),
			tank: w("tank_rust_f"),
			wreck: w("wreck_skodovka_f, wreck_uaz_f"),
			meter: w("gasmetercabinet_01_f"),
			cargo: w("cargo20_blue_f, cargo20_grey_f, cargo20_brick_red_f"),
			lamp: w("lampstreet_02_f 2, lampstreet_02_off_f 2, lampshabby_f"),
			busstop: w("busstop_02_shelter_f"),
		},
		walls: [
			{ weight: 28, pitch: 5, panels: ["woodenwall_04_s_5m_f"], bad: ["woodenwall_04_s_d_5m_f"], pole: "woodenwall_04_s_pole_f", gate: ["pipefence_03_m_gate_l_f", "pipefence_03_m_gate_r_f"], wealth: [0, 0.8] },
			{ weight: 25, pitch: 5, panels: ["woodenwall_03_s_5m_v1_f", "woodenwall_03_s_5m_v2_f"], bad: ["woodenwall_03_s_d_5m_v1_f", "woodenwall_03_s_d_5m_v2_f"], pole: "woodenwall_03_s_pole_f", gate: ["pipefence_03_m_gate_l_f", "pipefence_03_m_gate_r_f"], wealth: [0.1, 0.9] },
			{ weight: 24, pitch: 4, panels: ["woodenwall_05_m_4m_v1_f", "woodenwall_05_m_4m_v2_f"], bad: ["woodenwall_05_m_d_4m_f"], pole: "woodenwall_05_m_pole_f", gate: ["pipefence_04_m_gate_l_f", "pipefence_04_m_gate_r_f"], wealth: [0.2, 1] },
			{ weight: 12, pitch: 3.1, panels: ["polewall_02_3m_v1_f", "polewall_02_3m_v2_f"], wealth: [0, 0.45] },
			{ weight: 9, pitch: 5, panels: ["brickwall_01_l_5m_f"], bad: ["brickwall_01_l_5m_d_f"], pole: "brickwall_01_l_pole_f", corner: { name: "brickwall_01_l_corner_f", at: [-0.17, -0.165], arms: [0.59, 0.57], first: 0 }, gate: ["pipefence_04_m_gate_l_f", "pipefence_04_m_gate_r_f"], wealth: [0.6, 1] },
			{ weight: 8, pitch: 5, panels: ["brickwall_04_l_5m_f"], bad: ["brickwall_04_l_5m_old_f"], pole: "brickwall_04_l_pole_f", gate: ["pipefence_04_m_gate_l_f", "pipefence_04_m_gate_r_f"], wealth: [0.55, 1] },
			{ weight: 9, pitch: 4, panels: ["netfence_01_m_4m_f"], bad: ["netfence_01_m_d_f"], pole: "netfence_01_m_pole_f", gate: ["netfence_01_m_gate_f"], wealth: [0.2, 0.9] },
			{ weight: 6, pitch: 4.05, panels: ["tinwall_01_m_4m_v2_f", "tinwall_01_m_4m_v1_f"], pole: "tinwall_01_m_pole_f", gate: ["tinwall_01_m_gate_v2_f"], wealth: [0, 0.4] },
		],
		site: [
			{ weight: 8, pitch: 6, panels: ["wall_indcnc_4_f"], bad: ["wall_indcnc_4_d_f"], pole: "wall_indcnc_pole_f", gate: ["pipefence_04_m_gate_l_f", "pipefence_04_m_gate_r_f"] },
			{ weight: 6, pitch: 9, panels: ["netfence_03_m_9m_f"], pole: "netfence_03_m_pole_f", short: ["netfence_03_m_3m_f", 3], out: true, corner: { name: "netfence_03_m_3m_corner_f", at: [-1.41, 0], arms: [2.96, 0], first: 90 }, gate: ["pipefence_05_m_gate_l_f", "pipefence_05_m_gate_r_f"] },
			{ weight: 4, pitch: 6.3, panels: ["brickwall_03_l_5m_v1_f", "brickwall_03_l_5m_v2_f"], bad: ["brickwall_03_l_5m_v1_d_f"], pole: "brickwall_03_l_pole_f", gate: ["pipefence_04_m_gate_l_f", "pipefence_04_m_gate_r_f"] },
		],
		fruit: w("t_pyruscommunis_2s 65, t_malusdomestica_2s 40, t_malusdomestica_3s 21, t_pyruscommunis_3s 11"),
		trees: w("t_betula_pendula_2w 30, t_betula_pendula_1s 28, t_betula_pendula_2s 11, t_piceaabies_2s 11, t_fagussylvatica_2s 9, t_juglansregia_2s 8, t_sorbus2s 6"),
		bushes: w("b_betula_nana 50, b_corylus_heterophylla_1 20, b_caragana_arborescens 9, b_corylus_heterophylla_2 8, b_rosacanina_1s 5, b_rosacanina_2s 3, b_sambucusnigra_1s 2"),
		green: 9,
		drive: DIRT,
		path: PANELS,
		verge: [1.2, 2.6],
		setback: [0.6, 9],
	},
	{
		id: "chernarus",
		label: "Chernarus",
		needs: "CUP",
		roles: {
			house: w("housev_1i3 117, housev_3i3 116, housev_1i4 115, housev_1i2 104, housev_1i1 103, housev_3i1 103, housev_3i4 103, housev_1l2 101, housev_3i2 101, housev_1l1 97, housev_2t1 70, housev_1t 90, housev_2i 60, housev_2l 40, housev2_05 19"),
			block: w("housev_2t1 40, housev_2t2 61, housev_2l 40, housev2_01a 26, housev2_01b 20, housev2_04_interier 19, housev2_02_interier 18, housev2_03b 11, houseblock_a3 11, houseblock_c5 7"),
			shed: w("shed_m01 184, shed_w01 178, shed_w02 173, shed_w03 159, shed_m03 145, shed_w4 80, shed_m02 40"),
			garage: w("ind_workshop01_01 62, ind_garage01 28, ind_workshop01_02 42"),
			barn: w("barn_w_02 20, barn_w_01 15, shed_w4 40, farm_cowshed_a 10, stodola_open 20"),
			shop: w("a_generalstore_01a 3, a_generalstore_01, a_pub_01 2"),
			civic: w("church_01 3, church_03, church_02"),
			hall: w("ind_workshop01_04 37, ind_workshop01_l 33, ind_workshop01_03 31, ind_workshop01_02 42, shed_ind02 13"),
		},
		parts: {
			...COMMON,
			bench: w("lavicka_1, lavicka_2, lavicka_3 2, lavicka_4"),
			firewood: w("drevo_hromada"),
			logs: w("misc_woodpile"),
			bin: w("popelnice"),
			container: w("kontejner"),
			well: w("misc_well, misc_wellpump, pumpa"),
			coop: w("misc_chickencoop"),
			hutch: w("misc_hutch"),
			glass: w("misc_greenhouse"),
			toilet: w("kbud"),
			dog: w("psi_bouda"),
			mail: w("misc_postbox"),
			tank: w("fuel_tank_small"),
			pallet: w("paletaa, paletyc"),
			timber: w("ind_timbers"),
			planks: w("ind_boardspack1, ind_boardspack2"),
			hay: w("seno_balik"),
			scrap: w("garbage_misc, garbage_paleta"),
			lamp: w("lampa_sidl"),
			busstop: w("busstop_village 3, busstop"),
		},
		walls: [
			{ weight: 26, pitch: 5, panels: ["wall_wood2_5"], bad: ["wall_wood2_5_d"], pole: "wall_wood2_5_pole", wealth: [0, 0.8] },
			{ weight: 26, pitch: 5, panels: ["wall_wood1_5", "wall_wood1_5_2"], pole: "wall_wood1_5_pole", wealth: [0.1, 0.9] },
			{ weight: 24, pitch: 4, panels: ["wall_vilvar2_4", "wall_vilvar2_4_2"], bad: ["wall_vilvar2_4_d"], pole: "wall_vilvar2_pole", gate: ["wall_gate_village"], wealth: [0.2, 1] },
			{ weight: 24, pitch: 4, panels: ["wall_woodvil_4", "wall_woodvil_4_2"], pole: "wall_woodvil_4_pole", gate: ["wall_gate_village"], wealth: [0.2, 1] },
			{ weight: 11, pitch: 6, panels: ["wall_vilvar1_6"], pole: "wall_vilvar1_pole", wealth: [0, 0.6] },
			{ weight: 12, pitch: 2.55, panels: ["plot_green_draty"], pole: "plot_green_cihlsloup", gate: ["plot_green_vrata"], door: "plot_green_branka", wealth: [0.3, 1] },
			{ weight: 11, pitch: 2.55, panels: ["plot_rust_draty"], pole: "plot_rust_cihlsloup", gate: ["plot_rust_vrata"], door: "plot_rust_branka", wealth: [0, 0.6] },
			{ weight: 8, pitch: 5, panels: ["wall_cbrk_5"], bad: ["wall_cbrk_5_d"], pole: "wall_indvar1_pole", corner: { name: "wall_cbrk_corner", at: [-0.18, -0.19], arms: [0.63, 0.61], first: 0 }, gate: ["wall_gate_ind1_l", "wall_gate_ind1_r"], wealth: [0.6, 1] },
			{ weight: 5, pitch: 5, panels: ["wall_cyel_5"], corner: { name: "wall_cyel_corner", at: [-0.12, -0.11], arms: [0.47, 0.48], first: 0 }, gate: ["wall_gate_ind1_l", "wall_gate_ind1_r"], wealth: [0.6, 1] },
			{ weight: 6, pitch: 4, panels: ["wall_tin_4_2", "wall_tin_4"], pole: "wall_tin_pole", wealth: [0, 0.35] },
		],
		site: [
			{ weight: 50, pitch: 6, panels: ["wall_indcnc_4"], bad: ["wall_indcnc_4_d"], pole: "wall_indcnc_pole", gate: ["wall_gate_ind1_l", "wall_gate_ind1_r"] },
			{ weight: 30, pitch: 6.25, panels: ["wall_indvar1_5", "wall_indvar1_5_2"], bad: ["wall_indvar1_5_d"], pole: "wall_indvar1_pole", gate: ["wall_gate_ind2b_l", "wall_gate_ind2b_r"] },
			{ weight: 20, pitch: 5, panels: ["wall_fen1_5", "wall_fen1_5_2"], bad: ["wall_fen1_5_hole"], pole: "wall_fen1_5_pole", gate: ["wall_gate_ind2b_l", "wall_gate_ind2b_r"] },
		],
		// The Livonia houses are new versions of these models with the same shape, and they have door data.
		front: { housev_1i1: 180, housev_1i2: 180, housev_1i3: 90, housev_1i4: 90, housev_1l1: 0, housev_1l2: 270, housev_1t: 0, housev_2i: 270, housev_2l: 0, housev_2t1: 180, housev_2t2: 0, housev_3i1: 90, housev_3i2: 90, housev_3i3: 0, housev_3i4: 90, housev2_01a: 180, housev2_01b: 180, housev2_02_interier: 180, housev2_03b: 270, housev2_04_interier: 180, housev2_05: 270, shed_w02: 270, farm_cowshed_a: 0, barn_w_01: 180, barn_w_02: 180, ind_workshop01_02: 90, ind_workshop01_03: 90, ind_workshop01_04: 270, ind_workshop01_l: 90 },
		fruit: w("t_malus1s 27, t_pyrus2s 13"),
		trees: w("t_picea1s 13, t_fagus2s 11, t_betula2s 8, t_picea2s 7, t_betula2w 5, t_salix2s 3, t_acer2s 2"),
		bushes: w("b_canina2s 48, b_sambucus 46, b_prunus 41, b_craet1 24, b_corylus2s 19, b_betulahumilis 17, b_corylus 14, b_craet2 12"),
		green: 4,
		drive: DIRT,
		path: PANELS,
		verge: [1.2, 2.6],
		setback: [0.6, 9],
	},
	{
		id: "takistan",
		label: "Takistan",
		needs: "CUP",
		roles: {
			// The Mudhouses for CUP Terrains (sem_mudhouse) join the houses of CUP when they are in the model folders.
			house: w("house_l_3_ep1 100, house_l_1_ep1 60, house_l_4_ep1 60, house_l_6_ep1 50, house_l_7_ep1 50, house_l_8_ep1 45, house_l_9_ep1 15, sem_mudhouse_01 25, sem_mudhouse_02 25, sem_mudhouse_03 20, sem_mudhouse_04 20, sem_mudhouse_05 20, sem_mudhouse_06 15, sem_mudhouse_07 20, sem_mudhouse_08 15, sem_mudhouse_09 25, sem_mudhouse_10 20, sem_mudhouse_11 20, sem_mudhouse_12 15, sem_mudhouse_16 15, sem_mudhouse_18 15, sem_mudhouse_19 15, sem_mudhouse_20 15, sem_mudhouse_21 15, sem_mudhouse4_05 12, sem_mudhouse4_09 12, sem_mudhouse4_12 12, sem_mudhouse4_18 12, sem_mudhouse5_02 12, sem_mudhouse5_04 12, sem_mudhouse5_13 15, sem_mudhouse5_16 12"),
			block: w("house_c_1_ep1 30, house_c_3_ep1 28, house_c_12_ep1 27, house_c_1_v2_ep1 27, house_c_10_ep1 24, house_c_2_ep1 21, house_c_11_ep1 20, house_c_5_ep1 13, house_c_5_v1_ep1 13, house_c_4_ep1 12, house_c_9_ep1 10, house_c_5_v3_ep1 9, house_c_5_v2_ep1 7, sem_mudhouse3_07 6, sem_mudhouse3_04 5, sem_mudhouse3_03 5"),
			shed: w("shed_w03_ep1 69, shed_m01_ep1 54, shed_w02_ep1 53"),
			garage: w("ind_garage01_ep1"),
			barn: w("sem_mudhouse2_11 10, shed_w02_ep1 5, sem_mudhouse4_16 5"),
			shop: w("market_stalls_01_ep1 11, market_stalls_02_ep1 8, market_shelter_ep1 10, sem_mudhouse2_01 6, sem_mudhouse2_12 6"),
			civic: w("a_mosque_small_2_ep1 21, a_mosque_small_1_ep1 17"),
			hall: w("ind_garage01_ep1 2, sem_mudhouse2_07 3, house_c_11_ep1"),
		},
		parts: {
			bench: w("bench_ep1"),
			table: w("table_ep1, table_small_ep1"),
			chair: w("chair_ep1"),
			container: w("misc_concbox_ep1"),
			well: w("misc_well_l_ep1 3, misc_well_c_ep1 2"),
			tyre: w("tires_ep1"),
			barrel: w("reservoir_ep1, vase_loam_ep1, vase_loam_2_ep1, vase_loam_3_ep1, urn_ep1"),
			crate: w("crates_ep1 3, crates_stack_ep1, cages_ep1"),
			sacks: w("bags_stack_ep1 2, bags_ep1 2"),
			pallet: w("paletaa, paletyc"),
			scrap: w("misc_garb_heap_ep1 2, garbage_misc"),
			cart: w("transport_cart_ep1 3, wheel_cart_ep1"),
			shade: w("covering_hut_ep1 3, covering_hut_big_ep1 2, sunshade_ep1"),
			stall: w("stand_small_ep1, stand_water_ep1, stand_meat_ep1, kiosk_ep1"),
			pipes: w("misc_ironpipes_ep1"),
			wreck: w("uaz_wrecked, datsun01t, datsun02t"),
			lamp: w("lamp_small_ep1"),
			cargo: w("misc_cargo1b_ep1, misc_cargo1d_ep1, misc_cargo1a_ep1"),
			tank: w("fuel_tank_stairs_ep1"),
		},
		walls: [
			{ weight: 60, pitch: 5, panels: ["wall_l_5m_ep1"], ...MUD, gate: ["wall_l_2m5_gate_ep1"], opening: 2.5, wealth: [0, 0.9] },
			{ weight: 15, pitch: 5, panels: ["wall_l1_5m_ep1"], pole: "wall_l1_pillar_ep1", gate: ["wall_l1_gate_ep1"], wealth: [0.4, 1] },
			{ weight: 5, pitch: 5, panels: ["wall_l2_5m_ep1"], pole: "wall_l1_pillar_ep1", gate: ["wall_l1_gate_ep1"], wealth: [0.4, 1] },
			{ weight: 5, pitch: 5.25, panels: ["wall_l3_5m_ep1"], pole: "wall_l3_pillar_ep1", gate: ["wall_l3_gate_ep1"], wealth: [0.6, 1] },
			{ weight: 10, pitch: 6, panels: ["wall_fenw2_6_ep1"], wealth: [0, 0.35] },
		],
		site: [
			{ weight: 60, pitch: 6, panels: ["wall_indcnc_4"], bad: ["wall_indcnc_4_d"], pole: "wall_indcnc_pole", gate: ["wall_gate_ind1_l", "wall_gate_ind1_r"] },
			{ weight: 20, pitch: 5, panels: ["wall_l_5m_ep1"], ...MUD },
		],
		fruit: w("t_pistacial2s_ep1 28, t_amygdalusc2s_ep1 6, t_prunuss2s_ep1 8"),
		trees: w("t_populusf2s_ep1 18, t_ficusb2s_ep1 14, t_juniperusc2s_ep1 9, t_populusb2s_ep1 8"),
		bushes: w("b_pistacial1s_ep1 18, b_amygdalusn1s_ep1 4, b_pinusm1s_ep1 2"),
		green: 2.5,
		inner: [
			{ weight: 3, pitch: 6, panels: ["wall_fenw2_6_ep1"] },
			{ weight: 2, pitch: 2.5, panels: ["wall_l1_2m5_ep1"] },
			{ weight: 2, pitch: 9.6, panels: ["wall_l5_10m_ep1"] },
		],
		// On the official map, the center of a stone wall is about 9 m from the next one, and about each fifth one is damaged.
		field: [
			{ weight: 5, pitch: 9, panels: ["wall_stone"], bad: ["wall_stoned"] },
			{ weight: 1, pitch: 9.6, panels: ["wall_l5_10m_ep1"] },
		],
		crops: w("p_wheat_ep1 4, p_papaver_ep1 2"),
		// No door data. Its steps are on this side.
		front: { house_l_1_ep1: 0 },
		drive: DIRT,
		path: [],
		walled: true,
		verge: [1, 2.5],
		setback: [2, 8],
	},
	{
		id: "altis",
		label: "Altis",
		needs: "",
		roles: {
			house: w("i_house_small_01_v3_f 173, i_house_small_02_v2_f 169, i_house_small_02_v3_f 155, i_house_small_01_v2_f 154, i_stone_housesmall_v2_f 100, i_stone_housesmall_v1_f 100, i_stone_housesmall_v3_f 100, i_house_small_01_v1_f 141, i_house_small_02_v1_f 115, i_stone_housebig_v1_f 113, i_stone_housebig_v2_f 110, i_stone_housebig_v3_f 110, i_house_small_03_v1_f 107, i_house_big_01_v2_f 60, i_house_big_02_v1_f 60"),
			block: w("i_house_big_02_v1_f 245, i_house_big_01_v2_f 238, i_house_big_02_v3_f 162, i_house_big_02_v2_f 128, i_house_big_01_v1_f 125, i_house_big_01_v3_f 122, i_shop_01_v3_f 72, i_shop_02_v3_f 49, i_shop_01_v2_f 44, i_shop_02_v2_f 43"),
			shed: w("i_stone_shed_v1_f 60, i_stone_shed_v2_f 56, i_stone_shed_v3_f 56, metal_shed_f 30, i_addon_02_v1_f 30, cargo_addon02_v2_f 10"),
			garage: w("i_garage_v1_f 167, i_garage_v2_f 147"),
			barn: w("i_stone_shed_v1_f 3, metal_shed_f 3, shed_small_f 2, i_shed_ind_f"),
			shop: w("i_shop_01_v1_f, i_shop_01_v2_f, i_shop_01_v3_f, i_shop_02_v1_f, i_shop_02_v2_f, i_shop_02_v3_f"),
			civic: w("chapel_v1_f 4, chapel_v2_f, chapel_small_v1_f 6, chapel_small_v2_f 3, church_01_v1_f"),
			hall: w("i_shed_ind_f 128, shed_small_f 92, shed_big_f 50, carservice_f 28"),
		},
		parts: MED,
		walls: stoneWalls,
		site: greekSite,
		fruit: w("t_oleae1s_f 15, t_oleae2s_f 7"),
		trees: w("t_ficusb1s_f 37, t_ficusb2s_f 19, t_pinuss2s_f 4, t_phoenixc1s_f 4"),
		bushes: w("b_ficusc1s_f 143, b_neriumo2d_f 81, b_ficusc2d_f 47, b_ficusc2s_f 18, b_neriumo2s_f 15, b_neriumo2s_white_f 9"),
		green: 3.5,
		drive: DIRT,
		path: PAVING,
		verge: [0.8, 2.2],
		setback: [0.4, 9],
	},
	{
		id: "malden",
		label: "Malden",
		needs: "",
		roles: {
			house: w("i_house_small_01_b_pink_f 20, i_house_small_01_b_whiteblue_f 17, i_house_small_01_b_blue_f 16, i_house_small_01_b_white_f 11, i_house_small_01_b_yellow_f 10, i_house_small_02_b_blue_f 11, i_house_small_02_b_white_f 7, i_house_small_02_b_brown_f 6, i_house_small_02_b_pink_f 5, i_house_small_02_b_yellow_f 5, i_stone_housebig_v3_f 30, i_stone_housesmall_v3_f 25, i_house_small_03_v1_f 25, i_stone_house_big_01_b_clay_f 6, i_house_big_01_b_blue_f 5, i_house_big_02_b_pink_f 5"),
			block: w("i_house_big_01_b_blue_f 14, i_house_big_01_b_whiteblue_f 14, i_house_big_02_b_pink_f 12, i_house_big_01_b_pink_f 9, i_house_big_01_b_white_f 8, i_house_big_01_b_yellow_f 8, i_house_big_02_b_yellow_f 8, i_shop_02_b_whiteblue_f 9, i_shop_02_b_blue_f 8"),
			shed: w("i_stone_shed_01_b_white_f 20, i_stone_shed_01_b_raw_f 14, i_stone_shed_01_b_clay_f 10, i_stone_shed_01_c_white_f 9, i_addon_02_b_white_f 16, metal_shed_f 20, i_stone_shed_v2_f 30"),
			garage: w("i_garage_v1_f 5, i_garage_v2_f"),
			barn: w("barn_01_brown_f, barn_01_grey_f, i_stone_shed_01_b_raw_f 2"),
			shop: w("i_shop_02_b_whiteblue_f, i_shop_02_b_blue_f, i_shop_02_b_pink_f, i_shop_02_b_brown_f"),
			civic: w("chapel_v1_f 2, chapel_small_v1_f 3, church_01_v2_f"),
			hall: w("i_shed_ind_f 17, shed_small_f 11, barn_01_grey_f 6, shed_big_f 3"),
		},
		parts: { ...MED, bin: w("garbagebarrel_01_english_f, garbagebin_01_f"), busstop: w("busstop_01_shelter_f") },
		walls: [
			...stoneWalls,
			...["yellow", "blue", "pink", "whiteblue", "grey"].map((c): Wall => ({ weight: 14, pitch: 7, panels: [`wallcity_01_8m_plain_${c}_f`], bad: [`wallcity_01_8m_dmg_${c}_f`], pole: `wallcity_01_pillar_${c}_f`, gate: [`wallcity_01_gate_${c}_f`], wealth: [0.4, 1] })),
			{ weight: 40, pitch: 4, panels: ["concrete_smallwall_4m_f"], wealth: [0.3, 1] },
		],
		site: greekSite,
		fruit: w("t_oleae1s_f 37, t_oleae2s_f 31"),
		trees: w("t_ficusb1s_f 64, t_ficusb2s_f 35, t_pinusp3s_f 30, t_cupressus_stricta_3s_f 11"),
		bushes: w("b_ficusc1s_f 129, b_neriumo2s_white_f 113, b_neriumo2d_f 108, b_neriumo2s_f 95, b_vitis_vinifera_f 30, b_ficusc2s_f 18, b_opuntiaficusindica3s_f 7"),
		green: 6,
		drive: DIRT,
		path: PAVING,
		verge: [0.8, 2.2],
		setback: [0.6, 12],
	},
	{
		id: "tanoa",
		label: "Tanoa",
		needs: "",
		roles: {
			house: w("house_small_02_f 302, house_small_01_f 250, house_small_03_f 249, house_small_05_f 234, house_small_06_f 203, house_small_04_f 163, slum_01_f 60, slum_02_f 60, house_big_01_f 60"),
			block: w("house_big_01_f 136, house_big_05_f 114, house_big_03_f 40, house_big_04_f 40, shop_town_03_f 57, shop_town_02_f 56, shop_town_01_f 55, shop_town_04_f 53"),
			shed: w("shed_05_f 218, shed_02_f 256, shed_03_f 170, shed_01_f 112, woodenshelter_01_f 49"),
			garage: w("garageshelter_01_f 33, shed_07_f 36"),
			barn: w("shed_06_f 2, shed_07_f"),
			shop: w("shop_town_01_f, shop_town_02_f, shop_town_03_f, shop_town_04_f"),
			civic: w("church_01_f 2, church_03_f"),
			hall: w("shed_06_f 20, shed_07_f 20, warehouse_03_f 10, i_shed_ind_f 5, fuelstation_02_workshop_f 9"),
		},
		parts: {
			...COMMON,
			bench: w("bench_05_f 2, bench_03_f"),
			picnic: w("woodentable_02_large_f"),
			bin: w("garbagebin_01_f"),
			crate: w("woodencrate_01_f 4, woodencrate_01_stack_x3_f 3, woodencrate_01_stack_x5_f 2"),
			bricks: w("cinderblocks_01_f"),
			tyre: w("tyre_01_f, tyre_01_horizontal_f"),
			tyres: w("tyre_01_line_x5_f"),
			tank: w("watertank_03_f 3, watertank_04_f 3, watertank_02_f 2, watertank_01_f 2"),
			line: w("clothesline_01_short_f, clothesline_01_full_f, clothesline_01_f"),
			scrap: w("garbageheap_01_f, garbageheap_03_f, garbageheap_04_f 2"),
			toilet: w("shed_04_f"),
			shade: w("clothshelter_01_f, clothshelter_02_f"),
			cargo: w("cargo20_blue_f, cargo20_grey_f, cargo20_brick_red_f"),
		},
		walls: [
			{ weight: 45, pitch: 8, panels: ["netfence_02_m_8m_f"], pole: "netfence_02_m_pole_f", gate: ["netfence_02_m_gate_v2_f"], door: "netfence_02_m_gate_v1_f", wealth: [0.2, 1] },
			{ weight: 40, pitch: 4, panels: ["netfence_01_m_4m_f"], pole: "netfence_01_m_pole_f", gate: ["netfence_01_m_gate_f"], wealth: [0.2, 0.9] },
			{ weight: 45, pitch: 4.05, panels: ["tinwall_01_m_4m_v2_f", "tinwall_01_m_4m_v1_f"], pole: "tinwall_01_m_pole_f", gate: ["tinwall_01_m_gate_v2_f"], wealth: [0, 0.5] },
			{ weight: 45, pitch: 4, panels: ["woodenwall_01_m_4m_f"], pole: "woodenwall_01_m_pole_f", wealth: [0.1, 0.8] },
			{ weight: 35, pitch: 8.05, panels: ["bamboofence_01_s_8m_f"], pole: "bamboofence_01_s_pole_f", wealth: [0, 0.6] },
			{ weight: 35, pitch: 4.1, panels: ["woodenwall_02_s_4m_f"], bad: ["woodenwall_02_s_d_f"], pole: "woodenwall_02_s_pole_f", door: "woodenwall_02_s_gate_f", wealth: [0.4, 1] },
			{ weight: 35, pitch: 4, panels: ["pipefence_01_m_4m_f"], pole: "pipefence_01_m_pole_f", gate: ["pipefence_01_m_gate_v2_f"], door: "pipefence_01_m_gate_v1_f", wealth: [0.5, 1] },
		],
		site: [
			{ weight: 30, pitch: 8, panels: ["netfence_01_m_8m_f"], bad: ["netfence_01_m_d_f"], pole: "netfence_01_m_pole_f", gate: ["netfence_01_m_gate_f"] },
			{ weight: 20, pitch: 8, panels: ["concretewall_01_l_8m_f"], pole: "concretewall_01_l_pole_f", gate: ["concretewall_01_l_gate_f"] },
		],
		fruit: w("t_banana_wild_f 27, t_banana_slim_f 24, t_cocosnucifera2s_small_f 30"),
		trees: w("t_ficus_small_f 60, t_cocosnucifera2s_small_f 40, t_cocosnucifera3s_tall_f 17, t_ficus_medium_f 10"),
		bushes: w("b_leucaena_f 26, b_colored_red_f 24, b_colored_yellow_f 24, b_gardenia_dec_01_f 10, b_gardenia_dec_02_f 10, b_gardenia_f 8, b_cestrum_f 4, b_calochlaena_f 3, b_cycas_f 1"),
		green: 10,
		drive: DIRT,
		path: PAVING,
		verge: [1, 2.6],
		setback: [0.8, 10],
	},
];

// All the model names of a style.
export function styleNames(s: Style): string[] {
	const lists = [...Object.values(s.roles), ...Object.values(s.parts), s.fruit, s.trees, s.bushes, s.crops ?? []].flatMap((l) => l.map(([n]) => n));
	const walls = [...s.walls, ...s.site, ...(s.inner ?? []), ...(s.field ?? [])].flatMap((k) => [...k.panels, ...(k.bad ?? []), ...(k.gate ?? []), ...(k.pole ? [k.pole] : []), ...(k.short ? [k.short[0]] : []), ...(k.corner ? [k.corner.name] : []), ...(k.door ? [k.door] : [])]);
	return [...new Set([...lists, ...walls, ...[...s.drive, ...s.path].map((d) => d.name)])];
}

// A search of the store name of a model file name, for `keys` (file names, or game paths for a name that is in more than one folder).
// For such a name, a vanilla style takes the file of the game (a3), and a style of a mod takes the other one, not from a folder with
// interior props.
export function finder(keys: string[], vanilla: boolean): (name: string) => string | undefined {
	const rank = (k: string) => (/^\\?a3\\/i.test(k) === vanilla ? 0 : 2) + (/interier/i.test(k) ? 1 : 0);
	const best = new Map<string, string>();
	for (const k of keys) {
		const stem = k.split(/[\\/]/).pop()!.replace(/\.p3d$/i, "").toLowerCase();
		const b = best.get(stem);
		if (b === undefined || rank(k) < rank(b)) best.set(stem, k);
	}
	return (n) => best.get(n);
}

// A model of a style that is in the model folders: its name in the store, its data, and its weight. A plant or a decal has no data.
export interface Pick {
	model: string;
	info: BuildingInfo | null;
	weight: number;
}

export interface WallKit {
	weight: number;
	pitch: number;
	panels: Pick[];
	bad: Pick[];
	pole?: Pick;
	gate: Pick[];
	opening?: number;
	short?: Pick & { length: number };
	corner?: Corner & Pick;
	out?: boolean;
	grid?: boolean;
	door?: Pick;
	wealth: [number, number];
}

// A style with the models that are in the model folders.
export interface Kit {
	style: Style;
	roles: Record<Role, Pick[]>;
	parts: Partial<Record<Part, Pick[]>>;
	walls: WallKit[];
	site: WallKit[];
	inner: WallKit[];
	field: WallKit[];
	crops: Pick[];
	fruit: Pick[];
	trees: Pick[];
	bushes: Pick[];
	drive: (Flat & { model: string })[];
	path: (Flat & { model: string })[];
}

// The data of a wall piece. A low wall can have no geometry: its footprint is the box of its visual outline.
export function wallInfo(i: BuildingInfo): BuildingInfo {
	if (Math.abs(i.footprint[0]) < 1e4 || !i.outline.length) return i;
	const [x, z] = [0, 1].map((k) => i.outline.map((q) => q[k]));
	return { ...i, footprint: [Math.min(...x), Math.min(...z), Math.max(...x), Math.max(...z)] };
}

// The footprint of a decal without geometry is not a number that can be used.
const solid = (i: BuildingInfo | null) => (i && i.footprint.every((v) => Math.abs(v) < 1e4) && i.footprint[2] > i.footprint[0] ? i : null);

// The kit of a style. `find` gives the store name of a model file name (undefined: not in the model folders), `info` its data.
// `own`: a list of the user that replaces the models of `ownRoles`.
export function resolveStyle(style: Style, find: (name: string) => string | undefined, info: (model: string) => BuildingInfo | null, own: { model: string; weight: number }[] = [], ownRoles: Role[] = ["house", "block"]): Kit {
	const pick = (name: string, weight: number, plant = false): Pick[] => {
		const model = find(name);
		if (model === undefined) return [];
		if (plant) return [{ model, info: null, weight }];
		const i = solid(info(model));
		return i ? [{ model, info: style.front?.[name] !== undefined ? { ...i, front: style.front[name] } : i, weight }] : [];
	};
	const list = (l: Weights | undefined, plant = false) => (l ?? []).flatMap(([n, k]) => pick(n, k, plant));
	const wall = (k: Wall): WallKit[] => {
		const names = (l: string[] | undefined) =>
			(l ?? []).flatMap((n) => {
				const model = find(n);
				const i = model === undefined ? null : info(model);
				const j = solid(i && wallInfo(i));
				return j ? [{ model: model!, info: j, weight: 1 }] : [];
			});
		const panels = names(k.panels);
		// A gate of two leaves needs both of them.
		const gate = names(k.gate);
		if (!panels.length) return [];
		return [{ weight: k.weight, pitch: k.pitch, panels, bad: names(k.bad), pole: names(k.pole ? [k.pole] : [])[0], gate: gate.length === k.gate?.length ? gate : [], opening: k.opening, short: k.short && names([k.short[0]]).map((p) => ({ ...p, length: k.short![1] }))[0], out: k.out, grid: k.grid, corner: k.corner && names([k.corner.name]).map((p) => ({ ...k.corner!, ...p }))[0], door: names(k.door ? [k.door] : [])[0], wealth: k.wealth ?? [0, 1] }];
	};
	const flat = (l: Flat[]) => l.flatMap((d) => (find(d.name) !== undefined ? [{ ...d, model: find(d.name)! }] : []));
	const roles = Object.fromEntries((["house", "block", "shed", "garage", "barn", "shop", "civic", "hall"] as Role[]).map((r) => [r, list(style.roles[r])])) as Record<Role, Pick[]>;
	const mine = own.flatMap((h) => (h.weight > 0 && solid(info(h.model)) ? [{ model: h.model, info: info(h.model), weight: h.weight }] : []));
	if (mine.length) for (const r of ownRoles) roles[r] = mine;
	return {
		style,
		roles,
		parts: Object.fromEntries(Object.entries(style.parts).map(([p, l]) => [p, list(l)])),
		walls: style.walls.flatMap(wall),
		site: style.site.flatMap(wall),
		inner: (style.inner ?? []).flatMap(wall),
		field: (style.field ?? []).flatMap(wall),
		crops: list(style.crops, true),
		fruit: list(style.fruit, true),
		trees: list(style.trees, true),
		bushes: list(style.bushes, true),
		drive: flat(style.drive),
		path: flat(style.path),
	};
}
