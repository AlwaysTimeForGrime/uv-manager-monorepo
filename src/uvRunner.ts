import * as vscode from "vscode";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { detectShellKind, activationCommand, quoteForShell } from "./shell";
import { evaluateLockStatus } from "./lockHealth";
import { findSitePackagesInVenv } from "./venvPaths";
import { summarizeHealth, type HealthSummary } from "./healthSummary";
import { getActivePythonEnvsBridge } from "./pythonEnvs";

export interface UvPackage {
	name: string;
	version: string;
	summary?: string;
	/** Installed size in bytes, summed from the dist-info RECORD file. */
	size?: number;
	files?: number;
	requires: string[];
	requiredBy: string[];
	isTopLevel: boolean;
	children?: UvPackage[];
}
export interface UvPythonVersion {
	version: string;
	short: string;
	kind: string;
	fullPath: string;
	installed: boolean;
	/** Interpreter used by the workspace venv. */
	active?: boolean;
	/** Matches the workspace's .python-version pin. */
	pinned?: boolean;
	freethreaded?: boolean;
}
export interface UvVenv {
	name: string;
	fullPath: string;
	python: string;
	active: boolean;
}

// ---------------------------------------------------------------------------
// Spawn uv (for terminal commands only — never used to read package lists)
// ---------------------------------------------------------------------------
export function runUv(args: string[], cwd?: string): Promise<string> {
	return new Promise((resolve, reject) => {
		let proc: ReturnType<typeof spawn>;
		if (os.platform() === "win32") {
			proc = spawn("uv", args, { shell: true, cwd });
		} else {
			const shell = process.env.SHELL || "/bin/bash";
			const cmd = [
				"uv",
				...args.map((a) => `'${a.replace(/'/g, "'\\''")}'`),
			].join(" ");
			proc = spawn(shell, ["-lc", cmd], { cwd });
		}
		let out = "";
		let err = "";
		proc.stdout?.on("data", (d: Buffer) => {
			out += d.toString();
		});
		proc.stderr?.on("data", (d: Buffer) => {
			err += d.toString();
		});
		proc.on("close", (code) =>
			code === 0 ? resolve(out) : reject(new Error(err || `exit ${code}`)),
		);
		proc.on("error", reject);
	});
}

const COMMON_VENV_NAMES = [".venv", "venv", "env", ".env"];
const SKIP_DIR_NAMES = new Set(["node_modules", "__pycache__", ".idea", ".vscode"]);

// ---------------------------------------------------------------------------
// Single source of truth for venv discovery. Every consumer (package list,
// venv list, "pip show", "pip uninstall", terminal activation) goes through
// these two functions so a custom-named venv behaves consistently everywhere.
// ---------------------------------------------------------------------------

/** All directories directly under wsPath that look like a venv (have pyvenv.cfg). */
function findAllVenvPaths(wsPath: string): string[] {
	const found: string[] = [];
	const seen = new Set<string>();
	const tryAdd = (p: string) => {
		if (seen.has(p)) {
			return;
		}
		try {
			if (fs.existsSync(path.join(p, "pyvenv.cfg"))) {
				seen.add(p);
				found.push(p);
			}
		} catch {
			/* skip */
		}
	};

	for (const name of COMMON_VENV_NAMES) {
		tryAdd(path.join(wsPath, name));
	}

	try {
		for (const entry of fs.readdirSync(wsPath, { withFileTypes: true })) {
			if (!entry.isDirectory()) {
				continue;
			}
			if (entry.name.startsWith(".git") || SKIP_DIR_NAMES.has(entry.name)) {
				continue;
			}
			tryAdd(path.join(wsPath, entry.name));
		}
	} catch {
		/* skip */
	}

	return found;
}

/**
 * The venv to treat as "active" for a project: the project's own venv when
 * VIRTUAL_ENV points inside it, else the first venv found under the project.
 * An ambient VIRTUAL_ENV from another project must never leak into this one.
 */
export function findVenvPath(wsPath: string): string | null {
	const found = findAllVenvPaths(wsPath);
	const active = process.env.VIRTUAL_ENV;
	if (active) {
		try {
			const resolved = path.resolve(active);
			const match = found.find((p) => path.resolve(p).toLowerCase() === resolved.toLowerCase());
			if (match) {
				return match;
			}
			const root = path.resolve(wsPath);
			const rel = path.relative(root, resolved);
			const inside = rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
			if (inside && fs.existsSync(path.join(resolved, "pyvenv.cfg"))) {
				return resolved;
			}
		} catch {
			/* skip */
		}
	}
	return found[0] ?? null;
}

export function findSpInVenv(venvPath: string): string | null {
	return findSitePackagesInVenv(venvPath);
}

function findSitePackages(wsPath: string): string | null {
	const venv = findVenvPath(wsPath);
	return venv ? findSpInVenv(venv) : null;
}

function pythonBinPath(venvPath: string): string {
	return process.platform === "win32"
		? path.join(venvPath, "Scripts", "python.exe")
		: path.join(venvPath, "bin", "python");
}

// ---------------------------------------------------------------------------
// Read all packages directly from .dist-info/METADATA files.
// Pure Node.js fs reads — ZERO process spawning — completes in ~10ms.
// ---------------------------------------------------------------------------
export function getUvPackages(root?: string): Promise<UvPackage[]> {
	return new Promise((resolve) => {
		// setImmediate lets the event loop breathe before we start reading files
		setImmediate(() => {
			try {
				const sitePackages = root ? findSitePackages(root) : null;
				resolve(sitePackages ? readSitePackages(sitePackages) : []);
			} catch {
				resolve([]);
			}
		});
	});
}

/** PEP 503 normalisation so "typing_extensions" and "typing-extensions" match. */
export function normalizeName(n: string): string {
	return n.toLowerCase().replace(/[-_.]+/g, "-");
}

/** Sum the byte sizes listed in a dist-info RECORD file (path,hash,size per line). */
function recordSize(distInfo: string): { size: number; files: number } {
	try {
		const text = fs.readFileSync(path.join(distInfo, "RECORD"), "utf8");
		let size = 0;
		let files = 0;
		for (const line of text.split("\n")) {
			if (!line) {
				continue;
			}
			files++;
			const n = Number(line.slice(line.lastIndexOf(",") + 1));
			if (Number.isFinite(n)) {
				size += n;
			}
		}
		return { size, files };
	} catch {
		return { size: 0, files: 0 };
	}
}

/**
 * Read every installed distribution from a site-packages directory using only
 * .dist-info/METADATA + RECORD files. Pure fs reads, no process spawning.
 */
export function readSitePackages(sitePackages: string): UvPackage[] {
	const pkgMap = new Map<string, UvPackage>();
	const reqByMap = new Map<string, string[]>();

	for (const entry of fs.readdirSync(sitePackages)) {
		if (!entry.endsWith(".dist-info")) {
			continue;
		}
		const distInfo = path.join(sitePackages, entry);
		const metaFile = path.join(distInfo, "METADATA");
		if (!fs.existsSync(metaFile)) {
			continue;
		}

		try {
			const text = fs.readFileSync(metaFile, "utf8");
			const name = text.match(/^Name:\s*(.+)/m)?.[1]?.trim() || "";
			const version = text.match(/^Version:\s*(.+)/m)?.[1]?.trim() || "";
			if (!name || !version) {
				continue;
			}
			const summary = text.match(/^Summary:\s*(.+)/m)?.[1]?.trim() || "";

			const requires: string[] = [];
			for (const line of text.split("\n")) {
				if (!line.startsWith("Requires-Dist:")) {
					continue;
				}
				// Skip optional extras: "Requires-Dist: foo ; extra == 'test'"
				if (line.includes("extra ==") || line.includes("extra=='")) {
					continue;
				}
				const dep = line
					.replace(/^Requires-Dist:\s*/i, "")
					.match(/^([A-Za-z0-9_.-]+)/)?.[1];
				if (dep) {
					requires.push(dep);
				}
			}

			const { size, files } = recordSize(distInfo);
			pkgMap.set(normalizeName(name), {
				name,
				version,
				summary,
				size,
				files,
				requires,
				requiredBy: [],
				isTopLevel: true,
			});
			for (const dep of requires) {
				const k = normalizeName(dep);
				if (!reqByMap.has(k)) {
					reqByMap.set(k, []);
				}
				// biome-ignore lint/style/noNonNullAssertion: <explanation>
				reqByMap.get(k)!.push(name);
			}
		} catch {
			/* unreadable METADATA, skip */
		}
	}

	// Attach requiredBy + isTopLevel (only count dependents that are actually installed)
	for (const pkg of pkgMap.values()) {
		pkg.requiredBy = (reqByMap.get(normalizeName(pkg.name)) || []).filter(
			(r) => pkgMap.has(normalizeName(r)),
		);
		pkg.isTopLevel = pkg.requiredBy.length === 0;
	}

	return Array.from(pkgMap.values());
}

export interface UvVenvAnatomy {
	name: string;
	fullPath: string;
	python: string;
	implementation: string;
	uv: string;
	home: string;
	includeSystemSitePackages: boolean;
	active: boolean;
	sitePackages: string;
	totalSize: number;
	packages: UvPackage[];
}

/** Everything needed to draw one venv: its pyvenv.cfg plus every installed package with size. */
export function getVenvAnatomy(venvPath: string): Promise<UvVenvAnatomy | null> {
	return new Promise((resolve) => {
		setImmediate(() => {
			try {
				const cfgText = fs.readFileSync(path.join(venvPath, "pyvenv.cfg"), "utf8");
				const cfg: Record<string, string> = {};
				for (const line of cfgText.split("\n")) {
					const i = line.indexOf("=");
					if (i > 0) {
						cfg[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
					}
				}
				const sp = findSpInVenv(venvPath) || "";
				const packages = sp ? readSitePackages(sp) : [];
				const active = (process.env.VIRTUAL_ENV || "").replace(/[\\/]+$/, "");
				resolve({
					name: path.basename(venvPath),
					fullPath: venvPath,
					python: cfg["version_info"] || cfg["version"] || "",
					implementation: cfg["implementation"] || "CPython",
					uv: cfg["uv"] || "",
					home: cfg["home"] || "",
					includeSystemSitePackages: cfg["include-system-site-packages"] === "true",
					active: !!active && path.resolve(active) === path.resolve(venvPath),
					sitePackages: sp,
					totalSize: packages.reduce((s, p) => s + (p.size || 0), 0),
					packages,
				});
			} catch {
				resolve(null);
			}
		});
	});
}

// ---------------------------------------------------------------------------
// Build dependency tree (pure in-process)
// ---------------------------------------------------------------------------
export function buildPackageTree(packages: UvPackage[]): UvPackage[] {
	const map = new Map<string, UvPackage>();
	for (const p of packages) {
		map.set(normalizeName(p.name), { ...p, children: [] });
	}

	const resolve = (name: string, seen: Set<string>): UvPackage | undefined => {
		const key = normalizeName(name);
		if (seen.has(key)) {
			return undefined;
		}
		const pkg = map.get(key);
		if (!pkg) {
			return undefined;
		}
		seen.add(key);
		pkg.children = (pkg.requires || [])
			.map((r) => resolve(r, new Set(seen)))
			.filter((p): p is UvPackage => !!p);
		return pkg;
	};

	return packages
		.filter((p) => p.isTopLevel)
		.map((p) => resolve(p.name, new Set()))
		.filter((p): p is UvPackage => !!p);
}

// ---------------------------------------------------------------------------
// Smart remove
// ---------------------------------------------------------------------------
export async function removePackageWithDeps(
	name: string,
	all: UvPackage[],
	root?: string,
): Promise<string[]> {
	const map = new Map<string, UvPackage>();
	for (const p of all) {
		map.set(normalizeName(p.name), p);
	}
	const toRemove = new Set<string>();
	const collect = (n: string) => {
		const key = normalizeName(n);
		if (toRemove.has(key)) {
			return;
		}
		const pkg = map.get(key);
		if (!pkg) {
			return;
		}
		toRemove.add(key);
		for (const dep of pkg.requires || []) {
			const depPkg = map.get(normalizeName(dep));
			if (!depPkg) {
				continue;
			}
			const stillNeeded = (depPkg.requiredBy || []).some(
				(r) => !toRemove.has(normalizeName(r)) && normalizeName(r) !== key,
			);
			if (!stillNeeded) {
				collect(dep);
			}
		}
	};
	collect(name);
	const list = Array.from(toRemove);
	const venv = root ? findVenvPath(root) : null;
	const args = venv
		? ["pip", "uninstall", "--python", pythonBinPath(venv), ...list]
		: ["pip", "uninstall", ...list];
	await runUv(args, root);
	return list;
}

export async function getPackageDetail(name: string, root?: string): Promise<string> {
	try {
		const venv = root ? findVenvPath(root) : null;
		const args = venv
			? ["pip", "show", "--python", pythonBinPath(venv), name]
			: ["pip", "show", name];
		return await runUv(args, root);
	} catch {
		return `Could not retrieve info for ${name}`;
	}
}

export async function getPythonVersions(root?: string): Promise<UvPythonVersion[]> {
	try {
		// Context used to flag the interpreter the project actually uses.
		let venvPy = "";
		let pin = "";
		if (root) {
			const venv = findVenvPath(root);
			if (venv) {
				try {
					const cfg = fs.readFileSync(path.join(venv, "pyvenv.cfg"), "utf8");
					venvPy = (cfg.match(/version_info\s*=\s*(.+)/) || cfg.match(/version\s*=\s*(.+)/))?.[1]?.trim() || "";
				} catch {
					/* skip */
				}
			}
			try {
				pin = fs.readFileSync(path.join(root, ".python-version"), "utf8").split("\n")[0].trim();
			} catch {
				/* no pin */
			}
		}
		const venvShort = venvPy.match(/^(\d+\.\d+\.\d+)/)?.[1] || "";
		let activeTaken = false;

		return (await runUv(["python", "list"]))
			.trim()
			.split("\n")
			.filter(Boolean)
			.map((line) => {
				const i = line.search(/\s{2,}/);
				const version = i > 0 ? line.slice(0, i).trim() : line.trim();
				const loc = i > 0 ? line.slice(i).trim() : "";
				const short = version.match(/(\d+\.\d+(?:\.\d+)?)/)?.[1] || version;
				const kind = version.match(/^(cpython|pypy|graalpy)/)?.[1] || "cpython";
				const installed = loc.length > 0 && !loc.startsWith("<");
				const freethreaded = /freethreaded|\d+t-/.test(version);
				let active = false;
				if (installed && !activeTaken && venvShort && short === venvShort && kind === "cpython" && !freethreaded) {
					active = activeTaken = true;
				}
				const pinned = !!pin && (pin === short || pin === version || (short.startsWith(pin + ".") && kind === "cpython" && !freethreaded));
				return {
					version,
					short,
					kind,
					fullPath: installed ? loc.replace(/\s*->.*$/, "") : "",
					installed,
					active,
					pinned,
					freethreaded,
				};
			})
			.filter((v) => v.version);
	} catch {
		return [];
	}
}

export async function installPythonVersion(v: string): Promise<void> {
	await runUv(["python", "install", v]);
}
export async function pinPythonVersion(v: string, root?: string): Promise<void> {
	await runUv(["python", "pin", v], root);
}

export async function getVenvs(root?: string): Promise<UvVenv[]> {
	if (!root) {
		return [];
	}
	const active = (process.env.VIRTUAL_ENV || "").replace(/[\\/]+$/, "");
	const found: UvVenv[] = [];
	for (const fullPath of findAllVenvPaths(root)) {
		try {
			const cfg = fs.readFileSync(path.join(fullPath, "pyvenv.cfg"), "utf8");
			found.push({
				name: path.basename(fullPath),
				fullPath,
				python: (cfg.match(/version_info\s*=\s*(.+)/) || cfg.match(/^version\s*=\s*(.+)/m))?.[1]?.trim() || "",
				active: !!active && path.resolve(active) === path.resolve(fullPath),
			});
		} catch {
			/* skip */
		}
	}
	return found;
}

export async function createVenv(name: string, python?: string, root?: string): Promise<void> {
	await runUv(
		python ? ["venv", name, "--python", python] : ["venv", name],
		root,
	);
}

// Tracks which project context a terminal was last activated for, so we
// don't re-source the venv before every single command (which used to spam
// the terminal and made scrollback nearly unreadable).
const activatedTerminals = new WeakMap<vscode.Terminal, string>();

export async function runUvCommand(
	args: string[],
	terminal?: vscode.Terminal,
	root?: string,
): Promise<vscode.Terminal> {
	const name = root ? `UV: ${path.basename(root)}` : "UV";
	let t = terminal;
	if (!t) {
		t = vscode.window.terminals.find((x) => x.name === name);
	}
	const activationKey = root ?? "";
	let apiActivated = false;
	if (!t) {
		const bridge = getActivePythonEnvsBridge();
		if (bridge && root) {
			t = await bridge.createActivatedTerminalForRoot(root, {
				name,
				cwd: root,
			});
			if (t) {
				apiActivated = true;
				activatedTerminals.set(t, activationKey);
			}
		}
		if (!t) {
			t = vscode.window.createTerminal({ name, cwd: root });
		}
	}
	t.show();

	if (!apiActivated && activatedTerminals.get(t) !== activationKey) {
		const bridge = getActivePythonEnvsBridge();
		const venvPath = root
			? bridge?.cachedVenvPath(root) ?? findVenvPath(root)
			: null;
		if (venvPath) {
			t.sendText(activationCommand(venvPath, detectShellKind(t)));
		}
		activatedTerminals.set(t, activationKey);
	}

	const shellKind = detectShellKind(t);
	const uvCmd = `uv ${args.map((a) => quoteForShell(a, shellKind)).join(" ")}`;
	if (root && !apiActivated) {
		// Terminals created through the Python Environments API already start in
		// the project directory; reused/fallback terminals may not.
		const cd =
			shellKind === "powershell"
				? `Set-Location -LiteralPath ${quoteForShell(root, shellKind)}`
				: `cd ${quoteForShell(root, shellKind)}`;
		t.sendText(`${cd}${shellKind === "cmd" ? " && " : "; "}${uvCmd}`);
	} else {
		t.sendText(uvCmd);
	}
	return t;
}

export async function isUvInstalled(): Promise<boolean> {
	try {
		await runUv(["--version"]);
		return true;
	} catch {
		return false;
	}
}

// ---------------------------------------------------------------------------
// Project health: uv → pyproject.toml → uv.lock → .venv, plus lock drift.
// Pure fs reads except `uv --version` (cached) so it's cheap to call often.
// ---------------------------------------------------------------------------
export type HealthStatus = "ok" | "warn" | "error" | "missing";

export interface DriftEntry {
	name: string;
	locked?: string;
	installed?: string;
}

export interface ProjectHealth {
	uv: { status: HealthStatus; version: string };
	pyproject: {
		status: HealthStatus;
		name: string;
		version: string;
		requiresPython: string;
		dependencies: number;
	};
	lock: {
		status: HealthStatus;
		packages: number;
		/** Declared dependencies that changed since the last `uv lock`. */
		added: string[];
		removed: string[];
		changed: string[];
		reason: string;
	};
	venv: {
		status: HealthStatus;
		name: string;
		path: string;
		python: string;
		pin: string;
		pythonMismatch: boolean;
	};
	drift: {
		inSync: number;
		changed: DriftEntry[];
		missing: DriftEntry[];
		extra: DriftEntry[];
	};
	/** The one action that would fix the most important problem, if any. */
	recommended: { command: string; label: string; reason: string } | null;
}

let _uvVersionCache: { at: number; value: string } | null = null;
async function uvVersion(): Promise<string> {
	if (_uvVersionCache && Date.now() - _uvVersionCache.at < 60_000) {
		return _uvVersionCache.value;
	}
	let value = "";
	try {
		value = (await runUv(["--version"])).trim().replace(/^uv\s+/, "").split(/\s/)[0];
	} catch {
		value = "";
	}
	_uvVersionCache = { at: Date.now(), value };
	return value;
}

/** Strip comments and the PEP 508 marker; return {name, spec} for a requirement string. */
function parseRequirement(req: string): { name: string; spec: string } | null {
	const m = req.split(";")[0].trim().match(/^([A-Za-z0-9][A-Za-z0-9_.-]*)\s*(\[[^\]]*\])?\s*(.*)$/);
	if (!m) {
		return null;
	}
	return { name: normalizeName(m[1]), spec: m[3].replace(/\s+/g, "") };
}

/** Pull `dependencies = [ ... ]` out of the [project] table without a TOML parser. */
function readPyproject(text: string) {
	const project = text.match(/^\[project\]\s*$([\s\S]*?)(?=^\[|$(?![\s\S]))/m)?.[1] ?? "";
	const str = (key: string) => project.match(new RegExp(`^${key}\\s*=\\s*["']([^"']*)["']`, "m"))?.[1] ?? "";
	const depsBlock = project.match(/^dependencies\s*=\s*\[([\s\S]*?)\]/m)?.[1] ?? "";
	const deps = Array.from(depsBlock.matchAll(/["']([^"']+)["']/g))
		.map((m) => parseRequirement(m[1]))
		.filter((x): x is { name: string; spec: string } => !!x);
	return { name: str("name"), version: str("version"), requiresPython: str("requires-python"), deps };
}

export interface LockPkg {
	name: string;
	version: string;
	source: string;
	requiresDist: { name: string; spec: string }[];
	/** Dependency edges; `cond` = has a marker (platform/python/extra specific). */
	deps: { name: string; cond: boolean }[];
}

function parseEdges(body: string): { name: string; cond: boolean }[] {
	return Array.from(body.matchAll(/\{\s*name\s*=\s*"([^"]+)"([^}]*)\}/g)).map((m) => ({
		name: normalizeName(m[1]),
		cond: /marker\s*=/.test(m[2]),
	}));
}

export function readLock(text: string): LockPkg[] {
	const out: LockPkg[] = [];
	for (const block of text.split(/^\[\[package\]\]\s*$/m).slice(1)) {
		const name = block.match(/^name\s*=\s*"([^"]+)"/m)?.[1];
		if (!name) {
			continue;
		}
		const version = block.match(/^version\s*=\s*"([^"]+)"/m)?.[1] ?? "";
		const source = block.match(/^source\s*=\s*\{([^}]*)\}/m)?.[1] ?? "";
		const rd = block.match(/^\[package\.metadata\][\s\S]*?^requires-dist\s*=\s*\[([\s\S]*?)^\]/m)?.[1] ?? "";
		const requiresDist = Array.from(rd.matchAll(/\{\s*name\s*=\s*"([^"]+)"(?:[^}]*?specifier\s*=\s*"([^"]*)")?[^}]*\}/g)).map((m) => ({
			name: normalizeName(m[1]),
			spec: (m[2] ?? "").replace(/\s+/g, ""),
		}));
		const main = block.match(/^dependencies\s*=\s*\[([\s\S]*?)\]\s*$/m)?.[1] ?? "";
		const dev = block.match(/^\[package\.dev-dependencies\][\s\S]*?^dev\s*=\s*\[([\s\S]*?)\]\s*$/m)?.[1] ?? "";
		out.push({ name, version, source, requiresDist, deps: [...parseEdges(main), ...parseEdges(dev)] });
	}
	return out;
}

export async function getProjectHealth(ws?: string): Promise<ProjectHealth> {
	const uvVer = await uvVersion();
	const health: ProjectHealth = {
		uv: { status: uvVer ? "ok" : "error", version: uvVer },
		pyproject: { status: "missing", name: "", version: "", requiresPython: "", dependencies: 0 },
		lock: { status: "missing", packages: 0, added: [], removed: [], changed: [], reason: "" },
		venv: { status: "missing", name: "", path: "", python: "", pin: "", pythonMismatch: false },
		drift: { inSync: 0, changed: [], missing: [], extra: [] },
		recommended: null,
	};
	if (!ws) {
		return health;
	}

	// pyproject.toml
	let declared: { name: string; spec: string }[] = [];
	let projectName = "";
	try {
		const py = readPyproject(fs.readFileSync(path.join(ws, "pyproject.toml"), "utf8"));
		declared = py.deps;
		projectName = normalizeName(py.name);
		health.pyproject = {
			status: "ok",
			name: py.name,
			version: py.version,
			requiresPython: py.requiresPython,
			dependencies: py.deps.length,
		};
	} catch {
		/* no pyproject */
	}

	// uv.lock — uv lock --check is authoritative (and understands preview
	// lockfiles without [package.metadata]); metadata is only used to name
	// changed dependencies when present.
	let lockPkgs: LockPkg[] = [];
	let lockExists = false;
	try {
		lockExists = fs.existsSync(path.join(ws, "uv.lock"));
	} catch {
		/* treat as missing */
	}
	let lockCheck: "ok" | "stale" = "ok";
	if (lockExists && health.pyproject.status === "ok") {
		try {
			await runUv(["lock", "--check"], ws);
			lockCheck = "ok";
		} catch {
			lockCheck = "stale";
		}
	}
	try {
		if (lockExists) {
			lockPkgs = readLock(fs.readFileSync(path.join(ws, "uv.lock"), "utf8"));
		}
		const rootPkg = lockPkgs.find((p) => /virtual|editable/.test(p.source) && normalizeName(p.name) === projectName)
			?? lockPkgs.find((p) => /virtual\s*=\s*"\."|editable\s*=\s*"\."/.test(p.source));
		const third = lockPkgs.filter((p) => !/virtual|editable/.test(p.source));
		health.lock.packages = third.length;
		const result = evaluateLockStatus({
			lockExists,
			lockCheck,
			declared,
			rootRequiresDist: rootPkg?.requiresDist ?? [],
		});
		health.lock.status = result.status;
		health.lock.added = result.added;
		health.lock.removed = result.removed;
		health.lock.changed = result.changed;
		health.lock.reason = result.reason;
	} catch {
		/* no lock / unreadable */
		if (!lockExists) {
			health.lock.status = "missing";
		}
	}

	// .venv + drift against the lock
	try {
		health.venv.pin = fs.readFileSync(path.join(ws, ".python-version"), "utf8").split("\n")[0].trim();
	} catch {
		/* no pin */
	}
	const venv = findVenvPath(ws);
	if (venv) {
		health.venv.path = venv;
		health.venv.name = path.basename(venv);
		health.venv.status = "ok";
		try {
			const cfg = fs.readFileSync(path.join(venv, "pyvenv.cfg"), "utf8");
			health.venv.python = (cfg.match(/version_info\s*=\s*(.+)/) || cfg.match(/^version\s*=\s*(.+)/m))?.[1]?.trim() || "";
		} catch {
			/* skip */
		}
		const pin = health.venv.pin.match(/(\d+\.\d+(?:\.\d+)?)/)?.[1];
		if (pin && health.venv.python && !(health.venv.python === pin || health.venv.python.startsWith(pin + "."))) {
			health.venv.pythonMismatch = true;
			health.venv.status = "warn";
		}

		const sp = findSpInVenv(venv);
		const installed = sp ? readSitePackages(sp) : [];
		if (lockPkgs.length) {
			const lockMap = new Map<string, Set<string>>();
			for (const p of lockPkgs) {
				if (/virtual|editable/.test(p.source)) {
					continue;
				}
				const k = normalizeName(p.name);
				if (!lockMap.has(k)) {
					lockMap.set(k, new Set());
				}
				lockMap.get(k)!.add(p.version);
			}
			const instMap = new Map(installed.map((p) => [normalizeName(p.name), p]));
			// Packages a default `uv sync` must install: reachable from the project
			// root through unconditional edges. Anything else (win32-only, extras,
			// old-python backports) is legitimately absent and not drift.
			const byName = new Map<string, LockPkg[]>();
			for (const p of lockPkgs) {
				const k = normalizeName(p.name);
				byName.set(k, [...(byName.get(k) ?? []), p]);
			}
			const roots = lockPkgs.filter((p) => /virtual|editable/.test(p.source));
			const required = new Set<string>();
			const queue = roots.map((r) => normalizeName(r.name));
			while (queue.length) {
				const k = queue.shift()!;
				for (const p of byName.get(k) ?? []) {
					for (const e of p.deps) {
						if (!e.cond && !required.has(e.name)) {
							required.add(e.name);
							queue.push(e.name);
						}
					}
				}
			}
			const strict = roots.length > 0;
			for (const [k, versions] of lockMap) {
				const inst = instMap.get(k);
				const locked = [...versions].join(" | ");
				if (!inst) {
					if (!strict || required.has(k)) {
						health.drift.missing.push({ name: k, locked });
					}
				} else if (!versions.has(inst.version)) {
					health.drift.changed.push({ name: inst.name, locked, installed: inst.version });
				} else {
					health.drift.inSync++;
				}
			}
			for (const [k, p] of instMap) {
				if (!lockMap.has(k) && k !== projectName) {
					health.drift.extra.push({ name: p.name, installed: p.version });
				}
			}
			if (health.drift.changed.length || health.drift.extra.length || health.drift.missing.length) {
				health.venv.status = health.venv.status === "ok" ? "warn" : health.venv.status;
			}
		}
	}

	// Recommendation, most fundamental problem first
	if (!uvVer) {
		health.recommended = { command: "installUv", label: "Install uv", reason: "uv was not found on PATH" };
	} else if (health.pyproject.status === "missing") {
		health.recommended = { command: "init", label: "uv init", reason: "No pyproject.toml in this workspace" };
	} else if (health.lock.status === "missing") {
		health.recommended = { command: "lock", label: "uv lock", reason: "No uv.lock yet" };
	} else if (health.lock.status === "warn") {
		health.recommended = { command: "lock", label: "uv lock", reason: health.lock.reason };
	} else if (health.venv.status === "missing") {
		health.recommended = { command: "sync", label: "uv sync", reason: "No virtual environment — sync creates one" };
	} else if (health.venv.pythonMismatch) {
		health.recommended = {
			command: "createVenv",
			label: "Recreate venv",
			reason: `venv uses Python ${health.venv.python} but .python-version pins ${health.venv.pin}`,
		};
	} else if (health.drift.changed.length || health.drift.missing.length || health.drift.extra.length) {
		const d = health.drift;
		const parts = [
			d.changed.length && `${d.changed.length} at wrong version`,
			d.missing.length && `${d.missing.length} not installed`,
			d.extra.length && `${d.extra.length} not in lock`,
		].filter(Boolean);
		health.recommended = { command: "sync", label: "uv sync", reason: `Environment drifted from uv.lock: ${parts.join(", ")}` };
	}
	return health;
}

export interface ProjectHealthOverview extends HealthSummary {
	root: string;
	name: string;
}

/** Compact health summary for every discovered project (sequential to bound process fan-out). */
export async function getProjectsHealth(
	projects: readonly { root: string; name: string }[],
): Promise<ProjectHealthOverview[]> {
	const out: ProjectHealthOverview[] = [];
	for (const project of projects) {
		try {
			const health = await getProjectHealth(project.root);
			out.push({
				root: project.root,
				name: project.name,
				...summarizeHealth(health),
			});
		} catch {
			out.push({
				root: project.root,
				name: project.name,
				status: "warn",
				reason: "Health check failed",
				python: "",
				inSync: 0,
				total: 0,
			});
		}
	}
	return out;
}

/** `uv cache size` only exists in newer uv releases — resolve null when unsupported. */
export async function getCacheSize(): Promise<number | null> {
	try {
		const n = Number((await runUv(["cache", "size"])).trim().split(/\s/)[0]);
		return Number.isFinite(n) ? n : null;
	} catch {
		return null;
	}
}
