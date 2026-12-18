import * as vscode from "vscode";
import * as fs from "node:fs";
import * as path from "node:path";
import { findScriptBlock, scriptBlockTemplate } from "./deps";
import { runUv, findVenvPath } from "./uvRunner";
import type { ScriptsService } from "./scripts";

// ---------------------------------------------------------------------------
// PEP 723 inline script metadata: CodeLens above `# /// script` blocks plus
// the commands behind it (run, add/remove dependency, lock, add a block).
// ---------------------------------------------------------------------------

class ScriptBlockLens implements vscode.CodeLensProvider {
	private readonly _onDidChange = new vscode.EventEmitter<void>();
	readonly onDidChangeCodeLenses = this._onDidChange.event;
	refresh() {
		this._onDidChange.fire();
	}

	provideCodeLenses(doc: vscode.TextDocument): vscode.CodeLens[] {
		const block = findScriptBlock(doc.getText());
		if (!block) {
			return [];
		}
		const at = new vscode.Range(block.startLine, 0, block.startLine, 0);
		const locked = fs.existsSync(`${doc.uri.fsPath}.lock`);
		const n = block.dependencies.length;
		const info = [`${n} dep${n === 1 ? "" : "s"}`, block.requiresPython && `py ${block.requiresPython}`].filter(Boolean).join(" · ");
		return [
			new vscode.CodeLens(at, { title: "$(uv-monorepo-run) Run script", command: "uvMonorepo.script.run", arguments: [doc.uri], tooltip: "uv run — installs the script's dependencies into an isolated, cached environment" }),
			new vscode.CodeLens(at, { title: "$(add) Add dependency", command: "uvMonorepo.script.add", arguments: [doc.uri], tooltip: "uv add --script" }),
			new vscode.CodeLens(at, locked
				? { title: "$(lock) Locked · re-lock", command: "uvMonorepo.script.lock", arguments: [doc.uri], tooltip: `Pinned in ${path.basename(doc.uri.fsPath)}.lock — click to update` }
				: { title: "$(unlock) Lock", command: "uvMonorepo.script.lock", arguments: [doc.uri], tooltip: "uv lock --script — pin exact versions for reproducible runs" }),
			new vscode.CodeLens(at, { title: `$(package) ${info}`, command: "uvMonorepo.script.deps", arguments: [doc.uri], tooltip: "Show / remove dependencies" }),
		];
	}
}

function targetUri(arg?: vscode.Uri): vscode.Uri | undefined {
	const uri = arg ?? vscode.window.activeTextEditor?.document.uri;
	if (!uri || !uri.fsPath.endsWith(".py")) {
		vscode.window.showWarningMessage("Open a Python file first.");
		return undefined;
	}
	return uri;
}

/** uv edits the file on disk — make sure we don't clobber unsaved changes either way. */
async function saveFirst(uri: vscode.Uri) {
	const doc = vscode.workspace.textDocuments.find((d) => d.uri.fsPath === uri.fsPath);
	if (doc?.isDirty) {
		await doc.save();
	}
}

async function uvOnScript(title: string, args: string[], uri: vscode.Uri): Promise<boolean> {
	await saveFirst(uri);
	return vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title, cancellable: false }, async () => {
		try {
			await runUv(args, path.dirname(uri.fsPath));
			return true;
		} catch (e: any) {
			vscode.window.showErrorMessage(`${title} failed: ${String(e.message).trim().split("\n").slice(-3).join(" ")}`);
			return false;
		}
	});
}

function defaultRequiresPython(ws?: string): string {
	if (ws) {
		try {
			const pin = fs.readFileSync(path.join(ws, ".python-version"), "utf8").trim().match(/^(\d+\.\d+)/)?.[1];
			if (pin) {
				return `>=${pin}`;
			}
		} catch {
			/* no pin */
		}
		const venv = findVenvPath(ws);
		if (venv) {
			try {
				const v = fs.readFileSync(path.join(venv, "pyvenv.cfg"), "utf8").match(/version(?:_info)?\s*=\s*(\d+\.\d+)/)?.[1];
				if (v) {
					return `>=${v}`;
				}
			} catch {
				/* skip */
			}
		}
	}
	return ">=3.12";
}

export function registerPep723(
	context: vscode.ExtensionContext,
	scripts: ScriptsService,
	resolveProjectRoot?: (fsPath: string) => string | undefined,
) {
	const lens = new ScriptBlockLens();
	context.subscriptions.push(vscode.languages.registerCodeLensProvider({ language: "python" }, lens));

	let t: ReturnType<typeof setTimeout> | undefined;
	context.subscriptions.push(
		vscode.workspace.onDidChangeTextDocument((e) => {
			if (e.document.languageId === "python") {
				clearTimeout(t);
				t = setTimeout(() => lens.refresh(), 300);
			}
		}),
	);
	const lockWatch = vscode.workspace.createFileSystemWatcher("**/*.py.lock");
	lockWatch.onDidCreate(() => lens.refresh());
	lockWatch.onDidDelete(() => lens.refresh());
	context.subscriptions.push(lockWatch);

	const reg = (id: string, fn: (...a: any[]) => any) => context.subscriptions.push(vscode.commands.registerCommand(id, fn));

	reg("uvMonorepo.script.run", async (arg?: vscode.Uri) => {
		const uri = targetUri(arg);
		if (uri) {
			await scripts.runFile(uri);
		}
	});

	reg("uvMonorepo.script.add", async (arg?: vscode.Uri) => {
		const uri = targetUri(arg);
		if (!uri) {
			return;
		}
		const input = await vscode.window.showInputBox({
			prompt: `Add dependencies to ${path.basename(uri.fsPath)} (space-separated)`,
			placeHolder: "requests rich>=13",
		});
		const pkgs = input?.split(/\s+/).filter(Boolean);
		if (!pkgs?.length) {
			return;
		}
		if (await uvOnScript(`uv add --script ${pkgs.join(" ")}`, ["add", "--script", uri.fsPath, ...pkgs], uri)) {
			vscode.window.setStatusBarMessage(`$(check) Added ${pkgs.join(", ")}`, 4000);
		}
	});

	reg("uvMonorepo.script.remove", async (arg?: vscode.Uri, name?: string) => {
		const uri = targetUri(arg);
		if (!uri || !name) {
			return;
		}
		await uvOnScript(`uv remove --script ${name}`, ["remove", "--script", uri.fsPath, name], uri);
	});

	reg("uvMonorepo.script.lock", async (arg?: vscode.Uri) => {
		const uri = targetUri(arg);
		if (!uri) {
			return;
		}
		if (await uvOnScript("uv lock --script", ["lock", "--script", uri.fsPath], uri)) {
			lens.refresh();
			vscode.window.setStatusBarMessage(`$(lock) Locked ${path.basename(uri.fsPath)}`, 4000);
		}
	});

	reg("uvMonorepo.script.deps", async (arg?: vscode.Uri) => {
		const uri = targetUri(arg);
		if (!uri) {
			return;
		}
		const doc = await vscode.workspace.openTextDocument(uri);
		const block = findScriptBlock(doc.getText());
		if (!block) {
			return;
		}
		type Item = vscode.QuickPickItem & { dep?: string; add?: boolean };
		const items: Item[] = [
			...block.dependencies.map((d) => ({ label: d.req?.name ?? d.text, description: d.req?.spec || "", detail: d.req?.marker ? `only when ${d.req.marker}` : undefined, dep: d.req?.name ?? d.text })),
			{ label: "", kind: vscode.QuickPickItemKind.Separator },
			{ label: "$(add) Add dependency…", add: true },
		];
		const pick = await vscode.window.showQuickPick(items, { placeHolder: `Dependencies of ${path.basename(uri.fsPath)} — pick one to remove it` });
		if (pick?.add) {
			await vscode.commands.executeCommand("uvMonorepo.script.add", uri);
		} else if (pick?.dep) {
			const ok = await vscode.window.showWarningMessage(`Remove ${pick.dep} from this script?`, "Remove");
			if (ok) {
				await vscode.commands.executeCommand("uvMonorepo.script.remove", uri, pick.dep);
			}
		}
	});

	reg("uvMonorepo.script.init", async (arg?: vscode.Uri) => {
		const uri = targetUri(arg);
		if (!uri) {
			return;
		}
		const doc = await vscode.workspace.openTextDocument(uri);
		if (findScriptBlock(doc.getText())) {
			vscode.window.showInformationMessage("This file already has a `# /// script` block.");
			return;
		}
		// Keep a shebang / encoding cookie on top, per convention
		let line = 0;
		while (line < Math.min(2, doc.lineCount) && /^#!|^#.*coding[:=]/.test(doc.lineAt(line).text)) {
			line++;
		}
		const editor = await vscode.window.showTextDocument(doc);
		const projectRoot =
			resolveProjectRoot?.(uri.fsPath) ??
			vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
		await editor.edit((e) => e.insert(new vscode.Position(line, 0), scriptBlockTemplate(defaultRequiresPython(projectRoot)) + (doc.lineAt(line).isEmptyOrWhitespace ? "" : "\n")));
		// Put the cursor inside `dependencies = [|]`
		const depLine = line + 2;
		const col = editor.document.lineAt(depLine).text.indexOf("[") + 1;
		editor.selection = new vscode.Selection(depLine, col, depLine, col);
		vscode.window.setStatusBarMessage("$(info) Add packages inside dependencies = [ ] — completions are available", 6000);
	});
}
