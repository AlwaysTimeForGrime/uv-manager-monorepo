import * as fs from "node:fs";
import * as path from "node:path";
import { readProjectName, type UvProject } from "./projectDiscovery";

/** Minimal structural shape of the Python Environments extension's projects. */
export interface EnvProjectLike {
	readonly name: string;
	readonly uri: { readonly fsPath: string };
}

/** Minimal structural shape of a Python Environments API environment. */
export interface EnvEnvironmentLike {
	readonly environmentPath?: { readonly fsPath: string };
	readonly sysPrefix?: string;
	readonly execInfo?: {
		readonly run?: { readonly executable?: string };
	};
}

function normKey(p: string): string {
	const resolved = path.resolve(p);
	return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function clean(p: string): string {
	return path.normalize(path.resolve(p));
}

function hasPyproject(root: string): boolean {
	try {
		return fs.statSync(path.join(root, "pyproject.toml")).isFile();
	} catch {
		return false;
	}
}

/**
 * Reduce the full environment returned by Python Environments (which already
 * includes the base process environment) to just the task-local overrides.
 */
export function environmentOverrides(
	envVars: Readonly<Record<string, string | undefined>>,
	baseEnv: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [key, value] of Object.entries(envVars)) {
		if (typeof value === "string" && baseEnv[key] !== value) {
			out[key] = value;
		}
	}
	return out;
}

/**
 * Convert Python Environments projects into uv projects.
 *
 * Every Python Environments project is considered, but only those that own a
 * `pyproject.toml` become uv projects. If none has a pyproject, the first
 * project is kept as a fallback so `uv init` still has somewhere to run.
 */
export function projectsFromEnvs(
	envProjects: readonly EnvProjectLike[],
	options: {
		existsPyproject?: (root: string) => boolean;
		readName?: (root: string) => string;
	} = {},
): UvProject[] {
	const exists = options.existsPyproject ?? hasPyproject;
	const readName = options.readName ?? readProjectName;
	const seen = new Set<string>();
	const unique: { root: string; fallbackName: string; hasPyproject: boolean }[] = [];
	for (const project of envProjects) {
		const raw = project.uri?.fsPath;
		if (!raw) {
			continue;
		}
		const root = clean(raw);
		const key = normKey(root);
		if (seen.has(key)) {
			continue;
		}
		seen.add(key);
		unique.push({
			root,
			fallbackName: project.name?.trim() || path.basename(root),
			hasPyproject: exists(root),
		});
	}
	const withPyproject = unique.filter((p) => p.hasPyproject);
	if (withPyproject.length > 0) {
		return withPyproject.map((p) => ({
			root: p.root,
			name: readName(p.root),
			hasPyproject: true,
		}));
	}
	if (unique.length === 0) {
		return [];
	}
	const first = unique[0];
	return [{ root: first.root, name: first.fallbackName, hasPyproject: false }];
}

/** Path to the interpreter inside a venv on the given platform. */
export function venvPythonPath(
	venvPath: string,
	platform: NodeJS.Platform = process.platform,
): string {
	return platform === "win32"
		? path.win32.join(venvPath, "Scripts", "python.exe")
		: path.posix.join(venvPath, "bin", "python");
}

function hasPyvenvCfg(dir: string): boolean {
	try {
		return fs.statSync(path.join(dir, "pyvenv.cfg")).isFile();
	} catch {
		return false;
	}
}

function tryVenvCandidate(candidate: string): string | undefined {
	if (!candidate) {
		return undefined;
	}
	const resolved = clean(candidate);
	if (hasPyvenvCfg(resolved)) {
		return resolved;
	}
	// environmentPath may point at the interpreter rather than the env folder.
	const parent = path.dirname(resolved);
	const parentName = path.basename(parent).toLowerCase();
	if (parentName === "scripts" || parentName === "bin") {
		const root = path.dirname(parent);
		if (hasPyvenvCfg(root)) {
			return root;
		}
	}
	if (hasPyvenvCfg(parent)) {
		return parent;
	}
	return undefined;
}

/**
 * Derive the venv root from a Python Environments API environment. The API may
 * identify an environment by folder, by interpreter executable, or only by
 * `sysPrefix`; normalise all of those back to the directory containing
 * `pyvenv.cfg`. Returns undefined for non-venv (e.g. system) interpreters.
 */
export function venvPathFromEnvironment(
	environment: EnvEnvironmentLike | undefined,
): string | undefined {
	if (!environment) {
		return undefined;
	}
	const candidates = [
		environment.environmentPath?.fsPath,
		environment.sysPrefix,
		environment.execInfo?.run?.executable,
	];
	for (const candidate of candidates) {
		if (!candidate) {
			continue;
		}
		const found = tryVenvCandidate(candidate);
		if (found) {
			return found;
		}
	}
	return undefined;
}
