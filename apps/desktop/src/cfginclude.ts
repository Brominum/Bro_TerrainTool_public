// #include of the map config.cpp. The Config tab reads and edits one text: each #include line becomes the text of its file
// between two marker comments. The config reader skips comments, so the markers do not change the model. A save cuts the text at
// the markers again: each file gets its part, and the #include line comes back. A change in the part of an include goes to that file.
// Paths: "\x\y.hpp" is a game path (on P:), "y.hpp" is next to the file with the #include line.
import { diskPath } from "./mapfiles";

export interface IncFile {
	// The disk path of the included file.
	path: string;
	// The #include text in the file that includes it (from "#" to the closing quote).
	directive: string;
}

export interface Expanded {
	text: string;
	files: IncFile[];
	// The #include lines without a file (they stay as they are), and the files that include themselves.
	missing: string[];
}

const START = (i: number) => `/*tt-include ${i}*/\n`;
const END = "\n/*tt-end*/";
const MARK = /\/\*tt-include (\d+)\*\/\n|\n\/\*tt-end\*\//g;
const DIRECTIVE = /^([ \t]*)(#include[ \t]*(?:"([^"\r\n]+)"|<([^>\r\n]+)>))/gm;

const dirOf = (p: string) => p.replace(/[\\/][^\\/]*$/, "");

// The disk path of an #include name in a file.
export function includePath(name: string, from: string): string {
	const n = name.trim().replace(/\//g, "\\");
	return n.startsWith("\\") ? diskPath(n) : `${dirOf(from)}\\${n}`;
}

// The text with the text of each #include file. `read` gives the text of a file, or null when it does not exist.
export async function expandIncludes(path: string, text: string, read: (path: string) => Promise<string | null>): Promise<Expanded> {
	const files: IncFile[] = [];
	const missing: string[] = [];
	const walk = async (from: string, t: string, open: string[]): Promise<string> => {
		let out = "";
		let last = 0;
		for (const m of t.matchAll(DIRECTIVE)) {
			const name = m[3] ?? m[4];
			const p = includePath(name, from);
			const at = m.index + m[1].length;
			if (open.some((o) => o.toLowerCase() === p.toLowerCase())) {
				missing.push(`${m[2]} (${p} includes itself)`);
				continue;
			}
			const inc = await read(p);
			if (inc === null) {
				missing.push(`${m[2]} (${p})`);
				continue;
			}
			const i = files.push({ path: p, directive: m[2] }) - 1;
			out += t.slice(last, at) + START(i) + (await walk(p, inc, [...open, p])) + END;
			last = at + m[2].length;
		}
		return out + t.slice(last);
	};
	return { text: await walk(path, text, [path]), files, missing };
}

// The text of each file (the main file at key "") from the text with markers. Throws when the markers do not match (an edit
// removed one), or when two #include lines of the same file have a different text now.
export function collapseIncludes(text: string, files: IncFile[]): Map<string, string> {
	const stack: { id: number; buf: string }[] = [{ id: -1, buf: "" }];
	const out = new Map<string, string>();
	const put = (key: string, value: string) => {
		const old = out.get(key);
		if (old !== undefined && old !== value) throw `${key} is included two times, and the two parts are not the same now. Edit the file in a text editor.`;
		out.set(key, value);
	};
	let last = 0;
	for (const m of text.matchAll(MARK)) {
		stack[stack.length - 1].buf += text.slice(last, m.index);
		last = m.index + m[0].length;
		if (m[1] !== undefined) {
			const id = Number(m[1]);
			if (!files[id]) throw "The #include marks of config.cpp are not correct. Read config.cpp again (Reload).";
			stack.push({ id, buf: "" });
			continue;
		}
		const f = stack.pop();
		if (!f || f.id < 0 || !stack.length) throw "The #include marks of config.cpp are not correct. Read config.cpp again (Reload).";
		put(files[f.id].path, f.buf);
		stack[stack.length - 1].buf += files[f.id].directive;
	}
	stack[stack.length - 1].buf += text.slice(last);
	if (stack.length !== 1) throw "The #include marks of config.cpp are not correct. Read config.cpp again (Reload).";
	out.set("", stack[0].buf);
	return out;
}
