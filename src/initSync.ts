import * as vscode from "vscode";
import * as fs from "node:fs";
import * as path from "node:path";

// ---------------------------------------------------------------------------
// Sync __init__.py: for every sibling .py file in the same folder, pull out
// its top-level `def`/`class` names and rewrite __init__.py as
//   from .modname import name1, name2
// plus a generated __all__ = [...]
// ---------------------------------------------------------------------------

const NAME_RE = /^(?:def|class)\s+([A-Za-z_][A-Za-z0-9_]*)/;

function topLevelNames(filePath: string): string[] {
	const names: string[] = [];
	const text = fs.readFileSync(filePath, "utf8");
	for (const line of text.split("\n")) {
		// only top-level (unindented) defs/classes count as public API
		if (/^\s/.test(line)) {
			continue;
		}
		const m = line.match(NAME_RE);
		if (m && !m[1].startsWith("_")) {
			names.push(m[1]);
		}
	}
	return names;
}

function listSiblingModules(folder: string): { modName: string; names: string[] }[] {
	const results: { modName: string; names: string[] }[] = [];
	for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
		if (!entry.isFile() || !entry.name.endsWith(".py")) {
			continue;
		}
		if (entry.name === "__init__.py") {
			continue;
		}
		const modName = entry.name.slice(0, -3);
		const names = topLevelNames(path.join(folder, entry.name));
		if (names.length > 0) {
			results.push({ modName, names });
		}
	}
	// stable, readable order
	results.sort((a, b) => a.modName.localeCompare(b.modName));
	return results;
}

export function buildInitContent(folder: string): string {
	const modules = listSiblingModules(folder);
	const lines: string[] = [];
	const allNames: string[] = [];

	for (const { modName, names } of modules) {
		lines.push(`from .${modName} import ${names.join(", ")}`);
		allNames.push(...names);
	}

	lines.push("");
	lines.push(
		`__all__ = [${allNames.map((n) => `"${n}"`).join(", ")}]`,
	);
	lines.push("");

	return lines.join("\n");
}

/** folder is the directory containing __init__.py (e.g. the "tester" package dir). */
export async function syncInitFile(folder: string): Promise<void> {
	const initPath = path.join(folder, "__init__.py");
	const content = buildInitContent(folder);
	fs.writeFileSync(initPath, content, "utf8");

	// Refresh the editor view if that file is already open
	const doc = vscode.workspace.textDocuments.find(
		(d) => d.uri.fsPath === initPath,
	);
	if (doc) {
		await vscode.window.showTextDocument(doc, { preview: false });
	}
}

/**
 * Registers the manual "UV: Sync __init__.py exports" command. No file
 * watching happens automatically — this only runs when the user triggers it
 * via the CodeLens above __init__.py, the editor right-click menu, or the
 * Explorer folder context menu.
 */
export function registerInitSyncCommand(context: vscode.ExtensionContext): void {
	context.subscriptions.push(
		vscode.commands.registerCommand(
			"uvMonorepo.syncInit",
			async (target?: vscode.Uri) => {
				const folder =
					target?.fsPath ??
					(vscode.window.activeTextEditor
						? path.dirname(vscode.window.activeTextEditor.document.uri.fsPath)
						: undefined);
				if (!folder) {
					vscode.window.showErrorMessage("No folder selected to sync.");
					return;
				}
				await syncInitFile(folder);
				vscode.window.showInformationMessage(
					`__init__.py updated for "${path.basename(folder)}"`,
				);
			},
		),
	);
}
