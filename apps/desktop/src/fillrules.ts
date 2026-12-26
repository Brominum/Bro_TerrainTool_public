// Rules of the object fill that the scatter brush uses too. The core has the same rules (fill.rs).
import type { FillSettings, PatchMix } from "./data";
import { stem, type Kind } from "./modeltree";

// The tier of a recipe model: 0 large tree, 1 small tree, 2 bush. The large trees go first, and the smaller plants can stand under them.
export function fillTier(kind: Kind | undefined, height: number): number {
	if (kind === "bush" || height < 3) return 2;
	return height < 8 ? 1 : 0;
}

// The species of a model, from its file name: without the plant prefix (t_, b_, d_), and without the end that tells the size, the form, or
// the version. t_PiceaAbies_3fb and b_PiceaAbies_1f give "piceaabies", t_FicusB2s_F gives "ficusb", t_Agathis_tall_F gives "agathis".
const FORM = /_(f|b|[a-z]*\d+[a-z]*|small|medium|big|large|tall|wide|narrow|slim|wild|bend|dead|dry|white|green|red|yellow|ripe|tanoa|plantation)$/;
export function speciesOf(name: string): string {
	let s = stem(name).replace(/^[tbd]_/, "");
	for (let old = ""; old !== s; ) {
		old = s;
		// A part that is only a version (_01, _3fb) or a form word. Else the number at the end of the name (FicusB2s).
		const m = FORM.exec(s);
		if (m && /^([a-z]*$|\d)/.test(m[1])) s = s.slice(0, m.index);
	}
	s = s.replace(/\d+[a-z]*$/, "") || s;
	// The vanilla beech has two names (t_fagus2f and t_FagusSylvatica_2f).
	return s === "fagus" ? "fagussylvatica" : s;
}

// For each model, the index of the first model of the same species (see Settings::species in fill.rs).
export function speciesList(names: string[]): number[] {
	const all = names.map(speciesOf);
	return all.map((s) => all.indexOf(s));
}

// The smallest distance between two objects with crown spacing (see crown_distance in fill.rs). ta, tb: the tiers; ra, rb: the crown radii.
export function crownDistance(ta: number, ra: number, tb: number, rb: number, overlap: number): number {
	if (ta === tb) return (1 - Math.min(1, Math.max(0, overlap))) * (ra + rb);
	return 0.5 + 0.5 * (ta > tb ? ra : rb);
}

// The random generator of the core (SplitMix64): the first number after `state`, as 64 bits.
function mix(state: bigint): bigint {
	const u = (v: bigint) => BigInt.asUintN(64, v);
	let z = u(state + 0x9e3779b97f4a7c15n);
	z = u((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n);
	z = u((z ^ (z >> 27n)) * 0x94d049bb133111ebn);
	return z ^ (z >> 31n);
}

// The patches of the species of a recipe (see fill::Patches in the core). The noise is the same as in the core, so that the brush continues
// the patches of a fill with the same seed and recipe.
export class PatchMap {
	private seeds: bigint[];
	// The noise values of the lattice points (they are slow to make).
	private lattice = new Map<string, number>();
	private on: boolean;

	// species: see speciesList.
	constructor(private s: FillSettings, tiers: number[], private species: number[], private m: PatchMix) {
		this.on = s.crownSpacing && s.patches > 0;
		this.seeds = tiers.map((_, e) => mix(BigInt(Math.floor(s.seed)) + 0x5eed0000n + BigInt(e)));
	}

	// e: the species, or -1 for the clumps.
	private point(e: number, i: number, j: number): number {
		const k = `${e},${i},${j}`;
		let v = this.lattice.get(k);
		if (v === undefined) {
			const c = (n: number, f: bigint) => BigInt.asUintN(64, BigInt.asUintN(64, BigInt(n)) * f);
			v = Number(mix((e < 0 ? BigInt(Math.floor(this.s.seed)) : this.seeds[e]) ^ c(i, 0x8cb92ba72f3d8dd7n) ^ c(j, 0xd6e8feb86659fd93n)) >> 11n) / 2 ** 53;
			if (this.lattice.size > 200_000) this.lattice.clear();
			this.lattice.set(k, v);
		}
		return v;
	}

	// The noise of the species of a model at a point (local meters), from 0 to 1.
	noise(model: number, x: number, y: number): number {
		const e = this.species[model];
		const [sn, cs, size] = [Math.sin(e * 2.4 + 0.5), Math.cos(e * 2.4 + 0.5), Math.max(1, this.s.patchSize)];
		return this.value(e, (x * cs + y * sn) / size, (y * cs - x * sn) / size);
	}

	// The part of the plants that stays at a point (the clumps of the fill): 1 without clumps.
	clump(x: number, y: number): number {
		const { noise, noiseScale } = this.s;
		if (!(noise > 0)) return 1;
		const size = Math.max(1, noiseScale);
		return 1 - Math.min(1, noise) * (1 - this.value(-1, x / size, y / size));
	}

	private value(e: number, u: number, v: number): number {
		const [i, j] = [Math.floor(u), Math.floor(v)];
		const f = (t: number) => t * t * (3 - 2 * t);
		const [a, b] = [f(u - i), f(v - j)];
		return (this.point(e, i, j) * (1 - a) + this.point(e, i + 1, j) * a) * (1 - b) + (this.point(e, i, j + 1) * (1 - a) + this.point(e, i + 1, j + 1) * a) * b;
	}

	// The weights of the models at a point: more for the species of the patch. weights: the weights of the models of one tier (the others 0).
	weights(weights: number[], x: number, y: number): number[] {
		if (!this.on) return weights;
		const p = Math.min(1, this.s.patches);
		const v = weights.map((w, e) => (w > 0 ? Math.exp(this.m.offsets[e] + 14 * this.noise(e, x, y)) : 0));
		// Each species counts one time.
		const sum = v.reduce((a, b, e) => (weights.some((w, k) => k < e && w > 0 && this.species[k] === this.species[e]) ? a : a + b), 0);
		return weights.map((w, e) => (w > 0 ? (w * ((1 - p) * this.m.parts[e] + (p * v[e]) / sum)) / this.m.parts[e] : 0));
	}
}

// The new rules, as the fills before 25 Dec 2026 had them: off. For recipes and projects that do not have these settings.
export const OLD_RULES = { crownSpacing: false, patches: 0, edgeBushes: 0 } satisfies Partial<FillSettings>;

// The tool settings of a project file: an old project keeps the old rules of its fill. Its terrain brushes had one strength for all: each brush
// gets it.
export function upgradeTools(tools: unknown): unknown {
	const t = tools as Record<string, Record<string, unknown>> | undefined;
	if (!t) return tools;
	const out = { ...t };
	if (t["fill.rules"]) out["fill.rules"] = { ...OLD_RULES, ...t["fill.rules"] };
	const s = t.terrain?.strength;
	if (typeof s === "number" && !t.terrain.strengths) out.terrain = { ...t.terrain, strengths: Object.fromEntries(["raise", "lower", "smooth", "flatten", "plane", "noise", "blend"].map((b) => [b, s])) };
	return out;
}
