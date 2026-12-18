# Change Log

All notable changes to the "uv-manager-monorepo" extension will be documented in this file.

Check [Keep a Changelog](http://keepachangelog.com/) for recommendations on how to structure this file.

## [Unreleased]

- Forked from BaZz.uv-manager 1.4.0 (MIT); local monorepo fork, not upstreamed
- Namespaced command/view/task/config IDs under `uvMonorepo` / `uv-monorepo` so the fork can coexist with upstream UV extensions
- Monorepo support: discovers independent uv projects (workspace folders and nested pyproject.toml), project selector with auto-follow active editor or pinned selection, and per-project scoping for health, packages, venvs, python, scripts, commands and terminals
- Project health now uses `uv lock --check` per project, fixing false warnings for preview lockfiles without metadata
- `uvMonorepo.selectProject` command
- All-projects health overview in the Actions tab with per-project status/Python/sync summary
- Discovery settings: `uvMonorepo.discovery.maxDepth` and `uvMonorepo.discovery.exclude`
- Project-aware script task labels and task details in multi-project workspaces

## [1.4.0]

- Scripts tab with run history (D3 timeline, sparklines), task provider `uv`
- PEP 723 CodeLens: run, add/remove dependency, lock; *Add Inline Script Metadata* command
- Dependency inlay hints, hover, bump quick fixes and completion (pyproject.toml + script blocks)
- TOML grammar with PEP 508 highlighting; PEP 723 block highlighting in Python
- Settings: `uv.dependencyHints.enabled`, `uv.dependencyHints.checkLatest`, `uv.pypiUrl`
- Unit tests for parsers (`npm run test:unit`)

## [1.3.0]

- Theme-matched colours everywhere (charts.* tokens, live theme switching)
- Editor-panel explorer uses editor background
- High-contrast theme support
- `$(uv-run)` product icon for the Run button and CodeLens (theme-tinted)
- Fix health pipeline crash when refreshed while the Actions tab is hidden

## [1.2.0]

- Project health pipeline (D3) on the Actions tab with click-to-fix
- Lock-vs-installed drift bar with per-package list
- Recommended-action banner and badge
- Auto-refresh health on pyproject.toml / uv.lock / .python-version / venv changes
- Searchable, keyboard-navigable actions with command preview + copy, recents, collapsible groups
- `uv.sync` accepts `{ direct: true }` to skip the picker

## [1.1.0]

- Interactive D3 dependency graph view in the Packages tab
- Python-logo interpreter matrix in the Python tab (click to install / pin)
- Venv anatomy sunburst + heaviest-packages list in the Venvs tab
- `UV: Open Environment Explorer` command opens the visualisations in an editor tab
- Fix `Python ?` on venv cards for uv-created venvs
- PEP 503 name normalisation for dependency matching

## [Unreleased]

- Initial release