export type LspScope = "workspace" | "project";

export type ConfigSource = "default" | "user" | "workspace" | "folder";

export interface ConfigInspectSnapshot {
	workspaceFolderValue?: unknown;
	workspaceValue?: unknown;
	globalValue?: unknown;
}

/** Higher scopes win: folder override > workspace > user > default. */
export function sourceFromInspect(
	info: ConfigInspectSnapshot | undefined,
): ConfigSource {
	if (info?.workspaceFolderValue !== undefined) {
		return "folder";
	}
	if (info?.workspaceValue !== undefined) {
		return "workspace";
	}
	if (info?.globalValue !== undefined) {
		return "user";
	}
	return "default";
}

export interface PyreflyFeatureState {
	key: string;
	label: string;
	disabled: boolean;
}

export interface PyreflyFeatureDefinition {
	key: string;
	label: string;
}

/** Mirrors the `python.pyrefly.disabledLanguageServices` schema in the Pyrefly extension. */
export const PYREFLY_FEATURES: readonly PyreflyFeatureDefinition[] = [
	{ key: "hover", label: "Hover" },
	{ key: "completion", label: "Completion" },
	{ key: "signatureHelp", label: "Signature help" },
	{ key: "inlayHint", label: "Inlay hints" },
	{ key: "documentSymbol", label: "Document symbols" },
	{ key: "workspaceSymbol", label: "Workspace symbols" },
	{ key: "definition", label: "Definition" },
	{ key: "declaration", label: "Declaration" },
	{ key: "typeDefinition", label: "Type definition" },
	{ key: "references", label: "References" },
	{ key: "implementation", label: "Implementation" },
	{ key: "documentHighlight", label: "Document highlights" },
	{ key: "codeAction", label: "Code actions" },
	{ key: "codeLens", label: "CodeLens" },
	{ key: "semanticTokens", label: "Semantic tokens" },
	{ key: "rename", label: "Rename" },
	{ key: "callHierarchy", label: "Call hierarchy" },
];

export const PYREFLY_TYPE_CHECKING_MODES = [
	"auto",
	"off",
	"basic",
	"legacy",
	"default",
	"strict",
	"all",
] as const;

export type PyreflyTypeCheckingMode = (typeof PYREFLY_TYPE_CHECKING_MODES)[number];

export const PYREFLY_DISPLAY_TYPE_ERROR_MODES = [
	"default",
	"force-on",
	"force-off",
	"error-missing-imports",
] as const;

export type PyreflyDisplayTypeErrors =
	(typeof PYREFLY_DISPLAY_TYPE_ERROR_MODES)[number];

export const PYLINT_IMPORT_STRATEGIES = [
	"useBundled",
	"fromEnvironment",
] as const;

export type PylintImportStrategy = (typeof PYLINT_IMPORT_STRATEGIES)[number];

export const PYLINT_NOTIFICATION_MODES = [
	"off",
	"onError",
	"onWarning",
	"always",
] as const;

export type PylintNotificationMode = (typeof PYLINT_NOTIFICATION_MODES)[number];

/** Pylint matches ignorePatterns with Python fnmatch against the POSIX path. */
export const VENV_IGNORE_PATTERN = "**/.venv/**";

/** True when the pattern list already mentions `.venv` in any form. */
export function hasVenvIgnorePattern(patterns: readonly string[]): boolean {
	return patterns.some((pattern) => pattern.toLowerCase().includes(".venv"));
}

/** Merge the default `.venv` exclusion into a list without duplicating entries. */
export function withVenvIgnorePatterns(patterns: readonly string[]): string[] {
	const result: string[] = [];
	const seen = new Set<string>();
	for (const raw of patterns) {
		const pattern = raw.trim();
		if (pattern.length === 0 || seen.has(pattern)) {
			continue;
		}
		seen.add(pattern);
		result.push(pattern);
	}
	if (!hasVenvIgnorePattern(result)) {
		result.push(VENV_IGNORE_PATTERN);
	}
	return result;
}

export function normalizeStringArray(value: unknown): string[] {
	return Array.isArray(value)
		? value.filter((item): item is string => typeof item === "string")
		: [];
}

export function normalizeDisabledServices(
	value: unknown,
): Record<string, boolean> {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		return {};
	}
	const result: Record<string, boolean> = {};
	for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
		if (typeof raw === "boolean") {
			result[key] = raw;
		}
	}
	return result;
}

/**
 * Update one feature in the disabled-services map. Enabled services are
 * removed instead of being stored as `false`, keeping the resulting JSON tidy.
 */
export function withFeatureEnabled(
	current: unknown,
	key: string,
	enabled: boolean,
): Record<string, boolean> {
	const next = normalizeDisabledServices(current);
	if (enabled) {
		delete next[key];
	} else {
		next[key] = true;
	}
	return next;
}

export function normalizeOption<T extends string>(
	value: unknown,
	options: readonly T[],
	fallback: T,
): T {
	return typeof value === "string" && options.includes(value as T)
		? (value as T)
		: fallback;
}

export function buildFeatureStates(
	disabledServices: Record<string, boolean>,
): PyreflyFeatureState[] {
	return PYREFLY_FEATURES.map((feature) => ({
		key: feature.key,
		label: feature.label,
		disabled: disabledServices[feature.key] === true,
	}));
}

export function isKnownFeature(key: unknown): key is string {
	return (
		typeof key === "string" &&
		PYREFLY_FEATURES.some((feature) => feature.key === key)
	);
}
