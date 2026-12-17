// Unit tests for the pure parsers in src/deps.ts — run with `npm run test:unit`
// (bundled by esbuild, executed by Node's built-in test runner; no VS Code needed).
import { test } from "node:test";
import * as assert from "node:assert/strict";
import {
	findDependencyStrings,
	findScriptBlock,
	parseRequirement,
	compareVersions,
	bumpSpec,
	bumpKind,
	specFloor,
	readPyprojectScripts,
	isPrerelease,
	specAllows,
} from "../deps";

const PYPROJECT = `[build-system]
requires = ["hatchling>=1.24"]  # build backend

[project]
name = "demo"
description = "Add your description here"
dependencies = [
    "requests[socks,security]>=2.31,<3",  # comment with "quotes" and ] bracket
    'rich ~= 13.7',
    "typing_extensions; python_version < '3.11'",
    "mylib @ https://example.com/mylib-1.0.tar.gz",
    """httpx==0.27.0""",
]

[project.optional-dependencies]
docs = ["mkdocs>=1.5", "mkdocs-material"]

[project.scripts]
demo = "demo.cli:main"
"demo-admin" = "demo.admin:run"

[dependency-groups]
dev = ["pytest>=8", { include-group = "lint" }]
lint = ["ruff"]

[tool.uv]
dev-dependencies = ["ipython"]

[tool.poe.tasks]
test = "pytest -q"
lint = { cmd = "ruff check .", help = "Lint the code" }
ci = ["lint", "test"]

[tool.poe.tasks.serve]
help = "Run the dev server"
cmd = "uvicorn demo.app:app --reload"

[tool.taskipy.tasks]
fmt = "ruff format ."
`;

test("finds every requirement string with the right section", () => {
	const deps = findDependencyStrings(PYPROJECT);
	const summary = deps.map((d) => `${d.section}${d.group ? ":" + d.group : ""}=${d.req?.name ?? "?"}`);
	assert.deepEqual(summary, [
		"build=hatchling",
		"project=requests",
		"project=rich",
		"project=typing_extensions",
		"project=mylib",
		"project=httpx",
		"optional:docs=mkdocs",
		"optional:docs=mkdocs-material",
		"group:dev=pytest",
		"group:lint=ruff",
		"uv-dev=ipython",
	]);
});

test("offsets point exactly at the string contents", () => {
	for (const d of findDependencyStrings(PYPROJECT)) {
		assert.equal(PYPROJECT.slice(d.start, d.end), d.text);
	}
});

test("ignores non-dependency strings (description, include-group, comments)", () => {
	const texts = findDependencyStrings(PYPROJECT).map((d) => d.text);
	assert.ok(!texts.includes("Add your description here"));
	assert.ok(!texts.includes("lint"));
	assert.ok(!texts.some((t) => t.includes("quotes")));
});

test("parses PEP 508 parts", () => {
	const r = parseRequirement("requests[socks,security]>=2.31,<3")!;
	assert.equal(r.name, "requests");
	assert.equal(r.extras, "[socks,security]");
	assert.equal(r.spec, ">=2.31,<3");
	assert.equal("requests[socks,security]>=2.31,<3".slice(r.specStart, r.specEnd), ">=2.31,<3");
	const t = parseRequirement("typing_extensions; python_version < '3.11'")!;
	assert.equal(t.norm, "typing-extensions");
	assert.equal(t.spec, "");
	assert.equal(t.marker, "python_version < '3.11'");
	const u = parseRequirement("mylib @ https://example.com/mylib-1.0.tar.gz")!;
	assert.equal(u.url, "https://example.com/mylib-1.0.tar.gz");
	assert.equal(parseRequirement("rich ~= 13.7")!.spec, "~=13.7");
	assert.equal(parseRequirement("Add your description here"), null);
});

test("PEP 440 comparison", () => {
	assert.ok(compareVersions("2.32.3", "2.33.0") < 0);
	assert.ok(compareVersions("1.10", "1.9") > 0);
	assert.ok(compareVersions("2.0.0rc1", "2.0.0") < 0);
	assert.ok(compareVersions("2.0.0a1", "2.0.0b1") < 0);
	assert.ok(compareVersions("2.0.0.post1", "2.0.0") > 0);
	assert.ok(compareVersions("2.0.0.dev1", "2.0.0a1") < 0);
	assert.equal(compareVersions("1.0", "1.0.0"), 0);
	assert.ok(isPrerelease("3.0.0b2") && !isPrerelease("3.0.0"));
	assert.equal(bumpKind("2.31.0", "3.0.0"), "major");
	assert.equal(bumpKind("2.31.0", "2.32.0"), "minor");
	assert.equal(bumpKind("2.31.0", "2.31.1"), "patch");
	assert.equal(bumpKind("2.31.0", "2.31.0"), "none");
	assert.equal(specFloor(">=2.31,<3"), "2.31");
});

test("bump keeps the author's specifier style", () => {
	assert.deepEqual(bumpSpec("", "2.33.0"), { spec: ">=2.33.0", droppedCap: "" });
	assert.deepEqual(bumpSpec("==0.27.0", "0.28.1"), { spec: "==0.28.1", droppedCap: "" });
	assert.deepEqual(bumpSpec(">=2.31,<3", "2.33.0"), { spec: ">=2.33.0,<3", droppedCap: "" });
	assert.deepEqual(bumpSpec(">=2.31,<3", "3.1.0"), { spec: ">=3.1.0", droppedCap: "<3" });
	assert.deepEqual(bumpSpec("~=13.7", "14.2.1"), { spec: "~=14.2", droppedCap: "" });
	assert.deepEqual(bumpSpec("<3", "2.5"), { spec: ">=2.5,<3", droppedCap: "" });
	assert.equal(bumpSpec("===1.0", "2.0"), null);
});

test("PEP 723 block: dependencies mapped back to document offsets", () => {
	const py = [
		"#!/usr/bin/env python3",
		"# /// script",
		'# requires-python = ">=3.12"',
		"# dependencies = [",
		'#   "requests<3",',
		'#   "rich",',
		"# ]",
		"# ///",
		"",
		"import requests",
	].join("\n");
	const b = findScriptBlock(py)!;
	assert.equal(b.startLine, 1);
	assert.equal(b.endLine, 7);
	assert.equal(b.requiresPython, ">=3.12");
	assert.deepEqual(b.dependencies.map((d) => d.text), ["requests<3", "rich"]);
	for (const d of b.dependencies) {
		assert.equal(py.slice(d.start, d.end), d.text);
	}
});

test("PEP 723: rejects unterminated / malformed blocks", () => {
	assert.equal(findScriptBlock("# /// script\n# x = 1\nprint(1)\n"), null);
	assert.equal(findScriptBlock("print('no block')"), null);
});

test("reads project scripts, poe and taskipy tasks", () => {
	const s = readPyprojectScripts(PYPROJECT).map((x) => `${x.kind}:${x.name}=${x.detail}${x.help ? " (" + x.help + ")" : ""}`);
	assert.deepEqual(s, [
		"project:demo=demo.cli:main",
		"project:demo-admin=demo.admin:run",
		"poe:test=pytest -q",
		"poe:lint=ruff check . (Lint the code)",
		'poe:ci=sequence ["lint", "test"]',
		"poe:serve=cmd: uvicorn demo.app:app --reload (Run the dev server)",
		"taskipy:fmt=ruff format .",
	]);
});

test("specifier evaluation", () => {
	assert.ok(specAllows(">=2.31,<3", "2.33.0"));
	assert.ok(!specAllows(">=2.31,<3", "3.0.0"));
	assert.ok(!specAllows("<0.20", "0.28.1"));
	assert.ok(specAllows("~=13.7", "13.9.4") && !specAllows("~=13.7", "14.0"));
	assert.ok(specAllows("~=1.4.5", "1.4.9") && !specAllows("~=1.4.5", "1.5.0"));
	assert.ok(specAllows("==2.*", "2.9.1") && !specAllows("==2.*", "3.0"));
	assert.ok(!specAllows("!=1.5", "1.5.0") && specAllows("!=1.5", "1.6"));
	assert.ok(specAllows("", "1.0"));
});
