import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	environmentOverrides,
	projectsFromEnvs,
	venvPathFromEnvironment,
	venvPythonPath,
	type EnvProjectLike,
	type EnvEnvironmentLike,
} from "../envsMap";

function tempDir(): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), "uv-monorepo-envs-test-"));
}

function writeProject(dir: string, name?: string): void {
	fs.mkdirSync(dir, { recursive: true });
	const pyproject = name
		? `[project]\nname = "${name}"\nversion = "0.1.0"\n`
		: `[project]\nversion = "0.1.0"\n`;
	fs.writeFileSync(path.join(dir, "pyproject.toml"), pyproject, "utf8");
}

function writeVenv(dir: string): void {
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, "pyvenv.cfg"), "home = /usr/bin/python\n", "utf8");
}

test("projectsFromEnvs keeps Python Environments projects that have pyproject.toml", () => {
	const root = tempDir();
	try {
		const api = path.join(root, "api");
		const docs = path.join(root, "docs");
		writeProject(api, "cerberus-api");
		fs.mkdirSync(docs, { recursive: true });

		const envs: EnvProjectLike[] = [
			{ name: "cerberus-api", uri: { fsPath: api } },
			{ name: "cerberus-docs", uri: { fsPath: docs } },
		];
		const projects = projectsFromEnvs(envs);
		assert.deepEqual(
			projects.map((p) => ({ root: p.root, name: p.name, hasPyproject: p.hasPyproject })),
			[{ root: api, name: "cerberus-api", hasPyproject: true }],
		);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("projectsFromEnvs falls back to the first project when none has pyproject.toml", () => {
	const root = tempDir();
	try {
		const scripts = path.join(root, "scripts");
		fs.mkdirSync(scripts, { recursive: true });
		const projects = projectsFromEnvs([
			{ name: "cerberus-scripts", uri: { fsPath: scripts } },
		]);
		assert.deepEqual(
			projects.map((p) => ({ root: p.root, name: p.name, hasPyproject: p.hasPyproject })),
			[{ root: scripts, name: "cerberus-scripts", hasPyproject: false }],
		);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("projectsFromEnvs deduplicates overlapping project roots case-insensitively on Windows", () => {
	const root = tempDir();
	try {
		const api = path.join(root, "api");
		writeProject(api, "api");
		const duplicate = process.platform === "win32" ? api.toUpperCase() : api;
		const projects = projectsFromEnvs([
			{ name: "one", uri: { fsPath: api } },
			{ name: "two", uri: { fsPath: duplicate } },
		]);
		assert.equal(projects.length, 1);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("venvPythonPath uses Scripts/python.exe on Windows and bin/python elsewhere", () => {
	assert.equal(
		venvPythonPath("C:\\repo\\.venv", "win32"),
		path.win32.join("C:\\repo\\.venv", "Scripts", "python.exe"),
	);
	assert.equal(
		venvPythonPath("/repo/.venv", "linux"),
		path.posix.join("/repo/.venv", "bin", "python"),
	);
});

test("environmentOverrides keeps only variables that differ from the base environment", () => {
	assert.deepEqual(
		environmentOverrides(
			{ KEEP: "same", CHANGE: "new", ADDED: "value", UNSET: undefined },
			{ KEEP: "same", CHANGE: "old", REMOVED: "gone" },
		),
		{ CHANGE: "new", ADDED: "value" },
	);
});

test("venvPathFromEnvironment resolves a venv directory environmentPath", () => {
	const root = tempDir();
	try {
		const venv = path.join(root, ".venv");
		writeVenv(venv);
		const env: EnvEnvironmentLike = {
			environmentPath: { fsPath: venv },
			sysPrefix: venv,
			execInfo: { run: { executable: path.join(venv, "Scripts", "python.exe") } },
		};
		assert.equal(venvPathFromEnvironment(env), venv);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("venvPathFromEnvironment resolves a python executable environmentPath to its venv root", () => {
	const root = tempDir();
	try {
		const venv = path.join(root, ".venv");
		const bin = process.platform === "win32" ? "Scripts" : "bin";
		const exe = process.platform === "win32" ? "python.exe" : "python";
		writeVenv(venv);
		fs.mkdirSync(path.join(venv, bin), { recursive: true });
		const python = path.join(venv, bin, exe);
		fs.writeFileSync(python, "", "utf8");
		const env: EnvEnvironmentLike = {
			environmentPath: { fsPath: python },
			execInfo: { run: { executable: python } },
		};
		assert.equal(venvPathFromEnvironment(env), venv);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("venvPathFromEnvironment falls back to sysPrefix and ignores non-venv interpreters", () => {
	const root = tempDir();
	try {
		const venv = path.join(root, "custom-env");
		writeVenv(venv);
		assert.equal(
			venvPathFromEnvironment({ sysPrefix: venv }),
			venv,
		);
		const systemPython = path.join(root, "system", "python.exe");
		fs.mkdirSync(path.dirname(systemPython), { recursive: true });
		fs.writeFileSync(systemPython, "", "utf8");
		assert.equal(
			venvPathFromEnvironment({
				environmentPath: { fsPath: systemPython },
				sysPrefix: path.join(root, "system"),
				execInfo: { run: { executable: systemPython } },
			}),
			undefined,
		);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});
