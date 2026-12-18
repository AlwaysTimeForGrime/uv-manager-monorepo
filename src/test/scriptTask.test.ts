import { test } from "node:test";
import * as assert from "node:assert/strict";
import { scriptTaskDetail, scriptTaskLabel } from "../scriptTask";

test("single-project script labels match the original format", () => {
	const entry = { kind: "project" as const, name: "pytest", file: "", root: "/repo" };
	assert.equal(scriptTaskLabel(entry, 1), "run pytest");
	const inline = { kind: "inline" as const, name: "tool.py", file: "/repo/tool.py", root: "/repo" };
	assert.equal(scriptTaskLabel(inline, 1), "run tool.py");
});

test("multi-project script labels include the project name", () => {
	const entry = { kind: "project" as const, name: "pytest", file: "", root: "/repo/bench" };
	assert.equal(scriptTaskLabel(entry, 3, "cerberus-bench"), "cerberus-bench: run pytest");
	const task = { kind: "poe" as const, name: "lint", file: "", root: "/repo/api" };
	assert.equal(scriptTaskLabel(task, 3, "cerberus-api"), "cerberus-api: poe lint");
});

test("multi-project task detail includes the project path", () => {
	const entry = { kind: "project" as const, name: "pytest", file: "", root: "/repo/bench" };
	assert.equal(
		scriptTaskDetail(entry, "Run tests", 3, "cerberus-bench"),
		"/repo/bench · Run tests",
	);
	assert.equal(
		scriptTaskDetail(entry, "Run tests", 1, "cerberus-bench"),
		"Run tests",
	);
});
