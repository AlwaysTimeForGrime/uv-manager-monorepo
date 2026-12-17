import { spawnSync } from "node:child_process";
import { readdirSync, rmSync } from "node:fs";
import path from "node:path";
import { build } from "esbuild";

const testDir = "src/test";
const outDir = "out/unit";
const entries = readdirSync(testDir)
	.filter((name) => name.endsWith(".test.ts"))
	.sort()
	.map((name) => path.join(testDir, name));

rmSync(outDir, { recursive: true, force: true });
await build({
	entryPoints: entries,
	bundle: true,
	platform: "node",
	format: "cjs",
	outdir: outDir,
	logLevel: "warning",
});

const outputs = entries.map((entry) =>
	path.join(outDir, entry.slice(testDir.length + 1).replace(/\.ts$/, ".js")),
);
const result = spawnSync(process.execPath, ["--test", ...outputs], {
	stdio: "inherit",
});
process.exit(result.status ?? 1);
