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
import { ProjectManager } from "./projects";
import { PylintScoreStatus } from "./pylintScoreStatus";
import {
	getActivePythonEnvsBridge,
	PythonEnvsBridge,
	setActivePythonEnvsBridge,
} from "./pythonEnvs";

let _provider: UvSidebarProvider | undefined;
let _statusBar: UvStatusBar | undefined;
const _output = vscode.window.createOutputChannel("UV");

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

export async function activate(context: vscode.ExtensionContext) {
	if (_provider) {
		return;
	}

	registerInitSyncCommand(context);
	registerRunCodeLens(context);

	const pythonEnvs = new PythonEnvsBridge((line) => _output.appendLine(line));
	context.subscriptions.push(pythonEnvs);
	setActivePythonEnvsBridge(pythonEnvs);
	const pythonEnvsReady = await pythonEnvs.initialize();
	_output.appendLine(
		pythonEnvsReady
			? "Python Environments API connected."
			: "Python Environments API unavailable; using filesystem fallbacks.",
	);

	const projects = new ProjectManager(context, pythonEnvs);
	const activeRoot = () => projects.getActiveRoot();
	const rootForPath = (fsPath?: string) =>
		fsPath ? projects.projectForPath(fsPath)?.root ?? projects.getActiveRoot() : projects.getActiveRoot();

	const scripts = new ScriptsService(
		context,
		() => projects.getProjects(),
		(root) => pythonEnvs.getEnvironmentOverrides(root),
	);
	const pylintScore = new PylintScoreStatus(projects);
	context.subscriptions.push(pylintScore);
	projects.onDidChange(() => {
		scripts.refreshDeclared();
		_statusBar?.refresh();
	});
	registerPep723(context, scripts, (fsPath) => projects.projectForPath(fsPath)?.root);
	registerDependencyHints(
		context,
		() => projects.getProjects().map((p) => p.root),
		(fsPath) => projects.projectForPath(fsPath)?.root,
	);

	_provider = new UvSidebarProvider(context.extensionUri, projects, scripts);
	context.subscriptions.push(
		vscode.window.registerWebviewViewProvider("uvMonorepoPackages", _provider, {
			webviewOptions: { retainContextWhenHidden: true },
		}),
	);
	context.subscriptions.push(_output);

	_statusBar = new UvStatusBar(context, projects);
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

	reg("uvMonorepo.selectProject", async (root?: string | null) => {
		if (root === null || root === "__auto__") {
			projects.followEditor();
			return;
		}
		if (typeof root === "string") {
			projects.selectProject(root);
			return;
		}
		const items: Array<vscode.QuickPickItem & { root?: string; follow?: boolean }> =
			projects.getProjects().map((p) => ({
				label: p.name,
				description: p.root,
				picked: p.root === projects.getActiveRoot(),
				root: p.root,
			}));
		if (items.length > 1) {
			items.unshift({
				label: "$(sync) Auto (follow active editor)",
				follow: true,
			});
		}
		const pick = await vscode.window.showQuickPick(items, {
			placeHolder: "Select uv project",
		});
		if (!pick) {
			return;
		}
		if (pick.follow) {
			projects.followEditor();
		} else if (pick.root) {
			projects.selectProject(pick.root);
		}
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
					await runUv(["add", name], activeRoot());
					vscode.window.showInformationMessage(`Added "${name}"`);
					_provider!.refresh();
				} catch (e: any) {
					vscode.window.showErrorMessage(`Failed to add "${name}": ${e.message}`);
				}
			},
		);
	});

	reg("uvMonorepo.remove", async (pkgName?: string) => {
		const root = activeRoot();
		const allPkgs = await getUvPackages(root);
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
			const removed = await removePackageWithDeps(name!, allPkgs, root);
			vscode.window.showInformationMessage(
				`Removed ${removed.length} package${removed.length === 1 ? "" : "s"}: ${removed.join(", ")}`,
			);
			_provider!.refresh();
		} catch (e: any) {
			vscode.window.showErrorMessage(`Failed to remove "${name}": ${e.message}`);
		}
	});

	reg("uvMonorepo.sync", async (opts?: { direct?: boolean; root?: string } | string) => {
		const direct = typeof opts === "string" ? false : !!opts?.direct;
		const targetRoot = (typeof opts === "string" ? opts : opts?.root) ?? activeRoot();
		// From the health panel we already know the user wants a real sync — skip the picker.
		const choice = direct ? { dryRun: false } : await vscode.window.showQuickPick(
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
		const ws = targetRoot;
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
							await setPythonInterpreter(venv, ws);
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

	reg("uvMonorepo.lock", (root?: string) => runUvCommand(["lock"], undefined, root ?? activeRoot()));
	reg("uvMonorepo.tree", (root?: string) => runUvCommand(["tree"], undefined, root ?? activeRoot()));
	reg("uvMonorepo.build", (root?: string) => runUvCommand(["build"], undefined, root ?? activeRoot()));
	reg("uvMonorepo.publish", (root?: string) => runUvCommand(["publish"], undefined, root ?? activeRoot()));
	reg("uvMonorepo.format", (root?: string) => runUvCommand(["format"], undefined, root ?? activeRoot()));
	reg("uvMonorepo.version", (root?: string) => runUvCommand(["version"], undefined, root ?? activeRoot()));
	reg("uvMonorepo.export", (root?: string) =>
		runUvCommand(["export", "--format", "requirements.txt"], undefined, root ?? activeRoot()),
	);

	reg("uvMonorepo.run", async () => {
		const ws = activeRoot();
		const pyprojectPath = ws ? path.join(ws, "pyproject.toml") : undefined;
		const projectScripts = pyprojectPath ? readProjectScripts(pyprojectPath) : {};
		const names = Object.keys(projectScripts);

		if (names.length) {
			const pick = await vscode.window.showQuickPick(
				names.map((n) => ({ label: n, description: projectScripts[n] })),
				{ placeHolder: "Select a script to run (uv run <script>)" },
			);
			if (!pick) {
				return;
			}
			runUvCommand(["run", pick.label], undefined, ws);
			return;
		}

		// No [project.scripts] found — fall back to a free-form command.
		const script = await vscode.window.showInputBox({
			prompt: "Script or command to run",
			placeHolder: "main.py",
		});
		if (script) {
			runUvCommand(["run", script], undefined, ws);
		}
	});

	reg("uvMonorepo.init", async (root?: string) => {
		const name = await vscode.window.showInputBox({
			prompt: "Project name (blank = current dir)",
		});
		runUvCommand(name ? ["init", name] : ["init"], undefined, root ?? activeRoot());
	});

	reg("uvMonorepo.toolInstall", async () => {
		const name = await vscode.window.showInputBox({
			prompt: "Tool to install",
			placeHolder: "ruff",
		});
		if (name) {
			runUvCommand(["tool", "install", name], undefined, activeRoot());
		}
	});
	reg("uvMonorepo.toolRun", async () => {
		const name = await vscode.window.showInputBox({
			prompt: "Tool to run",
			placeHolder: "ruff check .",
		});
		if (name) {
			runUvCommand(["tool", "run", name], undefined, activeRoot());
		}
	});
	reg("uvMonorepo.toolList", () => runUvCommand(["tool", "list"], undefined, activeRoot()));
	reg("uvMonorepo.toolUpgrade", () => runUvCommand(["tool", "upgrade", "--all"], undefined, activeRoot()));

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

	reg("uvMonorepo.pinPython", async (version?: string, root?: string) => {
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
			await pinPythonVersion(v, root ?? activeRoot());
			vscode.window.showInformationMessage(`Pinned Python ${v}`);
			_provider!.refresh();
		} catch (e: any) {
			vscode.window.showErrorMessage(`Failed: ${e.message}`);
		}
	});

	reg("uvMonorepo.createVenv", async (python?: string, root?: string) => {
		const targetRoot = root ?? activeRoot();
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
					await createVenv(name, py || undefined, targetRoot);
					vscode.window.showInformationMessage(`Venv "${name}" created`);
					if (targetRoot) {
						await setPythonInterpreter(path.join(targetRoot, name), targetRoot);
					}
					_provider!.refresh();
					_statusBar?.refresh();
				} catch (e: any) {
					vscode.window.showErrorMessage(`Failed: ${e.message}`);
				}
			},
		);
	});

	reg("uvMonorepo.deleteVenv", async (venvPath?: string, root?: string) => {
		const ws = root ?? activeRoot();
		const p = venvPath ?? (ws ? projects.venvPathFor(ws) : null);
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

	reg("uvMonorepo.activateVenv", async (venvPath?: string, root?: string) => {
		const ws = root ?? activeRoot();
		const p = venvPath ?? (ws ? projects.venvPathFor(ws) : null);
		if (!p) {
			vscode.window.showWarningMessage(
				"No virtual environment found to activate. Create one first.",
			);
			return;
		}
		if (ws) {
			const activated = await pythonEnvs.activateVenvInTerminal(ws, p, {
				name: `UV: ${path.basename(ws)}`,
				cwd: ws,
			});
			if (activated) {
				activated.show();
				_statusBar?.refresh();
				return;
			}
		}
		const t = vscode.window.createTerminal({
			name: ws ? `UV: ${path.basename(ws)}` : "UV",
			cwd: ws,
		});
		t.show();
		t.sendText(activationCommand(p, detectShellKind(t)));
		await setPythonInterpreter(p, ws);
		_statusBar?.refresh();
	});

	reg("uvMonorepo.install", () => installUv());

	// Run a Python file in its project's uv venv
	reg("uvMonorepo.runCurrentFile", async (uri?: vscode.Uri) => {
		const editor = vscode.window.activeTextEditor;
		const doc = uri ? await vscode.workspace.openTextDocument(uri) : editor?.document;
		if (!doc || doc.languageId !== "python") {
			vscode.window.showErrorMessage("No active Python file to run.");
			return;
		}
		const filePath = doc.uri.fsPath;
		// Save the file before running
		await doc.save();
		const projectRoot = rootForPath(filePath);
		if (projectRoot) {
			const terminal = await getActivePythonEnvsBridge()?.runInDedicatedTerminalForRoot(
				projectRoot,
				doc.uri,
				[filePath],
				{ cwd: projectRoot, show: true },
			);
			if (terminal) {
				terminal.show(true);
				return;
			}
		}
		// Filesystem fallback: let uv resolve the project environment.
		await runUvCommand(["run", filePath], undefined, projectRoot);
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
