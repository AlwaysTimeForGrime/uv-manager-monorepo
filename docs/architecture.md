# Architecture

This document describes how the UV Manager Monorepo fork is organized and how a request flows from the UI or a command to a specific uv project.

## High-level components

```
VS Code / Devin Next
 ├─ PythonEnvsBridge (pythonEnvs.ts)
 │    ├─ Python Environments API: projects, selected environments, terminals, env vars
 │    └─ filesystem fallback when the API is unavailable
 ├─ ProjectManager (projects.ts)
 │    ├─ projects from PythonEnvsBridge / discoverUvProjects fallback
 │    ├─ active project resolution (auto-follow editor / pinned selection)
 │    └─ onDidChange event ──┬─▶ StatusBar (statusBar.ts)
 │                           ├─▶ ScriptsService (scripts.ts)
 │                           └─▶ UvSidebarProvider (uvSidebarProvider.ts)
 ├─ UvSidebarProvider (webview UI + Environment Explorer panel)
 │    └─ calls project-scoped helpers in uvRunner.ts
 ├─ Commands (extension.ts)
 │    ├─ resolve active project or file's project
 │    └─ uvRunner.runUv / runUvCommand / health / package helpers
 ├─ ScriptsService (task provider "uv-monorepo" + script discovery)
 ├─ Dependency hints / PEP 723 / CodeLens / __init__ sync (file-scoped)
 └─ pythonInterop.ts (best-effort Python interpreter update, preferring Python Environments)
```

Language tooling (Pyrefly, ty, BasedPyright, Zuban, mypy, Pylint, Ruff) is owned by the
individual checker extensions/forks, not by `uv-monorepo`. Only the compact Pylint score
status item remains in this extension.

## Project context

`ProjectManager` is the single source of truth for which uv projects exist and which one is active.

- **Discovery**: `PythonEnvsBridge.getUvProjects()` prefers Python Environments projects (`api.getPythonProjects()` mapped via `projectsFromEnvs()`); the `discoverUvProjects()` filesystem scan in `projectDiscovery.ts` is the fallback when that API is unavailable. Results are cached in `ProjectManager` and refreshed on:
  - activation
  - Python Environments project/environment change events
  - `pyproject.toml` create/change/delete (debounced)
  - workspace folder changes
  - changes to `uvMonorepo.discovery.*` settings
- **Selection**:
  - `followActiveEditor` (default `true`): active project is the deepest project containing the active editor's file; if the file is outside all projects, the previous/pinned selection or first project is used.
  - `selectProject(root)` pins a project (`followActiveEditor = false`).
  - `followEditor()` returns to auto mode.
  - State is persisted in `workspaceState` under `uvMonorepo.selectedProject.v1` and `uvMonorepo.followActiveEditor.v1`.
- **Root resolution**:
  - Project-wide commands and sidebar views use `projects.getActiveRoot()`.
  - File-scoped features use `projects.projectForPath(filePath)?.root` (or `rootForPath` which falls back to active).
  - Pure helper functions `projectForPath()` / `resolveActiveProject()` are unit-tested.

## uvRunner (project-scoped operations)

`uvRunner.ts` wraps `uv` and filesystem reads. Functions that depend on a project take a `root` argument (optional only for compatibility/global operations):

- `getUvPackages(root)` — reads installed packages from `<root>/.venv/.../site-packages` `.dist-info` metadata (no subprocess)
- `getProjectHealth(root)` — health pipeline (see `health-and-locking.md`)
- `getProjectsHealth(projects)` — sequential compact summaries for the all-projects card
- `getPythonVersions(root)` / `pinPythonVersion(version, root)`
- `getVenvs(root)` / `createVenv(name, python, root)` / `findVenvPath(root)`
- `getPackageDetail(name, root)` / `removePackageWithDeps(name, packages, root)`
- `runUv(args, cwd)` — spawn used for commands whose output is needed
- `runUvCommand(args, terminal?, root?)` — sends commands to an integrated terminal
  - Uses a per-project terminal named `UV: <folder>` with `cwd = root`
  - Activates that project's venv once per terminal/project
  - Prefixes each command with a shell-appropriate `cd` to the project root
- Global operations (`isUvInstalled`, `installPythonVersion`, `getCacheSize`, `uv self update`, cache clean/prune/dir, tool commands) do not need a project

### Terminal shell handling

`shell.ts` detects the terminal shell kind and produces safe quoting and venv activation commands for PowerShell, cmd, Git Bash, WSL, bash, zsh, and fish. `runUvCommand` uses `Set-Location -LiteralPath ...;` for PowerShell, `cd ... &&` for cmd, and `cd ...;` for POSIX shells.

## UvSidebarProvider (webview)

The sidebar view (`uvMonorepoPackages`) and the Environment Explorer editor panel share the same HTML/CSS/JS template (`_getHtml`), with `in-panel` styling for the editor tab. The HTML is embedded in `uvSidebarProvider.ts`; D3 visualisations are bundled from `webview/viz.js`/`webview/viz.css` into `dist/webview/`.

### Message protocol (extension ➜ webview)

Project-scoped messages carry `root`; the webview ignores any message whose `root` does not match the current project (prevents stale async responses after switching projects):

| Message | Payload | Meaning |
|---|---|---|
| `projects` | `projects[]`, `activeRoot`, `followActiveEditor` | Project selector state; resets per-project UI state when active root changes |
| `packages` | `root`, `flat`, `tree`, `loading` | Installed package list/tree |
| `health` | `root`, `data` | Full `ProjectHealth` for the active project |
| `allHealth` | `seq`, `data[]` | Compact summaries for all projects; newer `seq` wins |
| `scripts` | `root`, `entries`, `history`, `running` | Scripts belonging to the active project |
| `pythonVersions` | `root`, `data[]` | `uv python list` with active/pinned flags for the active project |
| `venvs` | `root`, `data[]` | Venvs under the active project |
| `venvAnatomy` | `path`, `data` | Selected venv contents/sizes |
| `detail` | `root`, `name`, `data` | `uv pip show` parsed info for a package |
| `cacheSize` | `size` | Global uv cache size |
| `refreshIfLoaded` | — | Webview re-requests scripts/python/venvs if those tabs were loaded |

### Message protocol (webview ➜ extension)

- `ready`, `health`, `refreshPackages`, `refreshPython`, `refreshVenvs`, `scripts`, `venvAnatomy`, `showDetail`, `cacheSize`
- `selectProject` with `{ root }` (or `root: null` for Auto) → calls `ProjectManager.selectProject` / `followEditor`
- `openFile` with `{ file }` → opens a file in the active project root
- Action/script/venv commands → `vscode.commands.executeCommand("uvMonorepo.<action>", ...args)`

### Refresh behavior

- `UvSidebarProvider` listens to `ProjectManager.onDidChange`. It tracks a project-list key:
  - active project only changed → sends `projects`, `packages`, `health`, `refreshIfLoaded` (no all-projects health recompute)
  - project list changed → also requests `allHealth`
- `refreshHealth()` is debounced by the file watcher in `extension.ts` when `pyproject.toml`, `uv.lock`, `.python-version`, `pyvenv.cfg`, or dist-info metadata changes; it refreshes active health and all-projects health.

## Commands and arguments

`extension.ts` registers all `uvMonorepo.*` commands. Project-scoped command signatures accept an optional root argument where callers may have a file context:

- `uvMonorepo.lock(root?)`, `tree(root?)`, `build(root?)`, etc. default to `projects.getActiveRoot()`
- `uvMonorepo.sync(opts?: { direct?: boolean; root?: string } | string)`
- `uvMonorepo.pinPython(version?, root?)`
- `uvMonorepo.createVenv(python?, root?)`
- `uvMonorepo.deleteVenv(venvPath?, root?)`, `activateVenv(venvPath?, root?)`
- `uvMonorepo.runCurrentFile(uri?)` resolves the project containing the URI
- `uvMonorepo.selectProject(root?)` (undefined opens QuickPick; `null`/`"__auto__"` selects Auto)
- `uvMonorepo.sync`/`lock` called from `depHints.afterBump` pass the document's project root

## Scripts and tasks

`ScriptsService`:

- `reloadDeclared()` reads `[project.scripts]`, poe, and taskipy entries from every discovered project's `pyproject.toml`; each entry stores `root` and a globally unique id (`kind:root:name`).
- Inline PEP 723 scripts are scanned across the workspace and assigned the containing project root (or their directory when outside a project); ids are `inline:<absolute-path>`.
- `entries(root?)` returns all entries, or filters to entries belonging to the active project for the webview.
- `provideTasks()` exposes all projects' scripts; each task has `cwd = entry.root`, a `folder` scope based on the containing workspace folder, and a label formatted by `scriptTask.ts` (project-prefixed when multiple projects exist).
- Run history is stored in `workspaceState` under `uvMonorepo.runHistory.v1`.

## File-scoped features

- **Dependency hints/completion** (`depHints.ts`): parse `pyproject.toml` beside `uv.lock`, or a Python file's `# /// script` block. Completion gathers installed/locked names across all discovered project roots.
- **PEP 723** (`pep723.ts`): commands operate on the file URI and run `uv --script` in the file's directory; default `requires-python` uses the containing project's `.python-version` / venv.
- **Run CodeLens** (`runCodeLens.ts`): `runCurrentFile` resolves the containing project; `syncInit` works on the selected `__init__.py` folder.
- **Python interpreter sync** (`pythonInterop.ts`): when a project is a workspace folder, updates `python.defaultInterpreterPath` at folder scope; calls Python extension's environment API best-effort.

## State and identifiers

| Item | Value |
|---|---|
| Extension ID | `cerberus.uv-manager-monorepo` |
| Sidebar view container | `uv-monorepo-sidebar`, title **UV Monorepo** |
| Sidebar view | `uvMonorepoPackages` |
| Commands | `uvMonorepo.*` |
| Settings | `uvMonorepo.*` |
| Task type / provider | `uv-monorepo` |
| Product icon | `uv-monorepo-run` |
| Selected project key | `uvMonorepo.selectedProject.v1` |
| Follow editor key | `uvMonorepo.followActiveEditor.v1` |
| Script history key | `uvMonorepo.runHistory.v1` |
| PyPI cache key | `uvMonorepo.pypiCache.v1` |
