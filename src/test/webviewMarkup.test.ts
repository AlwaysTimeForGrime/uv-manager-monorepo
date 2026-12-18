import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";

function providerSource(): string {
	return fs.readFileSync(
		path.resolve(process.cwd(), "src", "uvSidebarProvider.ts"),
		"utf8",
	);
}

function inlineScript(source: string): string {
	const marker = "(function() {\nvar api = acquireVsCodeApi();";
	const start = source.indexOf(marker);
	const end = source.indexOf("\n})();\n</script>", start);
	assert.ok(start >= 0, "inline webview script start marker not found");
	assert.ok(end > start, "inline webview script end marker not found");
	return source.slice(start, end + 5);
}

/**
 * Simulate the outer TypeScript template literal so escapes like `\n` are
 * processed the same way they are when the extension host builds the HTML.
 */
function renderedInlineScript(source: string): string {
	const script = inlineScript(source);
	const template =
		"`" +
		script.replace(/`/g, "\\`").replace(/\$\{/g, "\\${") +
		"`";
	return new Function("initialTab", `return ${template};`)("actions") as string;
}

test("the rendered webview inline script parses as JavaScript", () => {
	const rendered = renderedInlineScript(providerSource());
	assert.doesNotThrow(() => new Function(rendered));
});

test("the LSP tab exposes the Pyrefly and Pylint UI hooks", () => {
	const source = providerSource();
	assert.match(source, /id="tab-lsp"[^>]*data-cmd="lsp"/);
	assert.match(source, /id="panel-lsp"/);
	assert.match(source, /id="lsp-body"/);
	assert.match(source, /data-lsp-scope="workspace"/);
	assert.match(source, /data-lsp-scope="project"/);
	assert.match(source, /data-lsp-page="pyrefly"/);
	assert.match(source, /data-lsp-page="pylint"/);
	for (const hook of [
		"renderLsp",
		"lspPylintServerCard",
		"lspPylintSettingsCard",
		"lspPylintListsCard",
		"setLspPage",
		"pylintArgs",
		"pylintIgnorePatterns",
		"restartPylint",
		"showPylintLogs",
	]) {
		assert.ok(source.includes(hook), `expected webview hook: ${hook}`);
	}
});

test("webview HTML escaping covers attribute delimiters", () => {
	const source = providerSource();
	assert.match(source, /function esc\(s\)[^\n]+&quot;/);
	assert.match(source, /function esc\(s\)[^\n]+&#39;/);
});
