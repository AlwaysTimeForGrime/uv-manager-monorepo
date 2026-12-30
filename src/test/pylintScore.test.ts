import { test } from "node:test";
import * as assert from "node:assert/strict";
import {
	buildPylintScoreArgs,
	formatPylintScore,
	isVenvPath,
	matchesPylintIgnore,
	parsePylintScore,
} from "../pylintScore";

test("formats the compact Pylint status bar label with checkmark and one decimal", () => {
	assert.equal(formatPylintScore(9.803921568627452), "\u2713 9.8 Pylint");
	assert.equal(formatPylintScore(10), "\u2713 10.0 Pylint");
	assert.equal(formatPylintScore(0), "\u2713 0.0 Pylint");
});

test("builds Pylint arguments using json2 so statistics.score is included", () => {
	assert.deepEqual(
		buildPylintScoreArgs(["--disable=foo"], "C:\\repo\\a.py"),
		["--disable=foo", "--output-format=json2", "--score=yes", "C:\\repo\\a.py"],
	);
});

test("parses Pylint JSON2 score output and tolerates noisy output", () => {
	const output = JSON.stringify({
		messages: [{symbol: "line-too-long", message: "Line too long"}],
		statistics: {messageTypeCount: {refactor: 1}, score: 9.803921568627452},
	});
	assert.equal(parsePylintScore(output), 9.803921568627452);
	assert.equal(
		parsePylintScore(`log line\n${output}\n`),
		9.803921568627452,
	);
	assert.equal(parsePylintScore('prefix {"statistics":{"score":8.25}} suffix'), 8.25);
	assert.equal(parsePylintScore("[]"), undefined);
	assert.equal(parsePylintScore(""), undefined);
	assert.equal(parsePylintScore("not json"), undefined);
});

test("matches Pylint ignore patterns against full POSIX path and basename", () => {
	assert.equal(isVenvPath("C:\\Projects\\x\\.venv\\Lib\\a.py"), true);
	assert.equal(isVenvPath("/repo/.venv/lib/a.py"), true);
	assert.equal(isVenvPath("/repo/venv/lib/a.py"), false);
	assert.equal(
		matchesPylintIgnore(
			["**/.venv/**"],
			"C:\\Projects\\Cerberus\\guardian\\.venv\\Lib\\site-packages\\httpx\\_client.py",
			"win32",
		),
		true,
	);
	assert.equal(
		matchesPylintIgnore(["tests/**"], "/repo/tests/foo.py", "linux"),
		false,
	);
	assert.equal(
		matchesPylintIgnore(["**/tests/**"], "/repo/tests/foo.py", "linux"),
		true,
	);
	assert.equal(matchesPylintIgnore(["*.pyi"], "/repo/src/a.pyi", "linux"), true);
	assert.equal(matchesPylintIgnore(["/repo/*.py"], "/repo/a.py", "linux"), true);
	assert.equal(matchesPylintIgnore([], "/repo/a.py", "linux"), false);
});
