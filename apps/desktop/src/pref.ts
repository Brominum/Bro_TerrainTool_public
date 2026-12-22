// Settings of this PC (not of the project).
export const pref = (k: string, d: string) => {
	try {
		return localStorage.getItem(`terrainTool.${k}`) ?? d;
	} catch {
		return d;
	}
};
export const setPref = (k: string, v: string) => {
	try {
		localStorage.setItem(`terrainTool.${k}`, v);
	} catch {
		// The setting is not kept.
	}
};
