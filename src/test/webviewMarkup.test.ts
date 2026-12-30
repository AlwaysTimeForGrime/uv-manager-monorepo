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

test("the retired LSP tab is not contributed by the webview", () => {
	const source = providerSource();
	assert.doesNotMatch(source, /id="tab-lsp"/);
	assert.doesNotMatch(source, /id="panel-lsp"/);
	assert.doesNotMatch(source, /data-lsp-page/);
	assert.doesNotMatch(source, /data-lsp-scope/);
	assert.ok(!source.includes("LspSettingsService"));
	assert.ok(!source.includes("refreshLsp"));
});

test("webview HTML escaping covers attribute delimiters", () => {
	const source = providerSource();
	assert.match(source, /function esc\(s\)[^\n]+&quot;/);
	assert.match(source, /function esc\(s\)[^\n]+&#39;/);
});
