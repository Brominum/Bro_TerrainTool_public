// Vegetation presets for the object fill and the scatter brush: the plants of the vanilla maps and of regions of the world, with the
// settings that make the same density and look. With a preset, each model has about the same number of plants for each hectare as on the map.
// The models are vanilla models of P:\a3 (file names).
import type { FillSettings } from "./data";
import type { RecipeModel, Rules } from "./FillPanel";

export interface VegPreset {
	// The vanilla map, or the part of the world (region).
	map: string;
	name: string;
	// A theme of a real region, not a vanilla map. Its name tells the region.
	region?: boolean;
	// The mean number of plants for each hectare on the map.
	plants: number;
	// File name and weight (about the plants for each hectare) of each model.
	models: [string, number][];
	rules: Pick<FillSettings, "density" | "lean" | "overlap" | "noise" | "noiseScale" | "patches" | "patchSize" | "edgeBushes" | "edgeWidth">;
}

export const VEG_PRESETS: VegPreset[] = [
	{
		map: "Livonia", name: "Forest (all types)", plants: 236,
		models: [["t_piceaabies_3f", 63], ["t_piceaabies_2f", 35], ["t_piceaabies_1f", 28], ["t_piceaabies_2fb", 21], ["t_piceaabies_1s", 20], ["t_piceaabies_3d", 11], ["t_piceaabies_2s", 8.3], ["b_piceaabies_1f", 8], ["t_betula_pendula_1s", 5.7], ["t_piceaabies_3s", 5.5], ["b_corylus_heterophylla_1", 4.4], ["b_rosacanina_2s", 4], ["t_fagus2f", 3.8], ["t_piceaabies_1sb", 3.5], ["t_betula_pendula_2w", 3], ["b_betula_nana", 2.6], ["t_fagussylvatica_1fb", 2.2], ["t_fagussylvatica_3fb", 2], ["b_piceaabies_1fb", 1.6], ["t_fagussylvatica_1f", 1.6], ["t_pinussylvestris_3f", 1.3], ["b_corylus_heterophylla_2", 0.85]],
		rules: { density: 460, lean: 1.5, overlap: 0.6, noise: 0.9, noiseScale: 250, patches: 1, patchSize: 320, edgeBushes: 1.7, edgeWidth: 40 },
	},
	{
		map: "Livonia", name: "Spruce forest", plants: 210,
		models: [["t_piceaabies_3f", 62], ["t_piceaabies_2f", 41], ["t_piceaabies_1f", 33], ["t_piceaabies_2fb", 25], ["t_piceaabies_3d", 12], ["t_piceaabies_1s", 11], ["b_piceaabies_1f", 8.9], ["t_piceaabies_2s", 5.9], ["t_piceaabies_3s", 5.7], ["b_piceaabies_1fb", 1.9], ["t_piceaabies_1sb", 1.6], ["t_betula_pendula_1s", 1.1], ["b_rosacanina_2s", 1.1]],
		rules: { density: 385, lean: 0, overlap: 0.6, noise: 0.9, noiseScale: 120, patches: 0, patchSize: 60, edgeBushes: 0, edgeWidth: 15 },
	},
	{
		map: "Livonia", name: "Spruce and birch", plants: 307,
		models: [["t_piceaabies_3f", 56], ["t_piceaabies_1s", 36], ["t_piceaabies_2f", 27], ["b_corylus_heterophylla_1", 24], ["t_piceaabies_1f", 22], ["b_piceaabies_1f", 20], ["t_betula_pendula_1s", 20], ["t_piceaabies_2fb", 14], ["b_rosacanina_2s", 13], ["t_betula_pendula_2w", 12], ["t_piceaabies_3d", 9.2], ["t_betula_pendula_2f", 8.7], ["t_piceaabies_1sb", 8.4], ["t_piceaabies_2s", 7.9], ["b_betula_nana", 7.1], ["t_pinussylvestris_3f", 5.7], ["t_piceaabies_3s", 4.2], ["b_piceaabies_1fb", 3.8], ["t_pinussylvestris_2f", 3.1], ["t_pinussylvestris_1s", 1.8], ["t_betula_pendula_3f", 1.5], ["b_corylus_heterophylla_2", 1.5]],
		rules: { density: 545, lean: 1.5, overlap: 0.6, noise: 0.9, noiseScale: 250, patches: 0.75, patchSize: 40, edgeBushes: 0, edgeWidth: 15 },
	},
	{
		map: "Livonia", name: "Beech forest", plants: 351,
		models: [["b_corylus_heterophylla_1", 42], ["t_fagus2f", 36], ["t_fagussylvatica_1fb", 35], ["t_fagussylvatica_3fb", 35], ["t_betula_pendula_1s", 27], ["t_fagussylvatica_1f", 24], ["b_fagussylvatica_1f", 19], ["t_betula_pendula_2s", 18], ["b_rosacanina_2s", 17], ["b_betula_nana", 16], ["t_fagussylvatica_3f", 15], ["b_corylus_heterophylla_2", 11], ["t_betula_pendula_2w", 11], ["t_fagussylvatica_3s", 8.6], ["t_fagussylvatica_1s", 7], ["t_fagussylvatica_2s", 6.6], ["t_fagussylvatica_2sb", 6.6], ["t_fagussylvatica_1fc", 4.2], ["t_fagussylvatica_3d", 3.4], ["t_fagussylvatica_1fe", 3.2], ["b_caragana_arborescens", 2.7], ["t_fagussylvatica_2f", 2.6]],
		rules: { density: 655, lean: 2, overlap: 0.7, noise: 0.9, noiseScale: 60, patches: 0.25, patchSize: 20, edgeBushes: 0.6, edgeWidth: 15 },
	},
	{
		map: "Livonia", name: "Meadow bushes", plants: 134,
		models: [["b_rosacanina_2s", 28], ["b_rosacanina_1s", 27], ["b_sambucusnigra_1s", 16], ["b_betula_nana", 15], ["b_corylus_heterophylla_1", 10], ["t_piceaabies_1s", 9.2], ["b_caragana_arborescens", 7.3], ["b_corylus_heterophylla_2", 6.6], ["b_piceaabies_1f", 6], ["t_betula_pendula_1s", 2], ["t_betula_pendula_2w", 1.8], ["b_phragmites_australis", 1.1], ["b_prunusspinosa_1s", 1], ["b_prunusspinosa_2s", 0.98], ["t_piceaabies_2s", 0.77], ["t_piceaabies_1sb", 0.72]],
		rules: { density: 245, lean: 2, overlap: 0.7, noise: 0.9, noiseScale: 250, patches: 1, patchSize: 320, edgeBushes: 0, edgeWidth: 15 },
	},
	{
		map: "Tanoa", name: "Rainforest", plants: 239,
		models: [["b_calochlaena_f", 139], ["t_cyathea_f", 33], ["t_inocarpus_f", 29], ["b_cycas_f", 25], ["t_palaquium_f", 8.6], ["t_leucaena_f", 2.2], ["t_ficus_big_f", 2.1]],
		rules: { density: 340, lean: 0, overlap: 0.7, noise: 0.6, noiseScale: 60, patches: 0.5, patchSize: 20, edgeBushes: 0, edgeWidth: 15 },
	},
	{
		map: "Tanoa", name: "Lowland jungle", plants: 175,
		models: [["b_calochlaena_f", 49], ["t_leucaena_f", 30], ["b_leucaena_f", 15], ["b_cestrum_f", 13], ["t_ficus_medium_f", 11], ["t_ficus_small_f", 11], ["t_cocosnucifera3s_tall_f", 11], ["t_cyathea_f", 10], ["t_inocarpus_f", 8.1], ["b_cycas_f", 8], ["b_rhizophora_f", 5.4], ["t_palaquium_f", 2], ["t_cocosnucifera2s_small_f", 1.2]],
		rules: { density: 320, lean: 4, overlap: 0.7, noise: 0.9, noiseScale: 120, patches: 0.75, patchSize: 80, edgeBushes: 0, edgeWidth: 15 },
	},
	{
		map: "Tanoa", name: "Mangroves", plants: 232,
		models: [["b_rhizophora_f", 207], ["t_rhizophora_f", 19], ["t_leucaena_f", 1.9], ["b_cestrum_f", 1.5], ["t_ficus_medium_f", 1.3], ["b_leucaena_f", 1.2]],
		rules: { density: 395, lean: 5, overlap: 0.7, noise: 0.9, noiseScale: 250, patches: 1, patchSize: 80, edgeBushes: 0, edgeWidth: 15 },
	},
	{
		map: "Tanoa", name: "Bushes on open ground", plants: 65,
		models: [["b_leucaena_f", 25], ["b_cestrum_f", 7.1], ["b_calochlaena_f", 6], ["b_colored_red_f", 5.3], ["b_colored_yellow_f", 4.7], ["t_ficus_small_f", 4.2], ["t_leucaena_f", 2.7], ["b_gardenia_f", 2.3], ["b_pipermeth_f", 1.9], ["b_neriumo2d_tanoa_f", 1.7], ["t_banana_wild_f", 1.3], ["t_ficus_medium_f", 1.3], ["t_cocosnucifera2s_small_f", 1], ["b_cycas_f", 0.46]],
		rules: { density: 120, lean: 4, overlap: 0.7, noise: 0.9, noiseScale: 120, patches: 1, patchSize: 80, edgeBushes: 0, edgeWidth: 15 },
	},
	{
		map: "Altis", name: "Pine forest", plants: 128,
		models: [["t_pinuss2s_b_f", 49], ["b_ficusc1s_f", 24], ["t_pinuss2s_f", 23], ["t_pinuss1s_f", 12], ["b_ficusc2d_f", 7.2], ["b_neriumo2d_f", 6.5], ["b_ficusc2s_f", 3.6], ["t_ficusb1s_f", 1.3], ["t_pinusp3s_f", 0.89]],
		rules: { density: 235, lean: 5.5, overlap: 0.5, noise: 0.9, noiseScale: 60, patches: 0, patchSize: 60, edgeBushes: 0, edgeWidth: 15 },
	},
	{
		map: "Altis", name: "Fig trees", plants: 159,
		models: [["b_ficusc1s_f", 66], ["t_ficusb2s_f", 32], ["t_ficusb1s_f", 23], ["b_neriumo2d_f", 16], ["b_ficusc2s_f", 8.1], ["b_ficusc2d_f", 7.9], ["t_fraxinusav2s_f", 6.1]],
		rules: { density: 300, lean: 6, overlap: 0.5, noise: 0.9, noiseScale: 120, patches: 0.5, patchSize: 40, edgeBushes: 0, edgeWidth: 15 },
	},
	{
		map: "Altis", name: "Olive trees", plants: 120,
		models: [["t_oleae1s_f", 37], ["b_ficusc1s_f", 29], ["t_ficusb1s_f", 11], ["b_neriumo2d_f", 11], ["b_ficusc2d_f", 7.6], ["t_oleae2s_f", 6.8], ["t_ficusb2s_f", 5.3], ["b_ficusc2s_f", 5.3], ["b_neriumo2s_f", 2.6], ["b_arundod2s_f", 1.8], ["t_fraxinusav2s_f", 1.2], ["t_pinuss2s_b_f", 0.7], ["b_arundod3s_f", 0.66], ["b_neriumo2s_white_f", 0.64]],
		rules: { density: 215, lean: 5.5, overlap: 0.5, noise: 0.9, noiseScale: 30, patches: 1, patchSize: 40, edgeBushes: 0, edgeWidth: 15 },
	},
	{
		map: "Altis", name: "Cane thicket", plants: 114,
		models: [["b_ficusc1s_f", 39], ["b_arundod2s_f", 35], ["b_arundod3s_f", 20], ["t_ficusb1s_f", 5.8], ["b_ficusc2d_f", 4], ["t_ficusb2s_f", 3.7], ["b_neriumo2d_f", 3.2], ["b_ficusc2s_f", 3], ["t_pinuss2s_f", 0.93], ["t_oleae1s_f", 0.76]],
		rules: { density: 210, lean: 5.5, overlap: 0.6, noise: 0.9, noiseScale: 120, patches: 1, patchSize: 320, edgeBushes: 0, edgeWidth: 15 },
	},
	{
		map: "Altis", name: "Dry bushes", plants: 66,
		models: [["b_ficusc1s_f", 33], ["b_neriumo2d_f", 11], ["b_ficusc2d_f", 9.8], ["b_ficusc2s_f", 3.8], ["t_ficusb1s_f", 3.1], ["t_ficusb2s_f", 1.3], ["t_pinuss1s_f", 1.1], ["t_pinuss2s_f", 1.1], ["b_arundod2s_f", 1.1], ["b_neriumo2s_white_f", 0.69], ["b_neriumo2s_f", 0.62], ["b_thistle_thorn_green", 0.4]],
		rules: { density: 120, lean: 5.5, overlap: 0.7, noise: 0.9, noiseScale: 60, patches: 0.75, patchSize: 320, edgeBushes: 0, edgeWidth: 15 },
	},
	{
		map: "Malden", name: "Olive and fig woodland", plants: 127,
		models: [["b_ficusc1s_f", 22], ["t_oleae2s_f", 17], ["t_ficusb2s_f", 17], ["t_ficusb1s_f", 14], ["b_neriumo2d_f", 12], ["b_neriumo2s_f", 12], ["t_oleae1s_f", 9.7], ["b_ficusc2s_f", 8.1], ["b_neriumo2s_white_f", 6.8], ["b_ficusc2d_f", 2.4], ["t_broussonetiap1s_f", 1.8], ["t_cupressus_stricta_3s_f", 1.4], ["t_fraxinusav2s_f", 1.3], ["t_cupressus_stricta_2s_f", 1.1]],
		rules: { density: 230, lean: 5.5, overlap: 0.5, noise: 0.9, noiseScale: 250, patches: 0.75, patchSize: 20, edgeBushes: 0.3, edgeWidth: 20 },
	},
	{
		map: "Malden", name: "Stone pine woodland", plants: 159,
		models: [["t_pinusp3s_f", 28], ["b_neriumo2d_f", 21], ["b_ficusc1s_f", 19], ["b_ficusc2s_f", 17], ["t_ficusb2s_f", 16], ["b_neriumo2s_white_f", 14], ["t_oleae2s_f", 13], ["t_ficusb1s_f", 11], ["b_neriumo2s_f", 9.8], ["t_oleae1s_f", 5.9], ["b_ficusc2d_f", 2.4], ["t_broussonetiap1s_f", 1.3], ["t_cupressus_stricta_3s_f", 1]],
		rules: { density: 285, lean: 5.5, overlap: 0.6, noise: 0.9, noiseScale: 250, patches: 0.75, patchSize: 20, edgeBushes: 0, edgeWidth: 15 },
	},
	{
		map: "Malden", name: "Dry bushes", plants: 69,
		models: [["b_neriumo2d_f", 24], ["b_ficusc1s_f", 17], ["b_neriumo2s_f", 6.8], ["b_ficusc2d_f", 6.5], ["b_neriumo2s_white_f", 3.6], ["t_ficusb1s_f", 3.5], ["b_opuntiaficusindica3s_f", 2.8], ["b_ficusc2s_f", 2], ["t_oleae1s_f", 1.4], ["t_ficusb2s_f", 1.1], ["t_oleae2s_f", 0.63]],
		rules: { density: 125, lean: 5.5, overlap: 0.5, noise: 0.9, noiseScale: 120, patches: 0.5, patchSize: 160, edgeBushes: 0, edgeWidth: 15 },
	},
	{
		map: "Stratis", name: "Pine forest", plants: 101,
		models: [["t_pinuss2s_b_f", 44], ["t_pinuss2s_f", 16], ["t_pinuss1s_f", 16], ["b_ficusc1s_f", 12], ["b_neriumo2d_f", 10], ["t_pinusp3s_f", 2], ["t_ficusb1s_f", 0.88]],
		rules: { density: 185, lean: 4.5, overlap: 0.5, noise: 0.9, noiseScale: 120, patches: 1, patchSize: 80, edgeBushes: 0, edgeWidth: 15 },
	},
	{
		map: "Stratis", name: "Fig thicket", plants: 114,
		models: [["b_ficusc1s_f", 62], ["t_ficusb1s_f", 33], ["b_neriumo2d_f", 7], ["b_ficusc2s_f", 5.5], ["t_ficusb2s_f", 1.6], ["t_pinuss1s_f", 1.4], ["t_fraxinusav2s_f", 1.1], ["t_pinuss2s_b_f", 0.98], ["t_pinuss2s_f", 0.97]],
		rules: { density: 220, lean: 4.5, overlap: 0.7, noise: 0.9, noiseScale: 250, patches: 1, patchSize: 320, edgeBushes: 0, edgeWidth: 15 },
	},
	{
		map: "Stratis", name: "Dry bushes", plants: 62,
		models: [["b_ficusc1s_f", 35], ["b_neriumo2d_f", 11], ["t_ficusb1s_f", 10], ["b_ficusc2s_f", 3.1], ["b_ficusc2d_f", 1.3], ["b_neriumo2s_white_f", 0.71], ["t_pinuss1s_f", 0.5], ["t_ficusb2s_f", 0.42]],
		rules: { density: 110, lean: 4.5, overlap: 0.7, noise: 0.9, noiseScale: 250, patches: 0.75, patchSize: 160, edgeBushes: 0, edgeWidth: 15 },
	},
	// The plants of finished community maps of real regions.
	{
		map: "North America", name: "Appalachian hardwood forest", region: true, plants: 103,
		models: [["b_rosacanina_2s", 11], ["b_corylus_heterophylla_2", 11], ["b_corylus_heterophylla_1", 10], ["b_calochlaena_f", 10], ["b_vitis_vinifera_f", 10], ["t_betula_pendula_3s", 10], ["t_juglansregia_2s", 10], ["t_betula_pendula_3f", 10], ["t_juglansregia_3s", 10], ["t_acer2s", 10]],
		rules: { density: 145, lean: 2, overlap: 0.6, noise: 0.6, noiseScale: 40, patches: 0.6, patchSize: 60, edgeBushes: 1, edgeWidth: 20 },
	},
	{
		map: "North America", name: "Appalachian undergrowth", region: true, plants: 73,
		models: [["b_vitis_vinifera_f", 15], ["b_rosacanina_2s", 15], ["b_calochlaena_f", 15], ["b_corylus_heterophylla_1", 14], ["b_corylus_heterophylla_2", 14]],
		rules: { density: 135, lean: 2, overlap: 0.6, noise: 0.9, noiseScale: 60, patches: 0.75, patchSize: 40, edgeBushes: 0, edgeWidth: 15 },
	},
	{
		map: "North America", name: "Louisiana pine forest", region: true, plants: 131,
		models: [["t_pinussylvestris_2fb", 20], ["t_pinussylvestris_3s", 20], ["t_pinussylvestris_2s", 19], ["t_pinussylvestris_3f", 19], ["t_pinussylvestris_2sb", 19], ["t_pinussylvestris_3fb", 19], ["b_corylus_heterophylla_1", 5.4], ["b_corylus_heterophylla_2", 3.3], ["b_betula_nana", 1.6], ["b_rosacanina_1s", 1.6], ["b_rosacanina_2s", 1.5], ["b_sambucusnigra_1s", 1.5]],
		rules: { density: 240, lean: 2, overlap: 0.6, noise: 0.9, noiseScale: 60, patches: 0.5, patchSize: 40, edgeBushes: 1.5, edgeWidth: 15 },
	},
	{
		map: "North America", name: "New England coast pines", region: true, plants: 155,
		models: [["t_pinussylvestris_3s", 25], ["t_pinussylvestris_2s", 25], ["t_pinussylvestris_2f", 25], ["t_pinussylvestris_3fb", 25], ["t_pinussylvestris_2sb", 25], ["t_pinussylvestris_1f", 7.8], ["t_pinussylvestris_1s", 7.5], ["b_sambucusnigra_1s", 7.4], ["b_sambucusnigra_2s", 7.4]],
		rules: { density: 285, lean: 3, overlap: 0.6, noise: 0.9, noiseScale: 60, patches: 0.5, patchSize: 40, edgeBushes: 0, edgeWidth: 15 },
	},
	{
		map: "North America", name: "Oregon spruce forest", region: true, plants: 81,
		models: [["t_piceaabies_2fb", 19], ["t_piceaabies_2f", 19], ["t_piceaabies_3f", 18], ["b_betula_nana", 8.4], ["b_caragana_arborescens", 4.3], ["t_piceaabies_2sb", 3], ["t_piceaabies_2s", 3], ["t_piceaabies_3s", 2.7], ["b_piceaabies_1f", 1.7], ["b_piceaabies_1fb", 1.4]],
		rules: { density: 145, lean: 1, overlap: 0.6, noise: 0.9, noiseScale: 60, patches: 0.5, patchSize: 60, edgeBushes: 1, edgeWidth: 20 },
	},
	{
		map: "North America", name: "Oregon hillside bushes", region: true, plants: 12,
		models: [["b_betula_nana", 3.2], ["b_caragana_arborescens", 3.2], ["b_rosacanina_1s", 1], ["b_piceaabies_1f", 1], ["b_rosacanina_2s", 0.96], ["b_piceaabies_1fb", 0.92], ["b_neriumo2d_tanoa_f", 0.92], ["b_ficusc1s_f", 0.41], ["b_ficusc2s_f", 0.39]],
		rules: { density: 22, lean: 3, overlap: 0.7, noise: 0.9, noiseScale: 60, patches: 0.75, patchSize: 40, edgeBushes: 0, edgeWidth: 15 },
	},
	{
		map: "North America", name: "California chaparral", region: true, plants: 57,
		models: [["b_ficusc2s_f", 19], ["b_ficusc1s_f", 19], ["b_neriumo2d_f", 12], ["b_prunusspinosa_2s", 5.3], ["b_opuntiaficusindica3s_f", 1.9]],
		rules: { density: 105, lean: 5, overlap: 0.7, noise: 0.9, noiseScale: 60, patches: 0.75, patchSize: 40, edgeBushes: 0, edgeWidth: 15 },
	},
	{
		map: "North America", name: "California foothill trees", region: true, plants: 70,
		models: [["b_ficusc2s_f", 13], ["b_ficusc1s_f", 13], ["t_juglansregia_2s", 11], ["t_malusdomestica_2s", 10], ["t_malusdomestica_3s", 10], ["b_neriumo2d_f", 6.7], ["t_juglansregia_3s", 4], ["b_prunusspinosa_2s", 2.3]],
		rules: { density: 130, lean: 4, overlap: 0.6, noise: 0.9, noiseScale: 60, patches: 0.75, patchSize: 40, edgeBushes: 0, edgeWidth: 15 },
	},
	{
		map: "North America", name: "Alaska coast forest", region: true, plants: 192,
		models: [["t_pinussylvestris_2s", 54], ["t_pinussylvestris_2sb", 54], ["t_pinuss2s_f", 53], ["t_pinuss1s_f", 17], ["t_pinussylvestris_1f", 13]],
		rules: { density: 275, lean: 1, overlap: 0.6, noise: 0.6, noiseScale: 120, patches: 0.5, patchSize: 60, edgeBushes: 0, edgeWidth: 15 },
	},
	{
		map: "North America", name: "Yukon boreal forest", region: true, plants: 120,
		models: [["t_pinussylvestris_2fb", 11], ["t_pinussylvestris_2f", 11], ["t_pinussylvestris_3s", 11], ["t_pinussylvestris_2s", 11], ["t_pinussylvestris_2sb", 11], ["t_pinussylvestris_3f", 11], ["t_pinussylvestris_3fb", 11], ["b_rosacanina_1s", 6.4], ["b_piceaabies_1f", 6.4], ["b_rosacanina_2s", 6.4], ["b_caragana_arborescens", 6.3], ["b_betula_nana", 6.3], ["b_prunusspinosa_1s", 6.2], ["b_prunusspinosa_2s", 6.1]],
		rules: { density: 220, lean: 1.5, overlap: 0.6, noise: 0.9, noiseScale: 120, patches: 0.6, patchSize: 60, edgeBushes: 1, edgeWidth: 20 },
	},
	{
		map: "Africa", name: "West African savanna", region: true, plants: 56,
		models: [["t_albizia_f", 12], ["t_millettia_f", 8.9], ["t_ficus_medium_f", 8.9], ["t_ficus_small_f", 8.9], ["t_leucaena_f", 7.3], ["t_cocosnucifera2s_small_f", 3.5], ["t_cocosnucifera3s_tall_f", 3.4], ["t_palaquium_f", 2.2], ["b_prunusspinosa_1s", 0.6], ["b_neriumo2d_f", 0.57], ["b_thistle_thorn_green", 0.55]],
		rules: { density: 105, lean: 3, overlap: 0.6, noise: 0.9, noiseScale: 60, patches: 0.6, patchSize: 80, edgeBushes: 0, edgeWidth: 15 },
	},
	{
		map: "Africa", name: "West African savanna bushes", region: true, plants: 11,
		models: [["b_neriumo2d_f", 3.9], ["b_thistle_thorn_green", 3.7], ["b_prunusspinosa_1s", 3.7]],
		rules: { density: 21, lean: 4, overlap: 0.7, noise: 0.9, noiseScale: 60, patches: 0.75, patchSize: 40, edgeBushes: 0, edgeWidth: 15 },
	},
	{
		map: "Asia", name: "Hindu Kush pine forest", region: true, plants: 97,
		models: [["t_pinussylvestris_3s", 11], ["t_pinussylvestris_2s", 10], ["t_pinussylvestris_2sb", 10], ["t_pinussylvestris_3fb", 10], ["t_pinussylvestris_3f", 10], ["t_pinussylvestris_2f", 10], ["t_pinussylvestris_2fb", 10], ["b_prunusspinosa_2s", 3.7], ["b_piceaabies_1f", 3.7], ["b_betula_nana", 3.6], ["b_rosacanina_1s", 3.6], ["b_caragana_arborescens", 3.6], ["b_prunusspinosa_1s", 3.6], ["b_rosacanina_2s", 3.5]],
		rules: { density: 175, lean: 2, overlap: 0.5, noise: 0.9, noiseScale: 120, patches: 0.5, patchSize: 60, edgeBushes: 0, edgeWidth: 15 },
	},
	{
		map: "Asia", name: "Hindu Kush bushes", region: true, plants: 23,
		models: [["b_piceaabies_1f", 3.4], ["b_prunusspinosa_1s", 3.4], ["b_prunusspinosa_2s", 3.3], ["b_betula_nana", 3.3], ["b_caragana_arborescens", 3.3], ["b_rosacanina_2s", 3.3], ["b_rosacanina_1s", 3.2]],
		rules: { density: 43, lean: 4, overlap: 0.7, noise: 0.9, noiseScale: 120, patches: 0.75, patchSize: 80, edgeBushes: 0, edgeWidth: 15 },
	},
];

// The maps and regions of the presets, in their order.
export const PRESET_MAPS = [...new Set(VEG_PRESETS.map((p) => p.map))];

// The text of a preset in the list. A closed list shows only this text, so it has the map too.
export const presetLabel = (p: VegPreset): string => (p.region ? p.name : `${p.map}: ${p.name}`);

// The recipe models of a preset.
export const presetModels = (p: VegPreset): RecipeModel[] => p.models.map(([name, weight]) => ({ name, weight }));

// The rules with the values of a preset. All plants have the scale 1 (the size of the model). The limits of the area, the distances to objects and shapes, and the seed stay as they are.
export const presetRules = (p: VegPreset, rules: Rules): Rules => ({ ...rules, ...p.rules, scale: [1, 1], crownSpacing: true, randomYaw: true, tilt: false });

// The place of the preset that gives this recipe, or -1 (for example after a change of a value).
export function presetOf(models: RecipeModel[], rules: Rules): number {
	const text = (m: RecipeModel[], r: Rules) => JSON.stringify([m.map((x) => [x.name, x.weight, x.scale ?? 1]), Object.keys(VEG_PRESETS[0].rules).map((k) => r[k as keyof Rules]), r.scale, r.crownSpacing, r.randomYaw, r.tilt]);
	const now = text(models, rules);
	return VEG_PRESETS.findIndex((p) => text(presetModels(p), presetRules(p, rules)) === now);
}
