# UV Manager Monorepo (local fork)

Local fork of `BaZz.uv-manager` 1.4.0 (MIT), created from the VSIX source snapshot shipped in the extension. Not upstreamed and not intended for the Marketplace.

## Layout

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
- Upstream hardcodes `vscode.workspace.workspaceFolders[0]` as the project root in `src/uvRunner.ts`, `src/extension.ts`, `src/uvSidebarProvider.ts`, `src/statusBar.ts`, `src/depHints.ts`, `src/pep723.ts`, and `src/scripts.ts`.
- The fork's purpose is to make all project-scoped features work across multiple independent uv projects in one workspace. When changing project handling, update all these entry points consistently.
- `uv` preview lockfiles may use `requires-preview-features = ["lock-without-metadata"]` and omit `[package.metadata]`; health parsing must handle that format.
