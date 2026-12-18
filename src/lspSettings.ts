import * as path from "node:path";
import * as vscode from "vscode";
import type { ProjectManager } from "./projects";
import type {
	PyreflyManagerStatus,
	PyreflyProjectController,
} from "./pyreflyController";
import {
	PYLINT_IMPORT_STRATEGIES,
	PYLINT_NOTIFICATION_MODES,
	PYREFLY_DISPLAY_TYPE_ERROR_MODES,
	PYREFLY_TYPE_CHECKING_MODES,
	buildFeatureStates,
	hasVenvIgnorePattern,
	isKnownFeature,
	normalizeDisabledServices,
	normalizeOption,
	normalizeStringArray,
	sourceFromInspect,
	withFeatureEnabled,
	withVenvIgnorePatterns,
	type ConfigSource,
	type LspScope,
	type PylintImportStrategy,
	type PylintNotificationMode,
	type PyreflyDisplayTypeErrors,
	type PyreflyFeatureState,
	type PyreflyTypeCheckingMode,
} from "./lspSchema";

const PYLINT_EXTENSION_ID = "ms-python.pylint";

export type { ConfigSource };

const SOURCE_LABEL: Record<ConfigSource, string> = {
	default: "default settings",
	user: "User settings",
	workspace: "Workspace settings",
	folder: "project folder settings",
};

export interface ScopedValue<T> {
	value: T;
	source: ConfigSource;
}

export type LspFeatureState = PyreflyFeatureState;

export type LspPage = "pyrefly" | "pylint";

export type LspServerPhase =
	| "running"
	| "starting"
	| "stopped"
	| "disabled"
	| "missing-extension"
	| "error";

export interface LspServerState {
	phase: LspServerPhase;
	detail: string;
	root?: string;
	targetName?: string;
	pythonPath?: string;
	lastError?: string;
}

export type PylintServerPhase = "enabled" | "disabled" | "missing-extension";

export interface PylintState {
	extensionAvailable: boolean;
	extensionVersion?: string;
	server: {
		phase: PylintServerPhase;
		detail: string;
	};
	enabled: ScopedValue<boolean>;
	lintOnChange: ScopedValue<boolean>;
	importStrategy: ScopedValue<PylintImportStrategy>;
	showNotifications: ScopedValue<PylintNotificationMode>;
	showScoreInStatusBar: ScopedValue<boolean>;
	args: ScopedValue<string[]>;
	ignorePatterns: ScopedValue<string[]>;
	options: {
		importStrategy: readonly PylintImportStrategy[];
		showNotifications: readonly PylintNotificationMode[];
	};
}

export interface LspState {
	page: LspPage;
	scope: LspScope;
	canWriteProject: boolean;
	activeProjectName: string | null;
	activeRoot: string | null;
	targetLabel: string;
	targetPath: string | null;
	effectiveFor: string;
	server: LspServerState;
	languageServices: ScopedValue<boolean>;
	typeErrors: ScopedValue<boolean>;
	typeCheckingMode: ScopedValue<PyreflyTypeCheckingMode>;
	displayTypeErrors: ScopedValue<PyreflyDisplayTypeErrors>;
	features: {
		masterEnabled: boolean;
		source: ConfigSource;
		items: LspFeatureState[];
	};
	options: {
		typeCheckingMode: readonly PyreflyTypeCheckingMode[];
		displayTypeErrors: readonly PyreflyDisplayTypeErrors[];
	};
	pylint: PylintState;
}

interface ProjectContext {
	root?: string;
	projectName?: string;
	folder?: vscode.WorkspaceFolder;
	resourceUri?: vscode.Uri;
}

function booleanSetting(
	config: vscode.WorkspaceConfiguration,
	key: string,
	fallback: boolean,
): ScopedValue<boolean> {
	const raw = config.get<unknown>(key, fallback);
	return {
		value: typeof raw === "boolean" ? raw : fallback,
		source: sourceFromInspect(config.inspect(key)),
	};
}

function optionSetting<T extends string>(
	config: vscode.WorkspaceConfiguration,
	key: string,
	options: readonly T[],
	fallback: T,
): ScopedValue<T> {
	return {
		value: normalizeOption(config.get<unknown>(key, fallback), options, fallback),
		source: sourceFromInspect(config.inspect(key)),
	};
}

function stringArraySetting(
	config: vscode.WorkspaceConfiguration,
	key: string,
): ScopedValue<string[]> {
	return {
		value: normalizeStringArray(config.get<unknown>(key, [])),
		source: sourceFromInspect(config.inspect(key)),
	};
}

export class LspSettingsService {
	private scope: LspScope = "workspace";
	private page: LspPage = "pyrefly";
	private writes: Promise<void> = Promise.resolve();

	constructor(
		private readonly projects: ProjectManager,
		private readonly pyrefly: PyreflyProjectController,
	) {}

	getScope(): LspScope {
		return this.scope;
	}

	setScope(scope: LspScope): void {
		this.scope = scope === "project" ? "project" : "workspace";
	}

	getPage(): LspPage {
		return this.page;
	}

	setPage(page: LspPage): void {
		this.page = page === "pylint" ? "pylint" : "pyrefly";
	}

	getState(): LspState {
		const context = this.currentContext();
		const effectiveFor =
			context.projectName ??
			context.folder?.name ??
			(context.root ? path.basename(context.root) : "workspace");
		const config = vscode.workspace.getConfiguration(
			"python.pyrefly",
			context.resourceUri,
		);
		const disableLanguageServices = booleanSetting(
			config,
			"disableLanguageServices",
			false,
		);
		const disableTypeErrors = booleanSetting(
			config,
			"disableTypeErrors",
			false,
		);
		const typeCheckingMode = optionSetting(
			config,
			"typeCheckingMode",
			PYREFLY_TYPE_CHECKING_MODES,
			"auto",
		);
		const displayTypeErrors = optionSetting(
			config,
			"displayTypeErrors",
			PYREFLY_DISPLAY_TYPE_ERROR_MODES,
			"default",
		);
		const disabledServices = normalizeDisabledServices(
			config.get<unknown>("disabledLanguageServices", {}),
		);
		const featuresSource = sourceFromInspect(
			config.inspect("disabledLanguageServices"),
		);
		const target = this.targetInfo(this.scope, context.folder);
		const pylint = this.pylintState(context, effectiveFor);

		return {
			page: this.page,
			scope: this.scope,
			canWriteProject: context.folder !== undefined,
			activeProjectName: context.projectName ?? null,
			activeRoot: context.root ?? null,
			targetLabel: target.label,
			targetPath: target.path,
			effectiveFor,
			server: this.serverState(this.pyrefly.getStatus()),
			languageServices: {
				value: !disableLanguageServices.value,
				source: disableLanguageServices.source,
			},
			typeErrors: {
				value: !disableTypeErrors.value,
				source: disableTypeErrors.source,
			},
			typeCheckingMode,
			displayTypeErrors,
			features: {
				masterEnabled: !disableLanguageServices.value,
				source: featuresSource,
				items: buildFeatureStates(disabledServices),
			},
			options: {
				typeCheckingMode: PYREFLY_TYPE_CHECKING_MODES,
				displayTypeErrors: PYREFLY_DISPLAY_TYPE_ERROR_MODES,
			},
			pylint,
		};
	}

	private enqueueWrite(work: () => Promise<void>): Promise<void> {
		const next = this.writes.catch(() => undefined).then(work);
		this.writes = next.catch(() => undefined);
		return next;
	}

	async setLanguageServices(enabled: boolean): Promise<void> {
		const on = this.requireBoolean(enabled, "enabled");
		await this.scheduleScopedWrite(
			"python.pyrefly",
			"disableLanguageServices",
			!on,
		);
	}

	async setTypeErrors(enabled: boolean): Promise<void> {
		const on = this.requireBoolean(enabled, "enabled");
		await this.scheduleScopedWrite("python.pyrefly", "disableTypeErrors", !on);
	}

	async setTypeCheckingMode(value: string): Promise<void> {
		if (
			!PYREFLY_TYPE_CHECKING_MODES.includes(value as PyreflyTypeCheckingMode)
		) {
			throw new Error(`Unsupported Pyrefly type checking mode: ${value}`);
		}
		await this.scheduleScopedWrite(
			"python.pyrefly",
			"typeCheckingMode",
			value,
		);
	}

	async setDisplayTypeErrors(value: string): Promise<void> {
		if (
			!PYREFLY_DISPLAY_TYPE_ERROR_MODES.includes(
				value as PyreflyDisplayTypeErrors,
			)
		) {
			throw new Error(`Unsupported Pyrefly type error display mode: ${value}`);
		}
		await this.scheduleScopedWrite(
			"python.pyrefly",
			"displayTypeErrors",
			value,
		);
	}

	async setFeature(key: string, enabled: boolean): Promise<void> {
		if (!isKnownFeature(key)) {
			throw new Error(`Unknown Pyrefly feature: ${key}`);
		}
		const on = this.requireBoolean(enabled, "enabled");
		const scope = this.scope;
		const context = this.currentContext();
		await this.enqueueWrite(async () => {
			const effectiveConfig = vscode.workspace.getConfiguration(
				"python.pyrefly",
				context.resourceUri,
			);
			const current = normalizeDisabledServices(
				effectiveConfig.get<unknown>("disabledLanguageServices", {}),
			);
			await this.writeScoped(
				"python.pyrefly",
				"disabledLanguageServices",
				withFeatureEnabled(current, key, on),
				scope,
				context,
			);
		});
	}

	async setPylintEnabled(enabled: boolean): Promise<void> {
		const on = this.requireBoolean(enabled, "enabled");
		await this.scheduleScopedWrite("pylint", "enabled", on);
	}

	async setPylintLintOnChange(enabled: boolean): Promise<void> {
		const on = this.requireBoolean(enabled, "enabled");
		await this.scheduleUserWrite("pylint", "lintOnChange", on);
	}

	async setPylintImportStrategy(value: string): Promise<void> {
		if (
			!PYLINT_IMPORT_STRATEGIES.includes(value as PylintImportStrategy)
		) {
			throw new Error(`Unsupported Pylint import strategy: ${value}`);
		}
		await this.scheduleScopedWrite("pylint", "importStrategy", value);
	}

	async setPylintShowNotifications(value: string): Promise<void> {
		if (
			!PYLINT_NOTIFICATION_MODES.includes(value as PylintNotificationMode)
		) {
			throw new Error(`Unsupported Pylint notification mode: ${value}`);
		}
		await this.scheduleUserWrite("pylint", "showNotifications", value);
	}

	async setPylintShowScoreInStatusBar(enabled: boolean): Promise<void> {
		const on = this.requireBoolean(enabled, "enabled");
		await this.scheduleScopedWrite(
			"uvMonorepo.pylint",
			"showScoreInStatusBar",
			on,
		);
	}

	async setPylintArgs(args: unknown): Promise<void> {
		const values = this.requireStringArray(args, "Arguments");
		await this.scheduleScopedWrite("pylint", "args", values);
	}

	async setPylintIgnorePatterns(patterns: unknown): Promise<void> {
		const values = withVenvIgnorePatterns(
			this.requireStringArray(patterns, "Ignore patterns"),
		);
		await this.scheduleScopedWrite("pylint", "ignorePatterns", values);
	}

	/**
	 * Ensure every project using the Pylint extension ignores `.venv` folders,
	 * preserving existing ignore patterns at workspace and folder overrides,
	 * and hide Pylint's native status item in favor of the compact one.
	 */
	async ensureLspDefaults(): Promise<void> {
		if (!vscode.extensions.getExtension(PYLINT_EXTENSION_ID)) {
			return;
		}
		await this.enqueueWrite(async () => {
			const context = this.currentContext();
			const folders = vscode.workspace.workspaceFolders ?? [];
			const folderConfigs = folders.map((folder) => {
				const config = vscode.workspace.getConfiguration("pylint", folder.uri);
				return {
					folder,
					config,
					info: config.inspect<unknown>("ignorePatterns"),
				};
			});
			for (const item of folderConfigs) {
				const folderValue = item.info?.workspaceFolderValue;
				if (folderValue === undefined) {
					continue;
				}
				const current = normalizeStringArray(folderValue);
				const next = withVenvIgnorePatterns(current);
				if (JSON.stringify(current) !== JSON.stringify(next)) {
					await item.config.update(
						"ignorePatterns",
						next,
						vscode.ConfigurationTarget.WorkspaceFolder,
					);
				}
			}
			const probeConfig = vscode.workspace.getConfiguration(
				"pylint",
				context.resourceUri ?? folderConfigs[0]?.folder.uri,
			);
			const probeInfo = probeConfig.inspect<unknown>("ignorePatterns");
			const requiresWorkspace = folderConfigs.some(
				(item) =>
					item.info?.workspaceFolderValue === undefined &&
					!hasVenvIgnorePattern(
						normalizeStringArray(
							item.info?.workspaceValue ??
								item.info?.globalValue ??
								item.info?.defaultValue,
						),
					),
			);
			const workspaceNeedsProbe =
				folderConfigs.length === 0 &&
				!hasVenvIgnorePattern(
					normalizeStringArray(
						probeInfo?.workspaceValue ??
							probeInfo?.globalValue ??
							probeInfo?.defaultValue,
					),
				);
			if (requiresWorkspace || workspaceNeedsProbe) {
				const current = normalizeStringArray(
					probeInfo?.workspaceValue ??
						probeInfo?.globalValue ??
						probeInfo?.defaultValue,
				);
				const next = withVenvIgnorePatterns(current);
				await probeConfig.update(
					"ignorePatterns",
					next,
					vscode.ConfigurationTarget.Workspace,
				);
			}
			const nativeScore = vscode.workspace.getConfiguration(
				"pylint",
				context.resourceUri ?? folderConfigs[0]?.folder.uri,
			);
			if (nativeScore.get<boolean>("showScoreInStatusBar", true)) {
				await nativeScore.update(
					"showScoreInStatusBar",
					false,
					vscode.ConfigurationTarget.Global,
				);
			}
		});
	}

	async restartPylint(): Promise<void> {
		await vscode.commands.executeCommand("pylint.restart");
	}

	restartPyrefly(): void {
		this.pyrefly.restart();
	}

	private requireBoolean(value: unknown, name: string): boolean {
		if (typeof value !== "boolean") {
			throw new Error(`${name} must be a boolean.`);
		}
		return value;
	}

	private requireStringArray(value: unknown, name: string): string[] {
		if (
			!Array.isArray(value) ||
			!value.every((entry): entry is string => typeof entry === "string")
		) {
			throw new Error(`${name} must be a list of strings.`);
		}
		return value.map((entry) => entry.trim()).filter((entry) => entry.length > 0);
	}

	private currentContext(): ProjectContext {
		const project = this.projects.getActiveProject();
		const root = project?.root ?? this.projects.getActiveRoot();
		const folder = root
			? vscode.workspace.getWorkspaceFolder(vscode.Uri.file(root))
			: undefined;
		const resourceUri = folder?.uri ?? (root ? vscode.Uri.file(root) : undefined);
		return {
			root,
			projectName: project?.name ?? (root ? path.basename(root) : undefined),
			folder,
			resourceUri,
		};
	}

	private targetInfo(
		scope: LspScope,
		folder: vscode.WorkspaceFolder | undefined,
	): { label: string; path: string | null } {
		if (scope === "project") {
			if (!folder) {
				return { label: "Select a project folder", path: null };
			}
			return {
				label: `${folder.name}/.vscode/settings.json`,
				path: path.join(folder.uri.fsPath, ".vscode", "settings.json"),
			};
		}
		const workspaceFile = vscode.workspace.workspaceFile;
		if (workspaceFile?.scheme === "file") {
			return {
				label: path.basename(workspaceFile.fsPath),
				path: workspaceFile.fsPath,
			};
		}
		if (folder) {
			return {
				label: `${folder.name}/.vscode/settings.json`,
				path: path.join(folder.uri.fsPath, ".vscode", "settings.json"),
			};
		}
		return { label: "Workspace settings", path: null };
	}

	private scheduleScopedWrite(
		section: string,
		key: string,
		value: unknown,
	): Promise<void> {
		// Capture the chosen scope and project at click time so a scope or
		// project switch while the write is queued cannot redirect it.
		const scope = this.scope;
		const context = this.currentContext();
		return this.enqueueWrite(() =>
			this.writeScoped(section, key, value, scope, context),
		);
	}

	private scheduleUserWrite(
		section: string,
		key: string,
		value: unknown,
	): Promise<void> {
		const context = this.currentContext();
		return this.enqueueWrite(() =>
			this.writeUser(section, key, value, context),
		);
	}

	private async writeScoped(
		section: string,
		key: string,
		value: unknown,
		scope: LspScope,
		context: ProjectContext,
	): Promise<void> {
		if (scope === "project") {
			if (!context.folder) {
				throw new Error("Select a project folder before writing project settings.");
			}
			await vscode.workspace
				.getConfiguration(section, context.folder.uri)
				.update(key, value, vscode.ConfigurationTarget.WorkspaceFolder);
			return;
		}
		await vscode.workspace
			.getConfiguration(section, context.resourceUri)
			.update(key, value, vscode.ConfigurationTarget.Workspace);
	}

	private async writeUser(
		section: string,
		key: string,
		value: unknown,
		context: ProjectContext,
	): Promise<void> {
		await vscode.workspace
			.getConfiguration(section, context.resourceUri)
			.update(key, value, vscode.ConfigurationTarget.Global);
	}

	private pylintState(
		context: ProjectContext,
		effectiveFor: string,
	): PylintState {
		const extension = vscode.extensions.getExtension(PYLINT_EXTENSION_ID);
		const extensionAvailable = extension !== undefined;
		const rawVersion: unknown = extension?.packageJSON?.version;
		const extensionVersion =
			typeof rawVersion === "string" ? rawVersion : undefined;
		const config = vscode.workspace.getConfiguration(
			"pylint",
			context.resourceUri,
		);
		const enabled = booleanSetting(config, "enabled", true);
		const lintOnChange = booleanSetting(config, "lintOnChange", false);
		const importStrategy = optionSetting(
			config,
			"importStrategy",
			PYLINT_IMPORT_STRATEGIES,
			"useBundled",
		);
		const showNotifications = optionSetting(
			config,
			"showNotifications",
			PYLINT_NOTIFICATION_MODES,
			"off",
		);
		const showScoreConfig = vscode.workspace.getConfiguration(
			"uvMonorepo.pylint",
			context.resourceUri,
		);
		const showScoreInStatusBar = booleanSetting(
			showScoreConfig,
			"showScoreInStatusBar",
			true,
		);
		const args = stringArraySetting(config, "args");
		const ignorePatterns = stringArraySetting(config, "ignorePatterns");
		let phase: PylintServerPhase;
		let detail: string;
		if (!extensionAvailable) {
			phase = "missing-extension";
			detail = `Extension '${PYLINT_EXTENSION_ID}' is not installed or disabled.`;
		} else if (!enabled.value) {
			phase = "disabled";
			detail = `Pylint is disabled for ${effectiveFor} (${SOURCE_LABEL[enabled.source]}). Enable it below to lint files.`;
		} else {
			phase = "enabled";
			detail = `Linting is enabled for ${effectiveFor} (${SOURCE_LABEL[enabled.source]}).`;
		}
		return {
			extensionAvailable,
			extensionVersion,
			server: { phase, detail },
			enabled,
			lintOnChange,
			importStrategy,
			showNotifications,
			showScoreInStatusBar,
			args,
			ignorePatterns,
			options: {
				importStrategy: PYLINT_IMPORT_STRATEGIES,
				showNotifications: PYLINT_NOTIFICATION_MODES,
			},
		};
	}

	private serverState(status: PyreflyManagerStatus): LspServerState {
		const root = status.runningRoot ?? status.targetRoot;
		const targetName =
			status.targetName ?? (root ? path.basename(root) : undefined);
		let phase: LspServerPhase;
		let detail: string;
		if (!status.enabled) {
			phase = "disabled";
			detail = "Managed Pyrefly is disabled by uvMonorepo.pyrefly.enabled.";
		} else if (!status.targetRoot && !status.runningRoot) {
			phase = "stopped";
			detail = "No active uv project.";
		} else if (!status.extensionAvailable) {
			phase = "missing-extension";
			detail = `Extension '${status.extensionId}' is not installed or disabled.`;
		} else if (status.lastError) {
			phase = "error";
			detail = status.lastError;
		} else if (status.runningRoot) {
			phase = "running";
			detail = `Running for ${targetName ?? "the active project"} and follows project switches.`;
		} else {
			phase = "starting";
			detail = `Starting for ${targetName ?? "the active project"}...`;
		}
		return {
			phase,
			detail,
			root,
			targetName,
			pythonPath: status.pythonPath,
			lastError: status.lastError,
		};
	}
}
