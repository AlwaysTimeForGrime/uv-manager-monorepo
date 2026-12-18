# UV Manager Monorepo (local fork)

Local fork of `BaZz.uv-manager` 1.4.0 (MIT), created from the VSIX source snapshot shipped in the extension. Not upstreamed and not intended for the Marketplace.

## Layout

- `src/projectDiscovery.ts` — pure project discovery/selection helpers (unit-tested)
- `src/projects.ts` — `ProjectManager`: workspace project list, active project, pin/auto-follow state
- `src/lockHealth.ts` — pure lock freshness evaluation (unit-tested)
- `src/healthSummary.ts` — pure per-project health summary (unit-tested)
- `src/scriptTask.ts` — pure script task label/detail formatting (unit-tested)
- `src/venvPaths.ts` — pure venv site-packages lookup (unit-tested)
- `src/extension.ts`, `src/uvSidebarProvider.ts`, `src/uvRunner.ts` — VS Code wiring, webview, and uv execution
- `src/` — extension TypeScript sources bundled by esbuild into `dist/extension.js`
- `webview/` — D3 webview sources (`viz.js`, `viz.css`) bundled into `dist/webview/`
- `media/`, `syntaxes/`, `snippets/`, `language-configuration/` — static extension assets
- `src/test/` — unit tests (run with `npm run test:unit`)

## Build and test

```powershell
npm install
npm run check-types
npm run lint
npm run compile
npm run test:unit
```

`npm run compile` writes `dist/` (git-ignored); use `npm run watch` during development. Launch with the VS Code "Run Extension" configuration in `.vscode/launch.json`.

## Fork notes

- IDs are namespaced to avoid colliding with upstream `BaZz.uv-manager` and `the0807.uv-toolkit`:
  - commands: `uvMonorepo.*`
  - sidebar container: `uv-monorepo-sidebar`; view: `uvMonorepoPackages`
  - settings: `uvMonorepo.*` (e.g. `uvMonorepo.pypiUrl`)
  - task type / provider: `uv-monorepo`
  - product icon: `uv-monorepo-run`
- Project roots now come from `ProjectManager` (`getActiveRoot()` for project-wide commands, `projectForPath()` / `rootForPath()` for file-scoped features such as dependency hints, CodeLens and scripts). Do not reintroduce `workspaceFolders[0]` assumptions.
- `getProjectHealth(root)` runs `uv lock --check` in the project root and combines it with `lockHealth.ts`; preview lockfiles may use `requires-preview-features = ["lock-without-metadata"]` and omit `[package.metadata]`.
- `ScriptsService` takes a project list accessor and filters entries by active project root for the webview while exposing all projects as VS Code tasks.
- Keep discovery and health logic generic: no names or paths from any particular repository belong in `src/`.
- Discovery settings `uvMonorepo.discovery.maxDepth` and `uvMonorepo.discovery.exclude` are read by `ProjectManager`; `discoverUvProjects` accepts `maxDepth`/`exclude` options.
- The Actions tab's all-projects health card uses `getProjectsHealth()` (`uvRunner.ts`) + `summarizeHealth()` (`healthSummary.ts`).
