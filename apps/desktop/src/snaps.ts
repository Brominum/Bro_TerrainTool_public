// Snap points of modular pieces (snap_N selections, see building.rs). A moving piece snaps when one of its points comes within the
// snap distance of a point of a placed piece of the same kit. The kit is the model file name up to its second "_" ("bro_mwh_wall_4m"
// gives "bro_mwh"): the pieces of one mod kit share it, other models do not.
// shortcut: the kit comes from the file name, not from the config base class. Use the config classes if a kit has other names.

// The kit of a model (lower case).
export function kit(model: string): string {
	const base = model.split(/[\\/]/).pop()!.replace(/\.p3d$/i, "").toLowerCase();
	const parts = base.split("_");
	return parts.length >= 3 ? `${parts[0]}_${parts[1]}` : base;
}

// A point of model space ([x, y, z]: right, up, front) in local meters ([east, north, up]) for the transform t[i..i+12].
export function snapWorld(t: ArrayLike<number>, i: number, p: number[]): number[] {
	return [t[i + 9] + t[i] * p[0] + t[i + 3] * p[1] + t[i + 6] * p[2], t[i + 11] + t[i + 2] * p[0] + t[i + 5] * p[1] + t[i + 8] * p[2], t[i + 10] + t[i + 1] * p[0] + t[i + 4] * p[1] + t[i + 7] * p[2]];
}

// The move [east, north, up] that puts the nearest pair (a moving point and a fixed point of the same kit) together, when they are
// nearer than `dist` meters (in 3D). `moving` and `fixed`: points with their kit.
export function snapMove(moving: { p: number[]; kit: string }[], fixed: { p: number[]; kit: string }[], dist: number): number[] | null {
	let best: number[] | null = null;
	let d = dist;
	for (const m of moving) {
		for (const f of fixed) {
			if (f.kit !== m.kit) continue;
			const k = Math.hypot(f.p[0] - m.p[0], f.p[1] - m.p[1], f.p[2] - m.p[2]);
			if (k < d) [best, d] = [[f.p[0] - m.p[0], f.p[1] - m.p[1], f.p[2] - m.p[2]], k];
		}
	}
	return best;
}
