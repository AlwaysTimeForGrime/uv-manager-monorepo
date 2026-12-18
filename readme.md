# UV Manager Monorepo

> Local monorepo fork of [UV Manager for VS Code](https://marketplace.visualstudio.com/items?itemName=BaZz.uv-manager) 1.4.0 by BaZz, licensed under MIT. Not published or upstreamed.
>
> This fork keeps upstream's uv workflow UI and adds first-class support for **multiple independent uv projects in one workspace** (different lockfiles, Python versions, and virtual environments per project).

![License](https://img.shields.io/badge/license-MIT-DE5FE9?style=flat-square)
[![uv](https://img.shields.io/endpoint?url=https://raw.githubusercontent.com/astral-sh/uv/main/assets/badge/v0.json&style=flat-square)](https://github.com/astral-sh/uv)

A Visual Studio Code extension that brings the [uv](https://github.com/astral-sh/uv) Python toolchain into your editor — built to complement the tools from [Astral](https://astral.sh). Manage packages, virtual environments, Python versions, lock health, scripts, and the uv cache without leaving your editor.

---

## Features

| | |
|---|---|
| **Monorepo projects** | Discover independent uv projects in multi-root workspaces or nested in a single-root monorepo; switch per project or auto-follow the active editor |
| **All-projects health** | Summary card on the Actions tab with status dot, Python version, and in-sync count for every discovered project; click a row to switch/pin |
| **Project health** | Live `uv → pyproject.toml → uv.lock → .venv` pipeline with lock freshness, Python pin mismatch, and lock-vs-installed drift |
| **Package management** | View, add, remove, and update packages with a single click |
| **Dependency graph** | Interactive D3 force graph of installed packages; hover to trace dependencies, search, drag to pin |
| **Venv anatomy** | Zoomable sunburst of a venv by size on disk, grouped by top-level package and shared dependencies |
| **Interpreter matrix** | CPython / free-threaded / PyPy / GraalPy grid from `uv python list`; see the venv interpreter and `.python-version` pin, install or pin versions |
| **Virtual environments** | Create, activate, delete, and inspect project venvs |
| **Scripts panel** | `[project.scripts]`, poe/taskipy tasks, and PEP 723 inline scripts as one-click runs with history and timings; also exposed as VS Code tasks |
| **PEP 723** | CodeLens for inline metadata scripts: Run, Add dependency, Lock, dependency list |
| **Dependency hints** | Locked/latest versions, hover cards, bump quick fixes, and completion in `pyproject.toml` and inline script blocks |
| **TOML highlighting** | Full TOML grammar plus PEP 508 colouring and PEP 723 block highlighting |
| **Environment Explorer** | Full-size editor tab version of the sidebar visualisations |
| **Searchable actions** | Type `/` to filter actions, preview/copy the exact `uv` command, recent actions, collapsible groups |
| **Theme-aware** | All charts follow the active VS Code chart colours and high-contrast themes |

---

## Installation

This fork is distributed locally as a universal VSIX (no native modules; works in VS Code-derived editors such as Devin Next and VS Code Insiders).

Build the VSIX from source:

```powershell
cd C:\Projects\uv-manager-monorepo
npm install
npm run package:vsix
```

Install the resulting `uv-manager-monorepo-1.4.0.vsix`:

```powershell
# VS Code / VS Code Insiders
code --install-extension C:\Projects\uv-manager-monorepo\uv-manager-monorepo-1.4.0.vsix --force
code-insiders --install-extension C:\Projects\uv-manager-monorepo\uv-manager-monorepo-1.4.0.vsix --force

# Devin Next (default install path on Windows)
& "C:\Users\ubuntu\AppData\Local\Programs\Devin Next\bin\devin-desktop-next.cmd" `
  --install-extension C:\Projects\uv-manager-monorepo\uv-manager-monorepo-1.4.0.vsix --force
```

The sidebar opens as **UV Monorepo** (activity bar icon or Command Palette). Command, view, setting, task, and icon IDs are namespaced under `uvMonorepo` / `uv-monorepo`, so this fork can coexist with upstream `BaZz.uv-manager` and `the0807.uv-toolkit` (though running two managers simultaneously is not recommended).

### Requirements

- [uv](https://github.com/astral-sh/uv) on `PATH` (the extension can install it if missing)
- Python available through uv for creating environments and listing interpreters

---

## Working in a monorepo

### Project discovery

Projects are discovered automatically — no repository-specific configuration is required:

- Any workspace folder containing `pyproject.toml` is a project.
- Nested `pyproject.toml` projects inside a workspace folder are found by a bounded scan (default depth `4`).
- Virtual environments, `node_modules`, build output, caches, and hidden directories are skipped automatically.
- Overlapping workspace folders are deduplicated.
- If no `pyproject.toml` is found anywhere, the first workspace folder is used as a fallback so `uv init` still works.

Large monorepos can tune discovery:

```jsonc
{
  "uvMonorepo.discovery.maxDepth": 4,
  "uvMonorepo.discovery.exclude": ["examples", "**/fixtures/**", "tools/legacy/*"]
}
```

Patterns without a slash match a directory name anywhere; patterns with a slash match the workspace-relative path (with `*`, `**`, and `?` glob support). See `docs/project-discovery.md` for the exact algorithm.

### Selecting the active project

The project selector sits above the tabs in the UV Monorepo sidebar:

- **Auto (follow active editor)** — switches to the project containing the currently focused file (default; falls back to the previously selected/first project when the editor is outside all projects).
- **Explicit project** — clicking a project option pins it; the sidebar stays on that project until you choose Auto again.
- The **All projects** health card lists every discovered project; clicking a row pins/switches to that project.
- `UV Monorepo: Select Project` in the Command Palette offers the same picker.

When the active project changes, all project-scoped views and actions follow it: Packages, Python interpreters, Venvs, health, scripts, terminals, and commands.

### Health counts: locked vs in sync

The pipeline node shows **total third-party packages in `uv.lock`** (across all Python versions, platforms, and optional markers). The drift bar shows **packages required and installed in this environment**:

```
uv.lock: 346 locked   →   this environment (Python 3.14, Windows): 283/283 match
```

The remaining locked entries are conditional/platform/other-Python packages that `uv sync` correctly does not install here. They are not reported as missing.

See `docs/health-and-locking.md` for the full health model, including preview lockfile support.

### Scripts and tasks

- The **Scripts** tab shows scripts belonging to the active project (`[project.scripts]`, `[tool.poe.tasks]`, `[tool.taskipy.tasks]`, and PEP 723 inline scripts under that project).
- Script runs are real VS Code tasks provided by the `uv-monorepo` task type, so *Tasks: Run Task* and keybindings work.
- In multi-project workspaces task labels include the project name (e.g. `cerberus-bench: run pytest`) and task detail includes the project path.

### Upstream features preserved

- Package add/remove/update and dependency graph
- Python version install/pin and interpreter matrix
- Venv create/delete/activate and venv anatomy sunburst
- Action search, command preview/copy, recents, collapsible groups, cache size/dir/clean
- PEP 723 CodeLens and inline-script editing
- Dependency hints/completion/bump quick fixes in `pyproject.toml` and inline scripts
- TOML/PEP 508 highlighting, theme-aware D3 visualisations, Environment Explorer panel

---

## Commands

All commands are available through the Command Palette (`Ctrl+Shift+P` / `Cmd+Shift+P`) or the sidebar.

| Command title | Description |
|---|---|
| `UV Monorepo: Refresh` | Reload project, package, and environment info |
| `UV Monorepo: Select Project` | Pick a project or switch to Auto (follow active editor) |
| `UV Monorepo: Open Environment Explorer` | Open the full-size Packages / Python / Venvs explorer |
| `UV Monorepo: Add Package` | Add a dependency to the active project |
| `UV Monorepo: Remove Package` | Remove a package and its exclusive dependencies |
| `UV Monorepo: Sync Dependencies` | Run `uv sync` (or dry-run preview) for the active project |
| `UV Monorepo: Lock dependencies` | Run `uv lock` for the active project |
| `UV Monorepo: Show dependency tree` | Run `uv tree` in the active project |
| `UV Monorepo: Run Script` | Pick and run a `[project.scripts]` entry |
| `UV Monorepo: Install UV` | Install uv on this machine |
| `UV Monorepo: Install Python version` / `Pin Python version` | Install or pin a Python version for the active project |
| `UV Monorepo: Create / Delete / Activate Environment` | Manage virtual environments |
| `UV Monorepo: Add Inline Script Metadata` | Insert a PEP 723 `# /// script` block |
| `UV Monorepo: Refresh Dependency Hints` | Recompute dependency hints/completion |

Command IDs use the `uvMonorepo.*` prefix.

---

## Extension settings

| Setting | Default | Description |
|---|---|---|
| `uvMonorepo.dependencyHints.enabled` | `true` | Show locked/latest hints next to dependencies in `pyproject.toml` and PEP 723 blocks |
| `uvMonorepo.dependencyHints.checkLatest` | `true` | Look up latest versions on PyPI (cached 3 hours); disable for offline use |
| `uvMonorepo.pypiUrl` | `https://pypi.org` | Base URL of a PyPI-compatible JSON API for version hints and completions |
| `uvMonorepo.discovery.maxDepth` | `4` | Directory depth below each workspace folder to scan for nested `pyproject.toml` projects (`0` = workspace folders only, clamped to `0–10`) |
| `uvMonorepo.discovery.exclude` | `[]` | Glob patterns for directory names or workspace-relative paths to skip during nested project discovery |
| `uvMonorepo.pyrefly.enabled` | `true` | Start/stop one project-bound Pyrefly language server for the active project |
| `uvMonorepo.pyrefly.extensionId` | `cerberus.pyrefly-monorepo` | Extension ID of the project-managed Pyrefly fork exporting `startProject`/`stopProject` |
| `uvMonorepo.pylint.showScoreInStatusBar` | `true` | Show the compact Pylint score on the right side of the status bar (`✓ 9.8 Pylint`) |

### Project-bound Pyrefly

When the `cerberus.pyrefly-monorepo` fork is installed, `uvMonorepo` keeps at most one
Pyrefly language server running for the active project. Switching projects debounces the
change, stops the previous server, and starts a new `pyrefly lsp` process with the project
root, `.venv`, and Python interpreter. Disable the upstream `meta.pyrefly` extension when
using the fork to avoid a second language server. The Pyrefly fork's
`pyrefly.lifecycleMode` setting (`auto`, `managed`, `standalone`) controls whether it waits
for the manager or starts itself.

### LSP tab (Pyrefly & Pylint)

The sidebar and Environment Explorer expose an **LSP** tab with **Pyrefly** and **Pylint**
sub-tabs. The `Write to` selector chooses where resource-scoped settings are saved:

- **Workspace** writes to `cerberus.code-workspace` (the workspace settings file), applying
  to every folder unless a project overrides it.
- **Project** writes to the active project folder's `.vscode/settings.json`.

Each row shows its effective source (`Default`, `User`, `Workspace`, or `Folder`), and
changes save immediately. Pyrefly exposes its managed server status/restart plus service,
diagnostic, and per-feature switches. Pylint exposes `enabled`/`importStrategy`,
`args`/`ignorePatterns`, user-scoped `lintOnChange`/`showNotifications`/
`showScoreInStatusBar` (machine-scoped in VS Code), restart, and output log actions.

Note that the compact Pylint score (`✓ 9.8 Pylint`) is shown on the right side of the
status bar and is controlled by `uvMonorepo.pylint.showScoreInStatusBar`; the Pylint
extension's own score item is hidden to avoid a duplicate.

Folders named `.venv` are excluded from LSP work automatically: `**/.venv/**` is merged
into `pylint.ignorePatterns` (workspace and folder overrides) on activation, and the Pyrefly
fork drops `.venv` document synchronization, feature requests, diagnostics, and watched-file
events before they reach the server. Ruff and ty exclude `.venv` by default.

---

## Project documentation

Repository documentation lives in `docs/`:

- `docs/architecture.md` — components, project context, webview protocol, data flows, and where project roots are resolved
- `docs/project-discovery.md` — discovery algorithm, settings, glob syntax, active-project resolution, and state
- `docs/health-and-locking.md` — health pipeline, `uv lock --check`, drift semantics, preview lockfiles, and recommendations
- `docs/development.md` — build, test, package, local install, ID namespace reference, and troubleshooting

---

## Known issues / limitations

- Only projects using **uv** (`pyproject.toml` / `uv.lock`) are tracked.
- Some actions rely on newer uv releases; keep uv updated.
- Running this fork and upstream `BaZz.uv-manager` at the same time is not recommended even though IDs are namespaced (duplicate sidebars/actions are confusing; the Python Envs extension manages its own environment selection).
- Project discovery scans the filesystem synchronously; use `uvMonorepo.discovery.maxDepth` / `uvMonorepo.discovery.exclude` on very large repositories if needed.
- `uvMonorepo.discovery.exclude` uses simple glob syntax (`*`, `**`, `?`), not full gitignore semantics.

---

## License and attribution

MIT License — see `LICENSE.txt`. Original UV Manager copyright (c) 2024 Yeikel Uriarte Arteaga. This is a local fork with monorepo modifications, not affiliated with or endorsed by the original author.
