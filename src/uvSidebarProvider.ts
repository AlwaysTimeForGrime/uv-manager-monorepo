import * as vscode from 'vscode';
import * as path from 'path';
import type { ScriptsService } from './scripts';
import type { ProjectManager } from './projects';
import type { PyreflyProjectController } from './pyreflyController';
import { LspSettingsService } from './lspSettings';
import { getUvPackages, buildPackageTree, getPackageDetail, getPythonVersions, getVenvs, getVenvAnatomy, getProjectHealth, getProjectsHealth, getCacheSize } from './uvRunner';

type Tab = 'actions' | 'scripts' | 'packages' | 'python' | 'venvs' | 'lsp';

/**
 * Drives the UV webview. The same HTML/message protocol is used for the
 * sidebar view and for the full-size "Environment Explorer" editor panel, so
 * every refresh is broadcast to all open webviews.
 */
export class UvSidebarProvider implements vscode.WebviewViewProvider {
  private readonly _views = new Set<vscode.Webview>();
  private _panel?: vscode.WebviewPanel;
  private _allHealthSeq = 0;
  private _projectKey: string;
  private readonly _lsp?: LspSettingsService;
  constructor(
    private readonly _extensionUri: vscode.Uri,
    private readonly _projects: ProjectManager,
    private readonly _scripts?: ScriptsService,
    _pyrefly?: PyreflyProjectController,
  ) {
    this._projectKey = _projects.getProjects().map((p) => `${p.root}\0${p.name}`).join("\n");
    _scripts?.onDidChange(() => { for (const w of this._views) { this._sendScripts(w); } });
    if (_pyrefly) { this._lsp = new LspSettingsService(_projects, _pyrefly); }
    _projects.onDidChange(() => {
      const key = this._projects.getProjects().map((p) => `${p.root}\0${p.name}`).join("\n");
      const projectsChanged = key !== this._projectKey;
      this._projectKey = key;
      this.refresh(projectsChanged);
    });
  }

  public resolveWebviewView(
    webviewView: vscode.WebviewView,
    _ctx: vscode.WebviewViewResolveContext,
    _tok: vscode.CancellationToken
  ) {
    this._attach(webviewView.webview, 'actions', false);
    webviewView.onDidDispose(() => this._views.delete(webviewView.webview));
    vscode.workspace.onDidChangeWorkspaceFolders(() => this.refresh());
  }

  /** Open (or reveal) the big editor-area explorer on a given tab. */
  public openPanel(tab: Tab = 'venvs') {
    if (this._panel) {
      this._panel.reveal(vscode.ViewColumn.Active);
      this._panel.webview.postMessage({ command: 'switchTab', tab });
      return;
    }
    const panel = vscode.window.createWebviewPanel('uvExplorer', 'UV Environment Explorer', vscode.ViewColumn.Active, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [vscode.Uri.joinPath(this._extensionUri, 'dist', 'webview')],
    });
    panel.iconPath = vscode.Uri.joinPath(this._extensionUri, 'media', 'uv-icon.svg');
    this._panel = panel;
    this._attach(panel.webview, tab, true);
    panel.onDidDispose(() => { this._views.delete(panel.webview); this._panel = undefined; });
  }

  private _attach(webview: vscode.Webview, initialTab: Tab, inPanel: boolean) {
    this._views.add(webview);
    webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this._extensionUri, 'dist', 'webview')],
    };

    webview.onDidReceiveMessage(async (msg: any) => {
      switch (msg.command) {
        case 'ready':           this._sendProjects(webview); this._sendPackages(webview); this._sendHealth(webview); this._sendAllHealth(webview); break;
        case 'selectProject': {
          const root = typeof msg.root === 'string' ? msg.root : undefined;
          if (root) { this._projects.selectProject(root); } else { this._projects.followEditor(); }
          break;
        }
        case 'health':          this._sendHealth(webview); break;
        case 'scripts':         this._sendScripts(webview); break;
        case 'runScript':       this._scripts?.run(msg.id); break;
        case 'runScriptArgs':   this._scripts?.runWithArgs(msg.id); break;
        case 'stopScript':      this._scripts?.stop(msg.id); break;
        case 'clearHistory':    this._scripts?.clearHistory(); break;
        case 'newInlineScript': vscode.commands.executeCommand('uvMonorepo.script.init'); break;
        case 'openScript': {
          this._scripts?.entries().then(list => {
            const e = list.find(x => x.id === msg.id);
            if (e) {
              vscode.window.showTextDocument(vscode.Uri.file(e.file), { selection: new vscode.Range(e.line, 0, e.line, 0), preview: false });
            }
          });
          break;
        }
        case 'lockScript': {
          this._scripts?.entries().then(list => {
            const e = list.find(x => x.id === msg.id);
            if (e) { vscode.commands.executeCommand('uvMonorepo.script.lock', vscode.Uri.file(e.file)); }
          });
          break;
        }
        case 'cacheSize':       getCacheSize().then(size => webview.postMessage({ command: 'cacheSize', size })); break;
        case 'openFile': {
          const ws = this._projects.getActiveRoot();
          if (ws && typeof msg.file === 'string' && !msg.file.includes('..')) {
            vscode.window.showTextDocument(vscode.Uri.file(path.join(ws, msg.file)), { preview: false });
          }
          break;
        }
        case 'refreshPackages': this._sendPackages(webview); break;
        case 'refreshPython':   this._sendPython(webview); break;
        case 'refreshVenvs':    this._sendVenvs(webview); break;
        case 'refreshLsp':      this._sendLsp(webview); break;
        case 'setLspScope': {
          this._lsp?.setScope(msg.scope === 'project' ? 'project' : 'workspace');
          this._sendLsp(webview);
          break;
        }
        case 'setLspPage': {
          this._lsp?.setPage(msg.page === 'pylint' ? 'pylint' : 'pyrefly');
          this._sendLsp(webview);
          break;
        }
        case 'setLspSetting':   await this._setLspSetting(webview, msg); break;
        case 'restartPyrefly': {
          this._lsp?.restartPyrefly();
          this._sendLsp(webview);
          webview.postMessage({ command: 'lspApplied', message: 'Restarting Pyrefly for the active project...' });
          break;
        }
        case 'restartPylint':   await this._restartPylint(webview); break;
        case 'showPylintLogs':  await this._showPylintLogs(webview); break;
        case 'venvAnatomy':     this._sendAnatomy(webview, msg.path); break;
        case 'showDetail':      this._sendDetail(webview, msg.name); break;
        case 'openPanel':       this.openPanel(msg.tab); break;
        case 'add':             vscode.commands.executeCommand('uvMonorepo.add'); break;
        case 'remove':          vscode.commands.executeCommand('uvMonorepo.remove', msg.name); break;
        case 'openPypi':        vscode.env.openExternal(vscode.Uri.parse('https://pypi.org/project/' + msg.name)); break;
        case 'copyName':        vscode.env.clipboard.writeText(msg.name); break;
        case 'sync':            vscode.commands.executeCommand('uvMonorepo.sync', msg.direct ? { direct: true } : undefined); break;
        case 'lock':            vscode.commands.executeCommand('uvMonorepo.lock'); break;
        case 'tree':            vscode.commands.executeCommand('uvMonorepo.tree'); break;
        case 'run':             vscode.commands.executeCommand('uvMonorepo.run'); break;
        case 'init':            vscode.commands.executeCommand('uvMonorepo.init'); break;
        case 'build':           vscode.commands.executeCommand('uvMonorepo.build'); break;
        case 'publish':         vscode.commands.executeCommand('uvMonorepo.publish'); break;
        case 'format':          vscode.commands.executeCommand('uvMonorepo.format'); break;
        case 'version':         vscode.commands.executeCommand('uvMonorepo.version'); break;
        case 'export':          vscode.commands.executeCommand('uvMonorepo.export'); break;
        case 'toolInstall':     vscode.commands.executeCommand('uvMonorepo.toolInstall'); break;
        case 'toolRun':         vscode.commands.executeCommand('uvMonorepo.toolRun'); break;
        case 'toolList':        vscode.commands.executeCommand('uvMonorepo.toolList'); break;
        case 'toolUpgrade':     vscode.commands.executeCommand('uvMonorepo.toolUpgrade'); break;
        case 'cacheClean':      vscode.commands.executeCommand('uvMonorepo.cacheClean'); break;
        case 'cachePrune':      vscode.commands.executeCommand('uvMonorepo.cachePrune'); break;
        case 'cacheDir':        vscode.commands.executeCommand('uvMonorepo.cacheDir'); break;
        case 'cacheSize':       vscode.commands.executeCommand('uvMonorepo.cacheSize'); break;
        case 'selfUpdate':      vscode.commands.executeCommand('uvMonorepo.selfUpdate'); break;
        case 'installUv':       vscode.commands.executeCommand('uvMonorepo.install'); break;
        case 'installPython':   vscode.commands.executeCommand('uvMonorepo.installPython', msg.version); break;
        case 'pinPython':       vscode.commands.executeCommand('uvMonorepo.pinPython', msg.version); break;
        case 'createVenv':      vscode.commands.executeCommand('uvMonorepo.createVenv', msg.python); break;
        case 'deleteVenv':      vscode.commands.executeCommand('uvMonorepo.deleteVenv', msg.path); break;
        case 'activateVenv':    vscode.commands.executeCommand('uvMonorepo.activateVenv', msg.path); break;
      }
    });

    webview.html = this._getHtml(webview, initialTab, inPanel);
  }

  /** Re-check project health in every open webview (cheap: fs reads + cached `uv --version`). */
  public refreshHealth() {
    for (const w of this._views) { this._sendHealth(w); this._sendAllHealth(w); }
  }

  /** Re-send the LSP settings/status snapshot to every open webview. */
  public refreshLsp() {
    for (const w of this._views) { this._sendLsp(w); }
  }

  /** Apply built-in LSP defaults (`.venv` ignores, compact Pylint score). */
  public ensureLspDefaults(): Promise<void> {
    return this._lsp ? this._lsp.ensureLspDefaults() : Promise.resolve();
  }

  private _sendLsp(view: vscode.Webview) {
    if (!this._lsp) { return; }
    view.postMessage({ command: 'lspState', state: this._lsp.getState() });
  }

  private async _setLspSetting(webview: vscode.Webview, msg: any): Promise<void> {
    if (!this._lsp) { return; }
    try {
      const setting = msg.setting;
      if (setting === 'languageServices') {
        await this._lsp.setLanguageServices(msg.enabled);
      } else if (setting === 'typeErrors') {
        await this._lsp.setTypeErrors(msg.enabled);
      } else if (setting === 'typeCheckingMode') {
        await this._lsp.setTypeCheckingMode(String(msg.value));
      } else if (setting === 'displayTypeErrors') {
        await this._lsp.setDisplayTypeErrors(String(msg.value));
      } else if (setting === 'feature') {
        await this._lsp.setFeature(String(msg.key), msg.enabled);
      } else if (setting === 'pylintEnabled') {
        await this._lsp.setPylintEnabled(msg.enabled);
      } else if (setting === 'pylintLintOnChange') {
        await this._lsp.setPylintLintOnChange(msg.enabled);
      } else if (setting === 'pylintImportStrategy') {
        await this._lsp.setPylintImportStrategy(String(msg.value));
      } else if (setting === 'pylintShowNotifications') {
        await this._lsp.setPylintShowNotifications(String(msg.value));
      } else if (setting === 'pylintShowScoreInStatusBar') {
        await this._lsp.setPylintShowScoreInStatusBar(msg.enabled);
      } else if (setting === 'pylintArgs') {
        await this._lsp.setPylintArgs(msg.value);
      } else if (setting === 'pylintIgnorePatterns') {
        await this._lsp.setPylintIgnorePatterns(msg.value);
      } else {
        return;
      }
      const state = this._lsp.getState();
      webview.postMessage({ command: 'lspState', state });
      webview.postMessage({ command: 'lspApplied', message: `Saved to ${state.targetLabel}` });
    } catch (error) {
      webview.postMessage({
        command: 'lspError',
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async _restartPylint(webview: vscode.Webview): Promise<void> {
    if (!this._lsp) { return; }
    try {
      await this._lsp.restartPylint();
      this._sendLsp(webview);
      webview.postMessage({ command: 'lspApplied', message: 'Restart requested for Pylint.' });
    } catch (error) {
      webview.postMessage({
        command: 'lspError',
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async _showPylintLogs(webview: vscode.Webview): Promise<void> {
    try {
      await vscode.commands.executeCommand('pylint.showLogs');
    } catch (error) {
      webview.postMessage({
        command: 'lspError',
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** Re-send everything to every open webview (packages always; python/venvs if that tab has loaded). */
  public refresh(sendAllHealth = true) {
    for (const w of this._views) {
      this._sendProjects(w);
      this._sendPackages(w);
      this._sendHealth(w);
      if (sendAllHealth) { this._sendAllHealth(w); }
      w.postMessage({ command: 'refreshIfLoaded' });
    }
  }

  private _sendProjects(view: vscode.Webview) {
    view.postMessage({
      command: 'projects',
      projects: this._projects.getProjects().map((p) => ({ root: p.root, name: p.name, hasPyproject: p.hasPyproject })),
      activeRoot: this._projects.getActiveRoot() ?? null,
      followActiveEditor: this._projects.isFollowingEditor(),
    });
  }

  // Fire and forget — never awaited, never blocks extension host
  private _sendPackages(view: vscode.Webview) {
    const root = this._projects.getActiveRoot();
    view.postMessage({ command: 'packages', root, flat: [], tree: [], loading: true });
    getUvPackages(root).then(flat => {
      const tree = buildPackageTree(flat);
      view.postMessage({ command: 'packages', root, flat, tree });
    }).catch(() => {});
  }

  private _sendScripts(view: vscode.Webview) {
    if (!this._scripts) { return; }
    const s = this._scripts;
    const root = this._projects.getActiveRoot();
    s.entries(root).then(entries => {
      view.postMessage({ command: 'scripts', root, entries, history: s.recent(), running: s.running() });
    }).catch(() => {});
  }

  private _sendHealth(view: vscode.Webview) {
    const root = this._projects.getActiveRoot();
    getProjectHealth(root).then(data => {
      view.postMessage({ command: 'health', root, data });
    }).catch(() => {});
  }

  private _sendAllHealth(view: vscode.Webview) {
    const projects = this._projects.getProjects().map((p) => ({ root: p.root, name: p.name }));
    const seq = ++this._allHealthSeq;
    if (projects.length <= 1) {
      view.postMessage({ command: 'allHealth', seq, data: [] });
      return;
    }
    getProjectsHealth(projects).then(data => {
      view.postMessage({ command: 'allHealth', seq, data });
    }).catch(() => {});
  }

  private _sendPython(view: vscode.Webview) {
    const root = this._projects.getActiveRoot();
    getPythonVersions(root).then(data => {
      view.postMessage({ command: 'pythonVersions', root, data });
    }).catch(() => { view.postMessage({ command: 'pythonVersions', root, data: [] }); });
  }

  private _sendVenvs(view: vscode.Webview) {
    const root = this._projects.getActiveRoot();
    getVenvs(root).then(data => {
      view.postMessage({ command: 'venvs', root, data });
    }).catch(() => { view.postMessage({ command: 'venvs', root, data: [] }); });
  }

  private _sendAnatomy(view: vscode.Webview, venvPath: string) {
    getVenvAnatomy(venvPath).then(data => {
      view.postMessage({ command: 'venvAnatomy', path: venvPath, data });
    }).catch(() => { view.postMessage({ command: 'venvAnatomy', path: venvPath, data: null }); });
  }

  private _sendDetail(view: vscode.Webview, name: string) {
    const root = this._projects.getActiveRoot();
    getPackageDetail(name, root).then(raw => {
      const info: Record<string, string> = {};
      for (const line of raw.split('\n')) {
        const i = line.indexOf(':');
        if (i > 0) { info[line.slice(0, i).trim()] = line.slice(i + 1).trim(); }
      }
      view.postMessage({ command: 'detail', root, name, data: info });
    }).catch(() => { view.postMessage({ command: 'detail', root, name, data: {} }); });
  }

  private _getHtml(webview: vscode.Webview, initialTab: Tab, inPanel: boolean): string {
    const nonce = Array.from({ length: 32 }, () => Math.floor(Math.random() * 36).toString(36)).join('');
    const vizJs = webview.asWebviewUri(vscode.Uri.joinPath(this._extensionUri, 'dist', 'webview', 'viz.js'));
    const vizCss = webview.asWebviewUri(vscode.Uri.joinPath(this._extensionUri, 'dist', 'webview', 'viz.css'));
    const csp = `default-src 'none'; img-src ${webview.cspSource} data:; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';`;
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<style>
*,*::before,*::after{box-sizing:border-box;margin:0;padding:0}
html,body{height:100%;overflow:hidden}
:root{
  --bg:var(--vscode-sideBar-background);
  --bgh:var(--vscode-list-hoverBackground);
  --bga:var(--vscode-list-activeSelectionBackground);
  --bgi:var(--vscode-input-background);
  --bgb:var(--vscode-button-background);
  --bgb2:var(--vscode-button-secondaryBackground,var(--vscode-button-background));
  --bgbk:var(--vscode-badge-background);
  --bgw:var(--vscode-editorWidget-background,var(--vscode-sideBar-background));
  --fg:var(--vscode-sideBar-foreground,var(--vscode-foreground));
  --fgm:var(--vscode-descriptionForeground);
  --fga:var(--vscode-list-activeSelectionForeground);
  --fgb:var(--vscode-button-foreground);
  --fgb2:var(--vscode-button-secondaryForeground,var(--vscode-button-foreground));
  --fgbk:var(--vscode-badge-foreground);
  --fgi:var(--vscode-input-foreground);
  --bd:var(--vscode-sideBarSectionHeader-border,var(--vscode-widget-border,rgba(128,128,128,.3)));
  --ac:var(--vscode-focusBorder);
  --dn:var(--vscode-errorForeground,var(--vscode-inputValidation-errorBorder,var(--vscode-charts-red)));
  --ok:var(--vscode-testing-iconPassed,var(--vscode-charts-green));
  --wn:var(--vscode-editorWarning-foreground,var(--vscode-charts-yellow));
  --hbg:var(--vscode-sideBarSectionHeader-background,var(--vscode-sideBar-background));
  --fu:var(--vscode-font-family,sans-serif);
  --fm:var(--vscode-editor-font-family,monospace);
  --fs:var(--vscode-font-size,13px);
  --r:3px;--tr:120ms;
  /* Chart palette straight from the active theme. Extra categories are blends of
     the theme's own chart colours, so they recolour live on theme switch. */
  --c1:var(--vscode-charts-blue);--c2:var(--vscode-charts-orange);--c3:var(--vscode-charts-green);
  --c4:var(--vscode-charts-purple);--c5:var(--vscode-charts-red);--c6:var(--vscode-charts-yellow);
  --c7:color-mix(in srgb,var(--vscode-charts-blue) 55%,var(--vscode-charts-green));
  --c8:color-mix(in srgb,var(--vscode-charts-purple) 55%,var(--vscode-charts-red));
  --c9:color-mix(in srgb,var(--vscode-charts-yellow) 55%,var(--vscode-charts-green));
  --c10:color-mix(in srgb,var(--vscode-charts-orange) 55%,var(--vscode-charts-purple));
  --lines:var(--vscode-charts-lines,var(--fgm));
  --chfg:var(--vscode-charts-foreground,var(--fg));
  --shadow:var(--vscode-widget-shadow,rgba(0,0,0,.3));
  --hc:var(--vscode-contrastBorder,transparent);
  --hca:var(--vscode-contrastActiveBorder,var(--ac))
}
/* In the editor-area explorer, blend with the editor, not the sidebar */
body.in-panel{--bg:var(--vscode-editor-background);--fg:var(--vscode-editor-foreground,var(--vscode-foreground));
  --hbg:var(--vscode-editorGroupHeader-tabsBackground,var(--vscode-editor-background));
  --bgw:var(--vscode-editorWidget-background,var(--vscode-editor-background))}
/* High-contrast themes: solid borders, no low-opacity de-emphasis, strong focus */
body.vscode-high-contrast,body.vscode-high-contrast-light{--bd:var(--vscode-contrastBorder,var(--fg))}
body.vscode-high-contrast .act,body.vscode-high-contrast-light .act,
body.vscode-high-contrast .vcard,body.vscode-high-contrast-light .vcard{border-color:var(--hc)}
body.vscode-high-contrast .act:hover,body.vscode-high-contrast-light .act:hover,
body.vscode-high-contrast .act:focus-visible,body.vscode-high-contrast-light .act:focus-visible{outline:1px dashed var(--hca);outline-offset:-1px}
body.vscode-high-contrast .tab.active,body.vscode-high-contrast-light .tab.active{border-bottom-color:var(--hca)}
body.vscode-high-contrast .btn,body.vscode-high-contrast-light .btn,
body.vscode-high-contrast .sinput,body.vscode-high-contrast-light .sinput{border:1px solid var(--vscode-button-border,var(--hc))}
body.vscode-high-contrast .btn.seg.on,body.vscode-high-contrast-light .btn.seg.on{outline:1px solid var(--hca);outline-offset:-2px}
body{background:var(--bg);color:var(--fg);font-family:var(--fu);font-size:var(--fs)}
#app{display:flex;flex-direction:column;height:100vh;overflow:hidden}
#pbar{display:flex;align-items:center;gap:6px;padding:5px 8px;border-bottom:1px solid var(--bd);background:var(--hbg);flex-shrink:0}
#pbar label{font-size:10px;font-weight:600;letter-spacing:.5px;text-transform:uppercase;color:var(--fgm);flex-shrink:0}
#project-select{flex:1;min-width:0;background:var(--bgi);border:1px solid var(--bd);border-radius:var(--r);color:var(--fgi);font-family:var(--fu);font-size:11px;padding:3px 6px;outline:none}
#project-select:focus{border-color:var(--ac)}
#tabs{display:flex;flex-shrink:0;background:var(--hbg);border-bottom:1px solid var(--bd)}
.tab{flex:1;background:none;border:none;border-bottom:2px solid transparent;color:var(--fgm);cursor:pointer;font-family:var(--fu);font-size:11px;font-weight:500;padding:7px 2px;text-align:center;transition:color var(--tr),border-color var(--tr)}
.tab:hover{color:var(--fg)}.tab.active{color:var(--fg);border-bottom-color:var(--ac)}
.panel{display:none;flex-direction:column;flex:1;overflow:hidden}.panel.active{display:flex}
.srch{padding:6px 8px;border-bottom:1px solid var(--bd);flex-shrink:0;position:relative}
.si{position:absolute;left:15px;top:50%;transform:translateY(-50%);color:var(--fgm);pointer-events:none}
.sinput{width:100%;background:var(--bgi);border:1px solid var(--bd);border-radius:var(--r);color:var(--fgi);font-family:var(--fu);font-size:12px;padding:4px 8px 4px 26px;outline:none;transition:border-color var(--tr)}
.sinput:focus{border-color:var(--ac)}.sinput::placeholder{color:var(--fgm);opacity:.6}
.tbar{display:flex;align-items:center;gap:4px;padding:5px 8px;border-bottom:1px solid var(--bd);flex-shrink:0}
.btn{background:var(--bgb2);border:none;border-radius:var(--r);color:var(--fgb2);cursor:pointer;font-family:var(--fu);font-size:11px;padding:4px 8px;white-space:nowrap;transition:filter var(--tr)}
.btn:hover{filter:brightness(1.15)}.btn.p{background:var(--bgb);color:var(--fgb)}
.btn.d{background:transparent;color:var(--dn);border:1px solid var(--dn);opacity:.85}.btn.d:hover{opacity:1}
.btn.seg{border-radius:0;border-right-width:0}.btn.seg:first-child{border-radius:var(--r) 0 0 var(--r)}
.btn.seg:last-child{border-radius:0 var(--r) var(--r) 0;border-right-width:1px}.btn.seg.on{background:var(--bgb);color:var(--fgb)}
.bi{background:none;border:none;color:var(--fgm);cursor:pointer;padding:3px 5px;border-radius:var(--r);line-height:1;display:inline-flex;align-items:center;justify-content:center;transition:background var(--tr),color var(--tr)}
.bi:hover{background:var(--bgh);color:var(--fg)}.bi.d:hover{color:var(--dn)}
.sp{flex:1}.cnt{font-size:10px;color:var(--fgm);white-space:nowrap}
.lw{flex:1;overflow-y:auto;overflow-x:hidden}
.lw::-webkit-scrollbar{width:4px}.lw::-webkit-scrollbar-thumb{background:var(--bd);border-radius:2px}
.sec{padding:7px 8px 3px;font-size:10px;font-weight:600;letter-spacing:.7px;text-transform:uppercase;color:var(--fgm);border-top:1px solid var(--bd)}
.sec:first-child{border-top:none}
.pr{display:flex;align-items:center;padding:0 4px 0 8px;height:30px;cursor:pointer;border-left:2px solid transparent;gap:4px}
.pr:hover{background:var(--bgh);border-left-color:var(--bd)}.pr.active{background:var(--bga);border-left-color:var(--ac);color:var(--fga)}
.pn{flex:1;font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.pv{font-size:10px;font-family:var(--fm);flex-shrink:0;background:var(--bgbk);color:var(--fgbk);border-radius:10px;padding:1px 6px}
.ra{display:flex;gap:1px;opacity:0;transition:opacity var(--tr);flex-shrink:0}.pr:hover .ra{opacity:1}
.tr-node{user-select:none}
.tr-row{display:flex;align-items:center;height:28px;cursor:pointer;border-left:2px solid transparent;gap:3px;padding-right:4px}
.tr-row:hover{background:var(--bgh)}.tr-row.active{background:var(--bga);border-left-color:var(--ac);color:var(--fga)}
.tr-toggle{width:16px;height:16px;display:flex;align-items:center;justify-content:center;flex-shrink:0;color:var(--fgm);transition:transform var(--tr)}
.tr-toggle.open{transform:rotate(90deg)}.tr-toggle.leaf{opacity:0;pointer-events:none}
.tr-name{flex:1;font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.tr-ver{font-size:10px;font-family:var(--fm);flex-shrink:0;background:var(--bgbk);color:var(--fgbk);border-radius:10px;padding:1px 6px}
.tr-dep-badge{font-size:9px;color:var(--fgm);flex-shrink:0;margin-right:2px}
.tr-children{display:none;border-left:1px solid var(--bd);margin-left:8px}.tr-children.open{display:block}
.dep-row .tr-row{height:24px}.dep-row .tr-name{font-size:11px;color:var(--fgm)}
.pyrow{display:flex;align-items:center;gap:8px;padding:0 8px;height:38px}.pyrow:hover{background:var(--bgh)}
.dot{width:7px;height:7px;border-radius:50%;background:var(--fgm);flex-shrink:0}
.dot.on{background:var(--ok);box-shadow:0 0 5px var(--ok)}
.pyi{flex:1;min-width:0}.pyv{font-size:12px;font-weight:500;font-family:var(--fm)}
.pyp{font-size:10px;color:var(--fgm);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bdg{font-size:9px;font-weight:600;padding:1px 5px;border-radius:3px;text-transform:uppercase;margin-left:4px}
.bdg.pypy{background:color-mix(in srgb,var(--wn) 20%,transparent);color:var(--wn)}
.bdg.graalpy{background:color-mix(in srgb,var(--ac) 20%,transparent);color:var(--ac)}
.pyfilt{padding:4px 8px 0}
.chips{display:flex;flex-wrap:wrap;gap:4px;padding:5px 8px 8px}
.chip{background:var(--bgi);border:1px solid var(--bd);border-radius:var(--r);color:var(--fgm);cursor:pointer;font-family:var(--fm);font-size:11px;padding:3px 7px;display:flex;align-items:center;gap:3px;transition:border-color var(--tr),color var(--tr)}
.chip:hover{border-color:var(--ac);color:var(--fg)}.ck{font-size:9px;text-transform:uppercase;font-weight:600;color:var(--fgm)}
.chip.pypy .ck{color:var(--wn)}.chip.graalpy .ck{color:var(--ac)}
.vcard{margin:5px 8px;border:1px solid var(--bd);border-radius:4px;overflow:hidden}
.vcard.on{border-color:var(--ok)}.vhead{display:flex;align-items:center;gap:8px;padding:8px 10px;background:var(--bgw)}
.vtitle{flex:1;min-width:0}.vname{font-size:12px;font-weight:600;display:flex;align-items:center;gap:6px}
.vmeta{font-size:10px;color:var(--fgm);margin-top:2px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.apill{font-size:9px;font-weight:600;background:color-mix(in srgb,var(--ok) 20%,transparent);color:var(--ok);border-radius:3px;padding:1px 5px;text-transform:uppercase}
.vacts{display:flex;gap:4px;padding:5px 8px 7px;border-top:1px solid var(--bd)}.vacts .btn{font-size:10px;padding:3px 8px}
#detail{display:none;flex-direction:column;border-top:1px solid var(--bd);background:var(--bgw);flex-shrink:0;max-height:42%}
#detail.open{display:flex}
#dhdr{display:flex;align-items:center;gap:6px;padding:6px 8px;border-bottom:1px solid var(--bd);flex-shrink:0}
#dname{font-size:12px;font-weight:600;flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#dver{font-size:10px;font-family:var(--fm);background:var(--bgbk);color:var(--fgbk);border-radius:10px;padding:1px 6px}
#dbody{overflow-y:auto;flex:1}#dbody::-webkit-scrollbar{width:3px}#dbody::-webkit-scrollbar-thumb{background:var(--bd)}
.dr{display:flex;gap:8px;padding:3px 10px;font-size:11px}.dr:hover{background:var(--bgh)}
.dk{color:var(--fgm);width:90px;flex-shrink:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dv{flex:1;min-width:0;word-break:break-word;font-family:var(--fm);font-size:11px}
#dftr{display:flex;gap:4px;padding:5px 8px;border-top:1px solid var(--bd);flex-shrink:0}
.ascroll{flex:1;overflow-y:auto;padding:4px 8px 12px}
.ascroll::-webkit-scrollbar{width:4px}.ascroll::-webkit-scrollbar-thumb{background:var(--bd);border-radius:2px}
.gt{font-size:10px;font-weight:600;letter-spacing:.7px;text-transform:uppercase;color:var(--fgm);padding:8px 0 4px}
.gt:first-child{padding-top:4px}
.act{display:flex;align-items:center;gap:10px;width:100%;background:none;border:1px solid var(--bd);border-radius:var(--r);color:var(--fg);cursor:pointer;font-family:var(--fu);font-size:12px;padding:6px 10px;text-align:left;margin-bottom:3px;transition:background var(--tr),border-color var(--tr)}
.act:hover{background:var(--bgh);border-color:var(--ac)}
.act .i{width:18px;height:18px;display:flex;align-items:center;justify-content:center;flex-shrink:0}
.act .l{flex:1}.act .t{display:block}.act .d{display:block;font-size:10px;color:var(--fgm);margin-top:1px}
.act.hl{border-color:color-mix(in srgb,var(--ac) 50%,transparent)}.act.hl:hover{background:color-mix(in srgb,var(--ac) 10%,transparent)}
.empty{display:none;flex-direction:column;align-items:center;justify-content:center;gap:6px;padding:28px 16px;color:var(--fgm);font-size:11px;text-align:center}
.empty.show{display:flex}.ei{font-size:24px;opacity:.45}
.loading{display:flex;align-items:center;justify-content:center;gap:8px;padding:24px;color:var(--fgm);font-size:11px}
.spinner{width:12px;height:12px;border:2px solid var(--bd);border-top-color:var(--ac);border-radius:50%;animation:spin .6s linear infinite;flex-shrink:0}
@keyframes spin{to{transform:rotate(360deg)}}
#toast{position:fixed;bottom:10px;left:50%;transform:translateX(-50%) translateY(6px);background:var(--bgw);border:1px solid var(--bd);border-radius:var(--r);color:var(--fg);font-size:11px;padding:5px 12px;opacity:0;pointer-events:none;transition:opacity 150ms,transform 150ms;white-space:nowrap;z-index:999}
#toast.show{opacity:1;transform:translateX(-50%) translateY(0)}
.lw{position:relative}
.sgrp{padding:7px 8px 3px;font-size:10px;font-weight:600;letter-spacing:.7px;text-transform:uppercase;color:var(--fgm);display:flex;align-items:center;gap:6px}
.sgrp .gcount{margin-left:auto;font-weight:400;letter-spacing:0;text-transform:none;opacity:.7}
.srow{display:flex;align-items:center;gap:7px;padding:4px 6px 4px 8px;min-height:38px;border-left:2px solid transparent;cursor:pointer;outline:none}
.srow:hover,.srow:focus-visible{background:var(--bgh)}.srow:focus-visible{border-left-color:var(--ac)}
.srow.flash{animation:flash 1.2s ease}
@keyframes flash{0%,40%{background:color-mix(in srgb,var(--ac) 25%,transparent)}}
.sdot{width:8px;height:8px;border-radius:50%;flex-shrink:0;background:transparent;border:1.5px solid var(--fgm);opacity:.6}
.sdot.s-ok{background:var(--ok);border-color:var(--ok);opacity:1}.sdot.s-fail{background:var(--dn);border-color:var(--dn);opacity:1}
.sdot.s-stopped{background:var(--fgm);border-color:var(--fgm)}
.sdot.s-run{border-color:var(--ac);border-top-color:transparent;opacity:1;animation:spin .7s linear infinite}
.smain{flex:1;min-width:0}
.sname{font-size:12px;display:flex;align-items:center;gap:6px;min-width:0}
.sname .n{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.sdet{font-size:10px;font-family:var(--fm);color:var(--fgm);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;margin-top:1px}
.sbadge{font-size:9px;font-weight:600;border:1px solid var(--bd);color:var(--fgm);border-radius:3px;padding:0 4px;flex-shrink:0;text-transform:uppercase;letter-spacing:.3px}
.sbadge.lock{color:var(--ok);border-color:color-mix(in srgb,var(--ok) 50%,transparent)}
.smeta{display:flex;flex-direction:column;align-items:flex-end;gap:1px;flex-shrink:0;font-size:10px;color:var(--fgm);font-family:var(--fm);min-width:44px}
.smeta .fail{color:var(--dn)}
.sacts{display:flex;gap:1px;flex-shrink:0}
.sacts .bi:not(.run):not(.stop){display:none}
.srow:hover .sacts .bi,.srow:focus-within .sacts .bi{display:inline-flex}
.srow:hover .smeta,.srow:focus-within .smeta,.srow:hover .spk,.srow:focus-within .spk{display:none}
.sacts .bi.run{opacity:1;color:var(--ok)}.sacts .bi.stop{opacity:1;color:var(--dn)}
.emh{font-size:10px;line-height:1.5;max-width:240px}.emh code{font-family:var(--fm)}
@media (max-width:300px){.spk{display:none}}
.hcard{border:1px solid var(--bd);border-radius:4px;background:var(--bgw);margin:4px 0 6px;overflow:hidden}
.hh{display:flex;align-items:center;padding:4px 4px 0 8px}.hh-t{font-size:10px;font-weight:600;letter-spacing:.7px;text-transform:uppercase;color:var(--fgm)}
.phrow{display:flex;align-items:center;gap:6px;padding:5px 8px;border-top:1px solid var(--bd);cursor:pointer;font-size:11px;outline:none}
.phrow:first-child{border-top:none}.phrow:hover,.phrow:focus-visible{background:var(--bgh)}
.phrow.active{background:var(--bga);color:var(--fga)}
.phdot{width:7px;height:7px;border-radius:50%;flex-shrink:0;background:var(--ok)}
.phdot.warn{background:var(--wn)}.phdot.error{background:var(--dn)}
.phname{font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:46%}
.phmeta{margin-left:auto;font-size:10px;font-family:var(--fm);color:var(--fgm);white-space:nowrap}
.grp .gt{display:flex;align-items:center;gap:4px;cursor:pointer;user-select:none;border-radius:var(--r);outline:none}
.grp .gt:hover{color:var(--fg)}.grp .gt:focus-visible{box-shadow:0 0 0 1px var(--ac)}
.gt .chev{transition:transform var(--tr);flex-shrink:0}.grp.collapsed .chev{transform:rotate(-90deg)}
.gt .gcount{margin-left:auto;font-weight:400;letter-spacing:0;text-transform:none;opacity:.7}
.grp.collapsed .grp-body{display:none}
.act{position:relative}.act:focus-visible{outline:none;border-color:var(--ac);background:var(--bgh)}
.act .cl{display:none;align-items:center;gap:6px;margin-top:1px;min-width:0}
.act .cl code{font-family:var(--fm);font-size:10px;color:var(--fg);opacity:.85;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.act:hover .cl,.act:focus-visible .cl{display:flex}.act:hover .d,.act:focus-visible .d{display:none}
.act .cp{display:inline-flex;align-items:center;justify-content:center;width:18px;height:16px;border-radius:3px;color:var(--fgm);flex-shrink:0}
.act .cp:hover{background:var(--bgbk);color:var(--fgbk)}
.act.rec{border-color:var(--wn);background:color-mix(in srgb,var(--wn) 8%,transparent)}
.rpill{font-size:9px;font-weight:700;text-transform:uppercase;letter-spacing:.4px;color:var(--wn);border:1px solid var(--wn);border-radius:3px;padding:0 4px;margin-left:6px;vertical-align:1px}
.act .kbd{font-family:var(--fm);font-size:9px;color:var(--fgm);border:1px solid var(--bd);border-radius:3px;padding:0 4px;opacity:0}
.act:focus-visible .kbd{opacity:1}
#act-recent .grp-body .act{margin-bottom:3px}
mark{background:color-mix(in srgb,var(--ac) 35%,transparent);color:inherit;border-radius:2px}
#pkg-graph{display:none;position:absolute;inset:0}
.panel.graph #pkg-graph{display:block}.panel.graph #pkg-list,.panel.graph #pkg-empty{display:none!important}
.vcard{cursor:pointer;transition:border-color var(--tr),box-shadow var(--tr)}
.vcard.sel{border-color:var(--ac);box-shadow:0 0 0 1px var(--ac)}
.vcard.on.sel{border-color:var(--ok);box-shadow:0 0 0 1px var(--ok)}
.vcard .vsz{font-size:10px;font-family:var(--fm);color:var(--fgm)}
.viz-loading{display:flex;align-items:center;justify-content:center;gap:8px;height:140px;color:var(--fgm);font-size:11px}
.lbl{font-size:10px;font-weight:600;letter-spacing:.5px;text-transform:uppercase;color:var(--fgm);flex-shrink:0}
.lsp-target{display:flex;align-items:center;gap:5px;padding:4px 8px;border-bottom:1px solid var(--bd);background:var(--bg);font-size:10px;color:var(--fgm);flex-shrink:0;min-width:0}
.lsp-target code{font-family:var(--fm);color:var(--fg);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
.lsp-target .lsp-for{margin-left:auto;white-space:nowrap;opacity:.85;overflow:hidden;text-overflow:ellipsis;max-width:50%}
.lsubtabs{display:flex;flex-shrink:0;border-bottom:1px solid var(--bd);background:var(--bg)}
.lsubtab{flex:1;background:none;border:none;border-bottom:2px solid transparent;color:var(--fgm);cursor:pointer;font-family:var(--fu);font-size:11px;font-weight:500;padding:5px 8px;text-align:center;transition:color var(--tr),border-color var(--tr)}
.lsubtab:hover{color:var(--fg)}.lsubtab.on{color:var(--fg);border-bottom-color:var(--ac)}
.lsubtab:focus-visible{outline:1px solid var(--ac);outline-offset:-2px}
.lsp-note{margin:6px 8px 0;padding:5px 7px;border:1px solid color-mix(in srgb,var(--wn) 45%,transparent);border-radius:var(--r);background:color-mix(in srgb,var(--wn) 8%,transparent);color:var(--fgm);font-size:10px;line-height:1.4}
.lcard{margin:6px 8px;border:1px solid var(--bd);border-radius:4px;background:var(--bgw);overflow:hidden}
.lhead{display:flex;align-items:center;gap:6px;padding:6px 8px;border-bottom:1px solid var(--bd)}
.lhead-last{border-bottom:none}
.ltitle{font-size:10px;font-weight:600;letter-spacing:.6px;text-transform:uppercase;color:var(--fgm)}
.lrow{display:flex;align-items:center;gap:10px;padding:7px 8px}
.lrow + .lrow{border-top:1px solid var(--bd)}
.lrow-main{flex:1;min-width:0}
.lrow-name{display:flex;align-items:center;gap:5px;font-size:12px;font-weight:500;min-width:0}
.lrow-desc{margin-top:2px;font-size:10px;line-height:1.4;color:var(--fgm)}
.lsrc{flex-shrink:0;border:1px solid var(--bd);border-radius:3px;padding:0 4px;font-size:9px;font-weight:600;letter-spacing:.3px;text-transform:uppercase;color:var(--fgm);white-space:nowrap}
.lsrc.workspace{color:var(--ac);border-color:color-mix(in srgb,var(--ac) 50%,transparent)}
.lsrc.folder{color:var(--ok);border-color:color-mix(in srgb,var(--ok) 50%,transparent)}
.lsrc.user{color:var(--wn);border-color:color-mix(in srgb,var(--wn) 50%,transparent)}
.lsw{position:relative;flex-shrink:0;width:28px;height:16px;padding:0;border:1px solid var(--bd);border-radius:9px;background:var(--bgi);cursor:pointer;transition:background var(--tr),border-color var(--tr)}
.lsw::after{content:"";position:absolute;left:2px;top:1px;width:12px;height:12px;border-radius:50%;background:var(--fgm);transition:transform var(--tr),background var(--tr)}
.lsw.on{background:var(--bgb);border-color:var(--bgb)}
.lsw.on::after{transform:translateX(12px);background:var(--fgb)}
.lsw:focus-visible,.lselect:focus-visible,.lchip:focus-visible{outline:1px solid var(--ac);outline-offset:1px}
.lsw[disabled],.lselect[disabled],.lchip[disabled]{opacity:.45;cursor:default}
.lselect{max-width:118px;background:var(--bgi);border:1px solid var(--bd);border-radius:var(--r);color:var(--fgi);font-family:var(--fu);font-size:11px;padding:3px 5px;outline:none}
.lselect:focus{border-color:var(--ac)}
.lchips{display:flex;flex-wrap:wrap;gap:4px;padding:7px 8px}
.lchip{display:inline-flex;align-items:center;gap:4px;background:var(--bgi);border:1px solid var(--bd);border-radius:var(--r);color:var(--fgm);cursor:pointer;font-family:var(--fu);font-size:10px;padding:3px 7px;transition:border-color var(--tr),color var(--tr),background var(--tr)}
.lchip:hover{border-color:var(--ac);color:var(--fg)}
.lchip.on{border-color:color-mix(in srgb,var(--ok) 55%,transparent);background:color-mix(in srgb,var(--ok) 10%,transparent);color:var(--fg)}
.lcmark{font-size:9px;line-height:1;color:var(--fgm);opacity:.65}
.lchip.on .lcmark{color:var(--ok);opacity:1}
.lpill{flex-shrink:0;border-radius:3px;padding:1px 5px;font-size:9px;font-weight:700;letter-spacing:.35px;text-transform:uppercase}
.lpill.running{color:var(--ok);background:color-mix(in srgb,var(--ok) 18%,transparent)}
.lpill.starting{color:var(--ac);background:color-mix(in srgb,var(--ac) 18%,transparent)}
.lpill.stopped,.lpill.disabled{color:var(--fgm);background:var(--bgh)}
.lpill.error,.lpill.missing-extension{color:var(--dn);background:color-mix(in srgb,var(--dn) 15%,transparent)}
.dot.warn{background:var(--wn)}.dot.err{background:var(--dn)}
.ldetail{font-size:10px;line-height:1.4;color:var(--fgm);padding:6px 8px}
.ldetail.err{color:var(--dn)}
.lrow-col{flex-direction:column;align-items:stretch;gap:5px}
.ltext{width:100%;min-height:48px;resize:vertical;background:var(--bgi);border:1px solid var(--bd);border-radius:var(--r);color:var(--fgi);font-family:var(--fm);font-size:11px;line-height:1.35;padding:4px 6px;outline:none}
.ltext:focus{border-color:var(--ac)}
.lfoot{display:flex;align-items:center;gap:6px}
.lfoot .btn{font-size:10px;padding:3px 8px}
.lhint{flex:1;font-size:10px;color:var(--fgm)}
.lbtn[disabled]{opacity:.5;cursor:default}
.lsp-scroll{padding-bottom:10px}
body.in-panel .only-side{display:none}
body.in-panel #tabs{justify-content:center}body.in-panel .tab{flex:0 0 140px;font-size:12px;padding:9px 2px}
@media (min-width:760px){
  body.in-panel #panel-venvs .lw{display:grid;grid-template-columns:minmax(380px,1.3fr) minmax(280px,1fr);align-content:start}
  body.in-panel #venv-viz{grid-row:1/span 2;position:sticky;top:0;border-right:1px solid var(--bd)}
  body.in-panel #venv-viz .viz-venv{border-bottom:none}
  body.in-panel #py-viz{max-width:900px}
}
</style>
<link rel="stylesheet" href="${vizCss}">
</head>
<body class="${inPanel ? 'in-panel' : ''}">
<div id="app">
<div id="pbar" style="display:none"><label for="project-select">Project</label><select id="project-select" aria-label="Active project"></select></div>
<div id="tabs">
  <button class="tab active" id="tab-actions" data-cmd="actions">Actions</button>
  <button class="tab" id="tab-scripts" data-cmd="scripts">Scripts</button>
  <button class="tab" id="tab-packages" data-cmd="packages">Packages</button>
  <button class="tab" id="tab-python" data-cmd="python">Python</button>
  <button class="tab" id="tab-venvs" data-cmd="venvs">Venvs</button>
  <button class="tab" id="tab-lsp" data-cmd="lsp">LSP</button>
</div>

<div class="panel" id="panel-scripts">
  <div class="srch">
    <svg class="si" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="15.65" y2="15.65"/></svg>
    <input class="sinput" id="script-search" type="text" placeholder="filter scripts..." autocomplete="off" spellcheck="false" aria-label="Filter scripts">
  </div>
  <div class="tbar">
    <button class="btn" id="btn-new-inline" title="Add PEP 723 inline metadata to the current Python file"><svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg> Inline script</button>
    <span class="sp"></span><span class="cnt" id="script-count"></span>
    <button class="bi only-side" data-open="scripts" title="Open in Environment Explorer" aria-label="Open in Environment Explorer"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" y1="3" x2="14" y2="10"/><line x1="3" y1="21" x2="10" y2="14"/></svg></button>
    <button class="bi" id="btn-clear-history" title="Clear run history" aria-label="Clear run history"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/></svg></button>
  </div>
  <div class="lw">
    <div id="run-history"></div>
    <div class="empty" id="script-empty"><div class="ei">▶</div><span>No scripts yet.</span>
      <span class="emh">Add <code>[project.scripts]</code> or <code>[tool.poe.tasks]</code> to pyproject.toml, or a <code># /// script</code> block to a .py file.</span>
      <button class="btn" data-cmd="openFile" data-file="pyproject.toml">Open pyproject.toml</button></div>
    <div id="script-list"></div>
  </div>
</div>

<div class="panel" id="panel-packages">
  <div class="srch">
    <svg class="si" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="15.65" y2="15.65"/></svg>
    <input class="sinput" id="pkg-search" type="text" placeholder="filter packages..." autocomplete="off" spellcheck="false">
  </div>
  <div class="tbar">
    <button class="btn p" data-cmd="add"><svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg> Add</button>
    <button class="btn" data-cmd="sync"><svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="1 4 1 10 7 10"/><polyline points="23 20 23 14 17 14"/><path d="M20.49 9A9 9 0 0 0 5.64 5.64L1 10m22 4l-4.64 4.36A9 9 0 0 1 3.51 15"/></svg> Sync</button>
    <span class="sp"></span>
    <div style="display:flex">
      <button class="btn seg on" id="btn-view-tree" title="Tree view"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="6" height="6" rx="1"/><rect x="15" y="3" width="6" height="6" rx="1"/><rect x="15" y="15" width="6" height="6" rx="1"/><path d="M6 9v3a3 3 0 0 0 3 3h6"/><path d="M18 9v3"/></svg></button>
      <button class="btn seg" id="btn-view-flat" title="Flat list"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="3" y1="6" x2="21" y2="6"/><line x1="3" y1="12" x2="21" y2="12"/><line x1="3" y1="18" x2="21" y2="18"/></svg></button>
      <button class="btn seg" id="btn-view-graph" title="Dependency graph"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="5" cy="6" r="2.5"/><circle cx="19" cy="6" r="2.5"/><circle cx="12" cy="18" r="2.5"/><line x1="7" y1="7.5" x2="10.5" y2="16"/><line x1="17" y1="7.5" x2="13.5" y2="16"/><line x1="7.5" y1="6" x2="16.5" y2="6"/></svg></button>
    </div>
    <span class="cnt" id="pkg-count" style="margin-left:6px"></span>
    <button class="bi only-side" data-open="packages" title="Open in Environment Explorer" aria-label="Open in Environment Explorer"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" y1="3" x2="14" y2="10"/><line x1="3" y1="21" x2="10" y2="14"/></svg></button>
  </div>
  <div class="lw">
    <div class="empty show" id="pkg-empty"><div class="ei">📦</div><span id="pkg-empty-msg">Loading...</span></div>
    <div id="pkg-list"></div>
    <div id="pkg-graph"></div>
  </div>
</div>

<div class="panel" id="panel-python">
  <div class="tbar">
    <button class="btn p" data-cmd="installPython"><svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg> Install</button>
    <button class="btn" data-cmd="pinPython"><svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="17" x2="12" y2="22"/><path d="M5 17h14v-1.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V6h1a2 2 0 0 0 0-4H8a2 2 0 0 0 0 4h1v4.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V17z"/></svg> Pin</button>
    <span class="sp"></span>
<button class="bi only-side" data-open="python" title="Open in Environment Explorer" aria-label="Open in Environment Explorer"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" y1="3" x2="14" y2="10"/><line x1="3" y1="21" x2="10" y2="14"/></svg></button>
    <button class="bi" data-cmd="refreshPython" title="Refresh"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg></button>
  </div>
  <div class="lw">
    <div class="empty show" id="py-empty"><div class="ei">🐍</div><span>Click refresh to load</span></div>
    <div id="py-viz"></div>
    <div id="py-list"></div>
  </div>
</div>

<div class="panel" id="panel-venvs">
  <div class="tbar">
    <button class="btn p" data-cmd="createVenv"><svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg> Create</button>
    <span class="sp"></span>
<button class="bi only-side" data-open="venvs" title="Open in Environment Explorer" aria-label="Open in Environment Explorer"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" y1="3" x2="14" y2="10"/><line x1="3" y1="21" x2="10" y2="14"/></svg></button>
    <button class="bi" data-cmd="refreshVenvs" title="Refresh"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg></button>
  </div>
  <div class="lw">
    <div class="empty show" id="venv-empty"><div class="ei">🌐</div><span>Click refresh to load</span></div>
    <div id="venv-viz"></div>
    <div id="venv-list"></div>
  </div>
</div>

<div class="panel" id="panel-lsp">
  <div class="tbar">
    <span class="lbl">Write to</span>
    <div role="group" aria-label="Settings write scope">
      <button class="btn seg on" id="lsp-scope-workspace" data-lsp-scope="workspace" title="Write to workspace settings">Workspace</button>
      <button class="btn seg" id="lsp-scope-project" data-lsp-scope="project" title="Write to the active project's .vscode/settings.json">Project</button>
    </div>
    <span class="sp"></span>
    <button class="bi only-side" data-open="lsp" title="Open in Environment Explorer" aria-label="Open in Environment Explorer"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" y1="3" x2="14" y2="10"/><line x1="3" y1="21" x2="10" y2="14"/></svg></button>
    <button class="bi" id="btn-lsp-refresh" data-lsp-action="refresh" title="Refresh LSP status" aria-label="Refresh LSP status"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg></button>
  </div>
  <div class="lsp-target" id="lsp-target"><span>Loading...</span></div>
  <div class="lsubtabs" role="tablist" aria-label="Language tool">
    <button class="lsubtab on" id="lsp-page-pyrefly" data-lsp-page="pyrefly" role="tab" aria-selected="true">Pyrefly</button>
    <button class="lsubtab" id="lsp-page-pylint" data-lsp-page="pylint" role="tab" aria-selected="false">Pylint</button>
  </div>
  <div class="lw lsp-scroll" id="lsp-body"><div class="viz-loading"><div class="spinner"></div>Loading LSP settings...</div></div>
</div>

<div class="panel active" id="panel-actions">
  <div class="srch">
    <svg class="si" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="15.65" y2="15.65"/></svg>
    <input class="sinput" id="act-search" type="text" placeholder="search actions...  ( / )" autocomplete="off" spellcheck="false" aria-label="Search actions">
  </div>
  <div class="ascroll" id="act-scroll">
    <div class="hcard" id="all-health-card" style="display:none">
      <div class="hh"><span class="hh-t">All projects</span><span class="sp"></span><span class="cnt" id="all-health-count"></span></div>
      <div id="all-health-list"></div>
    </div>
    <div class="hcard" id="health-card">
      <div class="hh"><span class="hh-t">Project health</span><span class="sp"></span>
        <button class="bi" id="btn-health-refresh" title="Re-check" aria-label="Re-check project health"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg></button>
      </div>
      <div id="health"><div class="viz-loading" style="height:84px"><div class="spinner"></div>Checking project...</div></div>
    </div>
    <div id="act-empty" class="empty"><div class="ei">🔍</div><span>No matching actions</span></div>
    <div id="act-recent"></div>
    <div class="gt">Setup</div>
    <button class="act hl" data-cmd="installUv"><span class="i"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg></span><span class="l"><span class="t">Install UV</span><span class="d">Install uv on this machine</span></span></button>
    <button class="act" data-cmd="selfUpdate"><span class="i"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="19" x2="12" y2="5"/><polyline points="5 12 12 5 19 12"/></svg></span><span class="l"><span class="t">uv self update</span><span class="d">Update uv to the latest version</span></span></button>
    <button class="act" data-cmd="init"><span class="i"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4.5 16.5c-1.5 1.26-2 5-2 5s3.74-.5 5-2c.71-.84.7-2.13-.09-2.91a2.18 2.18 0 0 0-2.91-.09z"/><path d="m12 15-3-3a22 22 0 0 1 2-3.95A12.88 12.88 0 0 1 22 2c0 2.72-.78 7.5-6 11a22.35 22.35 0 0 1-4 2z"/><path d="M9 12H4s.55-3.03 2-4c1.62-1.08 5 0 5 0"/><path d="M12 15v5s3.03-.55 4-2c1.08-1.62 0-5 0-5"/></svg></span><span class="l"><span class="t">uv init</span><span class="d">Create a new project</span></span></button>
    <div class="gt">Dependencies</div>
    <button class="act" data-cmd="add"><span class="i"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg></span><span class="l"><span class="t">uv add</span><span class="d">Add a package dependency</span></span></button>
    <button class="act" data-cmd="remove"><span class="i"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="5" y1="12" x2="19" y2="12"/></svg></span><span class="l"><span class="t">uv remove</span><span class="d">Remove package + exclusive deps</span></span></button>
    <button class="act" data-cmd="sync"><span class="i"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="1 4 1 10 7 10"/><polyline points="23 20 23 14 17 14"/><path d="M20.49 9A9 9 0 0 0 5.64 5.64L1 10m22 4l-4.64 4.36A9 9 0 0 1 3.51 15"/></svg></span><span class="l"><span class="t">uv sync</span><span class="d">Sync environment with lockfile</span></span></button>
    <button class="act" data-cmd="lock"><span class="i"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg></span><span class="l"><span class="t">uv lock</span><span class="d">Update uv.lock</span></span></button>
    <button class="act" data-cmd="tree"><span class="i"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg></span><span class="l"><span class="t">uv tree</span><span class="d">Show dependency tree in terminal</span></span></button>
    <button class="act" data-cmd="export"><span class="i"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg></span><span class="l"><span class="t">uv export</span><span class="d">Export as requirements.txt</span></span></button>
    <div class="gt">Run</div>
    <button class="act" data-cmd="run"><span class="i"><svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" stroke="none"><polygon points="5 3 19 12 5 21 5 3"/></svg></span><span class="l"><span class="t">uv run</span><span class="d">Run a script in the project env</span></span></button>
    <button class="act" data-cmd="format"><span class="i"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/></svg></span><span class="l"><span class="t">uv format</span><span class="d">Format Python code</span></span></button>
    <button class="act" data-cmd="version"><span class="i"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="4" y1="9" x2="20" y2="9"/><line x1="4" y1="15" x2="20" y2="15"/><line x1="10" y1="3" x2="8" y2="21"/><line x1="16" y1="3" x2="14" y2="21"/></svg></span><span class="l"><span class="t">uv version</span><span class="d">Read or update project version</span></span></button>
    <div class="gt">Build &amp; Publish</div>
    <button class="act" data-cmd="build"><span class="i"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="16.5" y1="9.4" x2="7.5" y2="4.21"/><path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/><polyline points="3.27 6.96 12 12.01 20.73 6.96"/><line x1="12" y1="22.08" x2="12" y2="12"/></svg></span><span class="l"><span class="t">uv build</span><span class="d">Build wheel + sdist</span></span></button>
    <button class="act" data-cmd="publish"><span class="i"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="16 16 12 12 8 16"/><line x1="12" y1="12" x2="12" y2="21"/><path d="M20.39 18.39A5 5 0 0 0 18 9h-1.26A8 8 0 1 0 3 16.3"/></svg></span><span class="l"><span class="t">uv publish</span><span class="d">Upload to PyPI</span></span></button>
    <div class="gt">Tools</div>
    <button class="act" data-cmd="toolInstall"><span class="i"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/></svg></span><span class="l"><span class="t">uv tool install</span><span class="d">Install a CLI tool (e.g. ruff)</span></span></button>
    <button class="act" data-cmd="toolRun"><span class="i"><svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" stroke="none"><polygon points="5 3 19 12 5 21 5 3"/></svg></span><span class="l"><span class="t">uv tool run</span><span class="d">Run a tool without installing</span></span></button>
    <button class="act" data-cmd="toolList"><span class="i"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="8" y1="6" x2="21" y2="6"/><line x1="8" y1="12" x2="21" y2="12"/><line x1="8" y1="18" x2="21" y2="18"/><line x1="3" y1="6" x2="3.01" y2="6"/><line x1="3" y1="12" x2="3.01" y2="12"/><line x1="3" y1="18" x2="3.01" y2="18"/></svg></span><span class="l"><span class="t">uv tool list</span><span class="d">List installed tools</span></span></button>
    <button class="act" data-cmd="toolUpgrade"><span class="i"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="19" x2="12" y2="5"/><polyline points="5 12 12 5 19 12"/></svg></span><span class="l"><span class="t">uv tool upgrade --all</span><span class="d">Upgrade all tools</span></span></button>
    <div class="gt">Python</div>
    <button class="act" data-cmd="installPython"><span class="i"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2C8.5 2 6 4 6 7v2h6v1H4.5C3 10 2 11 2 12.5v3C2 17.5 3 19 4.5 19H6v-2.5c0-1.5 1-2.5 2.5-2.5h7c1.5 0 2.5-1 2.5-2.5V7c0-3-2.5-5-6-5z"/><path d="M12 22c3.5 0 6-2 6-5v-2h-6v-1h7.5C21 14 22 13 22 11.5v-3C22 6.5 21 5 19.5 5H18v2.5C18 9 17 10 15.5 10h-7C7 10 6 11 6 12.5V17c0 3 2.5 5 6 5z"/></svg></span><span class="l"><span class="t">uv python install</span><span class="d">Download a Python version</span></span></button>
    <button class="act" data-cmd="pinPython"><span class="i"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="17" x2="12" y2="22"/><path d="M5 17h14v-1.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V6h1a2 2 0 0 0 0-4H8a2 2 0 0 0 0 4h1v4.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V17z"/></svg></span><span class="l"><span class="t">uv python pin</span><span class="d">Pin Python version for project</span></span></button>
    <div class="gt">Virtual Environments</div>
    <button class="act" data-cmd="createVenv"><span class="i"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="2" y1="12" x2="22" y2="12"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/></svg></span><span class="l"><span class="t">uv venv</span><span class="d">Create a virtual environment</span></span></button>
    <div class="gt">Cache</div>
    <button class="act" data-cmd="cacheSize"><span class="i"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="20" x2="18" y2="10"/><line x1="12" y1="20" x2="12" y2="4"/><line x1="6" y1="20" x2="6" y2="14"/></svg></span><span class="l"><span class="t">uv cache size</span><span class="d">Show cache size</span></span></button>
    <button class="act" data-cmd="cacheDir"><span class="i"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg></span><span class="l"><span class="t">uv cache dir</span><span class="d">Show cache directory</span></span></button>
    <button class="act" data-cmd="cachePrune"><span class="i"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/></svg></span><span class="l"><span class="t">uv cache prune</span><span class="d">Remove unreachable objects</span></span></button>
    <button class="act" data-cmd="cacheClean"><span class="i"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M9 6V4h6v2"/></svg></span><span class="l"><span class="t">uv cache clean</span><span class="d">Clear entire cache</span></span></button>
  </div>
</div>

<div id="detail">
  <div id="dhdr">
    <span id="dname"></span><span id="dver"></span><span class="sp"></span>
    <button class="bi" id="btn-close-detail"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg></button>
  </div>
  <div id="dbody"></div>
  <div id="dftr">
    <button class="btn" id="btn-det-copy"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg> Copy</button>
    <button class="btn" id="btn-det-pypi"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg> PyPI</button>
    <button class="btn d" id="btn-det-remove"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg> Remove</button>
  </div>
</div>
</div>
<div id="toast"></div>

<script nonce="${nonce}" src="${vizJs}"></script>
<script nonce="${nonce}">
(function() {
var api = acquireVsCodeApi();
var flatPkgs = [], treePkgs = [], activeDetail = null, viewMode = 'tree';
var Viz = window.UvViz || null;
var INITIAL_TAB = '${initialTab}';
var graph = null, graphData = null, pyViz = null, venvViz = null;
var venvList = [], selectedVenv = null, loaded = { python: false, venvs: false, scripts: false, lsp: false };
var currentRoot = null;
var projectList = [], allHealthData = [], allHealthSeq = 0;
var lspState = null;

function isCurrentRoot(root) { return !root || !currentRoot || root === currentRoot; }

function renderAllHealth() {
  var card = document.getElementById('all-health-card');
  var list = document.getElementById('all-health-list');
  if (!projectList || projectList.length <= 1) { card.style.display = 'none'; return; }
  card.style.display = '';
  list.innerHTML = '';
  projectList.forEach(function(p) {
    var h = allHealthData.filter(function(x) { return x.root === p.root; })[0];
    var row = document.createElement('div');
    row.className = 'phrow' + (p.root === currentRoot ? ' active' : '');
    row.setAttribute('data-root', p.root);
    row.setAttribute('role', 'button');
    row.tabIndex = 0;
    row.title = (h ? h.reason + ' \u2014 ' : '') + p.root;
    var st = h ? h.status : 'warn';
    var meta = h ? ('py ' + (h.python || '?') + ' \u00b7 ' + h.inSync + '/' + h.total) : 'checking...';
    row.innerHTML = '<span class="phdot ' + esc(st) + '"></span><span class="phname">' + esc(p.name) + '</span><span class="phmeta">' + esc(meta) + '</span>';
    row.addEventListener('click', function() { send('selectProject', { root: p.root }); });
    row.addEventListener('keydown', function(e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); send('selectProject', { root: p.root }); } });
    list.appendChild(row);
  });
  var healthy = allHealthData.filter(function(h) { return h.status === 'ok'; }).length;
  document.getElementById('all-health-count').textContent =
    allHealthData.length === projectList.length ? (healthy + '/' + projectList.length + ' healthy') : '';
}

function renderProjects(msg) {
  var prevRoot = currentRoot;
  currentRoot = msg.activeRoot || null;
  var bar = document.getElementById('pbar');
  var sel = document.getElementById('project-select');
  var projects = msg.projects || [];
  projectList = projects;
  if (projects.length <= 1) { bar.style.display = 'none'; renderAllHealth(); return; }
  bar.style.display = 'flex';
  sel.innerHTML = '';
  var auto = document.createElement('option');
  auto.value = '__auto__';
  auto.textContent = 'Auto (follow active editor)';
  sel.appendChild(auto);
  projects.forEach(function(p) {
    var o = document.createElement('option');
    o.value = p.root;
    o.textContent = p.name;
    o.title = p.root;
    sel.appendChild(o);
  });
  sel.value = msg.followActiveEditor ? '__auto__' : (msg.activeRoot || '__auto__');
  if (prevRoot !== null && prevRoot !== currentRoot) {
    if (activeDetail) { activeDetail = null; }
    document.getElementById('detail').classList.remove('open');
    if (graph) { graph.destroy(); graph = null; }
    flatPkgs = []; treePkgs = []; graphData = null;
    venvList = []; selectedVenv = null;
    scriptState = { entries: [], history: [], running: [] };
  }
  renderAllHealth();
}
document.getElementById('project-select').addEventListener('change', function() {
  var v = this.value;
  if (v === '__auto__') { send('selectProject', { root: null }); }
  else { send('selectProject', { root: v }); }
});

function send(cmd, extra) { api.postMessage(Object.assign({ command: cmd }, extra || {})); }
function esc(s) { return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;'); }
function toast(msg) { var t=document.getElementById('toast'); t.textContent=msg; t.classList.add('show'); setTimeout(function(){t.classList.remove('show');},2000); }

// ── Tabs ──────────────────────────────────────────────────────────────
document.getElementById('tabs').addEventListener('click', function(e) {
  var btn = e.target.closest('[data-cmd]');
  if (btn) { switchTab(btn.getAttribute('data-cmd')); }
});

// ── All other clicks ──────────────────────────────────────────────────
document.getElementById('app').addEventListener('click', function(e) {
  var cpy = e.target.closest('[data-copy]');
  if (cpy) { e.stopPropagation(); send('copyName', { name: cpy.getAttribute('data-copy') }); toast('Copied: ' + cpy.getAttribute('data-copy')); return; }
  var op = e.target.closest('[data-open]');
  if (op) { send('openPanel', { tab: op.getAttribute('data-open') }); return; }
  var btn = e.target.closest('[data-cmd]');
  if (!btn || btn.closest('#tabs')) { return; }
  var cmd = btn.getAttribute('data-cmd');
  var extra = {};
  if (btn.dataset.name)    { extra.name    = btn.dataset.name; }
  if (btn.dataset.version) { extra.version = btn.dataset.version; }
  if (btn.dataset.path)    { extra.path    = btn.dataset.path; }
  if (btn.dataset.python)  { extra.python  = btn.dataset.python; }
  if (btn.dataset.file)    { extra.file    = btn.dataset.file; }
  if (btn.classList.contains('act')) { recordRecent(cmd); }
  send(cmd, extra);
});

document.getElementById('btn-close-detail').addEventListener('click', closeDetail);
document.getElementById('btn-det-copy').addEventListener('click', function() { if(activeDetail){send('copyName',{name:activeDetail});toast('Copied!');} });
document.getElementById('btn-det-pypi').addEventListener('click', function() { if(activeDetail){send('openPypi',{name:activeDetail});} });
document.getElementById('btn-det-remove').addEventListener('click', function() { if(activeDetail){send('remove',{name:activeDetail});} });
document.getElementById('btn-view-tree').addEventListener('click', function() { setViewMode('tree'); });
document.getElementById('btn-view-flat').addEventListener('click', function() { setViewMode('flat'); });
document.getElementById('btn-view-graph').addEventListener('click', function() { setViewMode('graph'); });
document.getElementById('pkg-search').addEventListener('input', function() {
  var q = this.value.trim().toLowerCase();
  if (viewMode === 'graph') { if (graph) { graph.setQuery(q); } return; }
  if (viewMode === 'tree') { renderTree(q ? filterTree(treePkgs, q) : treePkgs); }
  else { renderFlat(q ? flatPkgs.filter(function(p){return p.name.toLowerCase().indexOf(q)>=0;}) : flatPkgs); }
});

function switchTab(name) {
  document.querySelectorAll('.panel').forEach(function(p){p.classList.remove('active');});
  document.querySelectorAll('.tab').forEach(function(t){t.classList.remove('active');});
  document.getElementById('panel-'+name).classList.add('active');
  document.getElementById('tab-'+name).classList.add('active');
  if (name === 'scripts') { loaded.scripts = true; send('scripts'); }
  if (name === 'python') { loaded.python = true; send('refreshPython'); }
  if (name === 'venvs')  { loaded.venvs = true; send('refreshVenvs'); }
  if (name === 'lsp')    { loaded.lsp = true; send('refreshLsp'); }
  if (name === 'packages' && viewMode === 'graph') { renderGraph(); }
}

function setViewMode(mode) {
  viewMode = mode;
  document.getElementById('btn-view-tree').classList.toggle('on', mode==='tree');
  document.getElementById('btn-view-flat').classList.toggle('on', mode==='flat');
  document.getElementById('btn-view-graph').classList.toggle('on', mode==='graph');
  document.getElementById('panel-packages').classList.toggle('graph', mode==='graph');
  var q = document.getElementById('pkg-search').value.trim().toLowerCase();
  if (mode==='graph') { renderGraph(); return; }
  if (mode==='tree') { renderTree(q ? filterTree(treePkgs,q) : treePkgs); }
  else { renderFlat(q ? flatPkgs.filter(function(p){return p.name.toLowerCase().indexOf(q)>=0;}) : flatPkgs); }
}

function filterTree(nodes, q) {
  return nodes.filter(function(n) {
    return n.name.toLowerCase().indexOf(q)>=0 || (n.children&&n.children.some(function(c){return c.name.toLowerCase().indexOf(q)>=0;}));
  });
}

// ── Packages ─────────────────────────────────────────────────────────
function setEmpty(id, msg) {
  var el = document.getElementById(id);
  el.classList.add('show');
  var span = el.querySelector('span');
  if (span && msg) { span.textContent = msg; }
}
function clearEmpty(id) { document.getElementById(id).classList.remove('show'); }

// ── Dependency graph (D3) ───────────────────────────────────────────
function renderGraph() {
  var el = document.getElementById('pkg-graph');
  if (!Viz) { el.innerHTML = '<div class="viz-empty">Visualisations failed to load</div>'; return; }
  if (!document.getElementById('panel-packages').classList.contains('active')) { return; }
  if (graph && graphData === flatPkgs) { return; }
  if (graph) { graph.destroy(); }
  graphData = flatPkgs;
  var tops = flatPkgs.filter(function(p){return p.isTopLevel;}).length;
  document.getElementById('pkg-count').textContent = flatPkgs.length ? (tops + ' top / ' + flatPkgs.length + ' total') : '';
  graph = Viz.packageGraph(el, flatPkgs, { onSelect: function(name) { showDetail(name); } });
  var q = document.getElementById('pkg-search').value.trim().toLowerCase();
  if (q) { graph.setQuery(q); }
  if (activeDetail) { graph.select(activeDetail, false); }
}

function renderPkgs(flat, tree, isLoading) {
  flatPkgs = flat; treePkgs = tree;
  if (isLoading) { setEmpty('pkg-empty', 'Loading...'); document.getElementById('pkg-list').innerHTML=''; return; }
  if (viewMode === 'graph') { renderGraph(); return; }
  var q = document.getElementById('pkg-search').value.trim().toLowerCase();
  if (viewMode === 'tree') { renderTree(q ? filterTree(treePkgs,q) : treePkgs); }
  else { renderFlat(q ? flatPkgs.filter(function(p){return p.name.toLowerCase().indexOf(q)>=0;}) : flatPkgs); }
}

function renderTree(nodes) {
  var list = document.getElementById('pkg-list');
  list.innerHTML = '';
  if (!nodes.length) {
    setEmpty('pkg-empty', flatPkgs.length === 0 ? 'No .venv found in workspace' : 'No packages found');
    document.getElementById('pkg-count').textContent = '';
    return;
  }
  clearEmpty('pkg-empty');
  document.getElementById('pkg-count').textContent = nodes.length + ' top / ' + flatPkgs.length + ' total';
  nodes.forEach(function(pkg) { list.appendChild(buildNode(pkg, 0)); });
}

function renderFlat(pkgs) {
  var list = document.getElementById('pkg-list');
  list.innerHTML = '';
  if (!pkgs.length) {
    setEmpty('pkg-empty', flatPkgs.length === 0 ? 'No .venv found in workspace' : 'No packages found');
    document.getElementById('pkg-count').textContent = '';
    return;
  }
  clearEmpty('pkg-empty');
  document.getElementById('pkg-count').textContent = pkgs.length + ' pkg' + (pkgs.length===1?'':'s');
  pkgs.forEach(function(pkg) {
    var r = document.createElement('div');
    r.className = 'pr' + (activeDetail===pkg.name?' active':'');
    r.setAttribute('data-name', pkg.name);
    r.innerHTML = '<span class="pn">'+esc(pkg.name)+'</span><span class="pv">'+esc(pkg.version)+'</span>'
      +'<div class="ra">'
      +'<button class="bi" data-cmd="copyName" data-name="'+esc(pkg.name)+'" title="Copy"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg></button>'
      +'<button class="bi" data-cmd="openPypi" data-name="'+esc(pkg.name)+'" title="PyPI"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg></button>'
      +'<button class="bi d" data-cmd="remove" data-name="'+esc(pkg.name)+'" title="Remove"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg></button>'
      +'</div>';
    r.addEventListener('click', function(e) { if(!e.target.closest('[data-cmd]')){showDetail(pkg.name);} });
    list.appendChild(r);
  });
}

function buildNode(pkg, depth) {
  var hasKids = pkg.children && pkg.children.length > 0;
  var node = document.createElement('div');
  node.className = 'tr-node' + (depth > 0 ? ' dep-row' : '');
  var row = document.createElement('div');
  row.className = 'tr-row' + (activeDetail===pkg.name?' active':'');
  row.setAttribute('data-name', pkg.name);
  row.style.paddingLeft = (8 + depth * 16) + 'px';
  var tog = document.createElement('span');
  tog.className = 'tr-toggle' + (hasKids ? '' : ' leaf');
  tog.innerHTML = hasKids ? '<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"/></svg>' : '';
  var nm = document.createElement('span'); nm.className='tr-name'; nm.textContent=pkg.name;
  var vr = document.createElement('span'); vr.className='tr-ver'; vr.textContent=pkg.version;
  var acts = document.createElement('div'); acts.className='ra';
  acts.innerHTML = '<button class="bi" data-cmd="copyName" data-name="'+esc(pkg.name)+'" title="Copy"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg></button>'
    +'<button class="bi" data-cmd="openPypi" data-name="'+esc(pkg.name)+'" title="PyPI"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg></button>'
    +(depth===0?'<button class="bi d" data-cmd="remove" data-name="'+esc(pkg.name)+'" title="Remove"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg></button>':'');
  row.appendChild(tog); row.appendChild(nm);
  if (hasKids) { var bd=document.createElement('span'); bd.className='tr-dep-badge'; bd.textContent=pkg.children.length+' dep'+(pkg.children.length===1?'':'s'); row.appendChild(bd); }
  row.appendChild(vr); row.appendChild(acts); node.appendChild(row);
  if (hasKids) {
    var kids = document.createElement('div'); kids.className='tr-children';
    pkg.children.forEach(function(c){kids.appendChild(buildNode(c,depth+1));});
    node.appendChild(kids);
    row.addEventListener('click', function(e) { if(e.target.closest('[data-cmd]')){return;} kids.classList.toggle('open'); tog.classList.toggle('open', kids.classList.contains('open')); showDetail(pkg.name); });
  } else {
    row.addEventListener('click', function(e) { if(!e.target.closest('[data-cmd]')){showDetail(pkg.name);} });
  }
  return node;
}

// ── Detail ────────────────────────────────────────────────────────────
function showDetail(name) {
  activeDetail = name;
  document.querySelectorAll('[data-name]').forEach(function(r){r.classList.toggle('active',r.getAttribute('data-name')===name);});
  document.getElementById('dname').textContent = name;
  document.getElementById('dver').textContent = '...';
  document.getElementById('dbody').innerHTML = '<div style="padding:10px;color:var(--fgm);font-size:11px;">loading...</div>';
  document.getElementById('detail').classList.add('open');
  if (graph && viewMode === 'graph') { graph.select(name, false); }
  send('showDetail', { name: name });
}
function closeDetail() {
  activeDetail = null;
  if (graph) { graph.select(null); }
  document.getElementById('detail').classList.remove('open');
  document.querySelectorAll('[data-name]').forEach(function(r){r.classList.remove('active');});
}
function renderDetail(name, info) {
  document.getElementById('dname').textContent = name;
  document.getElementById('dver').textContent = info['Version'] || '';
  var skip={Name:1,Version:1};
  var rows=Object.keys(info).filter(function(k){return !skip[k]&&info[k];}).map(function(k){
    return '<div class="dr"><span class="dk">'+esc(k)+'</span><span class="dv">'+esc(info[k])+'</span></div>';
  }).join('');
  document.getElementById('dbody').innerHTML = rows || '<div style="padding:10px;color:var(--fgm);font-size:11px;">No extra info</div>';
}

// ── Python ────────────────────────────────────────────────────────────
function renderPython(versions) {
  var list = document.getElementById('py-list');
  list.innerHTML = '';
  if (pyViz) { pyViz.destroy(); pyViz = null; }
  document.getElementById('py-viz').innerHTML = '';
  if (!versions.length) { setEmpty('py-empty', 'No Python versions found'); return; }
  clearEmpty('py-empty');
  if (Viz) {
    pyViz = Viz.pythonMatrix(document.getElementById('py-viz'), versions, {
      onInstall: function(v) { send('installPython', { version: v }); toast('Installing Python ' + v + '...'); },
      onPin: function(v) { send('pinPython', { version: v }); toast('Pinning Python ' + v); }
    });
  }
  var inst = versions.filter(function(v){return v.installed;});
  var avail = versions.filter(function(v){return !v.installed;});
  if (inst.length) {
    var h=document.createElement('div'); h.className='sec'; h.textContent='Installed ('+inst.length+')'; list.appendChild(h);
    inst.forEach(function(v){
      var row=document.createElement('div'); row.className='pyrow';
      var badge=v.kind!=='cpython'?'<span class="bdg '+esc(v.kind)+'">'+esc(v.kind)+'</span>':'';
      row.innerHTML='<div class="dot'+(v.active?' on':'')+'"></div><div class="pyi"><div class="pyv">Python '+esc(v.short)+badge+'</div><div class="pyp">'+esc(v.fullPath)+'</div></div>'
        +'<div class="ra" style="opacity:0;transition:opacity 120ms"><button class="bi" data-cmd="pinPython" data-version="'+esc(v.short)+'" title="Pin"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="17" x2="12" y2="22"/><path d="M5 17h14v-1.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V6h1a2 2 0 0 0 0-4H8a2 2 0 0 0 0 4h1v4.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V17z"/></svg></button></div>';
      row.addEventListener('mouseenter',function(){row.querySelector('.ra').style.opacity='1';});
      row.addEventListener('mouseleave',function(){row.querySelector('.ra').style.opacity='0';});
      list.appendChild(row);
    });
  }
  if (avail.length) {
    var h2=document.createElement('div'); h2.className='sec'; h2.textContent='Available ('+avail.length+')'; list.appendChild(h2);
    var fd=document.createElement('div'); fd.className='pyfilt'; fd.innerHTML='<input class="sinput" id="py-filter" placeholder="filter e.g. 3.12 or pypy..." autocomplete="off">'; list.appendChild(fd);
    var grid=document.createElement('div'); grid.className='chips'; grid.id='py-chips'; list.appendChild(grid);
    document.getElementById('py-filter').addEventListener('input',function(){renderChips(avail,this.value.trim().toLowerCase());});
    renderChips(avail,'');
  }
}
function renderChips(av,q){
  var grid=document.getElementById('py-chips'); if(!grid){return;}
  var f=q?av.filter(function(v){return v.short.indexOf(q)>=0||v.kind.indexOf(q)>=0;}):av;
  grid.innerHTML='';
  f.slice(0,60).forEach(function(v){
    var c=document.createElement('button'); c.className='chip '+v.kind; c.setAttribute('data-cmd','installPython'); c.setAttribute('data-version',v.short); c.title='Install Python '+v.version;
    c.innerHTML='<span class="ck">'+(v.kind==='cpython'?'py':esc(v.kind))+'</span>'+esc(v.short); grid.appendChild(c);
  });
  if(f.length>60){var m=document.createElement('div');m.style.cssText='width:100%;font-size:10px;color:var(--fgm);padding:2px 0';m.textContent='+'+(f.length-60)+' more';grid.appendChild(m);}
}

// ── Venvs ─────────────────────────────────────────────────────────────
function selectVenv(path) {
  selectedVenv = path;
  document.querySelectorAll('.vcard').forEach(function(c){ c.classList.toggle('sel', c.getAttribute('data-venv') === path); });
  var el = document.getElementById('venv-viz');
  if (!Viz) { return; }
  if (!el.firstChild || !el.querySelector('.viz-venv')) {
    el.innerHTML = '<div class="viz-loading"><div class="spinner"></div>Reading environment...</div>';
  }
  send('venvAnatomy', { path: path });
}
function workspaceVenv() {
  var a = venvList.filter(function(v){return v.active;})[0];
  return a ? a.fullPath : (venvList[0] && venvList[0].fullPath);
}
function renderAnatomy(path, data) {
  if (path !== selectedVenv) { return; }
  if (venvViz) { venvViz.destroy(); }
  venvViz = Viz.venvSunburst(document.getElementById('venv-viz'), data, {
    onSelect: function(name) { if (path === workspaceVenv()) { showDetail(name); } }
  });
}

function renderVenvs(venvs) {
  var list=document.getElementById('venv-list'); list.innerHTML='';
  venvList = venvs;
  if(!venvs.length){
    setEmpty('venv-empty','No virtual environments found');
    if (venvViz) { venvViz.destroy(); venvViz = null; }
    document.getElementById('venv-viz').innerHTML=''; selectedVenv=null; return;
  }
  clearEmpty('venv-empty');
  venvs.forEach(function(v){
    var card=document.createElement('div'); card.className='vcard'+(v.active?' on':'');
    card.setAttribute('data-venv', v.fullPath);
    card.title = 'Click to visualise this environment';
    card.addEventListener('click', function(e){ if(!e.target.closest('[data-cmd]')){ selectVenv(v.fullPath); } });
    var pill=v.active?'<span class="apill">active</span>':'';
    card.innerHTML='<div class="vhead"><div class="dot'+(v.active?' on':'')+'"></div><div class="vtitle"><div class="vname">'+esc(v.name)+' '+pill+'</div><div class="vmeta">Python '+esc(v.python||'?')+' &nbsp;&#183;&nbsp; '+esc(v.fullPath)+'</div></div></div>'
      +'<div class="vacts"><button class="btn p" data-cmd="activateVenv" data-path="'+esc(v.fullPath)+'"><svg width="10" height="10" viewBox="0 0 24 24" fill="currentColor" stroke="none"><polygon points="5 3 19 12 5 21 5 3"/></svg> Activate</button>'
      +'<button class="btn" data-cmd="createVenv" data-python="'+esc(v.python||'')+'"><svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg> Recreate</button>'
      +'<span class="sp"></span><button class="btn d" data-cmd="deleteVenv" data-path="'+esc(v.fullPath)+'"><svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M9 6V4h6v2"/></svg> Delete</button></div>';
    list.appendChild(card);
  });
  var keep = venvs.some(function(v){return v.fullPath===selectedVenv;}) ? selectedVenv : workspaceVenv();
  selectVenv(keep);
}

// ── Scripts tab ───────────────────────────────────────────────────────
var scriptState = { entries: [], history: [], running: [] }, runViz = null, runTicker = null;
var KIND_LABEL = { project: 'Project scripts', poe: 'poe tasks', taskipy: 'taskipy tasks', inline: 'Inline scripts (PEP 723)' };
var KIND_HINT = { project: 'uv run ', poe: 'uv run poe ', taskipy: 'uv run task ', inline: 'uv run ' };
var IC = {
  play: '<svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor" stroke="none"><polygon points="6 3 20 12 6 21 6 3"/></svg>',
  stop: '<svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor" stroke="none"><rect x="5" y="5" width="14" height="14" rx="2"/></svg>',
  args: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/></svg>',
  open: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>',
  lock: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>'
};

function renderScripts() {
  var list = document.getElementById('script-list');
  var q = document.getElementById('script-search').value.trim().toLowerCase();
  var entries = scriptState.entries.filter(function(e){ return !q || (e.name + ' ' + e.detail + ' ' + e.help).toLowerCase().indexOf(q) >= 0; });
  var runningIds = {}; scriptState.running.forEach(function(r){ runningIds[r.scriptId] = r; });
  document.getElementById('script-count').textContent = scriptState.entries.length ? (scriptState.entries.length + ' script' + (scriptState.entries.length === 1 ? '' : 's')) : '';
  document.getElementById('script-empty').classList.toggle('show', !scriptState.entries.length);
  if (Viz) {
    if (runViz) { runViz.destroy(); }
    runViz = Viz.runTimeline(document.getElementById('run-history'), scriptState.history, {
      onRun: function(id) { send('runScript', { id: id }); },
      onSelect: function(id) { var r = document.querySelector('.srow[data-id="' + cssEsc(id) + '"]'); if (r) { r.scrollIntoView({ block: 'nearest' }); r.classList.remove('flash'); void r.offsetWidth; r.classList.add('flash'); r.focus(); } }
    });
  }
  list.innerHTML = '';
  ['project', 'poe', 'taskipy', 'inline'].forEach(function(kind) {
    var items = entries.filter(function(e){ return e.kind === kind; });
    if (!items.length) { return; }
    var h = document.createElement('div'); h.className = 'sgrp';
    h.innerHTML = '<span>' + KIND_LABEL[kind] + '</span><span class="gcount">' + items.length + '</span>';
    list.appendChild(h);
    items.forEach(function(e) {
      var runs = scriptState.history.filter(function(r){ return r.scriptId === e.id; });
      var last = runs[0], live = runningIds[e.id];
      var st = live ? 's-run' : !last ? '' : last.exitCode === 0 ? 's-ok' : last.exitCode == null ? 's-stopped' : 's-fail';
      var row = document.createElement('div'); row.className = 'srow'; row.tabIndex = 0;
      row.setAttribute('data-id', e.id); row.setAttribute('role', 'button');
      row.setAttribute('aria-label', 'Run ' + e.name);
      var badges = '';
      if (kind === 'inline') {
        badges += '<span class="sbadge">' + e.deps + ' dep' + (e.deps === 1 ? '' : 's') + '</span>';
        if (e.locked) { badges += '<span class="sbadge lock">locked</span>'; }
      }
      var det = KIND_HINT[kind] + (kind === 'inline' ? (e.name.split('/').pop()) : e.name) + (e.help ? '  \u00b7  ' + e.help : (e.detail && kind !== 'inline' ? '  \u2192  ' + e.detail : ''));
      var meta = live ? '<span class="live" data-start="' + live.start + '">' + Viz.fmtDuration(Date.now() - live.start) + '</span><span>running</span>'
        : last ? '<span class="' + (st === 's-fail' ? 'fail' : '') + '">' + (st === 's-fail' ? 'exit ' + last.exitCode : Viz.fmtDuration(last.end - last.start)) + '</span><span>' + Viz.fmtAgo(last.end) + '</span>' : '';
      row.innerHTML = '<span class="sdot ' + st + '"></span>'
        + '<div class="smain"><div class="sname"><span class="n">' + esc(e.name) + '</span>' + badges + '</div><div class="sdet" title="' + esc(e.detail) + '">' + esc(det) + '</div></div>'
        + '<span class="spk"></span>'
        + '<div class="smeta">' + meta + '</div>'
        + '<div class="sacts">'
        + (live ? '<button class="bi stop" data-act="stop" title="Stop" aria-label="Stop">' + IC.stop + '</button>'
                : '<button class="bi run" data-act="run" title="Run" aria-label="Run">' + IC.play + '</button>')
        + '<button class="bi" data-act="args" title="Run with arguments\u2026" aria-label="Run with arguments">' + IC.args + '</button>'
        + (kind === 'inline' ? '<button class="bi" data-act="lock" title="' + (e.locked ? 'Re-lock' : 'Lock') + ' (uv lock --script)" aria-label="Lock">' + IC.lock + '</button>' : '')
        + '<button class="bi" data-act="open" title="Go to definition" aria-label="Open">' + IC.open + '</button>'
        + '</div>';
      if (Viz && runs.length) { Viz.runSparkline(row.querySelector('.spk'), runs); }
      list.appendChild(row);
    });
  });
  clearInterval(runTicker);
  if (scriptState.running.length) {
    runTicker = setInterval(function() {
      document.querySelectorAll('.smeta .live').forEach(function(el){ el.textContent = Viz.fmtDuration(Date.now() - Number(el.getAttribute('data-start'))); });
    }, 1000);
  }
}
function cssEsc(s) { return (window.CSS && CSS.escape) ? CSS.escape(String(s)) : String(s); }
document.getElementById('script-list').addEventListener('click', function(e) {
  var row = e.target.closest('.srow'); if (!row) { return; }
  var id = row.getAttribute('data-id');
  var b = e.target.closest('[data-act]');
  var act = b ? b.getAttribute('data-act') : 'run';
  if (act === 'run') { send('runScript', { id: id }); }
  if (act === 'stop') { send('stopScript', { id: id }); }
  if (act === 'args') { send('runScriptArgs', { id: id }); }
  if (act === 'open') { send('openScript', { id: id }); }
  if (act === 'lock') { send('lockScript', { id: id }); }
});
document.getElementById('script-list').addEventListener('keydown', function(e) {
  var row = e.target.closest('.srow'); if (!row || e.target !== row) { return; }
  if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); send('runScript', { id: row.getAttribute('data-id') }); }
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    var rows = Array.prototype.slice.call(document.querySelectorAll('.srow'));
    var n = rows[rows.indexOf(row) + (e.key === 'ArrowDown' ? 1 : -1)]; if (n) { n.focus(); }
  }
});
document.getElementById('script-search').addEventListener('input', renderScripts);
document.getElementById('btn-clear-history').addEventListener('click', function(){ send('clearHistory'); });
document.getElementById('btn-new-inline').addEventListener('click', function(){ send('newInlineScript'); });

// ── Actions tab: groups, command previews, recents, search, health ─────
var UVCMD = {
  installUv:'official astral.sh installer', selfUpdate:'uv self update', init:'uv init [name]',
  add:'uv add <package>', remove:'uv remove <package>', sync:'uv sync', lock:'uv lock', tree:'uv tree',
  export:'uv export --format requirements.txt', run:'uv run <script>', format:'uv format', version:'uv version',
  build:'uv build', publish:'uv publish', toolInstall:'uv tool install <tool>', toolRun:'uv tool run <tool>',
  toolList:'uv tool list', toolUpgrade:'uv tool upgrade --all', installPython:'uv python install <version>',
  pinPython:'uv python pin <version>', createVenv:'uv venv <name> --python <version>', cacheSize:'uv cache size',
  cacheDir:'uv cache dir', cachePrune:'uv cache prune', cacheClean:'uv cache clean'
};
var COPYABLE = { installUv: false };
var uiState = api.getState() || {};
uiState.recent = uiState.recent || []; uiState.collapsed = uiState.collapsed || {};
function saveState() { api.setState(uiState); }
var CHEV = '<svg class="chev" width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>';
var COPY_ICON = '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';

function decorateAct(btn) {
  var cmd = btn.getAttribute('data-cmd');
  var line = UVCMD[cmd]; if (!line) { return; }
  btn.setAttribute('data-uv', line);
  var l = btn.querySelector('.l'); if (!l || l.querySelector('.cl')) { return; }
  var tt = l.querySelector('.t'); if (tt && !tt.querySelector('.tx')) { tt.innerHTML = '<span class="tx">' + esc(tt.textContent) + '</span>'; }
  var cl = document.createElement('span'); cl.className = 'cl';
  var code = document.createElement('code'); code.textContent = line; cl.appendChild(code);
  if (COPYABLE[cmd] !== false) {
    var cp = document.createElement('span'); cp.className = 'cp'; cp.setAttribute('data-copy', line.replace(' [name]', ''));
    cp.title = 'Copy command'; cp.innerHTML = COPY_ICON; cl.appendChild(cp);
  }
  var k = document.createElement('span'); k.className = 'kbd'; k.textContent = '\u21b5'; cl.appendChild(k);
  l.appendChild(cl);
}

function buildGroups() {
  var sc = document.getElementById('act-scroll');
  var cur = null;
  Array.prototype.slice.call(sc.children).forEach(function(el) {
    if (el.classList.contains('gt')) {
      var name = el.textContent.trim();
      cur = document.createElement('div'); cur.className = 'grp'; cur.setAttribute('data-group', name);
      if (uiState.collapsed[name]) { cur.classList.add('collapsed'); }
      sc.insertBefore(cur, el); cur.appendChild(el);
      var body = document.createElement('div'); body.className = 'grp-body'; cur.appendChild(body);
      el.setAttribute('role', 'button'); el.tabIndex = 0; el.setAttribute('aria-expanded', String(!uiState.collapsed[name]));
      el.innerHTML = CHEV + '<span>' + esc(name) + '</span><span class="gcount"></span>';
    } else if (cur && el.classList.contains('act')) {
      cur.querySelector('.grp-body').appendChild(el); decorateAct(el);
    }
  });
  document.querySelectorAll('#act-scroll .grp').forEach(function(g) {
    g.querySelector('.gcount').textContent = g.querySelectorAll('.grp-body .act').length;
  });
}
function toggleGroup(g) {
  var name = g.getAttribute('data-group');
  var c = !g.classList.contains('collapsed');
  g.classList.toggle('collapsed', c);
  g.querySelector('.gt').setAttribute('aria-expanded', String(!c));
  if (name !== 'Recent') { uiState.collapsed[name] = c; saveState(); }
}

function recordRecent(cmd) {
  if (!UVCMD[cmd]) { return; }
  uiState.recent = [cmd].concat(uiState.recent.filter(function(c){return c!==cmd;})).slice(0, 4);
  saveState(); renderRecent();
}
function renderRecent() {
  var host = document.getElementById('act-recent'); host.innerHTML = '';
  if (!uiState.recent.length) { return; }
  var g = document.createElement('div'); g.className = 'grp recent'; g.setAttribute('data-group', 'Recent');
  g.innerHTML = '<div class="gt" role="button" tabindex="0" aria-expanded="true">' + CHEV + '<span>Recent</span><span class="gcount"></span></div><div class="grp-body"></div>';
  var body = g.querySelector('.grp-body');
  uiState.recent.forEach(function(cmd) {
    var src = document.querySelector('#act-scroll .grp:not(.recent) .act[data-cmd="' + cmd + '"]');
    if (src) { var c = src.cloneNode(true); c.classList.remove('rec'); var rp = c.querySelector('.rpill'); if (rp) { rp.remove(); } body.appendChild(c); }
  });
  g.querySelector('.gcount').textContent = body.children.length;
  host.appendChild(g);
}

function highlight(el, q) {
  var t = el.getAttribute('data-orig');
  if (t === null) { t = el.textContent; el.setAttribute('data-orig', t); }
  if (!q) { el.textContent = t; return; }
  var i = t.toLowerCase().indexOf(q);
  if (i < 0) { el.textContent = t; return; }
  el.innerHTML = esc(t.slice(0, i)) + '<mark>' + esc(t.slice(i, i + q.length)) + '</mark>' + esc(t.slice(i + q.length));
}
function filterActions(q) {
  q = q.trim().toLowerCase();
  var any = false;
  document.getElementById('health-card').style.display = q ? 'none' : '';
  document.getElementById('act-recent').style.display = q ? 'none' : '';
  document.querySelectorAll('#act-scroll .grp:not(.recent)').forEach(function(g) {
    var vis = 0;
    g.querySelectorAll('.act').forEach(function(a) {
      var hay = (a.textContent + ' ' + (a.getAttribute('data-uv') || '') + ' ' + g.getAttribute('data-group')).toLowerCase();
      var ok = !q || hay.indexOf(q) >= 0;
      a.style.display = ok ? '' : 'none';
      var tx = a.querySelector('.tx'); if (tx) { highlight(tx, ok ? q : ''); }
      if (ok) { vis++; }
    });
    g.style.display = vis ? '' : 'none';
    g.classList.toggle('searching', !!q);
    if (q && vis) { g.classList.remove('collapsed'); }
    else if (!q) { g.classList.toggle('collapsed', !!uiState.collapsed[g.getAttribute('data-group')]); }
    if (vis) { any = true; }
  });
  document.getElementById('act-empty').classList.toggle('show', !any);
}
function visibleActs() {
  return Array.prototype.slice.call(document.querySelectorAll('#act-scroll .act, #act-scroll .grp .gt')).filter(function(a) { return a.offsetParent !== null; });
}

var searchEl = document.getElementById('act-search');
searchEl.addEventListener('input', function() { filterActions(this.value); });
searchEl.addEventListener('keydown', function(e) {
  if (e.key === 'ArrowDown' || (e.key === 'Enter' && this.value)) {
    var first = visibleActs().filter(function(a){return a.classList.contains('act');})[0];
    if (first) { e.preventDefault(); if (e.key === 'Enter') { first.click(); } else { first.focus(); } }
  }
  if (e.key === 'Escape') { this.value = ''; filterActions(''); }
});
document.getElementById('act-scroll').addEventListener('keydown', function(e) {
  var t = e.target;
  if (t.classList.contains('gt') && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); toggleGroup(t.closest('.grp')); return; }
  if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp' && e.key !== 'Escape') { return; }
  if (e.key === 'Escape') { searchEl.focus(); searchEl.select(); return; }
  var list = visibleActs(); var i = list.indexOf(t); if (i < 0) { return; }
  e.preventDefault();
  var n = list[i + (e.key === 'ArrowDown' ? 1 : -1)];
  if (n) { n.focus(); n.scrollIntoView({ block: 'nearest' }); } else if (e.key === 'ArrowUp') { searchEl.focus(); }
});
document.getElementById('act-scroll').addEventListener('click', function(e) {
  var gt = e.target.closest('.gt'); if (gt && gt.closest('.grp')) { toggleGroup(gt.closest('.grp')); }
});
document.addEventListener('keydown', function(e) {
  if (e.key === '/' && document.getElementById('panel-actions').classList.contains('active') && !/INPUT|TEXTAREA/.test(document.activeElement.tagName)) {
    e.preventDefault(); searchEl.focus(); searchEl.select();
  }
});

var healthViz = null, lastHealth = null, cacheAsked = false;
document.getElementById('btn-health-refresh').addEventListener('click', function() { send('health'); toast('Re-checking...'); });
function renderHealth(h) {
  lastHealth = h;
  if (Viz) {
    if (healthViz) { healthViz.destroy(); }
    healthViz = Viz.healthPipeline(document.getElementById('health'), h, {
      onAction: function(cmd, extra) {
        if (cmd === 'showTab') { switchTab(extra.tab); return; }
        if (cmd === 'showDetail') { showDetail(extra.name); return; }
        recordRecent(cmd);
        send(cmd, extra || {});
      }
    });
  }
  // Recommended action badge
  document.querySelectorAll('#act-scroll .act.rec').forEach(function(a){ a.classList.remove('rec'); var p=a.querySelector('.rpill'); if(p){p.remove();} });
  if (h.recommended) {
    var a = document.querySelector('#act-scroll .grp:not(.recent) .act[data-cmd="' + h.recommended.command + '"]');
    if (a) {
      a.classList.add('rec'); a.title = h.recommended.reason;
      var pill = document.createElement('span'); pill.className = 'rpill'; pill.textContent = 'recommended';
      a.querySelector('.t').appendChild(pill);
      var g = a.closest('.grp'); if (g && g.classList.contains('collapsed')) { g.classList.remove('collapsed'); }
    }
  }
  // Install-uv row reflects reality
  var iu = document.querySelector('#act-scroll .act[data-cmd="installUv"]');
  if (iu) {
    var d = iu.querySelector('.d');
    if (h.uv.status === 'ok') { iu.classList.remove('hl'); d.textContent = 'uv ' + h.uv.version + ' installed \u2713 \u2014 reinstall'; }
    else { iu.classList.add('hl'); d.textContent = 'uv not found on PATH \u2014 install it'; }
  }
  if (!cacheAsked && h.uv.status === 'ok') { cacheAsked = true; send('cacheSize'); }
}
function renderCacheSize(size) {
  if (size === null || size === undefined) { return; }
  var a = document.querySelector('#act-scroll .grp:not(.recent) .act[data-cmd="cacheSize"] .d');
  if (a && Viz) { a.textContent = Viz.fmtBytes(size) + ' in uv cache'; }
}

buildGroups();
renderRecent();

// ── LSP tab ───────────────────────────────────────────────────────────
var LSP_PHASE_LABEL = {
  running: 'Running',
  starting: 'Starting',
  stopped: 'Stopped',
  disabled: 'Disabled',
  'missing-extension': 'Missing extension',
  error: 'Error'
};
var NL = String.fromCharCode(10);
function lspSourceBadge(src) {
  var label = src === 'folder' ? 'Folder' : src === 'workspace' ? 'Workspace' : src === 'user' ? 'User' : 'Default';
  return '<span class="lsrc ' + esc(src || 'default') + '">' + label + '</span>';
}
function lspRow(name, desc, controlHtml, source) {
  return '<div class="lrow"><div class="lrow-main"><div class="lrow-name">' + esc(name) + '</div><div class="lrow-desc">' + esc(desc) + '</div></div>' + controlHtml + lspSourceBadge(source) + '</div>';
}
function lspToggle(setting, on) {
  return '<button class="lsw' + (on ? ' on' : '') + '" type="button" role="switch" aria-checked="' + (on ? 'true' : 'false') + '" aria-label="' + esc(setting) + '" data-lsp-toggle="' + esc(setting) + '"></button>';
}
function lspSelect(setting, value, options) {
  var h = '<select class="lselect" aria-label="' + esc(setting) + '" data-lsp-select="' + esc(setting) + '">';
  (options || []).forEach(function(option) {
    h += '<option value="' + esc(option) + '"' + (option === value ? ' selected' : '') + '>' + esc(option) + '</option>';
  });
  return h + '</select>';
}
function lspServerCard(server) {
  var phase = server.phase || 'stopped';
  var dotClass = phase === 'running' ? ' on' : phase === 'error' || phase === 'missing-extension' ? ' err' : phase === 'starting' ? ' warn' : '';
  var label = LSP_PHASE_LABEL[phase] || phase;
  var parts = [];
  if (server.targetName) { parts.push(server.targetName); }
  if (server.pythonPath) { parts.push(server.pythonPath); }
  var meta = parts.length ? parts.join(' \u00b7 ') : 'managed language server';
  var restartDisabled = !lspState.activeRoot || phase === 'disabled';
  return '<div class="lcard"><div class="vhead"><div class="dot' + dotClass + '"></div><div class="vtitle"><div class="vname">Pyrefly <span class="lpill ' + esc(phase) + '">' + esc(label) + '</span></div><div class="vmeta" title="' + esc(meta) + '">' + esc(meta) + '</div></div>'
    + '<button class="btn lbtn" type="button" data-lsp-action="restart" title="Restart the project-bound Pyrefly server"' + (restartDisabled ? ' disabled' : '') + '><svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg> Restart</button></div>'
    + '<div class="ldetail' + (phase === 'error' ? ' err' : '') + '">' + esc(server.detail || '') + '</div></div>';
}
function lspBehaviorCard(state) {
  var rows = '';
  rows += lspRow('Language services', 'Hover, completion, definitions, symbols, and other IDE features.', lspToggle('languageServices', state.languageServices.value), state.languageServices.source);
  rows += lspRow('Type errors', 'Publish type diagnostics in the Problems panel.', lspToggle('typeErrors', state.typeErrors.value), state.typeErrors.source);
  rows += lspRow('Type checking mode', 'Preset for files not covered by pyrefly.toml.', lspSelect('typeCheckingMode', state.typeCheckingMode.value, state.options.typeCheckingMode), state.typeCheckingMode.source);
  rows += lspRow('Display type errors', 'When type diagnostics should be reported.', lspSelect('displayTypeErrors', state.displayTypeErrors.value, state.options.displayTypeErrors), state.displayTypeErrors.source);
  return '<div class="lcard"><div class="lhead"><span class="ltitle">Pyrefly settings</span><span class="sp"></span></div>' + rows + '</div>';
}
function lspFeaturesCard(state) {
  var chips = (state.features.items || []).map(function(f) {
    var on = !f.disabled;
    return '<button class="lchip' + (on ? ' on' : '') + '" type="button" data-lsp-feature="' + esc(f.key) + '" aria-pressed="' + (on ? 'true' : 'false') + '"' + (state.features.masterEnabled ? '' : ' disabled') + '><span class="lcmark">' + (on ? '\u2713' : '\u2715') + '</span>' + esc(f.label) + '</button>';
  }).join('');
  var h = '<div class="lcard"><div class="lhead"><span class="ltitle">Individual features</span><span class="sp"></span>' + lspSourceBadge(state.features.source) + '</div><div class="lchips">' + chips + '</div>';
  if (!state.features.masterEnabled) {
    h += '<div class="lsp-note" style="margin:0 8px 8px">Language services are disabled. Enable them above to edit individual features.</div>';
  }
  return h + '</div>';
}
function lspPylintServerCard(py) {
  var phase = py.server.phase || 'disabled';
  var dotClass = phase === 'enabled' ? ' on' : phase === 'missing-extension' ? ' err' : '';
  var pillClass = phase === 'enabled' ? 'running' : phase === 'missing-extension' ? 'missing-extension' : 'stopped';
  var label = phase === 'enabled' ? 'Enabled' : phase === 'disabled' ? 'Disabled' : 'Missing extension';
  var metaParts = [py.extensionAvailable && py.extensionVersion ? 'ms-python.pylint ' + py.extensionVersion : 'ms-python.pylint'];
  if (lspState.activeProjectName) { metaParts.push(lspState.activeProjectName); }
  var restartDisabled = !py.extensionAvailable;
  return '<div class="lcard"><div class="vhead"><div class="dot' + dotClass + '"></div><div class="vtitle"><div class="vname">Pylint <span class="lpill ' + pillClass + '">' + label + '</span></div><div class="vmeta">' + esc(metaParts.join(' \u00b7 ')) + '</div></div>'
    + '<button class="bi" type="button" data-lsp-action="pylintLogs" title="Show Pylint output" aria-label="Show Pylint output"' + (restartDisabled ? ' disabled' : '') + '><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="8" y1="13" x2="16" y2="13"/><line x1="8" y1="17" x2="16" y2="17"/></svg></button>'
    + '<button class="btn lbtn" type="button" data-lsp-action="restartPylint" title="Restart the Pylint language server"' + (restartDisabled ? ' disabled' : '') + '><svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg> Restart</button></div>'
    + '<div class="ldetail' + (phase === 'missing-extension' ? ' err' : '') + '">' + esc(py.server.detail || '') + '</div></div>';
}
function lspPylintSettingsCard(py) {
  var rows = '';
  rows += lspRow('Pylint linting', 'Run Pylint diagnostics on Python files in the selected scope.', lspToggle('pylintEnabled', py.enabled.value), py.enabled.source);
  rows += lspRow('Import strategy', 'Use Pylint bundled with the extension or installed in the selected environment.', lspSelect('pylintImportStrategy', py.importStrategy.value, py.options.importStrategy), py.importStrategy.source);
  rows += lspRow('Lint on change', 'Re-lint while typing instead of only on open/save (User setting).', lspToggle('pylintLintOnChange', py.lintOnChange.value), py.lintOnChange.source);
  rows += lspRow('Notifications', 'When the Pylint extension shows notifications (User setting).', lspSelect('pylintShowNotifications', py.showNotifications.value, py.options.showNotifications), py.showNotifications.source);
  rows += lspRow('Show score in status bar', 'Display the compact score on the right side of the status bar.', lspToggle('pylintShowScoreInStatusBar', py.showScoreInStatusBar.value), py.showScoreInStatusBar.source);
  return '<div class="lcard"><div class="lhead"><span class="ltitle">Pylint settings</span><span class="sp"></span></div>' + rows + '</div>';
}
function lspPylintTextBlock(name, desc, setting, values, source, placeholder, hint) {
  var valueText = (values || []).join(NL);
  return '<div class="lrow lrow-col"><div class="lrow-name">' + esc(name) + '<span class="sp"></span>' + lspSourceBadge(source) + '</div><div class="lrow-desc">' + esc(desc) + '</div><textarea class="ltext" rows="2" spellcheck="false" placeholder="' + esc(placeholder) + '" data-lsp-text="' + esc(setting) + '" aria-label="' + esc(name) + '">' + esc(valueText) + '</textarea><div class="lfoot"><span class="lhint">' + esc(hint) + '</span><button class="btn" type="button" data-lsp-save="' + esc(setting) + '">Save</button></div></div>';
}
function lspPylintListsCard(py) {
  var rows = lspPylintTextBlock('Arguments', 'Command-line arguments passed to Pylint (for example --disable=C0114).', 'pylintArgs', py.args.value, py.args.source, 'One argument per line', 'One argument per line') +
    lspPylintTextBlock('Ignore patterns', 'Glob patterns excluded from Pylint linting.', 'pylintIgnorePatterns', py.ignorePatterns.value, py.ignorePatterns.source, 'One glob pattern per line', 'One glob per line');
  return '<div class="lcard"><div class="lhead"><span class="ltitle">Arguments &amp; excludes</span><span class="sp"></span></div>' + rows
    + '<div class="lsp-note" style="margin:0 8px 8px">Folders named <code>.venv</code> are ignored automatically (<code>**/.venv/**</code>).</div></div>';
}
function renderLsp(state) {
  if (!state) { return; }
  lspState = state;
  var page = state.page === 'pylint' ? 'pylint' : 'pyrefly';
  document.querySelectorAll('[data-lsp-page]').forEach(function(btn) {
    var on = btn.getAttribute('data-lsp-page') === page;
    btn.classList.toggle('on', on);
    btn.setAttribute('aria-selected', on ? 'true' : 'false');
  });
  var ws = document.getElementById('lsp-scope-workspace');
  var pr = document.getElementById('lsp-scope-project');
  if (ws) { ws.classList.toggle('on', state.scope === 'workspace'); }
  if (pr) { pr.classList.toggle('on', state.scope === 'project'); pr.disabled = !state.canWriteProject; }
  var target = document.getElementById('lsp-target');
  target.innerHTML = '<span>Writing to</span><code title="' + esc(state.targetPath || state.targetLabel) + '">' + esc(state.targetLabel) + '</code><span class="lsp-for">effective for ' + esc(state.effectiveFor) + '</span>';
  var html = '';
  var folderOverrideSources = page === 'pylint'
    ? [state.pylint.enabled.source, state.pylint.importStrategy.source, state.pylint.args.source, state.pylint.ignorePatterns.source]
    : [state.languageServices.source, state.typeErrors.source, state.typeCheckingMode.source, state.displayTypeErrors.source, state.features.source];
  if (state.scope === 'workspace' && folderOverrideSources.indexOf('folder') >= 0) {
    html += '<div class="lsp-note">Some effective values come from a project-folder override. Switch to Project to edit them, or change that folder settings file.</div>';
  }
  if (page === 'pylint') {
    html += lspPylintServerCard(state.pylint);
    html += lspPylintSettingsCard(state.pylint);
    html += lspPylintListsCard(state.pylint);
  } else {
    html += lspServerCard(state.server);
    html += lspBehaviorCard(state);
    html += lspFeaturesCard(state);
  }
  document.getElementById('lsp-body').innerHTML = html;
}
document.getElementById('panel-lsp').addEventListener('click', function(e) {
  var pageBtn = e.target.closest('[data-lsp-page]');
  if (pageBtn) {
    send('setLspPage', { page: pageBtn.getAttribute('data-lsp-page') });
    return;
  }
  var scopeBtn = e.target.closest('[data-lsp-scope]');
  if (scopeBtn) {
    if (scopeBtn.disabled) { return; }
    send('setLspScope', { scope: scopeBtn.getAttribute('data-lsp-scope') });
    return;
  }
  var toggle = e.target.closest('[data-lsp-toggle]');
  if (toggle) {
    if (toggle.disabled) { return; }
    send('setLspSetting', { setting: toggle.getAttribute('data-lsp-toggle'), enabled: !toggle.classList.contains('on') });
    return;
  }
  var feature = e.target.closest('[data-lsp-feature]');
  if (feature) {
    if (feature.disabled) { return; }
    send('setLspSetting', { setting: 'feature', key: feature.getAttribute('data-lsp-feature'), enabled: !feature.classList.contains('on') });
    return;
  }
  var save = e.target.closest('[data-lsp-save]');
  if (save) {
    var setting = save.getAttribute('data-lsp-save');
    var textarea = document.querySelector('[data-lsp-text="' + setting + '"]');
    if (!textarea) { return; }
    var values = textarea.value.split(NL).map(function(line) { return line.trim(); }).filter(function(line) { return line.length > 0; });
    send('setLspSetting', { setting: setting, value: values });
    return;
  }
  var action = e.target.closest('[data-lsp-action]');
  if (action) {
    var kind = action.getAttribute('data-lsp-action');
    if (kind === 'restart') { send('restartPyrefly'); }
    else if (kind === 'restartPylint') { send('restartPylint'); }
    else if (kind === 'pylintLogs') { send('showPylintLogs'); }
    else { send('refreshLsp'); }
  }
});
document.getElementById('panel-lsp').addEventListener('change', function(e) {
  var select = e.target.closest('[data-lsp-select]');
  if (select) {
    send('setLspSetting', { setting: select.getAttribute('data-lsp-select'), value: select.value });
  }
});

// ── Messages ──────────────────────────────────────────────────────────
window.addEventListener('message', function(e) {
  var msg = e.data;
  if (msg.command === 'projects')       { renderProjects(msg); }
  if (msg.command === 'allHealth')      {
    if (typeof msg.seq === 'number' && msg.seq >= allHealthSeq) {
      allHealthSeq = msg.seq;
      allHealthData = msg.data || [];
      renderAllHealth();
    }
  }
  if (msg.command === 'packages')       { if (isCurrentRoot(msg.root)) { renderPkgs(msg.flat, msg.tree, msg.loading); } }
  if (msg.command === 'venvAnatomy')    { renderAnatomy(msg.path, msg.data); }
  if (msg.command === 'health')         { if (isCurrentRoot(msg.root)) { renderHealth(msg.data); } }
  if (msg.command === 'scripts')        { if (isCurrentRoot(msg.root)) { scriptState = { entries: msg.entries, history: msg.history, running: msg.running }; renderScripts(); } }
  if (msg.command === 'cacheSize')      { renderCacheSize(msg.size); }
  if (msg.command === 'switchTab')      { switchTab(msg.tab); }
  if (msg.command === 'refreshIfLoaded') {
    if (loaded.scripts) { send('scripts'); }
    if (loaded.python) { send('refreshPython'); }
    if (loaded.venvs)  { send('refreshVenvs'); }
    if (loaded.lsp)    { send('refreshLsp'); }
  }
  if (msg.command === 'lspState')       { renderLsp(msg.state); }
  if (msg.command === 'lspApplied')     { toast(msg.message); }
  if (msg.command === 'lspError')       { toast(msg.message); }
  if (msg.command === 'detail')         { if (isCurrentRoot(msg.root)) { renderDetail(msg.name, msg.data); } }
  if (msg.command === 'pythonVersions') { if (isCurrentRoot(msg.root)) { renderPython(msg.data); } }
  if (msg.command === 'venvs')          { if (isCurrentRoot(msg.root)) { renderVenvs(msg.data); } }
});

send('ready');
if (INITIAL_TAB && INITIAL_TAB !== 'actions') { switchTab(INITIAL_TAB); }
})();
</script>
</body>
</html>`;
  }
}
