# Development

## Prerequisites

- Node.js + npm (developed with Node 26, npm 12)
- [uv](https://github.com/astral-sh/uv) on `PATH` for running/testing the extension against real projects
- VS Code, VS Code Insiders, or Devin Next for manual testing

## Setup

```powershell
cd C:\Projects\uv-manager-monorepo
npm install
```

If npm reports blocked install scripts for `esbuild`, the package still works through its platform binary; if not, approve/run the blocked install scripts or reinstall with your npm's policy allowing them.

## Scripts

| Command | Purpose |
|---|---|
| `npm run check-types` | TypeScript type check (`tsc --noEmit`) |
| `npm run lint` | ESLint over `src` |
| `npm run test:unit` | Bundle and run pure unit tests (`scripts/test-unit.mjs`) |
| `npm run compile` | Type-check + lint + esbuild into `dist/` |
| `npm run watch` | Watch esbuild + tsc during development |
| `npm run package` | Type-check + lint + production esbuild |
| `npm run package:vsix` | Build and package `uv-manager-monorepo-1.4.0.vsix` |
| `npm run build:icons` | Rebuild icon font from SVGs (only when changing icons) |

`scripts/test-unit.mjs` bundles `src/test/*.test.ts` with esbuild and runs them with Node's built-in test runner (`node --test`). No VS Code host is needed for those tests. Add pure modules under `src/` and tests under `src/test/`; the runner picks up all `*.test.ts` files automatically.

## Running the extension locally

### Extension Development Host (fast iteration)

Open `C:\Projects\uv-manager-monorepo` in VS Code / Devin Next and press **F5** (config `Run Extension` in `.vscode/launch.json`). This launches an Extension Development Host loading the repo directly. Note: if another copy of the extension (upstream `BaZz.uv-manager` or an installed fork VSIX) is enabled, disable it in the dev host as well to avoid duplicate UI/commands, even though IDs are namespaced.

### Install the VSIX (closest to real usage)

```powershell
npm run package:vsix
```

Universal VSIX output: `C:\Projects\uv-manager-monorepo\uv-manager-monorepo-1.4.0.vsix`.

```powershell
# VS Code
code --install-extension C:\Projects\uv-manager-monorepo\uv-manager-monorepo-1.4.0.vsix --force

# VS Code Insiders
code-insiders --install-extension C:\Projects\uv-manager-monorepo\uv-manager-monorepo-1.4.0.vsix --force

# Devin Next (Windows)
& "C:\Users\ubuntu\AppData\Local\Programs\Devin Next\bin\devin-desktop-next.cmd" `
  --install-extension C:\Projects\uv-manager-monorepo\uv-manager-monorepo-1.4.0.vsix --force
```

Devin Next has been observed to hot-swap the extension after `--install-extension`; if not, reload the window. Uninstall with `--uninstall-extension cerberus.uv-manager-monorepo`.

## ID namespace reference

| Thing | Value |
|---|---|
| Extension ID | `cerberus.uv-manager-monorepo` |
| Command IDs | `uvMonorepo.*` |
| Sidebar container | `uv-monorepo-sidebar` (title **UV Monorepo**) |
| Sidebar view | `uvMonorepoPackages` |
| Settings | `uvMonorepo.*` |
| Task type / provider | `uv-monorepo` |
| Product icon | `uv-monorepo-run` |
| Workspace state keys | `uvMonorepo.selectedProject.v1`, `uvMonorepo.followActiveEditor.v1`, `uvMonorepo.runHistory.v1`, `uvMonorepo.pypiCache.v1` |

Upstream IDs (`uv.*`, `uv-sidebar`, `uvPackages`, task type `uv`, icon `uv-run`, settings `uv.*`) are intentionally not used, so the fork can coexist with `BaZz.uv-manager` and `the0807.uv-toolkit`.

## Packaging notes

- `.vscodeignore` excludes `src/`, `webview/`, `scripts/`, `out/`, `docs/`, maps, AGENTS.md, lockfiles, and build config from the VSIX; `dist/` and static assets are included.
- `package:vsix` uses `vsce package --allow-missing-repository` because this fork has no public repository URL.
- `LICENSE.txt` is the original MIT license; keep attribution when modifying.

## Troubleshooting

- **Health shows all packages missing / 0 match on Windows**: this was caused by `findSpInVenv` checking lowercase `lib` first on a case-insensitive filesystem. Fixed by `findSitePackagesInVenv` checking `Lib/site-packages` first (`src/venvPaths.ts`, tested).
- **False "pyproject.toml changed since last lock" with `lock-without-metadata` lockfiles**: fixed by `evaluateLockStatus` using `uv lock --check` (`src/lockHealth.ts`, tested). Do not rely on `requires-dist` metadata alone.
- **Project missing from selector**: check that its `pyproject.toml` is within `uvMonorepo.discovery.maxDepth`, not inside the built-in skip dirs (`.venv`, `node_modules`, `dist`, `build`, …), and not matched by `uvMonorepo.discovery.exclude`. Hidden directories (starting with `.`) are not scanned.
- **Wrong project in sidebar**: check whether the project selector is pinned or set to Auto (follow active editor). Clicking an All-projects row pins that project; choosing Auto returns to following.
- **Terminal commands running in wrong folder**: commands use a per-project terminal (`UV: <folder>`) and prefix `cd`/`Set-Location` with the project root. Check the active project selector first.
- **Unit tests show 0 tests**: ensure you are using `npm run test:unit` (the custom `scripts/test-unit.mjs` handles Windows glob expansion).
- **vsce fails on README links**: relative links in `readme.md` are fine with `--allow-missing-repository` as long as targets exist in the repo; if packaging complains, check `.vscodeignore`.
