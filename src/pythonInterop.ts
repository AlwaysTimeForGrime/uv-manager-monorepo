import * as vscode from "vscode";
import * as fs from "node:fs";
import * as path from "node:path";

export function venvPythonPath(venvPath: string): string {
	return process.platform === "win32"
		? path.join(venvPath, "Scripts", "python.exe")
		: path.join(venvPath, "bin", "python");
}

/**
 * Point VS Code's Python tooling at the given venv. This is best-effort and
 * never throws: it updates the `python.defaultInterpreterPath` workspace
 * setting (works even without the Python extension installed), and — if the
 * Python extension is present — also nudges its environments API so an
 * already-open window picks it up immediately instead of on next reload.
 */
export async function setPythonInterpreter(venvPath: string, root?: string): Promise<void> {
	try {
		const pythonPath = venvPythonPath(venvPath);
		if (!fs.existsSync(pythonPath)) {
			return;
		}

		if (root) {
			const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(root));
			const same =
				folder &&
				path.resolve(folder.uri.fsPath).toLowerCase() === path.resolve(root).toLowerCase();
			if (same) {
				await vscode.workspace
					.getConfiguration("python", vscode.Uri.file(root))
					.update(
						"python.defaultInterpreterPath",
						pythonPath,
						vscode.ConfigurationTarget.WorkspaceFolder,
					);
			}
		} else {
			await vscode.workspace
				.getConfiguration()
				.update(
					"python.defaultInterpreterPath",
					pythonPath,
					vscode.ConfigurationTarget.Workspace,
				);
		}

		const pyExt = vscode.extensions.getExtension("ms-python.python");
		if (!pyExt) {
			return;
		}
		const api = pyExt.isActive ? pyExt.exports : await pyExt.activate();
		await api?.environments?.updateActiveEnvironmentPath?.(pythonPath);
	} catch {
		/* best effort — never block a uv command on this */
	}
}
