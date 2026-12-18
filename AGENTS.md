# UV Manager Monorepo (local fork)

Local fork of `BaZz.uv-manager` 1.4.0 (MIT), created from the VSIX source snapshot shipped in the extension. Not upstreamed and not intended for the Marketplace.

The extension is a VS Code extension that wraps the `uv` CLI and manages independent uv projects in a single workspace. It must stay **generic**: no repository names, paths, or assumptions from any particular project belong in `src/`.

## Documentation map

- `readme.md` — user-facing overview, installation, commands, settings
- `docs/architecture.md` — components, project resolution, webview protocol, data flows
- `docs/project-discovery.md` — discovery algorithm, settings, glob syntax, active-project selection
- `docs/health-and-locking.md` — health pipeline, lock checks, drift semantics, preview lockfiles
- `docs/development.md` — build/test/package/install instructions and troubleshooting

## Layout

- `src/projectDiscovery.ts` — pure project discovery/selection helpers (unit-tested)
- `src/projects.ts` — `ProjectManager`: workspace project list, active project, pin/auto-follow state, discovery settings
- `src/lockHealth.ts` — pure lock freshness evaluation (unit-tested)
- `src/healthSummary.ts` — pure per-project health summary (unit-tested)
- `src/scriptTask.ts` — pure script task label/detail formatting (unit-tested)
- `src/venvPaths.ts` — pure venv site-packages lookup (unit-tested)
- `src/extension.ts` — activation, commands, project/script/status wiring
- `src/uvSidebarProvider.ts` — sidebar/Environment Explorer webview (HTML/CSS/JS inline) and message handling
- `src/uvRunner.ts` — spawning uv, reading packages/venvs/health, project-scoped helper APIs
- `src/scripts.ts` — scripts service and `uv-monorepo` task provider
- `src/depHints.ts` — pyproject/PEP 723 dependency hints, hover, completions, bump actions
- `src/pep723.ts`, `src/runCodeLens.ts`, `src/initSync.ts` — CodeLens/commands
- `src/statusBar.ts`, `src/shell.ts`, `src/pythonInterop.ts` — status bar, shell quoting/activation, Python extension interop
- `webview/` — D3 webview sources (`viz.js`, `viz.css`) bundled into `dist/webview/`
- `media/`, `syntaxes/`, `snippets/`, `language-configuration/` — static extension assets
- `src/test/` — unit tests (bundled by esbuild, run with Node's test runner; no VS Code needed)

## Build and test

```powershell
npm install
npm run check-types
npm run lint
npm run test:unit
npm run compile        # writes dist/ (git-ignored)
npm run package:vsix   # writes uv-manager-monorepo-1.4.0.vsix (git-ignored)
```

- `npm run test:unit` runs pure unit tests from `src/test/*.test.ts` via `scripts/test-unit.mjs` (the upstream shell glob was broken on Windows).
- For new behavior, prefer TDD: add a failing test for pure logic first, then implement.
- Launch with the "Run Extension" `.vscode/launch.json` configuration, or install the built VSIX (see `docs/development.md`).

## Extension contract / conventions

- IDs are namespaced to avoid colliding with upstream `BaZz.uv-manager` and `the0807.uv-toolkit`:
  - commands: `uvMonorepo.*`
  - sidebar container: `uv-monorepo-sidebar`; view: `uvMonorepoPackages`
  - settings: `uvMonorepo.*` (e.g. `uvMonorepo.pypiUrl`, `uvMonorepo.discovery.*`)
  - task type / provider: `uv-monorepo`
  - product icon: `uv-monorepo-run`
  - state keys: `uvMonorepo.selectedProject.v1`, `uvMonorepo.followActiveEditor.v1`, `uvMonorepo.runHistory.v1`, `uvMonorepo.pypiCache.v1`
- Project roots come from `ProjectManager`:
  - `getActiveRoot()` / `getActiveProject()` for project-wide commands and sidebar views
  - `projectForPath(fsPath)` / `rootForPath(fsPath)` for file-scoped features (dependency hints, CodeLens, PEP 723, run current file)
  - Do **not** reintroduce `vscode.workspace.workspaceFolders[0]` as the project root; the only allowed fallbacks are explicit legacy fallbacks inside `projectDiscovery.ts` (`discoverUvProjects` fallback entry) and `ScriptsService.resolveTask` for user-supplied task definitions lacking a `root`.
- `discoverUvProjects(workspaceFolders, { maxDepth, exclude })` is pure and tested. `ProjectManager` reads `uvMonorepo.discovery.maxDepth` / `uvMonorepo.discovery.exclude` and refreshes when configuration or `pyproject.toml` files change.
- `getProjectHealth(root)` runs `uv lock --check` in the project root and combines it with `lockHealth.ts` (`evaluateLockStatus`). Preview lockfiles may use `requires-preview-features = ["lock-without-metadata"]` and omit `[package.metadata]`; never infer staleness from missing `requires-dist` metadata when `uv lock --check` passes.
- Health drift only counts packages reachable from project roots through unconditional lock edges; locked total vs installed/in-sync count are intentionally different (see `docs/health-and-locking.md`).
- `ScriptsService` takes a project list accessor; the webview lists scripts for the active project root while the task provider exposes all project scripts (`entry.root` drives cwd and task labels via `scriptTask.ts`).
- `findSitePackagesInVenv` (`venvPaths.ts`) checks `Lib/site-packages` before `lib/<python>/site-packages`; this matters on case-insensitive filesystems (Windows).
- Webview messages carrying project data include `root` (or `allHealth` uses a monotonically increasing `seq`) and the webview ignores stale responses for another project. Keep this pattern when adding new messages.
- Terminal commands use a per-project terminal name and `cwd`; `runUvCommand(args, terminal?, root?)` changes directory to the project root before running `uv` and activates the project venv once per terminal/project.
- Settings/command titles are shown as `UV Monorepo: ...`; `readme.md` documents the user-facing surface.

## Common pitfalls

- `uv` preview lockfile format (`lock-without-metadata`) has no `[package.metadata] requires-dist`: compare via `uv lock --check` not parser output alone.
- On Windows, `path.join(venv, "lib")` exists because it matches `Lib`; check `Lib/site-packages` explicitly.
- When the active project changes, the webview resets per-project state; avoid recomputing all-projects health on active-editor switches (provider caches project list key and only requests `allHealth` when the project list changes or health is refreshed).
- Keep `package.json` command IDs, `src/extension.ts` registrations, `src/uvSidebarProvider.ts` message command IDs, status bar commands, CodeLens commands, and `depHints` links in sync (`uvMonorepo.*`).
