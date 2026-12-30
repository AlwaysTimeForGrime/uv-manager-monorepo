/** Pure formatting/parsing helpers for the Pylint status bar score. */

function fnmatchToRegExp(pattern: string, caseInsensitive: boolean): RegExp {
	let out = "^";
	for (let i = 0; i < pattern.length; i++) {
		const char = pattern[i];
		if (char === "*") {
			while (pattern[i + 1] === "*") {
				i++;
			}
			out += ".*";
		} else if (char === "?") {
			out += ".";
		} else if (char === "[") {
			let j = i + 1;
			if (pattern[j] === "!") {
				j++;
			}
			if (pattern[j] === "]") {
				j++;
			}
			while (j < pattern.length && pattern[j] !== "]") {
				j++;
			}
			if (j >= pattern.length) {
				out += "\\[";
			} else {
				let stuff = pattern.slice(i + 1, j).replace(/\\/g, "\\\\");
				if (stuff.startsWith("!")) {
					stuff = "^" + stuff.slice(1);
				} else if (stuff.startsWith("^")) {
					stuff = "\\" + stuff;
				}
				out += `[${stuff}]`;
				i = j;
			}
		} else {
			out += char.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		}
	}
	return new RegExp(out + "$", caseInsensitive ? "i" : "");
}

export function isVenvPath(fsPath: string): boolean {
	return fsPath
		.split(/[\\/]+/)
		.some((segment) => segment.toLowerCase() === ".venv");
}

/**
 * Mirrors Pylint LSP's fnmatch check: full POSIX path against every pattern,
 * plus basename matching for patterns without a leading slash.
 */
export function matchesPylintIgnore(
	patterns: readonly string[],
	filePath: string,
	platform: NodeJS.Platform = process.platform,
): boolean {
	const posixPath = filePath.replace(/\\/g, "/");
	const baseName = posixPath.slice(posixPath.lastIndexOf("/") + 1);
	const caseInsensitive = platform === "win32";
	return patterns.some((raw) => {
		const pattern = raw.trim().replace(/\\/g, "/");
		if (pattern.length === 0) {
			return false;
		}
		const regex = fnmatchToRegExp(pattern, caseInsensitive);
		return regex.test(posixPath) || (!pattern.startsWith("/") && regex.test(baseName));
	});
}

export function formatPylintScore(score: number): string {
	const value = Number.isFinite(score) ? score.toFixed(1) : "?";
	return `\u2713 ${value} Pylint`;
}

/** Build Pylint score arguments; `json2` includes `statistics.score` (plain `json` is message-only). */
export function buildPylintScoreArgs(
	userArgs: readonly string[],
	filePath: string,
): string[] {
	return [
		...userArgs,
		"--output-format=json2",
		"--score=yes",
		filePath,
	];
}

export function parsePylintScore(output: string): number | undefined {
	const text = output.trim();
	if (text.length === 0) {
		return undefined;
	}
	try {
		const data = JSON.parse(text) as {statistics?: {score?: unknown}};
		const score = data?.statistics?.score;
		if (typeof score === "number" && Number.isFinite(score)) {
			return score;
		}
	} catch {
		// Fall through to a tolerant score scan.
	}
	const match = text.match(/"score"\s*:\s*(-?\d+(?:\.\d+)?)/);
	if (!match) {
		return undefined;
	}
	const score = Number(match[1]);
	return Number.isFinite(score) ? score : undefined;
}
