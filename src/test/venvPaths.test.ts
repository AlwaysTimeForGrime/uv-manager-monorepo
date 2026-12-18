import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { findSitePackagesInVenv } from "../venvPaths";

test("finds Windows-style Lib/site-packages in a venv (even on case-insensitive filesystems)", () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "uv-venv-paths-"));
	try {
		const venv = path.join(root, ".venv");
		const sp = path.join(venv, "Lib", "site-packages");
		fs.mkdirSync(sp, { recursive: true });
		assert.equal(findSitePackagesInVenv(venv), sp);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("finds POSIX-style lib/pythonX.Y/site-packages in a venv", () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "uv-venv-paths-"));
	try {
		const venv = path.join(root, ".venv");
		const sp = path.join(venv, "lib", "python3.11", "site-packages");
		fs.mkdirSync(sp, { recursive: true });
		assert.equal(findSitePackagesInVenv(venv), sp);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("returns null when the directory is not a venv", () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "uv-venv-paths-"));
	try {
		assert.equal(findSitePackagesInVenv(root), null);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});
