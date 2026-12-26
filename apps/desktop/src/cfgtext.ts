// Config text (config.cpp) reader and editor. The editor changes only the parts that it must change. All other text (comments,
// preprocessor lines, macros, the order and the format of the user) stays the same.
// The reader is tolerant: a statement that it does not know (for example a macro call) becomes an "other" node and stays in the text.
// The reader does not expand #include and #define (ConfigDoc puts the #include files into the text, see cfginclude.ts). Values from a
// macro are raw text.
// Positions are indexes in the JavaScript string.

// A parsed value: a string, a number, an array, or raw text (an expression, a macro, or a word without quotes).
export type CfgValue = string | number | CfgValue[] | { raw: string };

export interface CfgNode {
	kind: "class" | "value" | "extern" | "delete" | "other";
	name: string;
	// The statement: from its first character to after its ";" (after the "}" when the ";" is not there).
	start: number;
	end: number;
	// The position of the name (for a rename).
	nameStart: number;
	nameEnd: number;
	// Class: the parent class ("" for none), the index after "{", the index of "}", and the entries.
	parent?: string;
	open?: number;
	close?: number;
	children?: CfgNode[];
	// Value: "name[]" is an array, "+=" appends. The value text is from vStart to vEnd.
	array?: boolean;
	append?: boolean;
	vStart?: number;
	vEnd?: number;
	value?: CfgValue;
}

export interface CfgDoc {
	text: string;
	root: CfgNode;
	// Problems of the text (for example a "}" that is missing). The tree has the parts before the problem.
	errors: string[];
}

const IDENT = /[A-Za-z0-9_]/;
const NUMBER = /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i;

class Reader {
	i = 0;
	errors: string[] = [];
	constructor(readonly s: string) {}

	// Skip spaces, comments, and preprocessor lines (a "#" as the first character of a line, with "\" at the end for more lines).
	ws() {
		const s = this.s;
		for (;;) {
			const c = s[this.i];
			if (c === undefined) return;
			if (c === " " || c === "\t" || c === "\r" || c === "\n" || c === "﻿") this.i++;
			else if (c === "/" && s[this.i + 1] === "/") this.toEol();
			else if (c === "/" && s[this.i + 1] === "*") {
				const e = s.indexOf("*/", this.i + 2);
				this.i = e < 0 ? s.length : e + 2;
			} else if (c === "#" && this.lineFirst()) {
				for (;;) {
					this.toEol();
					let k = this.i - 1;
					while (k >= 0 && (s[k] === "\n" || s[k] === "\r")) k--;
					if (s[k] !== "\\" || this.i >= s.length) break;
				}
			} else return;
		}
	}

	// Move to after the end of the line.
	private toEol() {
		const e = this.s.indexOf("\n", this.i);
		this.i = e < 0 ? this.s.length : e + 1;
	}

	private lineFirst(): boolean {
		for (let k = this.i - 1; k >= 0; k--) {
			const c = this.s[k];
			if (c === "\n") return true;
			if (c !== " " && c !== "\t") return false;
		}
		return true;
	}

	ident(): string {
		const a = this.i;
		while (this.i < this.s.length && IDENT.test(this.s[this.i])) this.i++;
		return this.s.slice(a, this.i);
	}

	// The entries of a class body, to the "}" of the class (nested) or to the end of the text.
	body(nested: boolean): CfgNode[] {
		const out: CfgNode[] = [];
		for (;;) {
			this.ws();
			const c = this.s[this.i];
			if (c === undefined) {
				if (nested) this.errors.push(`Line ${this.line(this.s.length)}: a "}" is missing at the end of the text`);
				return out;
			}
			if (c === "}") {
				if (nested) return out;
				this.errors.push(`Line ${this.line(this.i)}: a "}" without its class`);
				this.i++;
				continue;
			}
			if (c === ";") {
				this.i++;
				continue;
			}
			out.push(this.statement());
		}
	}

	private statement(): CfgNode {
		const s = this.s;
		const start = this.i;
		const word = this.ident();
		if (!word) return this.other(start);
		if (word === "class" || word === "delete") {
			this.ws();
			const nameStart = this.i;
			const name = this.ident();
			const nameEnd = this.i;
			if (!name) return this.other(start);
			if (word === "delete") {
				this.ws();
				if (s[this.i] === ";") this.i++;
				return { kind: "delete", name, start, end: this.i, nameStart, nameEnd };
			}
			this.ws();
			let parent = "";
			if (s[this.i] === ":") {
				this.i++;
				this.ws();
				parent = this.ident();
				this.ws();
			}
			if (s[this.i] === ";") {
				this.i++;
				return { kind: "extern", name, parent, start, end: this.i, nameStart, nameEnd };
			}
			if (s[this.i] !== "{") {
				this.errors.push(`Line ${this.line(this.i)}: "{" or ";" expected after class ${name}`);
				return this.other(start);
			}
			const open = ++this.i;
			const children = this.body(true);
			const close = this.i;
			let end = close;
			if (s[this.i] === "}") {
				this.i++;
				end = this.i;
				const back = this.i;
				this.ws();
				if (s[this.i] === ";") end = ++this.i;
				else {
					this.errors.push(`Line ${this.line(back)}: a ";" is missing after the "}" of class ${name}`);
					this.i = back;
				}
			}
			return { kind: "class", name, parent, start, end, nameStart, nameEnd, open, close, children };
		}
		const nameEnd = this.i;
		this.ws();
		let array = false;
		if (s[this.i] === "[") {
			this.i++;
			this.ws();
			if (s[this.i] === "]") this.i++;
			array = true;
			this.ws();
		}
		let append = false;
		if (s[this.i] === "+" && s[this.i + 1] === "=") {
			append = true;
			this.i += 2;
		} else if (s[this.i] === "=") this.i++;
		else return this.other(start);
		this.ws();
		const vStart = this.i;
		const value = this.value(true);
		let vEnd = this.i;
		while (vEnd > vStart && /\s/.test(s[vEnd - 1])) vEnd--;
		this.ws();
		if (s[this.i] === ";") this.i++;
		else this.errors.push(`Line ${this.line(vEnd)}: a ";" is missing after ${word}`);
		return { kind: "value", name: word, start, end: Math.max(this.i, vEnd), nameStart: start, nameEnd, array, append, vStart, vEnd, value };
	}

	// A statement that the reader does not know: to the next ";" (or the end of the line, or a "}" of the class), with balanced
	// brackets and strings.
	private other(start: number): CfgNode {
		const s = this.s;
		this.i = start;
		let depth = 0;
		while (this.i < s.length) {
			const c = s[this.i];
			if (c === '"' || c === "'") {
				this.string();
				continue;
			}
			if (c === "(" || c === "{" || c === "[") depth++;
			else if (c === ")" || c === "]" || (c === "}" && depth > 0)) depth--;
			else if (depth === 0 && (c === "}" || c === "\n")) break;
			else if (depth === 0 && c === ";") {
				this.i++;
				break;
			}
			this.i++;
		}
		if (this.i === start) this.i++;
		let end = this.i;
		while (end > start && /\s/.test(s[end - 1])) end--;
		return { kind: "other", name: "", start, end, nameStart: start, nameEnd: start };
	}

	// A string in quotes. Two quotes in the string are one quote.
	private string(): string {
		const s = this.s;
		const q = s[this.i++];
		let out = "";
		while (this.i < s.length) {
			const c = s[this.i++];
			if (c === q) {
				if (s[this.i] === q) {
					out += q;
					this.i++;
					continue;
				}
				return out;
			}
			out += c;
		}
		return out;
	}

	// A value: a string, an array, or the text to the next ";" (top) or "," or "}" (in an array).
	private value(top: boolean): CfgValue {
		const s = this.s;
		const c = s[this.i];
		if (c === "{") {
			this.i++;
			const items: CfgValue[] = [];
			for (;;) {
				this.ws();
				if (this.i >= s.length) return items;
				if (s[this.i] === "}") {
					this.i++;
					return items;
				}
				if (s[this.i] === ",") {
					this.i++;
					continue;
				}
				items.push(this.value(false));
			}
		}
		const a = this.i;
		if (c === '"' || c === "'") {
			const str = this.string();
			const back = this.i;
			this.ws();
			// A string with more text after it (for example a macro) is raw text.
			if (this.i < s.length && !(top ? ";" : ",}").includes(s[this.i])) {
				this.i = back;
				return this.raw(a, top);
			}
			this.i = back;
			return str;
		}
		return this.raw(a, top);
	}

	private raw(a: number, top: boolean): CfgValue {
		const s = this.s;
		let depth = 0;
		while (this.i < s.length) {
			const c = s[this.i];
			if (c === '"' || c === "'") {
				this.string();
				continue;
			}
			if (c === "(" || c === "[") depth++;
			else if (c === ")" || c === "]") depth--;
			else if (depth <= 0 && (top ? c === ";" || c === "}" || c === "\n" : c === "," || c === "}")) break;
			this.i++;
		}
		const t = s.slice(a, this.i).trim();
		return NUMBER.test(t) ? Number(t) : { raw: t };
	}

	line(i: number): number {
		let n = 1;
		for (let k = 0; k < i && k < this.s.length; k++) if (this.s[k] === "\n") n++;
		return n;
	}
}

export function parse(text: string): CfgDoc {
	const r = new Reader(text);
	const children = r.body(false);
	return { text, root: { kind: "class", name: "", start: 0, end: text.length, nameStart: 0, nameEnd: 0, parent: "", open: 0, close: text.length, children }, errors: r.errors };
}

// A child of a class by name (the name match ignores case, as in the game). Kind "class" also finds extern classes when `extern` is true.
export function child(c: CfgNode | undefined, name: string, kind?: CfgNode["kind"]): CfgNode | undefined {
	const n = name.toLowerCase();
	return c?.children?.find((x) => x.name.toLowerCase() === n && (!kind || x.kind === kind));
}

// The class at a path of class names (classes with a body only).
export function classAt(doc: CfgDoc, path: string[]): CfgNode | undefined {
	let c: CfgNode | undefined = doc.root;
	for (const p of path) c = child(c, p, "class");
	return c;
}

export const classes = (c: CfgNode | undefined): CfgNode[] => c?.children?.filter((x) => x.kind === "class") ?? [];

// The numbers of an array value (other items become NaN).
export function numsOf(v: CfgValue | undefined): number[] | undefined {
	if (!Array.isArray(v)) return typeof v === "number" ? [v] : undefined;
	return v.map((x) => (typeof x === "number" ? x : NaN));
}

export const strOf = (v: CfgValue | undefined): string | undefined => (typeof v === "string" ? v : undefined);

// A number in the config: at most `d` decimals, no trailing zeros, no exponent for normal map values.
export function fmtNum(n: number, d = 2): string {
	if (!Number.isFinite(n)) return "0";
	const v = Number(n.toFixed(d));
	return String(Object.is(v, -0) ? 0 : v);
}

// A string in quotes. A quote in the string becomes two quotes.
export const fmtStr = (s: string) => `"${s.replace(/"/g, '""')}"`;

// The line end at position i: CR LF or LF, as the line before it (or the next line). The text can have both: config.cpp and its #include
// files (see cfginclude.ts) can have different line ends.
export function eolAt(text: string, i = text.length): string {
	let k = text.lastIndexOf("\n", i - 1);
	if (k < 0) k = text.indexOf("\n", i);
	return k > 0 && text[k - 1] === "\r" ? "\r\n" : "\n";
}

// The start of the line of position i.
export function lineStart(text: string, i: number): number {
	const k = text.lastIndexOf("\n", i - 1);
	return k + 1;
}

// The indent (tabs and spaces) of the line of position i.
export function indentAt(text: string, i: number): string {
	const a = lineStart(text, i);
	return /^[ \t]*/.exec(text.slice(a, i + 1))![0];
}

// The indent for the entries of a class: the indent of its first entry that starts a line, else the class indent and one tab. An entry that
// has no more indent than the class does not count (the text of an #include file).
export function childIndent(text: string, c: CfgNode): string {
	if (c.name === "") return "";
	const outer = indentAt(text, c.start);
	for (const x of c.children ?? []) {
		const ind = text.slice(lineStart(text, x.start), x.start);
		if (/^[ \t]*$/.test(ind) && ind.length > outer.length) return ind;
	}
	return outer + "\t";
}

// Put the indent before each line after the first one, and the line end of the text.
function block(lines: string, indent: string, eol: string): string {
	return lines
		.split("\n")
		.map((l, i) => (i === 0 || l === "" ? l : indent + l))
		.join(eol);
}

// Insert a statement (one or more lines with "\n" and the indent from the statement level) as the last entry of a class.
// The root (name "") gets it at the end of the text.
export function insert(text: string, c: CfgNode, stmt: string): string {
	const eol = eolAt(text, c.close!);
	const ind = childIndent(text, c);
	const body = ind + block(stmt, ind, eol);
	const kids = c.children ?? [];
	const close = c.close!;
	if (c.name === "") {
		const t = text.replace(/\s*$/, "");
		return `${t}${t ? eol : ""}${block(stmt, "", eol)}${eol}`;
	}
	const last = kids[kids.length - 1];
	const from = last ? last.end : c.open!;
	const nl = text.indexOf("\n", from);
	// The rest of the line after the last entry (or after "{") has only spaces or a comment, and the "}" is on a later line.
	if (nl >= 0 && nl < close && /^[ \t]*(\/\/.*|\/\*.*\*\/[ \t]*)?\r?$/.test(text.slice(from, nl))) {
		let at = nl + 1;
		// The last entry is in an #include file (see cfginclude.ts): the new entry goes after it, into the file of the class.
		for (let m; (m = /^\n?[ \t]*\/\*tt-end\*\/[ \t]*\r?\n/.exec(text.slice(at, close))); ) at += m[0].length;
		return text.slice(0, at) + body + eol + text.slice(at);
	}
	// "}" is on the same line: put the entries on their own lines.
	const outer = indentAt(text, c.start);
	return text.slice(0, from) + eol + body + eol + outer + text.slice(close);
}

// Replace a value text (the part after "=").
export function replaceValue(text: string, v: CfgNode, value: string): string {
	return text.slice(0, v.vStart!) + block(value, indentAt(text, v.start), eolAt(text, v.start)) + text.slice(v.vEnd!);
}

// Remove a statement. When it has its own lines, the lines go too.
export function remove(text: string, n: CfgNode): string {
	let a = n.start;
	let b = n.end;
	const ls = lineStart(text, a);
	if (/^[ \t]*$/.test(text.slice(ls, a))) {
		const nl = text.indexOf("\n", b);
		const tail = text.slice(b, nl < 0 ? text.length : nl);
		if (/^[ \t]*\r?$/.test(tail)) {
			a = ls;
			b = nl < 0 ? text.length : nl + 1;
		}
	}
	return text.slice(0, a) + text.slice(b);
}

export const rename = (text: string, n: CfgNode, name: string) => text.slice(0, n.nameStart) + name + text.slice(n.nameEnd);

// Set a value of a class: replace the value text, or add the statement `name = value;` (`name[] = value;` for an array).
export function setValue(text: string, c: CfgNode, name: string, value: string, array = value.startsWith("{")): string {
	const v = child(c, name, "value");
	if (v) return replaceValue(text, v, value);
	return insert(text, c, `${name}${array ? "[]" : ""} = ${value};`);
}

// The format of the classes in the text: "{" on its own line (as the vanilla configs) or on the line of the class.
export function allman(doc: CfgDoc): boolean {
	let own = 0;
	let same = 0;
	const walk = (c: CfgNode) => {
		for (const x of c.children ?? []) {
			if (x.kind !== "class") continue;
			const gap = doc.text.slice(x.nameEnd, x.open! - 1);
			if (gap.includes("\n")) own++;
			else same++;
			walk(x);
		}
	};
	walk(doc.root);
	return own >= same;
}

// The text of a new class. `body` has the entries, one on each line ("\n" between them, indent from the class level).
export function classText(name: string, parent: string, body: string[], own: boolean): string {
	const head = `class ${name}${parent ? `: ${parent}` : ""}`;
	const inner = body.flatMap((l) => l.split("\n")).map((l) => (l ? `\t${l}` : l));
	return `${head}${own ? "\n{" : " {"}\n${inner.join("\n")}${inner.length ? "\n" : ""}};`;
}

// A class text of a vanilla config ("{" on its own line) in the format of a text with "{" on the line of the class (see allman).
export const restyle = (src: string, own: boolean) => (own ? src : src.replace(/^([ \t]*class[^\n{;]*?)[ \t]*\r?\n[ \t]*\{/gm, "$1 {"));

// Remove the indent of the first line from all lines (a class copied from another file).
export function dedent(src: string): string {
	const lines = src.split(/\r?\n/);
	const ind = lines.slice(1).reduce((m, l) => {
		if (!l.trim()) return m;
		const n = /^[ \t]*/.exec(l)![0];
		return m === null || n.length < m.length ? n : m;
	}, null as string | null);
	return lines.map((l, i) => (i && ind && l.startsWith(ind) ? l.slice(ind.length) : l)).join("\n");
}

// Line diff of two texts (Myers), for the save preview. Returns the hunks with `context` lines before and after each change.
export interface DiffLine {
	kind: " " | "-" | "+";
	text: string;
	// Line numbers (from 1) in the old and the new text.
	a?: number;
	b?: number;
}

export function lineDiff(oldText: string, newText: string, context = 3): DiffLine[][] {
	const a = oldText.split(/\r?\n/);
	const b = newText.split(/\r?\n/);
	// Remove the same lines at the start and at the end first: an edit changes a few lines only.
	let p = 0;
	while (p < a.length && p < b.length && a[p] === b[p]) p++;
	let q = 0;
	while (q < a.length - p && q < b.length - p && a[a.length - 1 - q] === b[b.length - 1 - q]) q++;
	const A = a.slice(p, a.length - q);
	const B = b.slice(p, b.length - q);
	const ops = myers(A, B);
	const all: DiffLine[] = [];
	for (let i = 0; i < p; i++) all.push({ kind: " ", text: a[i], a: i + 1, b: i + 1 });
	let [ia, ib] = [p, p];
	for (const k of ops) {
		if (k === " ") all.push({ kind: " ", text: a[ia], a: ++ia, b: ++ib });
		else if (k === "-") all.push({ kind: "-", text: a[ia], a: ++ia });
		else all.push({ kind: "+", text: b[ib], b: ++ib });
	}
	for (let i = 0; i < q; i++) all.push({ kind: " ", text: a[ia], a: ++ia, b: ++ib });
	// Hunks: the changed lines and the context lines near them.
	const keep = new Uint8Array(all.length);
	all.forEach((l, i) => {
		if (l.kind === " ") return;
		for (let k = Math.max(0, i - context); k <= Math.min(all.length - 1, i + context); k++) keep[k] = 1;
	});
	const hunks: DiffLine[][] = [];
	let cur: DiffLine[] | null = null;
	all.forEach((l, i) => {
		if (!keep[i]) return void (cur = null);
		if (!cur) hunks.push((cur = []));
		cur.push(l);
	});
	return hunks;
}

// The edit script from A to B: " " same, "-" remove, "+" add.
function myers(A: string[], B: string[]): string[] {
	const n = A.length;
	const m = B.length;
	const max = n + m;
	const v = new Map<number, number>([[1, 0]]);
	const trace: Map<number, number>[] = [];
	outer: for (let d = 0; d <= max; d++) {
		trace.push(new Map(v));
		for (let k = -d; k <= d; k += 2) {
			let x = k === -d || (k !== d && (v.get(k - 1) ?? -1) < (v.get(k + 1) ?? -1)) ? v.get(k + 1)! : v.get(k - 1)! + 1;
			let y = x - k;
			while (x < n && y < m && A[x] === B[y]) {
				x++;
				y++;
			}
			v.set(k, x);
			if (x >= n && y >= m) break outer;
		}
	}
	const out: string[] = [];
	let [x, y] = [n, m];
	for (let d = trace.length - 1; d >= 0; d--) {
		const t = trace[d];
		const k = x - y;
		const prevK = k === -d || (k !== d && (t.get(k - 1) ?? -1) < (t.get(k + 1) ?? -1)) ? k + 1 : k - 1;
		const px = t.get(prevK) ?? 0;
		const py = px - prevK;
		while (x > px && y > py) {
			out.push(" ");
			x--;
			y--;
		}
		if (d > 0) out.push(x === px ? "+" : "-");
		x = px;
		y = py;
	}
	return out.reverse();
}
