import * as vscode from "vscode";
import type { UvProject } from "./projectDiscovery";
import {
	PYREFLY_EXTENSION_ID,
	buildPyreflyTarget,
	sameProjectRoot,
	type PyreflyProjectTarget,
} from "./pyreflyTarget";
import { findVenvPath } from "./uvRunner";

interface PyreflyExtensionApi {
	startProject: (target: PyreflyProjectTarget) => Promise<void>;
	stopProject: () => Promise<void>;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export interface PyreflyManagerStatus {
	enabled: boolean;
	extensionId: string;
	extensionAvailable: boolean;
	targetRoot?: string;
	targetName?: string;
	runningRoot?: string;
	pythonPath?: string;
	lastError?: string;
}

/**
 * Keeps at most one project-bound Pyrefly language server alive, driven by
 * the uv-monorepo active project.
 */
export class PyreflyProjectController implements vscode.Disposable {
	private timer: ReturnType<typeof setTimeout> | undefined;
	private queue: Promise<void> = Promise.resolve();
	private disposed = false;
	private lastProject: UvProject | undefined;
	private currentRoot: string | undefined;
	private api: PyreflyExtensionApi | undefined;
	private lastError: string | undefined;
	private readonly configSubscription: vscode.Disposable;
	private readonly extensionsSubscription: vscode.Disposable;

	constructor(
		private readonly output: vscode.OutputChannel,
		private readonly onDidChange?: () => void,
		private readonly debounceMs: number = 300,
	) {
		this.configSubscription = vscode.workspace.onDidChangeConfiguration((event) => {
			if (event.affectsConfiguration("uvMonorepo.pyrefly")) {
				this.schedule(this.lastProject);
			}
		});
		// If uv-manager activates before the Pyrefly fork is installed or
		// enabled, retry once the extension registry changes.
		this.extensionsSubscription = vscode.extensions.onDidChange(() => {
			this.schedule(this.lastProject);
		});
	}

	schedule(project: UvProject | undefined): void {
		if (this.disposed) {
			return;
		}
		this.lastProject = project;
		if (this.timer) {
			clearTimeout(this.timer);
		}
		const root = project?.root;
		this.timer = setTimeout(() => {
			this.timer = undefined;
			this.enqueue(root);
		}, this.debounceMs);
	}

	private notify(): void {
		try {
			this.onDidChange?.();
		} catch {
			// UI refresh callbacks must never break server management.
		}
	}

	getStatus(): PyreflyManagerStatus {
		const config = vscode.workspace.getConfiguration("uvMonorepo.pyrefly");
		const extensionId = config.get<string>(
			"extensionId",
			PYREFLY_EXTENSION_ID,
		);
		const target = this.lastProject
			? buildPyreflyTarget(
					this.lastProject.root,
					findVenvPath(this.lastProject.root),
				)
			: undefined;
		return {
			enabled: config.get<boolean>("enabled", true),
			extensionId,
			extensionAvailable: vscode.extensions.getExtension(extensionId) !== undefined,
			targetRoot: this.lastProject?.root,
			targetName: this.lastProject?.name,
			runningRoot: this.currentRoot,
			pythonPath: target?.pythonPath,
			lastError: this.lastError,
		};
	}

	/** Force a stop/start of the current project-bound server. */
	restart(): void {
		if (this.disposed) {
			return;
		}
		if (this.timer) {
			clearTimeout(this.timer);
			this.timer = undefined;
		}
		const root = this.lastProject?.root ?? this.currentRoot;
		if (!root) {
			return;
		}
		this.currentRoot = undefined;
		this.lastError = undefined;
		// Force a restart even if a queued start finishes for the same root
		// before this entry reaches the front of the queue.
		this.enqueue(root, true);
		this.notify();
	}

	private enqueue(root: string | undefined, force = false): void {
		this.queue = this.queue
			.then(() => this.apply(root, force))
			.catch((error) => {
				this.lastError = errorMessage(error);
				this.output.appendLine(`Pyrefly manager error: ${errorMessage(error)}`);
				this.notify();
			});
	}

	private async apply(
		root: string | undefined,
		force = false,
	): Promise<void> {
		if (this.disposed) {
			return;
		}
		try {
			const config = vscode.workspace.getConfiguration("uvMonorepo.pyrefly");
			if (!config.get<boolean>("enabled", true) || !root) {
				this.lastError = undefined;
				await this.stop();
				return;
			}
			if (!force && this.currentRoot && sameProjectRoot(this.currentRoot, root)) {
				return;
			}

			await this.stop();
			this.lastError = undefined;

			const extensionId = config.get<string>(
				"extensionId",
				PYREFLY_EXTENSION_ID,
			);
			const extension = vscode.extensions.getExtension(extensionId);
			if (!extension) {
				this.lastError = `Pyrefly extension '${extensionId}' is not installed or disabled.`;
				this.output.appendLine(
					`Pyrefly manager: extension '${extensionId}' is not installed; skipping project-bound server.`,
				);
				return;
			}
			let api: PyreflyExtensionApi;
			try {
				const exported = extension.isActive
					? extension.exports
					: await extension.activate();
				if (
					!exported ||
					typeof exported.startProject !== "function" ||
					typeof exported.stopProject !== "function"
				) {
					this.lastError = `Extension '${extensionId}' does not export the project lifecycle API.`;
					this.output.appendLine(
						`Pyrefly manager: extension '${extensionId}' does not export the project lifecycle API.`,
					);
					return;
				}
				api = exported as PyreflyExtensionApi;
			} catch (error) {
				this.lastError = `Could not activate '${extensionId}': ${errorMessage(error)}`;
				this.output.appendLine(
					`Pyrefly manager: could not activate '${extensionId}': ${errorMessage(error)}`,
				);
				return;
			}

			const target = buildPyreflyTarget(root, findVenvPath(root));
			try {
				await api.startProject(target);
				this.api = api;
				this.currentRoot = root;
				this.lastError = undefined;
				this.output.appendLine(`Pyrefly: active project ${root}`);
			} catch (error) {
				this.lastError = `Could not start Pyrefly for ${root}: ${errorMessage(error)}`;
				this.output.appendLine(
					`Pyrefly manager: could not start Pyrefly for ${root}: ${errorMessage(error)}`,
				);
				await api.stopProject().catch(() => {});
			}
		} finally {
			if (!this.disposed) {
				this.notify();
			}
		}
	}

	private async stop(): Promise<void> {
		const api = this.api;
		this.api = undefined;
		this.currentRoot = undefined;
		if (!api) {
			return;
		}
		try {
			await api.stopProject();
		} catch (error) {
			const message = errorMessage(error);
			this.lastError = `Stop failed: ${message}`;
			this.output.appendLine(`Pyrefly manager: stop failed: ${message}`);
		}
	}

	dispose(): void {
		this.disposed = true;
		if (this.timer) {
			clearTimeout(this.timer);
			this.timer = undefined;
		}
		this.configSubscription.dispose();
		this.extensionsSubscription.dispose();
		void this.stop();
	}
}
