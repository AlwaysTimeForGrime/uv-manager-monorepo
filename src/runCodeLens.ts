import * as vscode from "vscode";
import * as path from "node:path";
import { findScriptBlock } from "./deps";

// ---------------------------------------------------------------------------
// Inline "Run in UV venv" CodeLens — shown directly above code in the editor
// instead of as a toolbar icon. Always shows one lens at the top of the file;
// additionally shows one right above `if __name__ == "__main__":` when present,
// since that's the natural "entry point" spot people look for it.
// ---------------------------------------------------------------------------

const MAIN_GUARD_RE = /^\s*if\s+__name__\s*==\s*["']__main__["']\s*:/;

function isInitFile(document: vscode.TextDocument): boolean {
	return path.basename(document.uri.fsPath) === "__init__.py";
}

export class UvRunCodeLensProvider implements vscode.CodeLensProvider {
	private readonly _onDidChangeCodeLenses = new vscode.EventEmitter<void>();
	readonly onDidChangeCodeLenses = this._onDidChangeCodeLenses.event;

	refresh(): void {
		this._onDidChangeCodeLenses.fire();
	}

	provideCodeLenses(
		document: vscode.TextDocument,
	): vscode.CodeLens[] {
		if (document.languageId !== "python") {
			return [];
		}

		// __init__.py gets a different lens: regenerate instead of run.
		if (isInitFile(document)) {
			const folder = path.dirname(document.uri.fsPath);
			return [
				new vscode.CodeLens(new vscode.Range(0, 0, 0, 0), {
					title: "Sync $(sync)_exports",
					command: "uvMonorepo.syncInit",
					arguments: [vscode.Uri.file(folder)],
				}),
			];
		}

		// PEP 723 scripts get their own lenses (Run script / Add dependency / Lock)
		if (findScriptBlock(document.getText())) {
			return [];
		}

		const lenses: vscode.CodeLens[] = [];
		const runCommand: vscode.Command = {
			title: "$(uv-monorepo-run) Run in venv",
			command: "uvMonorepo.runCurrentFile",
			arguments: [document.uri],
		};

		// Top-of-file lens, always present for any .py file
		lenses.push(new vscode.CodeLens(new vscode.Range(0, 0, 0, 0), runCommand));

		// Extra lens right above the __main__ guard, if there is one
		for (let i = 0; i < document.lineCount; i++) {
			if (MAIN_GUARD_RE.test(document.lineAt(i).text)) {
				lenses.push(
					new vscode.CodeLens(new vscode.Range(i, 0, i, 0), runCommand),
				);
				break;
			}
		}

		return lenses;
	}
}

export function registerRunCodeLens(
	context: vscode.ExtensionContext,
): void {
	const provider = new UvRunCodeLensProvider();
	context.subscriptions.push(
		vscode.languages.registerCodeLensProvider(
			{ language: "python" },
			provider,
		),
	);
	// Keep lenses in sync if the file gains/loses a __main__ guard while
	// editing — debounced so a fast typist doesn't trigger a rescan on
	// every single keystroke.
	let debounceHandle: ReturnType<typeof setTimeout> | undefined;
	context.subscriptions.push(
		vscode.workspace.onDidChangeTextDocument((e) => {
			if (e.document.languageId !== "python") {
				return;
			}
			if (debounceHandle) {
				clearTimeout(debounceHandle);
			}
			debounceHandle = setTimeout(() => provider.refresh(), 300);
		}),
	);
}
