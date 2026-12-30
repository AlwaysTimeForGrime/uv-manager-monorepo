import * as vscode from "vscode";
import {
	projectForPath,
	resolveActiveProject,
	type UvProject,
} from "./projectDiscovery";
import type { PythonEnvsBridge } from "./pythonEnvs";
import { findVenvPath } from "./uvRunner";

const SELECTED_KEY = "uvMonorepo.selectedProject.v1";
const FOLLOW_KEY = "uvMonorepo.followActiveEditor.v1";

function sameRoot(a: string | undefined, b: string | undefined): boolean {
	if (!a || !b) {
		return a === b;
	}
	const na = process.platform === "win32" ? a.toLowerCase() : a;
	const nb = process.platform === "win32" ? b.toLowerCase() : b;
	return na === nb;
}

/**
 * Tracks all independent uv projects in the workspace and which one is
 * currently active (either pinned by the user or following the active editor).
 */
export class ProjectManager implements vscode.Disposable {
	private projects: UvProject[] = [];
	private active: UvProject | undefined;
	private selectedRoot: string | undefined;
	private followActiveEditor: boolean;
	private readonly _onDidChange = new vscode.EventEmitter<void>();
	readonly onDidChange = this._onDidChange.event;
	private readonly disposables: vscode.Disposable[] = [];
	private refreshTimer: ReturnType<typeof setTimeout> | undefined;

	constructor(
		private readonly context: vscode.ExtensionContext,
		private readonly pythonEnvs: PythonEnvsBridge,
	) {
		this.selectedRoot = context.workspaceState.get<string>(SELECTED_KEY);
		this.followActiveEditor = context.workspaceState.get<boolean>(FOLLOW_KEY, true);
		this.refresh();

		const watcher = vscode.workspace.createFileSystemWatcher("**/pyproject.toml");
		const schedule = () => this.scheduleRefresh();
		watcher.onDidCreate(schedule);
		watcher.onDidChange(schedule);
		watcher.onDidDelete(schedule);
		this.disposables.push(
			watcher,
			pythonEnvs.onDidChange((kind) => {
				if (kind === "projects") {
					this.scheduleRefresh();
				} else {
					// Environment selection changed; the project list is unchanged,
					// but status bar, scripts, and the sidebar should refresh.
					this.refresh();
					this._onDidChange.fire();
				}
			}),
			vscode.workspace.onDidChangeWorkspaceFolders(() => this.scheduleRefresh()),
			vscode.workspace.onDidChangeConfiguration((e) => {
				if (e.affectsConfiguration("uvMonorepo.discovery")) {
					this.scheduleRefresh();
				}
			}),
			vscode.window.onDidChangeActiveTextEditor((editor) =>
				this.handleActiveEditor(editor?.document.uri.fsPath),
			),
		);
		context.subscriptions.push(this);
	}

	dispose(): void {
		clearTimeout(this.refreshTimer);
		for (const d of this.disposables) {
			d.dispose();
		}
		this.disposables.length = 0;
		this._onDidChange.dispose();
	}

	private scheduleRefresh(): void {
		clearTimeout(this.refreshTimer);
		this.refreshTimer = setTimeout(() => this.refresh(), 200);
	}

	refresh(): void {
		const previousProjects = this.projects;
		const previousActive = this.active;
		const cfg = vscode.workspace.getConfiguration("uvMonorepo");
		const rawDepth = cfg.get<number>("discovery.maxDepth", 4);
		const maxDepth = Number.isFinite(rawDepth)
			? Math.max(0, Math.min(10, Math.floor(rawDepth)))
			: 4;
		const rawExclude = cfg.get<string[]>("discovery.exclude", []);
		const exclude = Array.isArray(rawExclude)
			? rawExclude.filter((p): p is string => typeof p === "string" && p.trim().length > 0)
			: [];
		const next = this.pythonEnvs.getUvProjects(maxDepth, exclude);
		this.projects = next;
		if (
			this.selectedRoot &&
			!next.some((p) => sameRoot(p.root, this.selectedRoot))
		) {
			this.selectedRoot = undefined;
		}
		this.active = resolveActiveProject(next, {
			followActiveEditor: this.followActiveEditor,
			selectedRoot: this.selectedRoot,
			editorPath: vscode.window.activeTextEditor?.document.uri.fsPath,
		});
		if (!this.followActiveEditor && this.active && !this.selectedRoot) {
			this.selectedRoot = this.active.root;
			void this.context.workspaceState.update(SELECTED_KEY, this.selectedRoot);
		}
		const changed =
			previousProjects.length !== next.length ||
			previousProjects.some(
				(p, i) =>
					p.root !== next[i]?.root ||
					p.name !== next[i]?.name ||
					p.hasPyproject !== next[i]?.hasPyproject,
			) ||
			!sameRoot(previousActive?.root, this.active?.root);
		if (changed) {
			this._onDidChange.fire();
		}
	}

	private handleActiveEditor(fsPath?: string): void {
		if (!this.followActiveEditor) {
			return;
		}
		const next = resolveActiveProject(this.projects, {
			followActiveEditor: true,
			selectedRoot: this.selectedRoot,
			editorPath: fsPath,
		});
		if (!sameRoot(this.active?.root, next?.root)) {
			this.active = next;
			this._onDidChange.fire();
		}
	}

	/** Pin a project. It stays active regardless of which editor is open. */
	selectProject(root: string): void {
		this.followActiveEditor = false;
		this.selectedRoot = root;
		void this.context.workspaceState.update(FOLLOW_KEY, false);
		void this.context.workspaceState.update(SELECTED_KEY, root);
		const next = resolveActiveProject(this.projects, {
			followActiveEditor: false,
			selectedRoot: root,
			editorPath: vscode.window.activeTextEditor?.document.uri.fsPath,
		});
		const changed = !sameRoot(this.active?.root, next?.root);
		this.active = next;
		this._onDidChange.fire();
		if (!changed) {
			return;
		}
	}

	/** Auto-follow whichever project contains the active editor. */
	followEditor(): void {
		this.followActiveEditor = true;
		void this.context.workspaceState.update(FOLLOW_KEY, true);
		const next = resolveActiveProject(this.projects, {
			followActiveEditor: true,
			selectedRoot: this.selectedRoot,
			editorPath: vscode.window.activeTextEditor?.document.uri.fsPath,
		});
		const changed = !sameRoot(this.active?.root, next?.root);
		this.active = next;
		this._onDidChange.fire();
		if (!changed) {
			return;
		}
	}

	getProjects(): readonly UvProject[] {
		return this.projects;
	}

	getActiveProject(): UvProject | undefined {
		return this.active;
	}

	getActiveRoot(): string | undefined {
		return this.active?.root;
	}

	isFollowingEditor(): boolean {
		return this.followActiveEditor;
	}

	getSelectedRoot(): string | undefined {
		return this.selectedRoot;
	}

	projectForPath(fsPath: string): UvProject | undefined {
		return projectForPath(this.projects, fsPath);
	}

	/** Project containing a file, falling back to the active project. */
	rootForPath(fsPath: string): string | undefined {
		return this.projectForPath(fsPath)?.root ?? this.getActiveRoot();
	}

	/**
	 * Venv for a project, preferring the environment selected through Python
	 * Environments and falling back to the filesystem scan.
	 */
	venvPathFor(root: string): string | null {
		return this.pythonEnvs.cachedVenvPath(root) ?? findVenvPath(root);
	}
}
