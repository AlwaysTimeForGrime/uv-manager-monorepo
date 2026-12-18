import { test } from "node:test";
import * as assert from "node:assert/strict";
import { evaluateLockStatus } from "../lockHealth";

test("preview lock without metadata passes when uv lock --check is clean", () => {
	const result = evaluateLockStatus({
		lockExists: true,
		lockCheck: "ok",
		declared: [{ name: "httpx", spec: ">=0.27" }],
		rootRequiresDist: [],
	});
	assert.equal(result.status, "ok");
	assert.equal(result.reason, "");
});

test("preview lock without metadata warns generically when uv lock --check is stale", () => {
	const result = evaluateLockStatus({
		lockExists: true,
		lockCheck: "stale",
		declared: [{ name: "httpx", spec: ">=0.27" }],
		rootRequiresDist: [],
	});
	assert.equal(result.status, "warn");
	assert.match(result.reason, /out of date/);
	assert.deepEqual(result.changed, []);
});

test("locks with metadata report changed dependency names when stale", () => {
	const result = evaluateLockStatus({
		lockExists: true,
		lockCheck: "stale",
		declared: [
			{ name: "httpx", spec: ">=0.28" },
			{ name: "rich", spec: ">=13" },
		],
		rootRequiresDist: [
			{ name: "httpx", spec: ">=0.27" },
			{ name: "old-dep", spec: ">=1" },
		],
	});
	assert.equal(result.status, "warn");
	assert.deepEqual(result.added, ["rich"]);
	assert.deepEqual(result.removed, ["old-dep"]);
	assert.deepEqual(result.changed, ["httpx"]);
	assert.match(result.reason, /3 dependencies/);
});

test("missing lock is reported as missing", () => {
	const result = evaluateLockStatus({
		lockExists: false,
		lockCheck: "ok",
		declared: [],
		rootRequiresDist: [],
	});
	assert.equal(result.status, "missing");
});
