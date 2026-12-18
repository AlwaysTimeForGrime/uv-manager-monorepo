import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	discoverUvProjects,
	isPathInside,
	matchesExclude,
	projectForPath,
	resolveActiveProject,
} from "../projectDiscovery";

function tempDir(): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), "uv-monorepo-test-"));
}

function writeProject(dir: string, name?: string): void {
	fs.mkdirSync(dir, { recursive: true });
	const pyproject = name
		? `[project]\nname = "${name}"\nversion = "0.1.0"\n`
		: `[project]\nversion = "0.1.0"\n`;
	fs.writeFileSync(path.join(dir, "pyproject.toml"), pyproject, "utf8");
}

test("discovers each workspace folder with a pyproject.toml", () => {
	const root = tempDir();
	try {
		const api = path.join(root, "api");
		const bench = path.join(root, "bench");
		writeProject(api, "cerberus-api");
		writeProject(bench, "cerberus-bench");

		const projects = discoverUvProjects([api, bench]);
		assert.deepEqual(
			projects.map((p) => ({ root: p.root, name: p.name, hasPyproject: p.hasPyproject })),
			[
				{ root: api, name: "cerberus-api", hasPyproject: true },
				{ root: bench, name: "cerberus-bench", hasPyproject: true },
			],
		);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("discovers nested projects in a single-root monorepo and skips env/cache dirs", () => {
	const root = tempDir();
	try {
		writeProject(path.join(root, "api"), "api-svc");
		writeProject(path.join(root, "packages", "bench"), "bench-lib");
		writeProject(path.join(root, ".venv", "lib", "python"), "venv-junk");
		writeProject(path.join(root, "node_modules", "pkg"), "node-junk");
		writeProject(path.join(root, "web", "node_modules", "pkg"), "node-junk-2");

		const projects = discoverUvProjects([root]);
		assert.deepEqual(
			projects.map((p) => path.relative(root, p.root).replace(/\\/g, "/")).sort(),
			["api", "packages/bench"],
		);
		const bench = projects.find((p) => p.name === "bench-lib");
		assert.ok(bench);
		assert.equal(bench.root, path.join(root, "packages", "bench"));
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("falls back to the workspace folder when no pyproject.toml exists", () => {
	const root = tempDir();
	try {
		const docs = path.join(root, "docs");
		fs.mkdirSync(docs, { recursive: true });
		assert.deepEqual(discoverUvProjects([docs]), [
			{ root: docs, name: "docs", hasPyproject: false },
		]);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("deduplicates overlapping workspace folders", () => {
	const root = tempDir();
	try {
		const api = path.join(root, "api");
		writeProject(api, "api-svc");
		const projects = discoverUvProjects([root, api]);
		assert.equal(projects.length, 1);
		assert.equal(projects[0].root, api);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("projectForPath picks the deepest containing project", () => {
	const projects = [
		{ root: path.join("C:", "repo"), name: "root", hasPyproject: true },
		{ root: path.join("C:", "repo", "api"), name: "api", hasPyproject: true },
		{ root: path.join("C:", "repo", "api2"), name: "api2", hasPyproject: true },
	];
	const root = process.platform === "win32" ? projects[0].root : "/repo";
	if (process.platform !== "win32") {
		projects[0].root = "/repo";
		projects[1].root = "/repo/api";
		projects[2].root = "/repo/api2";
	}
	const inside = process.platform === "win32"
		? path.join(projects[1].root, "src", "app.py")
		: "/repo/api/src/app.py";
	assert.equal(projectForPath(projects, inside)?.name, "api");
	const sibling = process.platform === "win32"
		? path.join(projects[2].root, "src", "app.py")
		: "/repo/api2/src/app.py";
	assert.equal(projectForPath(projects, sibling)?.name, "api2");
	assert.equal(
		projectForPath(projects, process.platform === "win32" ? "C:\\elsewhere\\x.py" : "/elsewhere/x.py"),
		undefined,
	);
});

test("isPathInside does not match sibling prefixes", () => {
	const root = process.platform === "win32" ? "C:\\repo\\api" : "/repo/api";
	const child = process.platform === "win32" ? "C:\\repo\\api\\src\\a.py" : "/repo/api/src/a.py";
	const sibling = process.platform === "win32" ? "C:\\repo\\api2\\a.py" : "/repo/api2/a.py";
	assert.equal(isPathInside(root, child), true);
	assert.equal(isPathInside(root, sibling), false);
	assert.equal(isPathInside(root, root), true);
});

test("respects discovery exclude patterns and maxDepth", () => {
	const root = tempDir();
	try {
		writeProject(path.join(root, "api"), "api-svc");
		writeProject(path.join(root, "examples", "demo"), "demo");
		writeProject(path.join(root, "packages", "one", "nested", "deep"), "deep");
		const projects = discoverUvProjects([root], {
			maxDepth: 3,
			exclude: ["examples", "**/nested/**"],
		});
		assert.deepEqual(
			projects.map((p) => path.relative(root, p.root).replace(/\\/g, "/")),
			["api"],
		);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("matchesExclude supports names and glob paths", () => {
	assert.equal(matchesExclude("examples", "examples", ["examples"]), true);
	assert.equal(matchesExclude("packages/examples", "examples", ["examples"]), true);
	assert.equal(matchesExclude("tests/fixtures/api", "api", ["**/fixtures/**"]), true);
	assert.equal(matchesExclude("tests/fixtures", "fixtures", ["**/fixtures/**"]), true);
	assert.equal(matchesExclude("api", "api", ["examples", "**/fixtures/**"]), false);
	assert.equal(matchesExclude("packages/one/nested", "nested", ["**/nested/**"]), true);
});

test("resolveActiveProject follows active editor or honors a pinned selection", () => {
	const api = { root: path.join("C:", "repo", "api"), name: "api", hasPyproject: true };
	const bench = { root: path.join("C:", "repo", "bench"), name: "bench", hasPyproject: true };
	const projects = [api, bench];
	const benchFile = path.join(bench.root, "src", "x.py");
	const outsideFile = path.join("C:", "repo", "README.md");

	assert.equal(
		resolveActiveProject(projects, { followActiveEditor: true, editorPath: benchFile })?.name,
		"bench",
	);
	assert.equal(
		resolveActiveProject(projects, { followActiveEditor: true, editorPath: outsideFile, selectedRoot: api.root })?.name,
		"api",
	);
	assert.equal(
		resolveActiveProject(projects, { followActiveEditor: false, selectedRoot: bench.root, editorPath: path.join(api.root, "a.py") })?.name,
		"bench",
	);
	assert.equal(
		resolveActiveProject(projects, { followActiveEditor: true, editorPath: outsideFile })?.name,
		"api",
	);
	assert.equal(resolveActiveProject([], { followActiveEditor: true }), undefined);
});
