import * as fs from "node:fs";
import * as path from "node:path";

export interface UvProject {
	/** Absolute path to the directory containing this project's pyproject.toml. */
	root: string;
	/** [project].name from pyproject.toml, or the directory basename. */
	name: string;
	/** False for the fallback entry used when a workspace has no pyproject.toml at all. */
	hasPyproject: boolean;
}

export interface DiscoveryOptions {
	/** How many directory levels below each workspace folder to search. Default 4. */
	maxDepth?: number;
	/** Extra directory names to skip while scanning nested projects. */
	skipDirs?: Iterable<string>;
	/** Glob patterns for directory names/relative paths to skip during the scan. */
	exclude?: readonly string[];
}

function globToRegExp(pattern: string): RegExp {
	let re = "^";
	for (let i = 0; i < pattern.length; i++) {
		const c = pattern[i];
		if (c === "*") {
			if (pattern[i + 1] === "*") {
				i++;
				while (pattern[i + 1] === "*") {
					i++;
				}
				if (pattern[i + 1] === "/") {
					i++;
					re += "(?:.*/)?";
				} else {
					re += ".*";
				}
			} else {
				re += "[^/]*";
			}
		} else if (c === "?") {
			re += "[^/]";
		} else {
			re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
		}
	}
	re += "$";
	return new RegExp(re);
}

/** True when a directory (by name or workspace-relative path) matches any exclude pattern. */
export function matchesExclude(
	relPath: string,
	name: string,
	patterns: readonly string[],
): boolean {
	const rel = relPath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
	for (const raw of patterns) {
		const pattern = raw.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
		if (!pattern) {
			continue;
		}
		if (!pattern.includes("/")) {
			if (globToRegExp(pattern).test(name)) {
				return true;
			}
		} else {
			const regex = globToRegExp(pattern);
			if (regex.test(rel) || regex.test(`${rel}/`)) {
				return true;
			}
		}
	}
	return false;
}

const DEFAULT_SKIP_DIRS = new Set([
	".git",
	".hg",
	".svn",
	".venv",
	"venv",
	"env",
	".env",
	"virtualenv",
	"__pycache__",
	"node_modules",
	"site-packages",
	"dist",
	"build",
	"out",
	"target",
	".next",
	".nuxt",
	".svelte-kit",
	".tox",
	".nox",
	".mypy_cache",
	".pytest_cache",
	".ruff_cache",
	".pyre",
	".pytype",
	".idea",
	".vscode",
	".vs",
	"coverage",
	"htmlcov",
	"_build",
]);

function normKey(p: string): string {
	const resolved = path.resolve(p);
	return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function clean(p: string): string {
	return path.normalize(path.resolve(p));
}

function isDir(p: string): boolean {
	try {
		return fs.statSync(p).isDirectory();
	} catch {
		return false;
	}
}

function isFile(p: string): boolean {
	try {
		return fs.statSync(p).isFile();
	} catch {
		return false;
	}
}

/** Read `[project].name` from a pyproject.toml without a full TOML parser. */
export function readProjectName(root: string): string {
	const file = path.join(root, "pyproject.toml");
	try {
		const text = fs.readFileSync(file, "utf8");
		const project = text.match(/^\[project\]\s*$([\s\S]*?)(?=^\[|$(?![\s\S]))/m)?.[1] ?? "";
		const name = project.match(/^\s*name\s*=\s*["']([^"']+)["']/m)?.[1]?.trim();
		if (name) {
			return name;
		}
	} catch {
		/* fall through to directory name */
	}
	return path.basename(root);
}

function walkForProjects(
	dir: string,
	base: string,
	depth: number,
	maxDepth: number,
	skipDirs: Set<string>,
	exclude: readonly string[],
	out: string[],
): void {
	if (depth > maxDepth) {
		return;
	}
	if (isFile(path.join(dir, "pyproject.toml"))) {
		out.push(clean(dir));
	}
	if (depth === maxDepth) {
		return;
	}
	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(dir, { withFileTypes: true });
	} catch {
		return;
	}
	entries.sort((a, b) => a.name.localeCompare(b.name));
	for (const entry of entries) {
		if (!entry.isDirectory() || entry.isSymbolicLink()) {
			continue;
		}
		if (skipDirs.has(entry.name) || entry.name.startsWith(".")) {
			continue;
		}
		const child = path.join(dir, entry.name);
		const rel = path.relative(base, child).replace(/\\/g, "/");
		if (matchesExclude(rel, entry.name, exclude)) {
			continue;
		}
		walkForProjects(child, base, depth + 1, maxDepth, skipDirs, exclude, out);
	}
}

/**
 * Discover independent uv projects in one or more workspace folders.
 *
 * - A workspace folder with a pyproject.toml is itself a project.
 * - Nested projects (e.g. a single-root monorepo with `api/pyproject.toml`)
 *   are found by a bounded scan that skips virtual environments and build dirs.
 * - When nothing is found, the first workspace folder is returned as a fallback
 *   so "uv init" and the legacy single-project flow still work.
 */
export function discoverUvProjects(
	workspaceFolders: readonly string[],
	options: DiscoveryOptions = {},
): UvProject[] {
	const maxDepth = options.maxDepth ?? 4;
	const exclude = options.exclude ?? [];
	const skipDirs = new Set(DEFAULT_SKIP_DIRS);
	if (options.skipDirs) {
		for (const d of options.skipDirs) {
			skipDirs.add(d);
		}
	}

	const projects: UvProject[] = [];
	const seen = new Set<string>();
	const add = (root: string) => {
		const key = normKey(root);
		if (seen.has(key)) {
			return;
		}
		seen.add(key);
		projects.push({
			root: clean(root),
			name: readProjectName(root),
			hasPyproject: isFile(path.join(root, "pyproject.toml")),
		});
	};

	for (const folder of workspaceFolders) {
		const root = clean(folder);
		if (!isDir(root)) {
			continue;
		}
		const found: string[] = [];
		walkForProjects(root, root, 0, maxDepth, skipDirs, exclude, found);
		for (const p of found) {
			add(p);
		}
	}

	if (projects.length === 0 && workspaceFolders.length > 0) {
		const fallback = clean(workspaceFolders[0]);
		if (isDir(fallback)) {
			projects.push({
				root: fallback,
				name: path.basename(fallback),
				hasPyproject: false,
			});
		}
	}
	return projects;
}

/** True when `candidate` is `parent` itself or a path inside it. */
export function isPathInside(parent: string, candidate: string): boolean {
	const p = normKey(parent);
	const c = normKey(candidate);
	const rel = path.relative(p, c);
	return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** Deepest discovered project containing the given file; undefined if none. */
export function projectForPath(
	projects: readonly UvProject[],
	filePath: string,
): UvProject | undefined {
	let best: UvProject | undefined;
	let bestLen = -1;
	for (const project of projects) {
		if (!isPathInside(project.root, filePath)) {
			continue;
		}
		const len = normKey(project.root).length;
		if (len > bestLen) {
			best = project;
			bestLen = len;
		}
	}
	return best;
}

export interface ActiveProjectState {
	followActiveEditor: boolean;
	selectedRoot?: string;
	editorPath?: string;
}

/**
 * Resolve which project is active:
 * - pinned selection wins when auto-follow is off;
 * - otherwise the editor's project wins;
 * - otherwise the pinned/previous selection or first project is the fallback.
 */
export function resolveActiveProject(
	projects: readonly UvProject[],
	state: ActiveProjectState,
): UvProject | undefined {
	if (projects.length === 0) {
		return undefined;
	}
	const byRoot = state.selectedRoot
		? projects.find((p) => normKey(p.root) === normKey(state.selectedRoot!))
		: undefined;
	if (!state.followActiveEditor && byRoot) {
		return byRoot;
	}
	if (state.followActiveEditor && state.editorPath) {
		const fromEditor = projectForPath(projects, state.editorPath);
		if (fromEditor) {
			return fromEditor;
		}
	}
	if (byRoot) {
		return byRoot;
	}
	return projects[0];
}
