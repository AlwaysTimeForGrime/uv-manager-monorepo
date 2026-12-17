import * as vscode from "vscode";
import * as path from "node:path";

export type ShellKind =
	| "powershell"
	| "cmd"
	| "gitbash"
	| "wsl"
	| "bash"
	| "zsh"
	| "fish"
	| "unknown";

/**
 * Best-effort detection of which shell a terminal is running. VS Code doesn't
 * expose the resolved shell of an arbitrary terminal directly, so we fall
 * back through: the terminal's own creation options (when we created it
 * ourselves), then the user's configured default shell, then a platform
 * guess.
 */
export function detectShellKind(terminal?: vscode.Terminal): ShellKind {
	const creationPath = (terminal?.creationOptions as vscode.TerminalOptions | undefined)
		?.shellPath;
	const raw = (creationPath || vscode.env.shell || "").toLowerCase();

	if (raw.includes("pwsh") || raw.includes("powershell")) {
		return "powershell";
	}
	if (raw.includes("wsl")) {
		return "wsl";
	}
	if (raw.includes("cmd.exe") || /\bcmd$/.test(raw)) {
		return "cmd";
	}
	if (raw.includes("git") && raw.includes("bash")) {
		return "gitbash";
	}
	if (raw.includes("zsh")) {
		return "zsh";
	}
	if (raw.includes("fish")) {
		return "fish";
	}
	if (raw.includes("bash")) {
		return "bash";
	}

	// No usable signal — guess from platform default.
	return process.platform === "win32" ? "powershell" : "bash";
}

function toPosixPath(p: string): string {
	return p.replace(/\\/g, "/");
}

/** Build the shell-appropriate command to activate a venv in a terminal. */
export function activationCommand(venvPath: string, shell: ShellKind): string {
	switch (shell) {
		case "powershell":
			return `& "${path.join(venvPath, "Scripts", "Activate.ps1")}"`;
		case "cmd":
			return `"${path.join(venvPath, "Scripts", "activate.bat")}"`;
		case "gitbash":
			// Git Bash on Windows understands the posix-style activate script that
			// venv also writes to Scripts\, but wants forward slashes.
			return `source "${toPosixPath(path.join(venvPath, "Scripts", "activate"))}"`;
		case "wsl":
		case "bash":
		case "zsh":
			return `source "${path.join(venvPath, "bin", "activate")}"`;
		case "fish":
			return `source "${path.join(venvPath, "bin", "activate.fish")}"`;
		default:
			return process.platform === "win32"
				? `"${path.join(venvPath, "Scripts", "activate")}"`
				: `source "${path.join(venvPath, "bin", "activate")}"`;
	}
}

/** Quote an argument for safe interpolation into a command string for the given shell. */
export function quoteForShell(a: string, shell: ShellKind): string {
	if (a !== "" && /^[A-Za-z0-9_./:@=+-]+$/.test(a)) {
		return a;
	}
	if (shell === "powershell") {
		return `'${a.replace(/'/g, "''")}'`;
	}
	if (shell === "cmd") {
		return `"${a.replace(/"/g, '""')}"`;
	}
	// bash / zsh / fish / gitbash / wsl — POSIX single-quote escaping
	return `'${a.replace(/'/g, `'\\''`)}'`;
}
