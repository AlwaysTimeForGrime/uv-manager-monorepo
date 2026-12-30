export function sameProjectRoot(
	a: string | undefined,
	b: string | undefined,
	platform: NodeJS.Platform = process.platform,
): boolean {
	if (!a || !b) {
		return false;
	}
	const left = platform === "win32" ? a.toLowerCase() : a;
	const right = platform === "win32" ? b.toLowerCase() : b;
	return left === right;
}
