import * as path from "node:path";

export const PYREFLY_EXTENSION_ID = "cerberus.pyrefly-monorepo";

export interface PyreflyProjectTarget {
	root: string;
	venv?: string;
	pythonPath?: string;
}

export function sameProjectRoot(
	a: string | undefined,
	b: string | undefined,
	platform: NodeJS.Platform = process.platform,
): boolean {
	if (!a || !b) {
		return false;
	}
	const left = platform === "win32" ? a.toLowerCase() : a;
	const right = platform === "win32" ? b.toLowerCase() : b;
	return left === right;
}

export function buildPyreflyTarget(
	root: string,
	venv: string | null | undefined,
	platform: NodeJS.Platform = process.platform,
): PyreflyProjectTarget {
	if (!venv) {
		return { root, venv: undefined, pythonPath: undefined };
	}
	const pythonPath =
		platform === "win32"
			? path.win32.join(venv, "Scripts", "python.exe")
			: path.posix.join(venv, "bin", "python");
	return { root, venv, pythonPath };
}
