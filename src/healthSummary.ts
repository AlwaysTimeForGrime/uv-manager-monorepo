export interface HealthSummaryInput {
	pyproject: { status: string };
	lock: { status: string; packages: number; reason: string };
	venv: { status: string; python: string; pythonMismatch: boolean };
	drift: {
		inSync: number;
		changed: readonly unknown[];
		missing: readonly unknown[];
		extra: readonly unknown[];
	};
	recommended: { command: string; label: string; reason: string } | null;
}

export interface HealthSummary {
	status: "ok" | "warn";
	reason: string;
	python: string;
	inSync: number;
	total: number;
}

/** Compact per-project status for the all-projects overview. */
export function summarizeHealth(h: HealthSummaryInput): HealthSummary {
	const total =
		h.drift.inSync +
		h.drift.changed.length +
		h.drift.missing.length +
		h.drift.extra.length;
	return {
		status: h.recommended ? "warn" : "ok",
		reason: h.recommended?.reason ?? "Environment matches uv.lock",
		python: h.venv.python || "",
		inSync: h.drift.inSync,
		total,
	};
}
