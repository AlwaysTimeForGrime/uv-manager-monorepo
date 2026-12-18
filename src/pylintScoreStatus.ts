import * as fs from "node:fs";
import * as vscode from "vscode";
import {execFile, type ChildProcess} from "node:child_process";
import type {ProjectManager} from "./projects";
import {normalizeStringArray} from "./lspSchema";
import {
	formatPylintScore,
	isVenvPath,
	matchesPylintIgnore,
	parsePylintScore,
} from "./pylintScore";
import {venvPythonPath} from "./pythonInterop";
import {findVenvPath} from "./uvRunner";

const SCORE_SETTING = "uvMonorepo.pylint.showScoreInStatusBar";
const LINT_TIMEOUT_MS = 30_000;

/**
 * Shows the latest Pylint score on the right side of the status bar.
 *
 * The Pylint extension keeps its own per-editor status bar item internal and
 * hides it when no Python editor is active, so a small companion item reading
 * the same project environment and Pylint settings keeps the score visible in
 * the compact `✓ 9.8 Pylint` format.
 */
export class PylintScoreStatus implements vscode.Disposable {
	private readonly item: vscode.StatusBarItem;
	private readonly disposables: vscode.Disposable[] = [];
	private activePythonUri: vscode.Uri | undefined;
	private lastScore: {uri: string; score: number} | undefined;
	private timer: ReturnType<typeof setTimeout> | undefined;
	private running: ChildProcess | undefined;
	private generation = 0;

	constructor(private readonly projects: ProjectManager) {
		this.item = vscode.window.createStatusBarItem(
			"uvMonorepo.pylint.score",
			vscode.StatusBarAlignment.Right,
			-1000,
		);
		this.item.name = "Pylint Score";
		this.item.command = "pylint.showLogs";
		this.item.hide();
		this.disposables.push(
			this.item,
			vscode.window.onDidChangeActiveTextEditor((editor) =>
				this.onActiveEditor(editor),
			),
			vscode.workspace.onDidSaveTextDocument((document) =>
				this.onDidSave(document),
			),
			vscode.workspace.onDidChangeConfiguration((event) => {
				if (
					event.affectsConfiguration("pylint") ||
					event.affectsConfiguration("uvMonorepo.pylint")
				) {
					this.onConfigurationChanged();
				}
			}),
		);
		this.onActiveEditor(vscode.window.activeTextEditor);
	}

	private onActiveEditor(editor: vscode.TextEditor | undefined): void {
		const document = editor?.document;
		if (
			!document ||
			document.languageId !== "python" ||
			document.uri.scheme !== "file"
		) {
			this.render();
			return;
		}
		this.activePythonUri = document.uri;
		this.render();
		this.schedule(document.uri, 200);
	}

	private onDidSave(document: vscode.TextDocument): void {
		if (
			document.languageId !== "python" ||
			document.uri.scheme !== "file" ||
			!this.activePythonUri ||
			document.uri.toString() !== this.activePythonUri.toString()
		) {
			return;
		}
		this.schedule(document.uri, 50);
	}

	private onConfigurationChanged(): void {
		this.render();
		const uri = this.activePythonUri;
		if (
			uri &&
			vscode.workspace
				.getConfiguration("uvMonorepo.pylint", uri)
				.get<boolean>("showScoreInStatusBar", true)
		) {
			this.schedule(uri, 200);
		}
	}

	private schedule(uri: vscode.Uri, delay: number): void {
		if (this.timer) {
			clearTimeout(this.timer);
		}
		this.timer = setTimeout(() => {
			this.timer = undefined;
			this.runScore(uri);
		}, delay);
	}

	private async runScore(uri: vscode.Uri): Promise<void> {
		const filePath = uri.fsPath;
		if (isVenvPath(filePath)) {
			return;
		}
		const config = vscode.workspace.getConfiguration("pylint", uri);
		if (!config.get<boolean>("enabled", true)) {
			this.render();
			return;
		}
		const ignorePatterns = normalizeStringArray(
			config.get<unknown>("ignorePatterns", []),
		);
		if (matchesPylintIgnore(ignorePatterns, filePath)) {
			return;
		}
		const project = this.projects.projectForPath(filePath);
		if (!project) {
			return;
		}
		const venv = findVenvPath(project.root);
		if (!venv) {
			return;
		}
		const python = venvPythonPath(venv);
		if (!fs.existsSync(python)) {
			return;
		}
		const userArgs = normalizeStringArray(config.get<unknown>("args", []));
		const args = [
			"-m",
			"pylint",
			...userArgs,
			"--output-format=json",
			"--score=yes",
			filePath,
		];

		const generation = ++this.generation;
		this.running?.kill();
		const child = execFile(
			python,
			args,
			{
				cwd: project.root,
				timeout: LINT_TIMEOUT_MS,
				maxBuffer: 10 * 1024 * 1024,
				windowsHide: true,
				encoding: "utf8",
			},
			(error, stdout) => {
				if (this.running === child) {
					this.running = undefined;
				}
				if (generation !== this.generation) {
					return;
				}
				const score = parsePylintScore(String(stdout ?? ""));
				if (score === undefined) {
					return;
				}
				this.lastScore = {uri: uri.toString(), score};
				this.render();
			},
		);
		this.running = child;
	}

	private render(): void {
		const uri = this.activePythonUri;
		const score = this.lastScore;
		if (!uri || !score) {
			this.item.hide();
			return;
		}
		const show = vscode.workspace
			.getConfiguration("uvMonorepo.pylint", uri)
			.get<boolean>("showScoreInStatusBar", true);
		const enabled = vscode.workspace
			.getConfiguration("pylint", uri)
			.get<boolean>("enabled", true);
		if (!show || !enabled) {
			this.item.hide();
			return;
		}
		const scoredUri = vscode.Uri.parse(score.uri);
		this.item.text = formatPylintScore(score.score);
		this.item.tooltip = `Pylint score ${score.score.toFixed(2)}/10 — ${vscode.workspace.asRelativePath(scoredUri)}`;
		this.item.show();
	}

	dispose(): void {
		this.generation++;
		if (this.timer) {
			clearTimeout(this.timer);
			this.timer = undefined;
		}
		this.running?.kill();
		this.running = undefined;
		for (const disposable of this.disposables) {
			disposable.dispose();
		}
		this.disposables.length = 0;
	}
}
