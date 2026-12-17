// ---------------------------------------------------------------------------
// Pure helpers (no `vscode` import) shared by the dependency hints, the PEP 723
// CodeLens and the scripts panel — so they can be unit-tested in plain Node.
//
//  • findDependencyStrings(pyproject)  → every requirement string + its offsets
//  • findScriptBlock(python)           → the PEP 723 `# /// script` block
//  • parseRequirement / compareVersions / bumpSpec
//  • readPyprojectScripts              → [project.scripts], poe, taskipy tasks
// ---------------------------------------------------------------------------

export type DepSection =
	| "project"
	| "optional"
	| "group"
	| "build"
	| "uv-dev"
	| "uv-constraint"
	| "uv-override"
	| "script";

export interface Requirement {
	name: string;
	/** PEP 503-normalised name. */
	norm: string;
	extras: string;
	/** Version specifier text, e.g. ">=2.31,<3" (no spaces). */
	spec: string;
	marker: string;
	url: string;
	/** Offsets *within the requirement string* (not the document). */
	nameStart: number;
	nameEnd: number;
	specStart: number;
	specEnd: number;
}

export interface DepString {
	/** The raw string contents (without quotes). */
	text: string;
	/** Document offsets of the string *contents* (inside the quotes). */
	start: number;
	end: number;
	section: DepSection;
	/** Group / extra name for optional-dependencies & dependency-groups. */
	group: string;
	req: Requirement | null;
}

export const normalizeName = (n: string) => n.toLowerCase().replace(/[-_.]+/g, "-");

const REQ_RE = /^(\s*)([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)(\s*\[[^\]]*\])?(\s*)(.*)$/;

/** Parse a PEP 508 requirement string. Returns null for things that aren't requirements. */
export function parseRequirement(s: string): Requirement | null {
	const m = REQ_RE.exec(s);
	if (!m) {
		return null;
	}
	const [, lead, name, extrasRaw = "", gap, restRaw] = m;
	const nameStart = lead.length;
	const nameEnd = nameStart + name.length;
	let rest = restRaw;
	let restStart = nameEnd + extrasRaw.length + gap.length;
	let url = "";
	let marker = "";
	const semi = rest.indexOf(";");
	let specText = rest;
	if (semi >= 0) {
		marker = rest.slice(semi + 1).trim();
		specText = rest.slice(0, semi);
	}
	if (/^@/.test(specText.trim())) {
		url = specText.trim().slice(1).trim();
		specText = "";
	}
	// Optional parenthesised form: name (>=1.0)
	const trimmedLeft = specText.length - specText.trimStart().length;
	let spec = specText.trim();
	let specStart = restStart + trimmedLeft;
	if (spec.startsWith("(") && spec.endsWith(")")) {
		spec = spec.slice(1, -1);
		specStart += 1;
	}
	if (spec && !/^(===|==|~=|!=|>=|<=|>|<)/.test(spec)) {
		return null; // e.g. "Add your description here"
	}
	return {
		name,
		norm: normalizeName(name),
		extras: extrasRaw.trim(),
		spec: spec.replace(/\s+/g, ""),
		marker,
		url,
		nameStart,
		nameEnd,
		specStart,
		specEnd: specStart + spec.length,
	};
}

// ── Tiny TOML-ish scanner ────────────────────────────────────────────────────

interface StrLit {
	text: string;
	start: number; // offset of first char inside quotes
	end: number; // offset of closing quote
}

/**
 * Collect string literals of the array that starts at `openIdx` (the `[`).
 * Handles nested arrays/inline tables, comments, both quote styles, escapes
 * and multi-line strings. Returns the strings and the index after the `]`.
 */
function scanArray(text: string, openIdx: number): { strings: StrLit[]; endIdx: number } {
	const out: StrLit[] = [];
	let depth = 0;
	let i = openIdx;
	let braceDepth = 0;
	while (i < text.length) {
		const ch = text[i];
		if (ch === "#") {
			const nl = text.indexOf("\n", i);
			i = nl < 0 ? text.length : nl;
			continue;
		}
		if (ch === '"' || ch === "'") {
			const triple = text.startsWith(ch.repeat(3), i);
			const q = triple ? ch.repeat(3) : ch;
			const start = i + q.length;
			let j = start;
			while (j < text.length) {
				if (ch === '"' && text[j] === "\\") {
					j += 2;
					continue;
				}
				if (text.startsWith(q, j)) {
					break;
				}
				if (!triple && text[j] === "\n") {
					break; // unterminated single-line string
				}
				j++;
			}
			// Strings inside inline tables ({ include-group = "x" }) aren't requirements.
			if (braceDepth === 0) {
				out.push({ text: text.slice(start, j), start, end: j });
			}
			i = j + q.length;
			continue;
		}
		if (ch === "{") {
			braceDepth++;
		} else if (ch === "}") {
			braceDepth--;
		} else if (ch === "[") {
			depth++;
		} else if (ch === "]") {
			depth--;
			if (depth === 0) {
				return { strings: out, endIdx: i + 1 };
			}
		}
		i++;
	}
	return { strings: out, endIdx: text.length };
}

/** Which (table, key) pairs hold PEP 508 requirement arrays. */
function sectionFor(table: string, key: string): { section: DepSection; group: string } | null {
	const k = key.replace(/^["']|["']$/g, "");
	if (table === "project" && k === "dependencies") {
		return { section: "project", group: "" };
	}
	if (table === "project.optional-dependencies") {
		return { section: "optional", group: k };
	}
	if (table === "dependency-groups") {
		return { section: "group", group: k };
	}
	if (table === "build-system" && k === "requires") {
		return { section: "build", group: "" };
	}
	if (table === "tool.uv") {
		if (k === "dev-dependencies") {
			return { section: "uv-dev", group: "" };
		}
		if (k === "constraint-dependencies") {
			return { section: "uv-constraint", group: "" };
		}
		if (k === "override-dependencies") {
			return { section: "uv-override", group: "" };
		}
	}
	if (table === "" && k === "dependencies") {
		return { section: "script", group: "" }; // PEP 723 block (top level)
	}
	return null;
}

const HEADER_RE = /^\s*\[\[?\s*([^\]]+?)\s*\]\]?\s*(?:#.*)?$/;
const KEY_ARRAY_RE = /^\s*("[^"]+"|'[^']+'|[A-Za-z0-9_.-]+)\s*=\s*\[/;

/** Every requirement string in a pyproject.toml (or PEP 723 TOML), with offsets. */
export function findDependencyStrings(text: string): DepString[] {
	const out: DepString[] = [];
	let table = "";
	let pos = 0;
	while (pos < text.length) {
		const nl = text.indexOf("\n", pos);
		const lineEnd = nl < 0 ? text.length : nl;
		const line = text.slice(pos, lineEnd);
		const h = HEADER_RE.exec(line);
		if (h && !/=/.test(line.split("#")[0])) {
			table = h[1].replace(/\s+/g, "").replace(/["']/g, "");
			pos = lineEnd + 1;
			continue;
		}
		const k = KEY_ARRAY_RE.exec(line);
		if (k) {
			const where = sectionFor(table, k[1]);
			const openIdx = pos + line.indexOf("[", k[0].length - 1);
			const { strings, endIdx } = scanArray(text, openIdx);
			if (where) {
				for (const s of strings) {
					out.push({ ...s, section: where.section, group: where.group, req: parseRequirement(s.text) });
				}
			}
			// continue scanning from the line after the array ends
			const after = text.indexOf("\n", endIdx - 1);
			pos = after < 0 ? text.length : after + 1;
			continue;
		}
		pos = lineEnd + 1;
	}
	return out;
}

// ── PEP 723 inline script metadata ──────────────────────────────────────────

export interface ScriptBlock {
	/** 0-based line numbers of `# /// script` and the closing `# ///`. */
	startLine: number;
	endLine: number;
	/** TOML content with the comment prefixes stripped. */
	toml: string;
	/** Maps an offset in `toml` back to a document offset. */
	toDocOffset(o: number): number;
	dependencies: DepString[];
	requiresPython: string;
}

/** Find the PEP 723 `script` block (spec: `^# /// script$` … `^# ///$`, each line `#` or `# …`). */
export function findScriptBlock(text: string): ScriptBlock | null {
	const lines = text.split("\n");
	const lineStarts: number[] = [];
	let acc = 0;
	for (const l of lines) {
		lineStarts.push(acc);
		acc += l.length + 1;
	}
	const start = lines.findIndex((l) => /^# \/\/\/ script\s*$/.test(l.replace(/\r$/, "")));
	if (start < 0) {
		return null;
	}
	let end = -1;
	for (let i = start + 1; i < lines.length; i++) {
		const l = lines[i].replace(/\r$/, "");
		if (/^# \/\/\/\s*$/.test(l)) {
			end = i;
			break;
		}
		if (!/^#( |$)/.test(l)) {
			return null; // not a valid block
		}
	}
	if (end < 0) {
		return null;
	}
	// Build TOML and a segment map (toml offset → doc offset)
	const segs: { tomlStart: number; docStart: number }[] = [];
	let toml = "";
	for (let i = start + 1; i < end; i++) {
		const l = lines[i].replace(/\r$/, "");
		const strip = l.startsWith("# ") ? 2 : 1;
		segs.push({ tomlStart: toml.length, docStart: lineStarts[i] + strip });
		toml += l.slice(strip) + "\n";
	}
	const toDocOffset = (o: number) => {
		let s = segs[0];
		for (const seg of segs) {
			if (seg.tomlStart <= o) {
				s = seg;
			} else {
				break;
			}
		}
		return s ? s.docStart + (o - s.tomlStart) : lineStarts[start];
	};
	const deps = findDependencyStrings(toml).map((d) => ({ ...d, start: toDocOffset(d.start), end: toDocOffset(d.end) }));
	return {
		startLine: start,
		endLine: end,
		toml,
		toDocOffset,
		dependencies: deps,
		requiresPython: toml.match(/^requires-python\s*=\s*["']([^"']*)["']/m)?.[1] ?? "",
	};
}

/** The text of a fresh PEP 723 block. */
export function scriptBlockTemplate(requiresPython: string): string {
	return ["# /// script", `# requires-python = "${requiresPython}"`, "# dependencies = []", "# ///", ""].join("\n");
}

// ── PEP 440 (pragmatic subset) ───────────────────────────────────────────────

interface ParsedVersion {
	release: number[];
	pre: [number, number] | null; // [a=0|b=1|rc=2, n]
	post: number | null;
	dev: number | null;
}

function parseVersion(v: string): ParsedVersion | null {
	const m = /^v?(\d+(?:\.\d+)*)(?:[-_.]?(a|alpha|b|beta|c|rc|pre|preview)[-_.]?(\d*))?(?:[-_.]?(?:post|rev|r)[-_.]?(\d*)|-(\d+))?(?:[-_.]?dev[-_.]?(\d*))?(?:\+.*)?$/i.exec(
		v.trim(),
	);
	if (!m) {
		return null;
	}
	const preKind = m[2]?.toLowerCase();
	const pre: [number, number] | null = preKind
		? [preKind.startsWith("a") ? 0 : preKind.startsWith("b") ? 1 : 2, Number(m[3] || 0)]
		: null;
	const postRaw = m[4] ?? m[5];
	return {
		release: m[1].split(".").map(Number),
		pre,
		post: postRaw !== undefined ? Number(postRaw || 0) : null,
		dev: m[6] !== undefined ? Number(m[6] || 0) : null,
	};
}

/** Negative if a < b, positive if a > b, 0 if equal or unparseable. */
export function compareVersions(a: string, b: string): number {
	const x = parseVersion(a);
	const y = parseVersion(b);
	if (!x || !y) {
		return 0;
	}
	const n = Math.max(x.release.length, y.release.length);
	for (let i = 0; i < n; i++) {
		const d = (x.release[i] ?? 0) - (y.release[i] ?? 0);
		if (d) {
			return d;
		}
	}
	// dev-only release sorts before pre-releases; a final release after them
	const preKey = (v: ParsedVersion) => (v.pre ? v.pre[0] * 1e6 + v.pre[1] : v.dev !== null && v.post === null ? -1 : 1e9);
	const p = preKey(x) - preKey(y);
	if (p) {
		return p;
	}
	const post = (x.post ?? -1) - (y.post ?? -1);
	if (post) {
		return post;
	}
	return (x.dev ?? 1e9) - (y.dev ?? 1e9);
}

export const isPrerelease = (v: string) => {
	const p = parseVersion(v);
	return !!p && (p.pre !== null || p.dev !== null);
};

/** Classify how big an upgrade is. */
export function bumpKind(from: string, to: string): "major" | "minor" | "patch" | "none" {
	const a = parseVersion(from);
	const b = parseVersion(to);
	if (!a || !b || compareVersions(to, from) <= 0) {
		return "none";
	}
	if ((b.release[0] ?? 0) !== (a.release[0] ?? 0)) {
		return "major";
	}
	if ((b.release[1] ?? 0) !== (a.release[1] ?? 0)) {
		return "minor";
	}
	return "patch";
}

/** Lowest version a specifier allows (from ==, ===, ~=, >=, >). */
export function specFloor(spec: string): string {
	for (const c of spec.split(",")) {
		const m = /^(===|==|~=|>=|>)(.+)$/.exec(c.trim());
		if (m && !m[2].includes("*")) {
			return m[2];
		}
	}
	return "";
}

/**
 * Rewrite a specifier so it targets `latest`, keeping the author's style:
 *   ""            → ">=latest"
 *   "==1.2.3"     → "==latest"
 *   ">=1.2,<2"    → ">=latest"        (upper cap dropped only if latest breaks it)
 *   "~=1.2"       → "~=X.Y"           (same number of components)
 * Returns null when there's nothing sensible to do (e.g. "===").
 */
export function bumpSpec(spec: string, latest: string): { spec: string; droppedCap: string } | null {
	if (!spec) {
		return { spec: `>=${latest}`, droppedCap: "" };
	}
	const parts = spec.split(",").map((s) => s.trim()).filter(Boolean);
	let changed = false;
	let droppedCap = "";
	const out: string[] = [];
	for (const p of parts) {
		const m = /^(===|==|~=|!=|>=|<=|>|<)(.+)$/.exec(p);
		if (!m) {
			out.push(p);
			continue;
		}
		const [, op, ver] = m;
		if (op === "===") {
			return null;
		}
		if (op === "==" && !ver.includes("*")) {
			out.push(`==${latest}`);
			changed = true;
		} else if (op === "~=") {
			const n = Math.max(2, ver.split(".").length);
			out.push(`~=${latest.split(".").slice(0, n).join(".")}`);
			changed = true;
		} else if (op === ">=" || op === ">") {
			out.push(`>=${latest}`);
			changed = true;
		} else if ((op === "<" && compareVersions(latest, ver) >= 0) || (op === "<=" && compareVersions(latest, ver) > 0)) {
			droppedCap = p; // the new floor would contradict this cap
		} else if (op === "!=" && compareVersions(latest, ver) === 0) {
			droppedCap = p;
		} else {
			out.push(p);
		}
	}
	if (!changed) {
		out.unshift(`>=${latest}`);
	}
	return { spec: out.join(","), droppedCap };
}

// ── Scripts & tasks declared in pyproject.toml ──────────────────────────────

export interface DeclaredScript {
	kind: "project" | "poe" | "taskipy";
	name: string;
	/** What it runs (entry point or command), for display. */
	detail: string;
	help: string;
	/** 0-based line of the declaration, for "go to definition". */
	line: number;
}

/** Read [project.scripts], [tool.poe.tasks] and [tool.taskipy.tasks]. */
export function readPyprojectScripts(text: string): DeclaredScript[] {
	const out: DeclaredScript[] = [];
	const lines = text.split("\n");
	let table = "";
	const unq = (s: string) => s.trim().replace(/^["']|["']$/g, "");
	const strVal = (v: string) => /^\s*("([^"\\]|\\.)*"|'[^']*')/.exec(v)?.[1];
	const inlineField = (v: string, f: string) => new RegExp(`${f}\\s*=\\s*("([^"\\\\]|\\\\.)*"|'[^']*')`).exec(v)?.[1];
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		const h = HEADER_RE.exec(line);
		if (h && !/=/.test(line.split("#")[0])) {
			table = h[1].replace(/\s+/g, "").replace(/["']/g, "");
			// [tool.poe.tasks.build] subtable form
			const sub = /^tool\.poe\.tasks\.([A-Za-z0-9_-]+)$/.exec(table);
			if (sub) {
				let detail = "";
				let help = "";
				for (let j = i + 1; j < lines.length && !HEADER_RE.test(lines[j]); j++) {
					const kv = /^\s*(cmd|script|shell|sequence|ref|expr|help)\s*=\s*(.*)$/.exec(lines[j]);
					if (kv && kv[1] === "help") {
						help = unq(strVal(kv[2]) ?? "");
					} else if (kv && !detail) {
						detail = `${kv[1]}: ${unq(strVal(kv[2]) ?? kv[2])}`;
					}
				}
				out.push({ kind: "poe", name: sub[1], detail, help, line: i });
			}
			continue;
		}
		const kv = /^\s*("[^"]+"|'[^']+'|[A-Za-z0-9_.-]+)\s*=\s*(.*)$/.exec(line);
		if (!kv) {
			continue;
		}
		const name = unq(kv[1]);
		const val = kv[2];
		const kind = table === "project.scripts" ? "project" : table === "tool.poe.tasks" ? "poe" : table === "tool.taskipy.tasks" ? "taskipy" : null;
		if (!kind) {
			continue;
		}
		let detail = "";
		let help = "";
		const s = strVal(val);
		if (s) {
			detail = unq(s);
		} else if (val.trim().startsWith("{")) {
			const cmd = inlineField(val, "cmd") ?? inlineField(val, "script") ?? inlineField(val, "shell");
			detail = cmd ? unq(cmd) : val.trim();
			help = unq(inlineField(val, "help") ?? "");
		} else if (val.trim().startsWith("[")) {
			detail = `sequence ${val.trim()}`;
		}
		out.push({ kind, name, detail, help, line: i });
	}
	return out;
}

/** Does a PEP 440 specifier set admit `v`? (Pragmatic: handles ==, !=, <, <=, >, >=, ~=, ===, and .* wildcards.) */
export function specAllows(spec: string, v: string): boolean {
	for (const raw of spec.split(",")) {
		const m = /^(===|==|~=|!=|>=|<=|>|<)(.+)$/.exec(raw.trim());
		if (!m) {
			continue;
		}
		const [, op, ver] = m;
		if (ver.endsWith(".*")) {
			const prefix = ver.slice(0, -2).split(".");
			const head = v.split(".").slice(0, prefix.length);
			const same = prefix.every((p, i) => Number(p) === Number(head[i]));
			if ((op === "==" && !same) || (op === "!=" && same)) {
				return false;
			}
			continue;
		}
		const c = compareVersions(v, ver);
		const ok =
			op === "===" ? v === ver :
			op === "==" ? c === 0 :
			op === "!=" ? c !== 0 :
			op === ">=" ? c >= 0 :
			op === "<=" ? c <= 0 :
			op === ">" ? c > 0 :
			op === "<" ? c < 0 :
			/* ~= */ c >= 0 && compareVersions(v, bumpCompatible(ver)) < 0;
		if (!ok) {
			return false;
		}
	}
	return true;
}

/** ~=X.Y.Z means >=X.Y.Z,<X.(Y+1) — return that exclusive upper bound. */
function bumpCompatible(ver: string): string {
	const parts = ver.split(/[^0-9]/)[0] === "" ? [ver] : ver.match(/^\d+(?:\.\d+)*/)![0].split(".");
	const keep = parts.slice(0, Math.max(1, parts.length - 1)).map(Number);
	keep[keep.length - 1] += 1;
	return keep.join(".");
}
