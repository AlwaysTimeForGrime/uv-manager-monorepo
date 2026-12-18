import { test } from "node:test";
import * as assert from "node:assert/strict";
import {
	PYREFLY_EXTENSION_ID,
	buildPyreflyTarget,
	sameProjectRoot,
} from "../pyreflyTarget";

test("builds a windows venv target", () => {
	assert.deepEqual(
		buildPyreflyTarget("C:\\repo\\guardian", "C:\\repo\\guardian\\.venv", "win32"),
		{
			root: "C:\\repo\\guardian",
			venv: "C:\\repo\\guardian\\.venv",
			pythonPath: "C:\\repo\\guardian\\.venv\\Scripts\\python.exe",
		},
	);
});

test("builds a posix venv target and omits missing venv", () => {
	assert.deepEqual(buildPyreflyTarget("/repo/api", "/repo/api/.venv", "linux"), {
		root: "/repo/api",
		venv: "/repo/api/.venv",
		pythonPath: "/repo/api/.venv/bin/python",
	});
	assert.deepEqual(buildPyreflyTarget("/repo/api", null, "linux"), {
		root: "/repo/api",
		venv: undefined,
		pythonPath: undefined,
	});
});

test("sameProjectRoot is case-insensitive on windows only", () => {
	assert.equal(sameProjectRoot("C:\\Repo\\API", "c:\\repo\\api", "win32"), true);
	assert.equal(sameProjectRoot("/Repo/API", "/repo/api", "linux"), false);
	assert.equal(sameProjectRoot(undefined, "x", "linux"), false);
	assert.equal(sameProjectRoot("x", "x", "linux"), true);
});

test("uses the namespaced Pyrefly fork extension id", () => {
	assert.equal(PYREFLY_EXTENSION_ID, "cerberus.pyrefly-monorepo");
});
