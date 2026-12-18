import { test } from "node:test";
import * as assert from "node:assert/strict";
import {
	PYLINT_IMPORT_STRATEGIES,
	PYLINT_NOTIFICATION_MODES,
	PYREFLY_DISPLAY_TYPE_ERROR_MODES,
	PYREFLY_FEATURES,
	PYREFLY_TYPE_CHECKING_MODES,
	VENV_IGNORE_PATTERN,
	buildFeatureStates,
	hasVenvIgnorePattern,
	isKnownFeature,
	normalizeDisabledServices,
	normalizeOption,
	normalizeStringArray,
	sourceFromInspect,
	withFeatureEnabled,
	withVenvIgnorePatterns,
} from "../lspSchema";

test("normalizes disabled service maps and drops non-boolean entries", () => {
	assert.deepEqual(
		normalizeDisabledServices({
			hover: true,
			completion: false,
			rename: "yes",
			inlayHint: 1,
		}),
		{hover: true, completion: false},
	);
	assert.deepEqual(normalizeDisabledServices(null), {});
	assert.deepEqual(normalizeDisabledServices(["hover"]), {});
});

test("toggling a feature removes enabled entries and preserves other values", () => {
	assert.deepEqual(withFeatureEnabled({hover: true}, "hover", true), {});
	assert.deepEqual(
		withFeatureEnabled({hover: true, rename: true}, "completion", false),
		{hover: true, rename: true, completion: true},
	);
	assert.deepEqual(withFeatureEnabled(undefined, "definition", false), {
		definition: true,
	});
});

test("only known Pyrefly feature keys are accepted", () => {
	assert.equal(isKnownFeature("hover"), true);
	assert.equal(isKnownFeature("semanticTokens"), true);
	assert.equal(isKnownFeature("notAFeature"), false);
	assert.equal(isKnownFeature(undefined), false);
	assert.equal(PYREFLY_FEATURES.length, 17);
});

test("option normalization falls back for unknown values", () => {
	assert.equal(normalizeOption("strict", PYREFLY_TYPE_CHECKING_MODES, "auto"), "strict");
	assert.equal(normalizeOption("bogus", PYREFLY_TYPE_CHECKING_MODES, "auto"), "auto");
	assert.equal(
		normalizeOption(
			"force-on",
			PYREFLY_DISPLAY_TYPE_ERROR_MODES,
			"default",
		),
		"force-on",
	);
	assert.equal(
		normalizeOption(undefined, PYREFLY_DISPLAY_TYPE_ERROR_MODES, "default"),
		"default",
	);
	assert.equal(
		normalizeOption("always", PYLINT_NOTIFICATION_MODES, "off"),
		"always",
	);
	assert.equal(
		normalizeOption("fromEnvironment", PYLINT_IMPORT_STRATEGIES, "useBundled"),
		"fromEnvironment",
	);
});

test("string array normalization keeps strings and drops other entries", () => {
	assert.deepEqual(
		normalizeStringArray(["--disable=C0114", 42, null, "--max-line-length=120"]),
		["--disable=C0114", "--max-line-length=120"],
	);
	assert.deepEqual(normalizeStringArray("--disable=C0114"), []);
	assert.deepEqual(normalizeStringArray(undefined), []);
});

test("configuration source precedence follows folder > workspace > user > default", () => {
	assert.equal(sourceFromInspect(undefined), "default");
	assert.equal(sourceFromInspect({}), "default");
	assert.equal(sourceFromInspect({globalValue: false}), "user");
	assert.equal(
		sourceFromInspect({globalValue: true, workspaceValue: false}),
		"workspace",
	);
	assert.equal(
		sourceFromInspect({
			globalValue: true,
			workspaceValue: true,
			workspaceFolderValue: false,
		}),
		"folder",
	);
});

test("buildFeatureStates marks only disabled services true", () => {
	const items = buildFeatureStates({hover: true, rename: false});
	assert.equal(items.length, PYREFLY_FEATURES.length);
	assert.deepEqual(
		items.find((item) => item.key === "hover"),
		{key: "hover", label: "Hover", disabled: true},
	);
	assert.equal(items.find((item) => item.key === "rename")?.disabled, false);
	assert.equal(items.find((item) => item.key === "completion")?.disabled, false);
});

test("venv ignore patterns are merged once and preserve custom patterns", () => {
	assert.equal(hasVenvIgnorePattern([]), false);
	assert.equal(hasVenvIgnorePattern(["tests/**"]), false);
	assert.equal(hasVenvIgnorePattern(["**/.venv/**"]), true);
	assert.deepEqual(withVenvIgnorePatterns([]), [VENV_IGNORE_PATTERN]);
	assert.deepEqual(
		withVenvIgnorePatterns(["tests/**", "**/.venv/**", "tests/**"]),
		["tests/**", "**/.venv/**"],
	);
	assert.deepEqual(withVenvIgnorePatterns(["build/**"]), [
		"build/**",
		VENV_IGNORE_PATTERN,
	]);
});
