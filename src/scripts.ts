import * as vscode from "vscode";
import * as fs from "node:fs";
import * as path from "node:path";
import { readPyprojectScripts, findScriptBlock } from "./deps";
import { isPathInside, projectForPath, type UvProject } from "./projectDiscovery";
import { scriptTaskDetail, scriptTaskLabel } from "./scriptTask";

// ---------------------------------------------------------------------------
// Scripts: [project.scripts], poe / taskipy tasks and PEP 723 inline scripts,
// run as VS Code tasks (type "uv-monorepo") so we get real exit codes + durations, and
// so they also show up in "Tasks: Run Task" and can be bound to keys.
// ---------------------------------------------------------------------------

export type ScriptKind = "project" | "poe" | "taskipy" | "inline";

export interface ScriptEntry {
	id: string;
	kind: ScriptKind;
	name: string;
	detail: string;
	help: string;
	/** File that declares it (pyproject.toml, or the .py file itself). */
	file: string;
	/** Project root the script belongs to. */
	root: string;
	line: number;
	/** Inline scripts only */
	deps?: number;
	locked?: boolean;
	requiresPython?: string;
}

export interface RunRecord {
	runId: string;
	scriptId: string;
	name: string;
	kind: ScriptKind;
	cmd: string;
	start: number;
	end?: number;
	exitCode?: number;
}

interface UvTaskDefinition extends vscode.TaskDefinition {
	type: "uv-monorepo";
	script: string;
	kind: ScriptKind;
	file?: string;
	root?: string;
	args?: string[];
}

function sameDir(a: string, b: string): boolean {
	const na = path.resolve(a);
	const nb = path.resolve(b);
	return process.platform === "win32"
		? na.toLowerCase() === nb.toLowerCase()
		: na === nb;
}

const HISTORY_KEY = "uvMonorepo.runHistory.v1";
const MAX_HISTORY = 200;
const EXCLUDE = "{**/.venv/**,**/venv/**,**/env/**,**/.git/**,**/node_modules/**,**/__pycache__/**,**/site-packages/**,**/build/**,**/dist/**,**/.tox/**,**/.nox/**}";

export class ScriptsService implements vscode.TaskProvider {
	private declared: ScriptEntry[] = [];
	private inline = new Map<string, ScriptEntry>();
	private scanned = false;
	private scanning: Promise<void> | null = null;
	private history: RunRecord[];
	private readonly live = new Map<vscode.TaskExecution, RunRecord>();
	private readonly _onDidChange = new vscode.EventEmitter<void>();
	readonly onDidChange = this._onDidChange.event;

	constructor(
		private readonly context: vscode.ExtensionContext,
		private readonly getProjects: () => readonly UvProject[],
		private readonly getEnvironmentOverrides?: (
			root: string,
		) => Promise<Record<string, string> | undefined>,
	) {
		this.history = context.workspaceState.get<RunRecord[]>(HISTORY_KEY) ?? [];
		// Any finished-but-unrecorded runs from a previous window are unknown now
		for (const r of this.history) {
			if (r.end === undefined) {
				r.end = r.start;
			}
		}

		context.subscriptions.push(
			this._onDidChange,
			vscode.tasks.registerTaskProvider("uv-monorepo", this),
			vscode.tasks.onDidStartTaskProcess((e) => this.onStart(e.execution)),
			vscode.tasks.onDidEndTaskProcess((e) => this.onEnd(e.execution, e.exitCode)),
			// Covers tasks killed before a process started, or terminated by the user
			vscode.tasks.onDidEndTask((e) => this.onEnd(e.execution, undefined)),
		);

		// Keep the list fresh without rescanning the world on every keystroke
		const py = vscode.workspace.createFileSystemWatcher("**/pyproject.toml");
		py.onDidChange(() => this.reloadDeclared());
		py.onDidCreate(() => this.reloadDeclared());
		py.onDidDelete(() => this.reloadDeclared());
		const src = vscode.workspace.createFileSystemWatcher("**/*.{py,py.lock}");
		const upd = (u: vscode.Uri) => this.updateInline(u.fsPath.replace(/\.lock$/, ""));
		src.onDidChange(upd);
		src.onDidCreate(upd);
		src.onDidDelete((u) => {
			if (this.inline.delete(u.fsPath)) {
				this._onDidChange.fire();
			} else {
				upd(u);
			}
		});
		context.subscriptions.push(py, src);
	}

	private projectRootForFile(file: string): string {
		return projectForPath(this.getProjects(), file)?.root ?? path.dirname(file);
	}

	// ── Discovery ──────────────────────────────────────────────────────────

	/** All entries, or only entries belonging to `root` when supplied. */
	async entries(root?: string): Promise<ScriptEntry[]> {
		if (!this.scanned) {
			this.scanning ??= this.scan();
			await this.scanning;
		}
		const inline = [...this.inline.values()].sort((a, b) => a.file.localeCompare(b.file));
		const all = [...this.declared, ...inline];
		if (!root) {
			return all;
		}
		return all.filter((e) => sameDir(e.root, root) || isPathInside(root, e.file));
	}

	private async scan() {
		this.reloadDeclared(false);
		const files = await vscode.workspace.findFiles("**/*.py", EXCLUDE, 5000);
		for (const f of files) {
			this.updateInline(f.fsPath, false);
		}
		this.scanned = true;
		this._onDidChange.fire();
	}

	public refreshDeclared(): void {
		this.reloadDeclared();
	}

	private reloadDeclared(fire = true) {
		this.declared = [];
		for (const project of this.getProjects()) {
			const file = path.join(project.root, "pyproject.toml");
			try {
				const text = fs.readFileSync(file, "utf8");
				this.declared.push(
					...readPyprojectScripts(text).map((s) => ({
						id: `${s.kind}:${project.root}:${s.name}`,
						kind: s.kind,
						name: s.name,
						detail: s.detail,
						help: s.help,
						file,
						root: project.root,
						line: s.line,
					})),
				);
			} catch {
				/* no pyproject */
			}
		}
		if (fire) {
			this._onDidChange.fire();
		}
	}

	private updateInline(file: string, fire = true) {
		let entry: ScriptEntry | undefined;
		try {
			const st = fs.statSync(file);
			if (st.size < 2_000_000 && file.endsWith(".py")) {
				const text = fs.readFileSync(file, "utf8");
				const block = text.includes("# /// script") ? findScriptBlock(text) : null;
				if (block) {
					const root = this.projectRootForFile(file);
					const rel = path.relative(root, file) || path.basename(file);
					entry = {
						id: `inline:${path.resolve(file)}`,
						kind: "inline",
						name: rel,
						detail: block.dependencies.map((d) => d.req?.name ?? d.text).join(", "),
						help: "",
						file,
						root,
						line: block.startLine,
						deps: block.dependencies.length,
						locked: fs.existsSync(`${file}.lock`),
						requiresPython: block.requiresPython,
					};
				}
			}
		} catch {
			/* deleted */
		}
		const had = this.inline.has(file);
		if (entry) {
			this.inline.set(file, entry);
		} else {
			this.inline.delete(file);
		}
		if (fire && (entry || had)) {
			this._onDidChange.fire();
		}
	}

	// ── Running ────────────────────────────────────────────────────────────

	private argsFor(e: ScriptEntry, extra: string[]): string[] {
		switch (e.kind) {
			case "project":
				return ["run", e.name, ...extra];
			case "poe":
				return ["run", "poe", e.name, ...extra];
			case "taskipy":
				return ["run", "task", e.name, ...extra];
			case "inline":
				return ["run", e.file, ...extra];
		}
	}

	async taskFor(e: ScriptEntry, extra: string[] = []): Promise<vscode.Task> {
		const def: UvTaskDefinition = {
			type: "uv-monorepo",
			script: e.name,
			kind: e.kind,
			file: e.kind === "inline" ? e.file : undefined,
			root: e.root,
			args: extra.length ? extra : undefined,
		};
		const folder =
			vscode.workspace.getWorkspaceFolder(vscode.Uri.file(e.root)) ??
			vscode.TaskScope.Workspace;
		const projects = this.getProjects();
		const owner = projects.find((p) => sameDir(p.root, e.root));
		const projectName = owner?.name ?? path.basename(e.root);
		const label = scriptTaskLabel(e, projects.length, projectName);
		const env = await this.getEnvironmentOverrides?.(e.root).catch(() => undefined);
		const options: vscode.ShellExecutionOptions = { cwd: e.root };
		if (env && Object.keys(env).length > 0) {
			options.env = env;
		}
		const task = new vscode.Task(def, folder, label, "uv-monorepo", new vscode.ShellExecution("uv", this.argsFor(e, extra), options), []);
		task.detail = scriptTaskDetail(e, e.help || e.detail, projects.length, projectName);
		task.presentationOptions = { reveal: vscode.TaskRevealKind.Always, panel: vscode.TaskPanelKind.Dedicated, clear: true, showReuseMessage: false };
		return task;
	}

	async run(id: string, extra: string[] = []) {
		const e = (await this.entries()).find((x) => x.id === id);
		if (!e) {
			vscode.window.showWarningMessage(`Script "${id}" no longer exists.`);
			return;
		}
		if (e.kind === "inline") {
			// uv rewrites nothing here, but run what's on disk, not a stale buffer
			const doc = vscode.workspace.textDocuments.find((d) => d.uri.fsPath === e.file);
			if (doc?.isDirty) {
				await doc.save();
			}
		}
		await vscode.tasks.executeTask(await this.taskFor(e, extra));
	}

	async runFile(uri: vscode.Uri) {
		this.updateInline(uri.fsPath);
		const e = [...this.inline.values()].find((x) => x.file === uri.fsPath);
		if (e) {
			await this.run(e.id);
		}
	}

	async runWithArgs(id: string) {
		const last = this.history.find((r) => r.scriptId === id && r.cmd.includes(" -- "));
		const input = await vscode.window.showInputBox({
			prompt: `Arguments for ${id.replace(/^\w+:/, "")}`,
			placeHolder: "--verbose --port 8000",
			value: last ? last.cmd.split(" -- ")[1] : "",
		});
		if (input === undefined) {
			return;
		}
		await this.run(id, input.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g)?.map((a) => a.replace(/^["']|["']$/g, "")) ?? []);
	}

	stop(id: string) {
		for (const [exec, rec] of this.live) {
			if (rec.scriptId === id) {
				exec.terminate();
			}
		}
	}

	/** Runs in progress (no end yet). */
	running(): RunRecord[] {
		return [...this.live.values()];
	}

	recent(): RunRecord[] {
		return this.history;
	}

	clearHistory() {
		this.history = [];
		void this.context.workspaceState.update(HISTORY_KEY, this.history);
		this._onDidChange.fire();
	}

	private onStart(exec: vscode.TaskExecution) {
		const def = exec.task.definition as UvTaskDefinition;
		if (def.type !== "uv-monorepo" || this.live.has(exec)) {
			return;
		}
		const root = def.root ?? "";
		const id = def.kind === "inline" && def.file
			? `inline:${path.resolve(def.file)}`
			: `${def.kind}:${root}:${def.script}`;
		const extra = def.args?.length ? ` -- ${def.args.join(" ")}` : "";
		const rec: RunRecord = {
			runId: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
			scriptId: id,
			name: def.script,
			kind: def.kind,
			cmd: `${exec.task.name}${extra}`,
			start: Date.now(),
		};
		this.live.set(exec, rec);
		this._onDidChange.fire();
	}

	private onEnd(exec: vscode.TaskExecution, exitCode: number | undefined) {
		const rec = this.live.get(exec);
		if (!rec) {
			return;
		}
		this.live.delete(exec);
		rec.end = Date.now();
		rec.exitCode = exitCode;
		this.history = [rec, ...this.history].slice(0, MAX_HISTORY);
		void this.context.workspaceState.update(HISTORY_KEY, this.history);
		this._onDidChange.fire();
	}

	// ── TaskProvider ───────────────────────────────────────────────────────

	async provideTasks(): Promise<vscode.Task[]> {
		const entries = await this.entries();
		return Promise.all(entries.map((e) => this.taskFor(e)));
	}

	async resolveTask(task: vscode.Task): Promise<vscode.Task | undefined> {
		const def = task.definition as UvTaskDefinition;
		if (!def.script || !def.kind) {
			return undefined;
		}
		const root =
			def.root ??
			(def.file
				? path.dirname(def.file)
				: vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? "");
		const e: ScriptEntry = {
			id: def.kind === "inline" && def.file ? `inline:${path.resolve(def.file)}` : `${def.kind}:${root}:${def.script}`,
			kind: def.kind,
			name: def.script,
			detail: "",
			help: "",
			file: def.file ?? "",
			root,
			line: 0,
		};
		const t = await this.taskFor(e, def.args ?? []);
		// Must keep the user's definition object for VS Code to match it
		return new vscode.Task(def, task.scope ?? vscode.TaskScope.Workspace, task.name, "uv-monorepo", t.execution, []);
	}
}
