// The full resolution satellite window around the camera (App.tsx, Viewer.setSatNear and Viewer.moveSatNear). Pure functions.
// The start (pixels) of the full resolution window on one axis: the camera at p, the window size w, the image size size, the start now.
// The start stays while the camera is less than a quarter of the window from the place where it wants the window (the window cut to
// the image). Else the start goes to that place, in steps of a quarter of the window, so that a move loads strips of a quarter at least.
export function nearMove(p: number, w: number, size: number, now?: number): number {
	const step = Math.max(1, Math.floor(w / 4));
	const want = Math.max(0, Math.min(size - w, p - w / 2));
	if (now !== undefined && Math.abs(want - now) < step) return now;
	return Math.max(0, Math.min(size - w, Math.round(want / step) * step));
}

// The parts of the new window b that are not in the old window a (x, y, w, h in pixels, the same size): a strip at the side and a strip
// at the top or bottom. Null when the windows do not overlap (then all of b loads).
export function nearStrips(a: number[], b: number[]): { x: number; y: number; w: number; h: number }[] | null {
	const [w, h] = [b[2], b[3]];
	const [dx, dy] = [b[0] - a[0], b[1] - a[1]];
	if (Math.abs(dx) >= w || Math.abs(dy) >= h) return null;
	const out: { x: number; y: number; w: number; h: number }[] = [];
	// The columns of b that are not in a, all rows of b.
	if (dx > 0) out.push({ x: a[0] + w, y: b[1], w: dx, h });
	if (dx < 0) out.push({ x: b[0], y: b[1], w: -dx, h });
	// The rows of b that are not in a, only the columns of b that are in a.
	const [cx, cw] = [Math.max(a[0], b[0]), w - Math.abs(dx)];
	if (dy > 0) out.push({ x: cx, y: a[1] + h, w: cw, h: dy });
	if (dy < 0) out.push({ x: cx, y: b[1], w: cw, h: -dy });
	return out;
}
