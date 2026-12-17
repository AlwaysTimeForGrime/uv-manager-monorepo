import * as vscode from 'vscode';
import * as os from 'os';
import { isUvInstalled } from './uvRunner';

export async function installUv() {
  // Re-check with fresh PATH resolution before claiming it's missing
  const already = await isUvInstalled();
  if (already) {
    vscode.window.showInformationMessage('UV is already installed and on PATH!');
    return;
  }

  const terminal = vscode.window.createTerminal('Install UV');
  terminal.show();

  if (os.platform() === 'win32') {
    terminal.sendText(
      `powershell -ExecutionPolicy ByPass -c "irm https://astral.sh/uv/install.ps1 | iex"`
    );
  } else {
    terminal.sendText(`curl -LsSf https://astral.sh/uv/install.sh | sh`);
  }

  vscode.window.showInformationMessage(
    'UV installation started. Reload VS Code window when done (Cmd/Ctrl+Shift+P → Reload Window).'
  );
}
