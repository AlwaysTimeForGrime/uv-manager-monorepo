import * as vscode from "vscode";
import * as fs from "node:fs";
import { sameProjectRoot } from "./pathCompare";
import { venvPythonPath } from "./envsMap";
import { getActivePythonEnvsBridge } from "./pythonEnvs";

export { venvPythonPath };

/**
 * Point VS Code's Python tooling at the given venv.
 *
 * Preferred path: hand the environment to the Python Environments extension
 * (`setEnvironment`), which owns project/workspace interpreter selection.
 * Fallback: update `python.defaultInterpreterPath` and nudge the legacy
 * `ms-python.python` API if the Python Environments API is unavailable.
 * Best-effort and never throws.
 */
export async function setPythonInterpreter(venvPath: string, root?: string): Promise<void> {
	try {
		const pythonPath = venvPythonPath(venvPath);
		if (!fs.existsSync(pythonPath)) {
			return;
		}

		if (root) {
			const bridge = getActivePythonEnvsBridge();
			if (bridge && (await bridge.selectEnvironmentForVenv(root, venvPath))) {
				return;
			}
		}

		if (root) {
			const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(root));
			const same =
				folder && sameProjectRoot(folder.uri.fsPath, root);
			if (same) {
				await vscode.workspace
					.getConfiguration("python", folder.uri)
					.update(
						"defaultInterpreterPath",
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
