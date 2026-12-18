import { test } from "node:test";
import * as assert from "node:assert/strict";
import { summarizeHealth } from "../healthSummary";

const base = {
	pyproject: { status: "ok" as const },
	lock: { status: "ok" as const, packages: 3, reason: "" },
	venv: { status: "ok" as const, python: "3.11", pythonMismatch: false },
	drift: { inSync: 3, changed: [], missing: [], extra: [] },
	recommended: null,
};

test("healthy project summarizes as ok with sync counts", () => {
	const s = summarizeHealth(base);
	assert.equal(s.status, "ok");
	assert.equal(s.python, "3.11");
	assert.equal(s.inSync, 3);
	assert.equal(s.total, 3);
	assert.equal(s.reason, "Environment matches uv.lock");
});

test("project with recommended action summarizes as warn with reason", () => {
	const s = summarizeHealth({
		...base,
		drift: { inSync: 1, changed: [], missing: [{ name: "x" }, { name: "y" }], extra: [] },
		recommended: { command: "sync", label: "uv sync", reason: "Environment drifted from uv.lock: 2 not installed" },
	});
	assert.equal(s.status, "warn");
	assert.equal(s.inSync, 1);
	assert.equal(s.total, 3);
	assert.match(s.reason, /2 not installed/);
});

test("missing pyproject still summarizes without crashing", () => {
	const s = summarizeHealth({
		...base,
		pyproject: { status: "missing" as const },
		lock: { status: "missing" as const, packages: 0, reason: "" },
		venv: { status: "missing" as const, python: "", pythonMismatch: false },
		drift: { inSync: 0, changed: [], missing: [], extra: [] },
		recommended: { command: "init", label: "uv init", reason: "No pyproject.toml in this workspace" },
	});
	assert.equal(s.status, "warn");
	assert.equal(s.python, "");
	assert.equal(s.total, 0);
});
