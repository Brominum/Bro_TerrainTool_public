// Model tree of the model browser: source (the first folder of the game path, for example a3 or bromine), then the editor category,
// then the editor subcategory, then one row for each class (display name, class name, model). The vanilla classes come from the
// built-in index (vanilla.json, made with the `catalog` tool from P:\a3); the classes of mod folders come from the model scan.
// Models without a class go into "No class", then their folders. Only models of the model folders show.
// A model key is the file name without .p3d in lower case. When a file name is in more than one folder (some vanilla rocks are
// different models with the same file name), each file is one model and its key is its game path (see objdb.rs, `listed`).
export interface Catalog {
	cats: Record<string, string>;
	subs: Record<string, string>;
	// Class name, display name, category key, subcategory key, model game path.
	entries: string[][];
	// The classes that the model list does not show (hidden classes, units, vehicles): class name, model game path, and base class (see
	// catalog.rs). Only the mission import uses them.
	classes?: string[][];
	// Model key and kind (tree, bush, rock) from the `map` property of the P3D. Only the vanilla index has it (catalog tool).
	kinds?: Record<string, string>;
}

export type Kind = "tree" | "bush" | "rock";
const SUB_KIND: Record<string, Kind> = { edsubcat_trees: "tree", edsubcat_bushes: "bush", edsubcat_rocks: "rock" };

// The kind of each model key, for the Trees, Bushes, and Rocks filters. First the `map` property (vanilla index), then the editor
// subcategory of a class (edsubcat_trees, edsubcat_bushes, edsubcat_rocks). A mod model without a class and without a kind gets the
// name prefix: t_ is a tree, b_ is a bush. Vanilla models do not use the prefix (b_ is also a backpack).
// shortcut: mod models do not give their `map` property (the scan does not read each P3D). Read it in the scan if mod plants are wrong.
// shortcut: the files of a name that is in more than one folder all get the kind of the name (the index has one kind for each name).
export function modelKinds(keys: string[], paths: string[], catalogs: Catalog[]): Map<string, Kind> {
	const out = new Map<string, Kind>();
	for (const c of catalogs) for (const [k, v] of Object.entries(c.kinds ?? {})) out.set(k, v as Kind);
	const classed = new Set<string>();
	for (const c of catalogs) {
		for (const [, , , sk, model] of c.entries) {
			const key = stem(model);
			classed.add(key);
			if (SUB_KIND[sk] && !out.has(key)) out.set(key, SUB_KIND[sk]);
		}
	}
	keys.forEach((key, i) => {
		const name = stem(key);
		const kind = out.get(name);
		if (kind) {
			out.set(key, kind);
			return;
		}
		if (classed.has(name) || /^a3[\\/]/i.test(paths[i] ?? "")) return;
		if (name.startsWith("t_")) out.set(key, "tree");
		else if (name.startsWith("b_")) out.set(key, "bush");
	});
	return out;
}

export interface Leaf {
	// Model key (the file name without .p3d in lower case, or the game path: see the top of this file), the class name ("" without a
	// class), the display name, and the text for the search.
	key: string;
	cls: string;
	name: string;
	find: string;
}

// A ruin: "ruin" is in the class name, or in the file name of a model without a class (the Hide ruins checkbox).
export const isRuin = (l: Leaf) => /ruin/i.test(l.cls || stem(l.key));

export interface Branch {
	id: string;
	label: string;
	branches: Branch[];
	leaves: Leaf[];
}

export const NO_CLASS = "No class";

// A readable name from a key without a display name: edcat_structures_altis gives "Structures altis".
const readable = (k: string) => {
	const s = k.replace(/^(edcat|edsubcat)_/, "").replace(/_/g, " ");
	return s ? s[0].toUpperCase() + s.slice(1) : "Other";
};
export const stem = (p: string) => p.split(/[\\/]/).pop()!.replace(/\.p3d$/i, "").toLowerCase();

// The model keys for the file names of a recipe or a preset. When a file name is in more than one folder, its keys are game paths, and
// the file name alone gives any of the files (t_fagus2f.p3d is in a3\vegetation_f_enoch and in the Arma 2 folder ca\plants2). Then the
// name gets the key of the vanilla file (a3). All other names and game paths stay as they are.
export function vanillaKeys(names: string[], keys: Set<string>): string[] {
	const plain = names.filter((n) => !/[\\/]/.test(n) && !keys.has(n.toLowerCase())).map(stem);
	if (!plain.length) return names;
	const found = new Map<string, string>();
	for (const k of keys) if (/(^|\\)a3\\/.test(k) && plain.includes(stem(k))) found.set(stem(k), k);
	return names.map((n) => (/[\\/]/.test(n) || keys.has(n.toLowerCase()) ? n : (found.get(stem(n)) ?? n)));
}

// The function that gives the model key of the model path of a class (undefined: the model is not in the model list).
// More than one key for a file name: the file name is in more than one folder, and the keys are game paths. Then the key is the
// file with the game path of the class, else the file whose path ends with it (a model folder that is not at the root of the
// drive), else the first file with the name.
export function keyFinder(keys: string[]): (model: string) => string | undefined {
	const byName = new Map<string, string[]>();
	for (const k of keys) byName.set(stem(k), [...(byName.get(stem(k)) ?? []), k]);
	return (model) => {
		const list = byName.get(stem(model));
		if (!list || list.length === 1) return list?.[0];
		const want = model.replace(/\//g, "\\").replace(/^\\+/, "").toLowerCase();
		return list.find((k) => k === want) ?? list.find((k) => k.endsWith(`\\${want}`)) ?? list[0];
	};
}

export function buildTree(keys: string[], paths: string[], catalogs: Catalog[]): Branch {
	const root: Branch = { id: "", label: "", branches: [], leaves: [] };
	const node = (parent: Branch, label: string): Branch => {
		let b = parent.branches.find((x) => x.label === label);
		if (!b) parent.branches.push((b = { id: `${parent.id}/${label}`, label, branches: [], leaves: [] }));
		return b;
	};
	const keyOf = keyFinder(keys);
	const classed = new Set<string>();
	const cat = (k: string) => catalogs.find((c) => c.cats[k])?.cats[k] ?? readable(k);
	const sub = (k: string) => (k ? (catalogs.find((c) => c.subs[k])?.subs[k] ?? readable(k)) : "Other");
	for (const c of catalogs) {
		for (const [cls, name, ck, sk, model] of c.entries) {
			const key = keyOf(model);
			if (!key) continue;
			classed.add(key);
			node(node(node(root, model.split(/[\\/]/)[0]), cat(ck)), sub(sk)).leaves.push({ key, cls, name, find: `${name} ${cls} ${key}`.toLowerCase() });
		}
	}
	keys.forEach((key, i) => {
		if (classed.has(key)) return;
		const parts = (paths[i] || key).split(/[\\/]/);
		let b = node(node(root, parts.length > 1 ? parts[0] : "Other"), NO_CLASS);
		for (const f of parts.slice(1, -1)) b = node(b, f);
		b.leaves.push({ key, cls: "", name: stem(key), find: key });
	});
	const sort = (b: Branch) => {
		// "No class" goes after the categories.
		b.branches.sort((x, y) => (x.label === NO_CLASS ? 1 : 0) - (y.label === NO_CLASS ? 1 : 0) || x.label.localeCompare(y.label));
		b.leaves.sort((x, y) => x.name.localeCompare(y.name));
		b.branches.forEach(sort);
	};
	sort(root);
	return root;
}

export interface Row {
	depth: number;
	branch?: Branch;
	// The number of leaves under the branch that pass the filter.
	count?: number;
	leaf?: Leaf;
	open?: boolean;
}

// The rows to show: the open branches, or with a search, all branches with a match (open). `ok` filters the leaves (kind, ruins).
// At most `limit` leaves show. `leaves` is the order of the shown leaves (for Shift+click).
export function treeRows(root: Branch, open: Set<string>, ok: (l: Leaf) => boolean, search: string, limit: number): { rows: Row[]; leaves: Leaf[]; more: boolean } {
	const words = search.trim().toLowerCase().split(/\s+/).filter(Boolean);
	const pass = (l: Leaf) => ok(l) && words.every((w) => l.find.includes(w));
	const counts = new Map<Branch, number>();
	const count = (b: Branch): number => {
		let n = counts.get(b);
		if (n === undefined) counts.set(b, (n = b.leaves.filter(pass).length + b.branches.reduce((s, x) => s + count(x), 0)));
		return n;
	};
	const rows: Row[] = [];
	const leaves: Leaf[] = [];
	let more = false;
	const walk = (b: Branch, depth: number) => {
		for (const x of b.branches) {
			const n = count(x);
			if (!n) continue;
			const isOpen = words.length > 0 || open.has(x.id);
			rows.push({ depth, branch: x, count: n, open: isOpen });
			if (isOpen) walk(x, depth + 1);
		}
		for (const l of b.leaves) {
			if (!pass(l)) continue;
			if (leaves.length >= limit) {
				more = true;
				return;
			}
			rows.push({ depth, leaf: l });
			leaves.push(l);
		}
	};
	walk(root, 0);
	return { rows, leaves, more };
}
