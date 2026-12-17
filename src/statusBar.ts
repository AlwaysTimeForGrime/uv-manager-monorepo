import * as vscode from "vscode";
import * as fs from "node:fs";
import * as path from "node:path";
import { findVenvPath } from "./uvRunner";

function pythonVersionFromCfg(venvPath: string): string {
	try {
		const cfg = fs.readFileSync(path.join(venvPath, "pyvenv.cfg"), "utf8");
		return (cfg.match(/version_info\s*=\s*(.+)/) || cfg.match(/^version\s*=\s*(.+)/m))?.[1]?.trim() || "";
	} catch {
		return "";
	}
}

export class UvStatusBar {
	private readonly pyItem: vscode.StatusBarItem;
	private readonly syncItem: vscode.StatusBarItem;
	private readonly addItem: vscode.StatusBarItem;
	private readonly deleteItem: vscode.StatusBarItem;
	private readonly initItem: vscode.StatusBarItem;

	constructor(context: vscode.ExtensionContext) {
		const mk = (priority: number, tooltip: string, text: string) => {
			const item = vscode.window.createStatusBarItem(
				vscode.StatusBarAlignment.Left,
				priority,
			);
			item.tooltip = tooltip;
			item.text = text;
			context.subscriptions.push(item);
			return item;
		};

		// Higher priority = further left/prominent.
		this.initItem = mk(101, "uv init — scaffold a new project", "$(rocket) Init UV");
		this.pyItem = mk(100, "Activate the UV virtual environment", "$(python) No env");
		this.syncItem = mk(99, "uv sync", "$(sync)");
		this.addItem = mk(98, "uv add — add a package", "$(add)");
		this.deleteItem = mk(97, "Delete the virtual environment", "$(trash)");

		this.syncItem.command = "uvMonorepo.sync";
		this.addItem.command = "uvMonorepo.add";
	}

	public refresh(): void {
		const ws = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
		if (!ws) {
			this.hideAll();
			return;
		}

		const hasPyproject = fs.existsSync(path.join(ws, "pyproject.toml"));
		if (hasPyproject) {
			this.initItem.hide();
		} else {
			this.initItem.command = "uvMonorepo.init";
			this.initItem.show();
		}

		const venv = findVenvPath(ws);
		if (venv) {
			const version = pythonVersionFromCfg(venv);
			this.pyItem.text = `$(python) ${version ? "Py " + version : path.basename(venv)}`;
			this.pyItem.tooltip = `Activate ${venv}`;
			this.pyItem.command = { command: "uvMonorepo.activateVenv", arguments: [venv], title: "Activate" };
			this.deleteItem.command = {
				command: "uvMonorepo.deleteVenv",
				arguments: [venv],
				title: "Delete Environment",
			};
			this.deleteItem.show();
		} else {
			this.pyItem.text = "$(python) No env";
			this.pyItem.tooltip = "No virtual environment found — click to create one";
			this.pyItem.command = "uvMonorepo.createVenv";
			this.deleteItem.hide();
		}

		this.pyItem.show();
		this.syncItem.show();
		this.addItem.show();
	}

	private hideAll(): void {
		for (const item of [this.pyItem, this.syncItem, this.addItem, this.deleteItem, this.initItem]) {
			item.hide();
		}
	}
}
