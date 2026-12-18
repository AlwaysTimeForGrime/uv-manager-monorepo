import * as fs from "node:fs";
import * as path from "node:path";

/**
 * Locate site-packages inside a virtual environment.
 *
 * Check the Windows layout (`Lib/site-packages`) before the POSIX
 * `lib/<python>/site-packages` layout: on case-insensitive filesystems
 * `fs.existsSync(path.join(venv, "lib"))` also matches `Lib`, so checking
 * `lib` first would look for `Lib/<entry>/site-packages` and miss the real dir.
 */
export function findSitePackagesInVenv(venvPath: string): string | null {
	const winSp = path.join(venvPath, "Lib", "site-packages");
	if (fs.existsSync(winSp)) {
		return winSp;
	}
	const libPath = path.join(venvPath, "lib");
	if (!fs.existsSync(libPath)) {
		return null;
	}
	try {
		for (const entry of fs.readdirSync(libPath)) {
			const sp = path.join(libPath, entry, "site-packages");
			if (fs.existsSync(sp)) {
				return sp;
			}
		}
	} catch {
		/* skip */
	}
	return null;
}
