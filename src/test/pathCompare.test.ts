import { test } from "node:test";
import * as assert from "node:assert/strict";
import { sameProjectRoot } from "../pathCompare";

test("sameProjectRoot is case-insensitive on windows only", () => {
	assert.equal(sameProjectRoot("C:\\Repo\\API", "c:\\repo\\api", "win32"), true);
	assert.equal(sameProjectRoot("/Repo/API", "/repo/api", "linux"), false);
	assert.equal(sameProjectRoot(undefined, "x", "linux"), false);
	assert.equal(sameProjectRoot("x", "x", "linux"), true);
});
