import * as path from "node:path";
import * as vscode from "vscode";
import {
	PythonEnvironments,
	type PythonEnvironment,
	type PythonEnvironmentApi,
} from "@vscode/python-environments";
import {
	environmentOverrides,
	projectsFromEnvs,
	venvPathFromEnvironment,
	venvPythonPath,
} from "./envsMap";
import { discoverUvProjects, type UvProject } from "./projectDiscovery";

export type PythonEnvsChange = "projects" | "environment";

function normKey(p: string): string {
	const resolved = path.resolve(p);
	return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * Thin bridge over the Python Environments extension API (`ms-python.vscode-python-envs`).
 *
 * It owns the integration points uv-manager previously implemented with
 * filesystem scanning and direct `ms-python.python` calls:
 * - project list comes from `api.getPythonProjects()`
 * - selected interpreter/environment comes from `api.getEnvironment(uri)` and is
 *   changed with `api.setEnvironment(uri, env)`
 * - activated terminals are created with `api.createTerminal(env, options)`
 * - Python scripts are run with `api.runInDedicatedTerminal(...)`
 *
 * Every caller still has a filesystem fallback so the extension remains usable
 * if the Python Environments extension is temporarily unavailable.
 */
export class PythonEnvsBridge implements vscode.Disposable {
	private api: PythonEnvironmentApi | undefined;
	private initPromise: Promise<boolean> | undefined;
	private readonly disposables: vscode.Disposable[] = [];
	private readonly selectedVenvCache = new Map<string, string>();
	private readonly _onDidChange = new vscode.EventEmitter<PythonEnvsChange>();
	readonly onDidChange = this._onDidChange.event;

	constructor(private readonly log: (line: string) => void = () => {}) {}

	get isAvailable(): boolean {
		return this.api !== undefined;
	}

	async initialize(): Promise<boolean> {
		this.initPromise ??= (async () => {
			try {
				const api = await PythonEnvironments.api();
				if (!api) {
					throw new Error("Python Environments extension exported no API");
				}
				this.api = api;
				this.subscribe(api);
				await this.refreshSelectedEnvironments();
				return true;
			} catch (error) {
				this.log(
					`Python Environments API unavailable; using filesystem fallbacks: ${errorMessage(error)}`,
				);
				return false;
			}
		})();
		return this.initPromise;
	}

	private subscribe(api: PythonEnvironmentApi): void {
		try {
			if (typeof api.onDidChangePythonProjects === "function") {
				this.disposables.push(
					api.onDidChangePythonProjects(() => {
						void this.refreshSelectedEnvironments().then(() =>
							this._onDidChange.fire("projects"),
						);
					}),
				);
			}
			if (typeof api.onDidChangeEnvironment === "function") {
				this.disposables.push(
					api.onDidChangeEnvironment(() => {
						void this.refreshSelectedEnvironments().then(() =>
							this._onDidChange.fire("environment"),
						);
					}),
				);
			}
		} catch (error) {
			this.log(`Could not subscribe to Python Environments events: ${errorMessage(error)}`);
		}
	}

	private workspaceFolderPaths(): string[] {
		return (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath);
	}

	/** Projects tracked by Python Environments, converted to uv project records. */
	getUvProjects(maxDepth: number, exclude: readonly string[]): UvProject[] {
		const api = this.api;
		if (api && typeof api.getPythonProjects === "function") {
			try {
				const envProjects = api.getPythonProjects();
				const mapped = projectsFromEnvs(envProjects);
				if (mapped.length > 0) {
					return mapped;
				}
			} catch (error) {
				this.log(`Python Environments project lookup failed: ${errorMessage(error)}`);
			}
		}
		return discoverUvProjects(this.workspaceFolderPaths(), { maxDepth, exclude });
	}

	async getEnvironmentForRoot(root: string): Promise<PythonEnvironment | undefined> {
		const api = this.api;
		if (!api || typeof api.getEnvironment !== "function") {
			return undefined;
		}
		try {
			const env = await api.getEnvironment(vscode.Uri.file(root));
			const derived = venvPathFromEnvironment(env);
			if (derived) {
				this.selectedVenvCache.set(normKey(root), derived);
			} else {
				this.selectedVenvCache.delete(normKey(root));
			}
			return env;
		} catch (error) {
			this.log(`Python Environments lookup failed for ${root}: ${errorMessage(error)}`);
			return undefined;
		}
	}

	/** Last venv path reported by Python Environments for this project, if any. */
	cachedVenvPath(root: string): string | undefined {
		return this.selectedVenvCache.get(normKey(root));
	}

	async refreshSelectedEnvironments(): Promise<void> {
		const api = this.api;
		if (!api || typeof api.getEnvironment !== "function") {
			return;
		}
		const roots = new Set<string>();
		try {
			for (const project of api.getPythonProjects() ?? []) {
				if (project.uri?.fsPath) {
					roots.add(project.uri.fsPath);
				}
			}
		} catch {
			/* ignore */
		}
		for (const folder of this.workspaceFolderPaths()) {
			roots.add(folder);
		}
		for (const root of roots) {
			await this.getEnvironmentForRoot(root);
		}
	}

	/** Resolve a project's venv path using Python Environments, if one is selected. */
	async resolveVenvPath(root: string): Promise<string | undefined> {
		const env = await this.getEnvironmentForRoot(root);
		return venvPathFromEnvironment(env);
	}

	private async resolveEnvironmentForVenv(
		root: string,
		venvPath: string,
	): Promise<PythonEnvironment | undefined> {
		const api = this.api;
		if (!api) {
			return undefined;
		}
		const scope = vscode.Uri.file(root);
		const pythonPath = venvPythonPath(venvPath);
		const targetKey = normKey(venvPath);
		const pythonKey = normKey(pythonPath);
		const matches = (env: PythonEnvironment | undefined): env is PythonEnvironment => {
			if (!env) {
				return false;
			}
			const derived = venvPathFromEnvironment(env);
			if (derived && normKey(derived) === targetKey) {
				return true;
			}
			const envPath = env.environmentPath?.fsPath;
			if (envPath && (normKey(envPath) === targetKey || normKey(envPath) === pythonKey)) {
				return true;
			}
			const executable = env.execInfo?.run?.executable;
			return !!executable && normKey(executable) === pythonKey;
		};
		try {
			if (typeof api.refreshEnvironments === "function") {
				await api.refreshEnvironments(scope).catch(() => {});
			}
			if (typeof api.getEnvironments === "function") {
				const envs = await api.getEnvironments(scope);
				const existing = envs.find(matches);
				if (existing) {
					return existing;
				}
			}
			if (typeof api.resolveEnvironment === "function") {
				for (const candidate of [pythonPath, venvPath]) {
					const resolved = await api.resolveEnvironment(vscode.Uri.file(candidate));
					if (matches(resolved)) {
						return resolved;
					}
				}
			}
		} catch (error) {
			this.log(
				`Could not resolve Python environment for ${venvPath}: ${errorMessage(error)}`,
			);
		}
		return undefined;
	}

	/**
	 * Tell Python Environments that `venvPath` is the selected environment for
	 * this project. Returns false when the API is unavailable or cannot resolve
	 * the environment, so callers can fall back to interpreter settings.
	 */
	async selectEnvironmentForVenv(root: string, venvPath: string): Promise<boolean> {
		const api = this.api;
		if (!api || typeof api.setEnvironment !== "function") {
			return false;
		}
		const env = await this.resolveEnvironmentForVenv(root, venvPath);
		if (!env) {
			return false;
		}
		try {
			await api.setEnvironment(vscode.Uri.file(root), env);
			this.selectedVenvCache.set(normKey(root), path.resolve(venvPath));
			return true;
		} catch (error) {
			this.log(`Could not select Python environment for ${root}: ${errorMessage(error)}`);
			return false;
		}
	}

	/**
	 * Select a venv and open a terminal already activated for it via the Python
	 * Environments API. Returns undefined when the API path cannot be used.
	 */
	async activateVenvInTerminal(
		root: string,
		venvPath: string,
		options: vscode.TerminalOptions,
	): Promise<vscode.Terminal | undefined> {
		const api = this.api;
		if (!api || typeof api.createTerminal !== "function") {
			return undefined;
		}
		const env = await this.resolveEnvironmentForVenv(root, venvPath);
		if (!env) {
			return undefined;
		}
		try {
			if (typeof api.setEnvironment === "function") {
				await api.setEnvironment(vscode.Uri.file(root), env);
			}
			this.selectedVenvCache.set(normKey(root), path.resolve(venvPath));
			return await api.createTerminal(env, options);
		} catch (error) {
			this.log(`Could not open an activated terminal for ${root}: ${errorMessage(error)}`);
			return undefined;
		}
	}

	/**
	 * Task-local environment overrides resolved by Python Environments (its
	 * `.env` / `python.envFile` merge minus the inherited process env).
	 */
	async getEnvironmentOverrides(root: string): Promise<Record<string, string> | undefined> {
		const api = this.api;
		if (!api || typeof api.getEnvironmentVariables !== "function") {
			return undefined;
		}
		try {
			const vars = await api.getEnvironmentVariables(vscode.Uri.file(root));
			const overrides = environmentOverrides(vars);
			return Object.keys(overrides).length > 0 ? overrides : undefined;
		} catch (error) {
			this.log(`Could not resolve environment variables for ${root}: ${errorMessage(error)}`);
			return undefined;
		}
	}

	/** Create a terminal activated for the project's currently selected environment. */
	async createActivatedTerminalForRoot(
		root: string,
		options: vscode.TerminalOptions,
	): Promise<vscode.Terminal | undefined> {
		const api = this.api;
		if (!api || typeof api.createTerminal !== "function") {
			return undefined;
		}
		const env = await this.getEnvironmentForRoot(root);
		if (!env) {
			return undefined;
		}
		try {
			return await api.createTerminal(env, options);
		} catch (error) {
			this.log(`Could not create activated terminal for ${root}: ${errorMessage(error)}`);
			return undefined;
		}
	}

	/** Run a Python script/module in a dedicated terminal using the selected environment. */
	async runInDedicatedTerminalForRoot(
		root: string,
		terminalKey: vscode.Uri | string,
		args: string[],
		options: { cwd?: string; show?: boolean } = {},
	): Promise<vscode.Terminal | undefined> {
		const api = this.api;
		if (!api || typeof api.runInDedicatedTerminal !== "function") {
			return undefined;
		}
		const env = await this.getEnvironmentForRoot(root);
		if (!env) {
			return undefined;
		}
		try {
			return await api.runInDedicatedTerminal(terminalKey, env, {
				cwd: options.cwd ?? root,
				args,
				show: options.show ?? true,
			});
		} catch (error) {
			this.log(`Could not run in Python environment terminal: ${errorMessage(error)}`);
			return undefined;
		}
	}

	dispose(): void {
		for (const disposable of this.disposables.splice(0)) {
			disposable.dispose();
		}
		this.selectedVenvCache.clear();
		this._onDidChange.dispose();
	}
}

let activeBridge: PythonEnvsBridge | undefined;

export function setActivePythonEnvsBridge(bridge: PythonEnvsBridge): void {
	activeBridge = bridge;
}

export function getActivePythonEnvsBridge(): PythonEnvsBridge | undefined {
	return activeBridge;
}
