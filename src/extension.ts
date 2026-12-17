import * as vscode from "vscode";
import * as fs from "node:fs";
import * as path from "node:path";
import { UvSidebarProvider } from "./uvSidebarProvider";
import {
	runUvCommand,
	runUv,
	isUvInstalled,
	removePackageWithDeps,
	installPythonVersion,
	pinPythonVersion,
	createVenv,
	getUvPackages,
	findVenvPath,
} from "./uvRunner";
import { installUv } from "./uvInstaller";
import { detectShellKind, activationCommand } from "./shell";
import { setPythonInterpreter } from "./pythonInterop";
import { UvStatusBar } from "./statusBar";
import { registerInitSyncCommand } from "./initSync";
import { registerRunCodeLens } from "./runCodeLens";
import { ScriptsService } from "./scripts";
import { registerPep723 } from "./pep723";
import { registerDependencyHints } from "./depHints";

let _provider: UvSidebarProvider | undefined;
let _statusBar: UvStatusBar | undefined;
const _output = vscode.window.createOutputChannel("UV");

function workspacePath(): string | undefined {
	return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
}

/**
 * Minimal reader for the `[project.scripts]` table in pyproject.toml — just
 * enough to support `name = "value"` entries (the common case for console
 * scripts), without pulling in a full TOML parser dependency.
 */
function readProjectScripts(pyprojectPath: string): Record<string, string> {
	const scripts: Record<string, string> = {};
	let text: string;
	try {
		text = fs.readFileSync(pyprojectPath, "utf8");
	} catch {
		return scripts;
	}
	const section = text.match(/\[project\.scripts\]([\s\S]*?)(?:\n\[|$)/);
	if (!section) {
		return scripts;
	}
	for (const line of section[1].split("\n")) {
		const m = line.match(/^\s*([A-Za-z0-9_.-]+)\s*=\s*["']([^"']+)["']/);
		if (m) {
			scripts[m[1]] = m[2];
		}
	}
	return scripts;
}

export function activate(context: vscode.ExtensionContext) {
	if (_provider) {
		return;
	}

	registerInitSyncCommand(context);
	registerRunCodeLens(context);

	const scripts = new ScriptsService(context);
	registerPep723(context, scripts);
	registerDependencyHints(context);

	_provider = new UvSidebarProvider(context.extensionUri, scripts);
	context.subscriptions.push(
		vscode.window.registerWebviewViewProvider("uvMonorepoPackages", _provider, {
			webviewOptions: { retainContextWhenHidden: true },
		}),
	);
	context.subscriptions.push(_output);

	_statusBar = new UvStatusBar(context);
	_statusBar.refresh();

	// Keep the status bar (env name, Init button visibility) in sync with the
	// filesystem — covers `uv init`/`uv venv` run from the terminal directly,
	// not just from this extension's own commands.
	const watcher = vscode.workspace.createFileSystemWatcher(
		"**/{pyproject.toml,pyvenv.cfg}",
	);
	context.subscriptions.push(watcher);
	watcher.onDidCreate(() => _statusBar?.refresh());
	watcher.onDidDelete(() => _statusBar?.refresh());

	// Re-evaluate project health whenever the files it's derived from change —
	// including `uv lock` / `uv sync` run by hand in a terminal. Debounced
	// because a sync touches many files in quick succession.
	let healthTimer: ReturnType<typeof setTimeout> | undefined;
	const healthWatcher = vscode.workspace.createFileSystemWatcher(
		"**/{pyproject.toml,uv.lock,.python-version,pyvenv.cfg,*.dist-info/METADATA}",
	);
	const bumpHealth = () => {
		clearTimeout(healthTimer);
		healthTimer = setTimeout(() => _provider?.refreshHealth(), 600);
	};
	healthWatcher.onDidCreate(bumpHealth);
	healthWatcher.onDidChange(bumpHealth);
	healthWatcher.onDidDelete(bumpHealth);
	context.subscriptions.push(healthWatcher, { dispose: () => clearTimeout(healthTimer) });
	context.subscriptions.push(
		vscode.workspace.onDidChangeWorkspaceFolders(() => _statusBar?.refresh()),
	);

	const reg = (id: string, fn: (...a: any[]) => any) =>
		context.subscriptions.push(vscode.commands.registerCommand(id, fn));

	reg("uvMonorepo.refresh", () => {
		_provider!.refresh();
		_statusBar?.refresh();
	});

	reg("uvMonorepo.visualize", (tab?: "packages" | "python" | "venvs") => {
		_provider!.openPanel(tab ?? "venvs");
	});

	reg("uvMonorepo.add", async () => {
		const name = await vscode.window.showInputBox({
			prompt: "Package to add",
			placeHolder: "requests  or  requests==2.31.0",
		});
		if (!name) {
			return;
		}
		await vscode.window.withProgress(
			{
				location: vscode.ProgressLocation.Notification,
				title: `uv add ${name}...`,
				cancellable: false,
			},
			async () => {
				try {
					await runUv(["add", name], workspacePath());
					vscode.window.showInformationMessage(`Added "${name}"`);
					_provider!.refresh();
				} catch (e: any) {
					vscode.window.showErrorMessage(`Failed to add "${name}": ${e.message}`);
				}
			},
		);
	});

	reg("uvMonorepo.remove", async (pkgName?: string) => {
		const allPkgs = await getUvPackages();
		let name = pkgName;

		if (!name) {
			if (!allPkgs.length) {
				vscode.window.showInformationMessage("No packages found to remove.");
				return;
			}
			const pick = await vscode.window.showQuickPick(
				allPkgs
					.filter((p) => p.isTopLevel)
					.slice()
					.sort((a, b) => a.name.localeCompare(b.name))
					.map((p) => ({ label: p.name, description: p.version })),
				{ placeHolder: "Select a package to remove" },
			);
			if (!pick) {
				return;
			}
			name = pick.label;
		}

		// Build confirmation message showing what will be removed
		const pkg = allPkgs.find((p) => p.name.toLowerCase() === name!.toLowerCase());
		const deps = pkg?.requires || [];
		let msg = `Remove "${name}"?`;
		if (deps.length) {
			// Find deps that are exclusive (only required by this package)
			const exclusive = deps.filter((dep) => {
				const depPkg = allPkgs.find(
					(p) => p.name.toLowerCase() === dep.toLowerCase(),
				);
				return depPkg && depPkg.requiredBy.length <= 1;
			});
			if (exclusive.length) {
				msg += `\n\nWill also remove ${exclusive.length} exclusive dependenc${exclusive.length === 1 ? "y" : "ies"}:\n${exclusive.slice(0, 8).join(", ")}${exclusive.length > 8 ? "..." : ""}`;
			}
		}

		const answer = await vscode.window.showWarningMessage(
			msg,
			{ modal: true },
			"Remove",
		);
		if (answer !== "Remove") {
			return;
		}

		try {
			const removed = await removePackageWithDeps(name!, allPkgs);
			vscode.window.showInformationMessage(
				`Removed ${removed.length} package${removed.length === 1 ? "" : "s"}: ${removed.join(", ")}`,
			);
			_provider!.refresh();
		} catch (e: any) {
			vscode.window.showErrorMessage(`Failed to remove "${name}": ${e.message}`);
		}
	});

	reg("uvMonorepo.sync", async (opts?: { direct?: boolean }) => {
		// From the health panel we already know the user wants a real sync — skip the picker.
		const choice = opts?.direct ? { dryRun: false } : await vscode.window.showQuickPick(
			[
				{
					label: "$(sync) Sync",
					description: "Install/update the environment to match pyproject.toml",
					dryRun: false,
				},
				{
					label: "$(eye) Preview (dry run)",
					description: "Show what would change without installing anything",
					dryRun: true,
				},
			],
			{ placeHolder: "uv sync" },
		);
		if (!choice) {
			return;
		}
		const ws = workspacePath();
		await vscode.window.withProgress(
			{
				location: vscode.ProgressLocation.Notification,
				title: choice.dryRun ? "uv sync --dry-run..." : "uv sync...",
				cancellable: false,
			},
			async () => {
				try {
					const out = await runUv(
						choice.dryRun ? ["sync", "--dry-run"] : ["sync"],
						ws,
					);
					if (choice.dryRun) {
						_output.clear();
						_output.appendLine(out.trim() || "(no changes)");
						_output.show(true);
					} else {
						vscode.window.showInformationMessage("Environment synced.");
						const venv = ws ? findVenvPath(ws) : null;
						if (venv) {
							await setPythonInterpreter(venv);
						}
					}
					_provider!.refresh();
					_statusBar?.refresh();
				} catch (e: any) {
					_output.appendLine(e.message);
					_output.show(true);
					vscode.window.showErrorMessage(`uv sync failed: ${e.message}`);
				}
			},
		);
	});

	reg("uvMonorepo.lock", () => runUvCommand(["lock"]));
	reg("uvMonorepo.tree", () => runUvCommand(["tree"]));
	reg("uvMonorepo.build", () => runUvCommand(["build"]));
	reg("uvMonorepo.publish", () => runUvCommand(["publish"]));
	reg("uvMonorepo.format", () => runUvCommand(["format"]));
	reg("uvMonorepo.version", () => runUvCommand(["version"]));
	reg("uvMonorepo.export", () =>
		runUvCommand(["export", "--format", "requirements.txt"]),
	);

	reg("uvMonorepo.run", async () => {
		const ws = workspacePath();
		const pyprojectPath = ws ? path.join(ws, "pyproject.toml") : undefined;
		const scripts = pyprojectPath ? readProjectScripts(pyprojectPath) : {};
		const names = Object.keys(scripts);

		if (names.length) {
			const pick = await vscode.window.showQuickPick(
				names.map((n) => ({ label: n, description: scripts[n] })),
				{ placeHolder: "Select a script to run (uv run <script>)" },
			);
			if (!pick) {
				return;
			}
			runUvCommand(["run", pick.label]);
			return;
		}

		// No [project.scripts] found — fall back to a free-form command.
		const script = await vscode.window.showInputBox({
			prompt: "Script or command to run",
			placeHolder: "main.py",
		});
		if (script) {
			runUvCommand(["run", script]);
		}
	});

	reg("uvMonorepo.init", async () => {
		const name = await vscode.window.showInputBox({
			prompt: "Project name (blank = current dir)",
		});
		runUvCommand(name ? ["init", name] : ["init"]);
	});

	reg("uvMonorepo.toolInstall", async () => {
		const name = await vscode.window.showInputBox({
			prompt: "Tool to install",
			placeHolder: "ruff",
		});
		if (name) {
			runUvCommand(["tool", "install", name]);
		}
	});
	reg("uvMonorepo.toolRun", async () => {
		const name = await vscode.window.showInputBox({
			prompt: "Tool to run",
			placeHolder: "ruff check .",
		});
		if (name) {
			runUvCommand(["tool", "run", name]);
		}
	});
	reg("uvMonorepo.toolList", () => runUvCommand(["tool", "list"]));
	reg("uvMonorepo.toolUpgrade", () => runUvCommand(["tool", "upgrade", "--all"]));

	reg("uvMonorepo.cacheClean", async () => {
		const a = await vscode.window.showWarningMessage(
			"Clear uv cache?",
			{ modal: true },
			"Clear",
		);
		if (a === "Clear") {
			runUvCommand(["cache", "clean"]);
		}
	});
	reg("uvMonorepo.cachePrune", () => runUvCommand(["cache", "prune"]));
	reg("uvMonorepo.cacheDir", () => runUvCommand(["cache", "dir"]));
	reg("uvMonorepo.cacheSize", async () => {
		try {
			const out = await runUv(["cache", "size"]);
			vscode.window.showInformationMessage("Cache size: " + out.trim());
		} catch (e: any) {
			vscode.window.showErrorMessage(e.message);
		}
	});

	reg("uvMonorepo.selfUpdate", () => runUvCommand(["self", "update"]));

	reg("uvMonorepo.installPython", async (version?: string) => {
		const v =
			version ??
			(await vscode.window.showInputBox({
				prompt: "Python version to install",
				placeHolder: "3.12",
			}));
		if (!v) {
			return;
		}
		vscode.window.withProgress(
			{
				location: vscode.ProgressLocation.Notification,
				title: `Installing Python ${v}...`,
				cancellable: false,
			},
			async () => {
				try {
					await installPythonVersion(v);
					vscode.window.showInformationMessage(`Python ${v} installed`);
					_provider!.refresh();
				} catch (e: any) {
					vscode.window.showErrorMessage(`Failed: ${e.message}`);
				}
			},
		);
	});

	reg("uvMonorepo.pinPython", async (version?: string) => {
		const v =
			version ??
			(await vscode.window.showInputBox({
				prompt: "Python version to pin",
				placeHolder: "3.12",
			}));
		if (!v) {
			return;
		}
		try {
			await pinPythonVersion(v);
			vscode.window.showInformationMessage(`Pinned Python ${v}`);
			_provider!.refresh();
		} catch (e: any) {
			vscode.window.showErrorMessage(`Failed: ${e.message}`);
		}
	});

	reg("uvMonorepo.createVenv", async (python?: string) => {
		const name = await vscode.window.showInputBox({
			prompt: "Venv directory name",
			value: ".venv",
		});
		if (!name) {
			return;
		}
		const py =
			python ??
			(await vscode.window.showInputBox({
				prompt: "Python version (optional)",
				placeHolder: "e.g. 3.12 — leave blank for default",
			}));
		await vscode.window.withProgress(
			{
				location: vscode.ProgressLocation.Notification,
				title: `Creating "${name}"...`,
				cancellable: false,
			},
			async () => {
				try {
					await createVenv(name, py || undefined);
					vscode.window.showInformationMessage(`Venv "${name}" created`);
					const ws = workspacePath();
					if (ws) {
						await setPythonInterpreter(path.join(ws, name));
					}
					_provider!.refresh();
					_statusBar?.refresh();
				} catch (e: any) {
					vscode.window.showErrorMessage(`Failed: ${e.message}`);
				}
			},
		);
	});

	reg("uvMonorepo.deleteVenv", async (venvPath?: string) => {
		const ws = workspacePath();
		const p = venvPath ?? (ws ? findVenvPath(ws) : null);
		if (!p) {
			vscode.window.showWarningMessage("No virtual environment found to delete.");
			return;
		}
		const vname = path.basename(p);
		const answer = await vscode.window.showWarningMessage(
			`Delete venv "${vname}"? This cannot be undone.`,
			{ modal: true },
			"Delete",
		);
		if (answer !== "Delete") {
			return;
		}
		try {
			fs.rmSync(p, { recursive: true, force: true });
			vscode.window.showInformationMessage(`Deleted "${vname}"`);
			_provider!.refresh();
			_statusBar?.refresh();
		} catch (e: any) {
			vscode.window.showErrorMessage(`Failed: ${e.message}`);
		}
	});

	reg("uvMonorepo.activateVenv", async (venvPath?: string) => {
		const ws = workspacePath();
		const p = venvPath ?? (ws ? findVenvPath(ws) : null);
		if (!p) {
			vscode.window.showWarningMessage(
				"No virtual environment found to activate. Create one first.",
			);
			return;
		}
		const t = vscode.window.createTerminal("UV");
		t.show();
		t.sendText(activationCommand(p, detectShellKind(t)));
		await setPythonInterpreter(p);
		_statusBar?.refresh();
	});

	reg("uvMonorepo.install", () => installUv());

	// Run the current Python file in uv venv
	reg("uvMonorepo.runCurrentFile", async () => {
		const editor = vscode.window.activeTextEditor;
		if (!editor || editor.document.languageId !== "python") {
			vscode.window.showErrorMessage("No active Python file to run.");
			return;
		}
		const filePath = editor.document.uri.fsPath;
		// Save the file before running
		await editor.document.save();
		// Run the file using uv
		runUvCommand(["run", filePath]);
	});

	isUvInstalled()
		.then((ok) => {
			if (!ok) {
				vscode.window
					.showWarningMessage(
						"UV not found in PATH. Install it?",
						"Yes",
						"Learn more",
					)
					.then((c) => {
						if (c === "Yes") {
							installUv();
						} else if (c === "Learn more") {
							vscode.env.openExternal(
								vscode.Uri.parse(
									"https://docs.astral.sh/uv/getting-started/installation/",
								),
							);
						}
					});
			}
		})
		.catch(() => {});
}

export function deactivate() {
	_provider = undefined;
	_statusBar = undefined;
}
