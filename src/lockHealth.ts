export interface DeclaredDep {
	name: string;
	spec: string;
}

export interface LockStatusResult {
	status: "ok" | "warn" | "missing";
	added: string[];
	removed: string[];
	changed: string[];
	reason: string;
}

function normalizeName(name: string): string {
	return name.toLowerCase().replace(/[-_.]+/g, "-");
}

/**
 * Decide lock freshness.
 *
 * `uv lock --check` is the source of truth so preview lockfiles written with
 * `lock-without-metadata` (which omit `[package.metadata] requires-dist`) are
 * not misreported as stale. When metadata is available we still surface which
 * dependencies changed; otherwise the message stays generic.
 */
export function evaluateLockStatus(input: {
	lockExists: boolean;
	lockCheck: "ok" | "stale";
	declared: DeclaredDep[];
	rootRequiresDist: DeclaredDep[];
}): LockStatusResult {
	if (!input.lockExists) {
		return { status: "missing", added: [], removed: [], changed: [], reason: "" };
	}
	if (input.lockCheck === "ok") {
		return { status: "ok", added: [], removed: [], changed: [], reason: "" };
	}

	const added: string[] = [];
	const removed: string[] = [];
	const changed: string[] = [];
	if (input.rootRequiresDist.length > 0) {
		const was = new Map(
			input.rootRequiresDist.map((r) => [normalizeName(r.name), r.spec.replace(/\s+/g, "")]),
		);
		const now = new Map(
			input.declared.map((r) => [normalizeName(r.name), r.spec.replace(/\s+/g, "")]),
		);
		for (const [k] of now) {
			if (!was.has(k)) {
				added.push(k);
			}
		}
		for (const [k] of was) {
			if (!now.has(k)) {
				removed.push(k);
			}
		}
		for (const [k, spec] of now) {
			if (was.has(k) && was.get(k) !== spec) {
				changed.push(k);
			}
		}
		const n = added.length + removed.length + changed.length;
		if (n > 0) {
			return {
				status: "warn",
				added,
				removed,
				changed,
				reason: `pyproject.toml changed since last lock (${n} dependenc${n === 1 ? "y" : "ies"})`,
			};
		}
	}
	return {
		status: "warn",
		added,
		removed,
		changed,
		reason: "uv.lock is out of date with pyproject.toml",
	};
}
