// Ground outside the map (CfgWorlds >> world >> OutsideTerrain): the synthesized heights, the ring mesh, and the satout tint.
// The heights: Arma measures the lowest and highest height on 512 rays at equal angles from the map center. Each ray starts at the
// map border and goes in to the center (fitted with diag_dumpTerrainSynth of bro_oregon, median error 0 m). The outside heights are
// noise between the low and high height of the nearest rays. Near the border, the heights go smoothly from the edge heights to the noise.
// shortcut: the noise shape (size, roughness) and the blend distance are guesses. Tune them with game screenshots of the outside.
import { Matrix3 } from "three";
import type { Terrain } from "./data";

export const RAYS = 512;

// The settings of the outside ground (the project file keeps them).
export interface OutsideShape {
	// Synthesized hills (enableTerrainSynth). Off: the edge heights continue straight out.
	synth: boolean;
	// The size of the largest hills in meters (the wavelength of the first noise octave).
	hill: number;
	// The part of each smaller noise octave (0 to 1). More is rougher.
	rough: number;
	// The distance in meters from the border to the full noise.
	blend: number;
	seed: number;
	// The size of one satout tile in meters. 0: the map size.
	tile: number;
}

export const DEFAULT_SHAPE: OutsideShape = { synth: true, hill: 3000, rough: 0.5, blend: 500, seed: 1, tile: 0 };

// The ray length in cells from analysisLength of the config.
// shortcut: bro_oregon has analysisLength 300 and its rays are 256 cells. The rule (the power of two at or below the value) is a guess.
// A dump with a different analysisLength will show the real rule.
export function analysisCells(analysisLength: number): number {
	const v = Math.max(1, Math.floor(analysisLength || 300));
	return 2 ** Math.floor(Math.log2(v));
}

// The height of the cell column c and the row r (from the south). The values are clamped to the grid.
function cellHeight(t: Terrain, c: number, r: number): number {
	const cc = Math.min(t.ncols - 1, Math.max(0, c));
	const rr = Math.min(t.nrows - 1, Math.max(0, r));
	return t.heights[(t.nrows - 1 - rr) * t.ncols + cc];
}

// The lowest and the highest height of each ray: ranges[2 k] and ranges[2 k + 1]. Ray k has the angle 2 pi k / RAYS,
// counterclockwise from the east. It starts at the map border and goes to the center in steps of one cell, for `cells` samples.
export function rayRanges(t: Terrain, cells: number): Float32Array {
	const out = new Float32Array(RAYS * 2);
	const cx = t.ncols / 2;
	const cy = t.nrows / 2;
	for (let k = 0; k < RAYS; k++) {
		const a = (2 * Math.PI * k) / RAYS;
		const dx = Math.cos(a);
		const dy = Math.sin(a);
		const s = Math.min(Math.abs(dx) > 1e-9 ? cx / Math.abs(dx) : Infinity, Math.abs(dy) > 1e-9 ? cy / Math.abs(dy) : Infinity);
		const bx = cx + dx * s;
		const by = cy + dy * s;
		let lo = Infinity;
		let hi = -Infinity;
		for (let d = 0; d < cells; d++) {
			const h = cellHeight(t, Math.floor(bx - dx * d), Math.floor(by - dy * d));
			if (h < lo) lo = h;
			if (h > hi) hi = h;
		}
		out[2 * k] = lo;
		out[2 * k + 1] = hi;
	}
	return out;
}

// Seeded gradient noise (Perlin). The values are about -0.7 to 0.7.
export class Noise {
	private p = new Uint8Array(512);

	constructor(seed: number) {
		let s = seed >>> 0 || 1;
		const rnd = () => {
			s = (s + 0x6d2b79f5) >>> 0;
			let x = s;
			x = Math.imul(x ^ (x >>> 15), x | 1);
			x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
			return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
		};
		const q = Array.from({ length: 256 }, (_, i) => i);
		for (let i = 255; i > 0; i--) {
			const j = Math.floor(rnd() * (i + 1));
			[q[i], q[j]] = [q[j], q[i]];
		}
		for (let i = 0; i < 512; i++) this.p[i] = q[i & 255];
	}

	at(x: number, y: number): number {
		const xi = Math.floor(x);
		const yi = Math.floor(y);
		const xf = x - xi;
		const yf = y - yi;
		const X = xi & 255;
		const Y = yi & 255;
		const p = this.p;
		const g = (h: number, u: number, v: number) => ((h & 1) ? -u : u) + ((h & 2) ? -v : v);
		const f = (v: number) => v * v * v * (v * (v * 6 - 15) + 10);
		const u = f(xf);
		const v = f(yf);
		const a = g(p[p[X] + Y], xf, yf);
		const b = g(p[p[X + 1] + Y], xf - 1, yf);
		const c = g(p[p[X] + Y + 1], xf, yf - 1);
		const d = g(p[p[X + 1] + Y + 1], xf - 1, yf - 1);
		return (a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v) * 0.5;
	}
}

const smoothstep = (a: number, b: number, x: number) => {
	const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
	return t * t * (3 - 2 * t);
};

// The heights outside the map, in meters (x east, y north, the map from 0 to its size).
export class OutsideField {
	readonly w: number;
	readonly h: number;
	private noise: Noise;
	private octaves: number;

	constructor(private t: Terrain, readonly ranges: Float32Array, readonly shape: OutsideShape) {
		this.w = (t.ncols - 1) * t.cell;
		this.h = (t.nrows - 1) * t.cell;
		this.noise = new Noise(shape.seed);
		// Octaves to about 30 m: smaller hills do not show far away.
		this.octaves = Math.max(1, Math.min(8, Math.ceil(Math.log2(Math.max(shape.hill, 60) / 30))));
	}

	// The distance outside the map (0 inside), as the rings of the mesh: the larger of the x and the y distance.
	offset(x: number, y: number): number {
		return Math.max(0, -x, x - this.w, -y, y - this.h);
	}

	// The border point for a point outside: the point at the same part of the side of its ring.
	border(x: number, y: number): [number, number] {
		const d = this.offset(x, y);
		if (d <= 0) return [x, y];
		const dx = Math.max(0, -x, x - this.w);
		const dy = Math.max(0, -y, y - this.h);
		if (dy >= dx) return [((x + d) / (this.w + 2 * d)) * this.w, y < 0 ? 0 : this.h];
		return [x < 0 ? 0 : this.w, ((y + d) / (this.h + 2 * d)) * this.h];
	}

	// The map height with bilinear interpolation, clamped to the map.
	edgeHeight(x: number, y: number): number {
		const t = this.t;
		const fx = Math.min(t.ncols - 1, Math.max(0, x / t.cell));
		const fy = Math.min(t.nrows - 1, Math.max(0, y / t.cell));
		const x0 = Math.min(Math.floor(fx), t.ncols - 2);
		const y0 = Math.min(Math.floor(fy), t.nrows - 2);
		const ax = fx - x0;
		const ay = fy - y0;
		return (cellHeight(t, x0, y0) * (1 - ax) + cellHeight(t, x0 + 1, y0) * ax) * (1 - ay) + (cellHeight(t, x0, y0 + 1) * (1 - ax) + cellHeight(t, x0 + 1, y0 + 1) * ax) * ay;
	}

	// Noise from 0 to 1.
	hills(x: number, y: number): number {
		let f = 1 / Math.max(1, this.shape.hill);
		let amp = 1;
		let sum = 0;
		let norm = 0;
		for (let o = 0; o < this.octaves; o++) {
			// A different offset for each octave, so that the octaves do not line up at the origin.
			sum += amp * this.noise.at(x * f + o * 31.7, y * f - o * 17.3);
			norm += amp;
			amp *= this.shape.rough;
			f *= 2;
		}
		return 0.5 + 0.5 * Math.tanh((sum / norm) * 2.5);
	}

	// The low and the high height of the rays at the direction of the point from the map center (linear between two rays).
	range(x: number, y: number): [number, number] {
		const a = Math.atan2(y - this.h / 2, x - this.w / 2);
		const f = (((a / (2 * Math.PI)) * RAYS) % RAYS + RAYS) % RAYS;
		const k0 = Math.floor(f) % RAYS;
		const k1 = (k0 + 1) % RAYS;
		const u = f - Math.floor(f);
		const r = this.ranges;
		return [r[2 * k0] * (1 - u) + r[2 * k1] * u, r[2 * k0 + 1] * (1 - u) + r[2 * k1 + 1] * u];
	}

	heightAt(x: number, y: number): number {
		const [bx, by] = this.border(x, y);
		const e = this.edgeHeight(bx, by);
		if (!this.shape.synth) return e;
		const d = this.offset(x, y);
		const w = smoothstep(0, Math.max(1, this.shape.blend), d);
		if (w <= 0) return e;
		const [lo, hi] = this.range(x, y);
		return e + (lo + (hi - lo) * this.hills(x, y) - e) * w;
	}
}

// The ring mesh around the map out to `far` meters: rings at growing distances, each with `side` points on each side.
// Ring 0 is a skirt 20 m below the border (it hides gaps to the terrain mesh), ring 1 is the border.
// position: x, height, y (local meters, not Three.js axes). The faces are counterclockwise from above (x east, y north).
export function ringMesh(f: OutsideField, far: number, side: number, near: number): { position: Float32Array; index: Uint32Array } {
	const dists = [0];
	let step = Math.max(2, near);
	while (dists[dists.length - 1] < far) {
		dists.push(Math.min(far, dists[dists.length - 1] + step));
		step *= 1.15;
	}
	const per = side * 4;
	const rows = dists.length + 1;
	const position = new Float32Array(rows * per * 3);
	for (let r = 0; r < rows; r++) {
		const d = dists[Math.max(0, r - 1)];
		const [w, h] = [f.w + 2 * d, f.h + 2 * d];
		for (let j = 0; j < per; j++) {
			const s = Math.floor(j / side);
			const u = (j % side) / side;
			// The sides counterclockwise: south (to the east), east (to the north), north (to the west), west (to the south).
			const x = [-d + u * w, f.w + d, f.w + d - u * w, -d][s];
			const y = [-d, -d + u * h, f.h + d, f.h + d - u * h][s];
			const z = r === 0 ? f.edgeHeight(x, y) - 20 : f.heightAt(x, y);
			position.set([x, z, y], (r * per + j) * 3);
		}
	}
	const index = new Uint32Array((rows - 1) * per * 6);
	let n = 0;
	for (let r = 0; r + 1 < rows; r++) {
		for (let j = 0; j < per; j++) {
			const a = r * per + j;
			const b = r * per + ((j + 1) % per);
			const c = (r + 1) * per + ((j + 1) % per);
			const d = (r + 1) * per + j;
			// Along the ring is counterclockwise around the map, the next ring is farther out: a, c, b is counterclockwise.
			index.set([a, c, b, a, d, c], n);
			n += 6;
		}
	}
	return { position, index };
}

// ---- Satout tint ----

// The tint of the satout image: gain of each color, brightness, saturation (1: no change), and hue rotation in degrees.
// The tint works on linear colors (after the sRGB decode). The 3D view and the saved image use the same matrix.
export interface Tint {
	gain: [number, number, number];
	bright: number;
	sat: number;
	hue: number;
}

export const NO_TINT: Tint = { gain: [1, 1, 1], bright: 1, sat: 1, hue: 0 };

const LUMA = [0.2126, 0.7152, 0.0722];

// The tint as one matrix (row-major, 9 values): brightness x saturation x hue x gain.
export function tintMatrix(t: Tint): number[] {
	const a = (t.hue * Math.PI) / 180;
	const [c, s] = [Math.cos(a), Math.sin(a)];
	const k = 1 / Math.sqrt(3);
	// Rotation about the grey axis (1, 1, 1) / sqrt(3) (Rodrigues).
	const hue = [
		c + (1 - c) / 3, (1 - c) / 3 - k * s, (1 - c) / 3 + k * s,
		(1 - c) / 3 + k * s, c + (1 - c) / 3, (1 - c) / 3 - k * s,
		(1 - c) / 3 - k * s, (1 - c) / 3 + k * s, c + (1 - c) / 3,
	];
	const sat = Array.from({ length: 9 }, (_, i) => (Math.floor(i / 3) === i % 3 ? t.sat : 0) + (1 - t.sat) * LUMA[i % 3]);
	const mul = (x: number[], y: number[]) => Array.from({ length: 9 }, (_, i) => {
		const [r, col] = [Math.floor(i / 3), i % 3];
		return x[r * 3] * y[col] + x[r * 3 + 1] * y[3 + col] + x[r * 3 + 2] * y[6 + col];
	});
	const gain = [t.gain[0], 0, 0, 0, t.gain[1], 0, 0, 0, t.gain[2]];
	return mul(sat, mul(hue, gain)).map((v) => v * t.bright);
}

export function tintMatrix3(t: Tint): Matrix3 {
	const m = tintMatrix(t);
	return new Matrix3().set(m[0], m[1], m[2], m[3], m[4], m[5], m[6], m[7], m[8]);
}

export const toLinear = (v: number) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
export const toSrgb = (v: number) => (v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055);

// Tint RGBA pixels (sRGB bytes). The alpha stays.
export function tintPixels(src: Uint8Array, t: Tint): Uint8Array {
	const m = tintMatrix(t);
	const lin = Float32Array.from({ length: 256 }, (_, i) => toLinear(i / 255));
	// sRGB bytes of 4096 linear steps (finer than one byte in the dark part).
	const enc = Uint8Array.from({ length: 4097 }, (_, i) => Math.round(toSrgb(i / 4096) * 255));
	const out = new Uint8Array(src.length);
	for (let i = 0; i < src.length; i += 4) {
		const [r, g, b] = [lin[src[i]], lin[src[i + 1]], lin[src[i + 2]]];
		for (let k = 0; k < 3; k++) {
			const v = m[k * 3] * r + m[k * 3 + 1] * g + m[k * 3 + 2] * b;
			out[i + k] = enc[Math.round(Math.min(1, Math.max(0, v)) * 4096)];
		}
		out[i + 3] = src[i + 3];
	}
	return out;
}

// Decode the largest mipmap of a DXT1 or DXT5 texture to RGBA bytes.
export function decodeDxt(data: Uint8Array, w: number, h: number, dxt5: boolean): Uint8Array {
	const out = new Uint8Array(w * h * 4);
	const bs = dxt5 ? 16 : 8;
	const col = (v: number) => [((v >> 11) & 31) * 255 / 31, ((v >> 5) & 63) * 255 / 63, (v & 31) * 255 / 31];
	let o = 0;
	for (let by = 0; by < h; by += 4) {
		for (let bx = 0; bx < w; bx += 4, o += bs) {
			const c = o + (dxt5 ? 8 : 0);
			const c0 = data[c] | (data[c + 1] << 8);
			const c1 = data[c + 2] | (data[c + 3] << 8);
			const [a, b] = [col(c0), col(c1)];
			const four = c0 > c1 || dxt5;
			const p = [a, b, four ? a.map((v, i) => (2 * v + b[i]) / 3) : a.map((v, i) => (v + b[i]) / 2), four ? a.map((v, i) => (v + 2 * b[i]) / 3) : [0, 0, 0]];
			const bits = (data[c + 4] | (data[c + 5] << 8) | (data[c + 6] << 16) | (data[c + 7] << 24)) >>> 0;
			// DXT5 alpha: two end values and 3-bit indices.
			let alpha: number[] | null = null;
			let abits = 0n;
			if (dxt5) {
				const [a0, a1] = [data[o], data[o + 1]];
				alpha = a0 > a1 ? [a0, a1, ...[1, 2, 3, 4, 5, 6].map((i) => ((7 - i) * a0 + i * a1) / 7)] : [a0, a1, ...[1, 2, 3, 4].map((i) => ((5 - i) * a0 + i * a1) / 5), 0, 255];
				for (let i = 0; i < 6; i++) abits |= BigInt(data[o + 2 + i]) << BigInt(8 * i);
			}
			for (let i = 0; i < 16; i++) {
				const [x, y] = [bx + (i & 3), by + (i >> 2)];
				if (x >= w || y >= h) continue;
				const q = (y * w + x) * 4;
				const v = p[(bits >>> (2 * i)) & 3];
				out[q] = Math.round(v[0]);
				out[q + 1] = Math.round(v[1]);
				out[q + 2] = Math.round(v[2]);
				out[q + 3] = alpha ? Math.round(alpha[Number((abits >> BigInt(3 * i)) & 7n)]) : (!four && ((bits >>> (2 * i)) & 3) === 3 ? 0 : 255);
			}
		}
	}
	return out;
}

// The mean linear color of RGBA pixels (sRGB bytes).
export function meanLinear(px: Uint8Array): [number, number, number] {
	const lin = Float32Array.from({ length: 256 }, (_, i) => toLinear(i / 255));
	const s = [0, 0, 0];
	for (let i = 0; i < px.length; i += 4) for (let k = 0; k < 3; k++) s[k] += lin[px[i + k]];
	const n = Math.max(1, px.length / 4);
	return [s[0] / n, s[1] / n, s[2] / n];
}

// One sample of the view for the match: the color (linear), the distance from the camera, and the side of the map border.
export interface ViewSample {
	rgb: [number, number, number];
	dist: number;
	inside: boolean;
}

// The color gain that makes the outside ground look like the map ground in the view. The samples go in distance bins (8 for each
// factor of 10). Only bins with samples on both sides count, so the haze is about the same on the two sides.
// Null when no bin has samples on both sides.
export function matchGain(samples: ViewSample[]): { gain: [number, number, number]; inside: number; outside: number } | null {
	const bins = new Map<number, { i: number[]; o: number[]; ni: number; no: number }>();
	for (const s of samples) {
		const k = Math.floor(Math.log10(Math.max(1, s.dist)) * 8);
		let b = bins.get(k);
		if (!b) bins.set(k, (b = { i: [0, 0, 0], o: [0, 0, 0], ni: 0, no: 0 }));
		const [sum, key] = s.inside ? [b.i, "ni" as const] : [b.o, "no" as const];
		for (let c = 0; c < 3; c++) sum[c] += s.rgb[c];
		b[key]++;
	}
	const a = [0, 0, 0];
	const z = [0, 0, 0];
	let [ni, no] = [0, 0];
	for (const b of bins.values()) {
		if (!b.ni || !b.no) continue;
		const w = Math.min(b.ni, b.no);
		for (let c = 0; c < 3; c++) {
			a[c] += (w * b.i[c]) / b.ni;
			z[c] += (w * b.o[c]) / b.no;
		}
		ni += b.ni;
		no += b.no;
	}
	if (!ni || !no) return null;
	return { gain: [a[0] / Math.max(1e-6, z[0]), a[1] / Math.max(1e-6, z[1]), a[2] / Math.max(1e-6, z[2])], inside: ni, outside: no };
}
