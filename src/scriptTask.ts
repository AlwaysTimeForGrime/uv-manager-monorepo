import * as path from "node:path";

export interface ScriptTaskTarget {
	kind: "project" | "poe" | "taskipy" | "inline";
	name: string;
	file: string;
	root: string;
}

/** Build a human-readable, project-aware label for a uv-monorepo task. */
export function scriptTaskLabel(
	entry: ScriptTaskTarget,
	projectCount: number,
	projectName?: string,
): string {
	const base =
		entry.kind === "inline"
			? `run ${path.basename(entry.file)}`
			: entry.kind === "project"
				? `run ${entry.name}`
				: `${entry.kind} ${entry.name}`;
	if (projectCount <= 1) {
		return base;
	}
	return `${projectName || path.basename(entry.root)}: ${base}`;
}

/** Task detail includes the project path in multi-project workspaces. */
export function scriptTaskDetail(
	entry: ScriptTaskTarget,
	detail: string,
	projectCount: number,
	_projectName?: string,
): string {
	if (projectCount <= 1) {
		return detail;
	}
	return detail ? `${entry.root} · ${detail}` : entry.root;
}
