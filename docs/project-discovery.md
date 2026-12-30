# Project discovery and active-project selection

This fork treats each Python Environments project containing a `pyproject.toml` as an independent uv project.

`PythonEnvsBridge` (`src/pythonEnvs.ts`) reads projects from `api.getPythonProjects()` and maps them with `projectsFromEnvs()` (`src/envsMap.ts`, unit-tested). When the Python Environments API is unavailable, `ProjectManager` falls back to the pure filesystem scan in `src/projectDiscovery.ts` (`discoverUvProjects`).

## Discovery (Python Environments mode)

In the normal path, the project list comes from the Python Environments extension:

- Each workspace folder is a project by default; folders with a `pyproject.toml` become uv projects.
- Nested projects are supported by adding them through the Python Environments panel (**Auto find** / **Add Python Project**); they then appear as normal projects here.
- Project order follows the Python Environments project list; overlapping roots are deduplicated (case-insensitive on Windows).
- If no tracked project has a `pyproject.toml`, the first project is kept with `hasPyproject: false` as a fallback for `uv init`.
- Environment selection comes from `api.getEnvironment(uri)`; changing a project environment uses `api.setEnvironment(uri, env)` (with the interpreter-setting fallback only if that fails).
- Terminals are created through `api.createTerminal(env, ...)`, Python files run through `api.runInDedicatedTerminal(...)`, and script tasks receive `.env` overrides from `api.getEnvironmentVariables(uri)`.

## Fallback discovery algorithm

When Python Environments is unavailable, for each workspace folder (from `vscode.workspace.workspaceFolders`, in order):

1. Start at the workspace folder root at depth `0`.
2. If the directory contains `pyproject.toml`, record it as a project (name = `[project].name` from `pyproject.toml`, else directory basename).
3. If depth is less than `maxDepth`, list child directories (sorted by name) and descend into each non-symlink directory unless:
   - its name is in the default skip set:
     `.git`, `.hg`, `.svn`, `.venv`, `venv`, `env`, `.env`, `virtualenv`, `__pycache__`, `node_modules`, `site-packages`, `dist`, `build`, `out`, `target`, `.next`, `.nuxt`, `.svelte-kit`, `.tox`, `.nox`, `.mypy_cache`, `.pytest_cache`, `.ruff_cache`, `.pyre`, `.pytype`, `.idea`, `.vscode`, `.vs`, `coverage`, `htmlcov`, `_build`
   - its name starts with `.` (hidden directories)
   - its name or workspace-relative path matches a user exclude pattern (`uvMonorepo.discovery.exclude`).

The scan is bounded by `maxDepth` (default `4`, clamped to `0–10` by `ProjectManager`). `maxDepth = 0` checks only the workspace folder roots.

### Multiple workspace folders and deduplication

- Workspace folder order determines project order. Each folder is scanned; duplicate project roots (same path, case-insensitive on Windows) are recorded once.
- This handles both common layouts:
  - **Multi-root workspace**: `api/`, `bench/`, `inference/` added as workspace folders – each has a root `pyproject.toml`.
  - **Single-root monorepo**: open the repository root – nested `api/pyproject.toml`, `bench/pyproject.toml`, etc. are discovered by the bounded scan.
- Combining both (root folder plus child project folders as workspace folders) works: overlapping roots are deduplicated and the root folder without a `pyproject.toml` is not added unless nothing else is found.

### Fallback

If no `pyproject.toml` is found in any workspace folder, `discoverUvProjects` returns the **first workspace folder** with `hasPyproject: false`. This preserves upstream single-project behavior (`uv init`, status bar Init button, health showing missing pyproject). If there are no workspace folders, the project list is empty.

## Settings

### `uvMonorepo.discovery.maxDepth`

- Type: number, default `4`, minimum `0`, maximum `10`.
- Non-finite values fall back to `4`; decimals are floored; values are clamped.

### `uvMonorepo.discovery.exclude`

- Type: array of strings, default `[]`.
- Matched against directory names and workspace-relative paths during the nested scan.
- Glob support: `*` (any characters except `/`), `**` (any characters including `/`), `?` (single non-`/` character). Everything else is literal (regex metacharacters escaped).
- Patterns without `/` match a directory basename anywhere in the tree (e.g. `examples` skips `examples/` and `packages/examples/`).
- Patterns with `/` match the workspace-relative path, with or without a trailing slash (e.g. `**/fixtures/**`, `tools/legacy/*`).
- Empty/whitespace patterns are ignored.
- Matching is applied to directories only (files are never scanned for nested projects).

Examples:

```jsonc
{
  "uvMonorepo.discovery.maxDepth": 5,
  "uvMonorepo.discovery.exclude": [
    "examples",
    "**/fixtures/**",
    "tools/legacy/*",
    "vendor/*"
  ]
}
```

Changing either setting triggers `ProjectManager` to rescan (debounced 200 ms) and fire its change event; the sidebar selector and all-projects health card update accordingly.

## Active project resolution

Pure resolution lives in `resolveActiveProject(projects, state)`:

State:
- `followActiveEditor: boolean` (persisted under `uvMonorepo.followActiveEditor.v1`, default `true`)
- `selectedRoot?: string` (persisted under `uvMonorepo.selectedProject.v1`)
- `editorPath?: string` (current active editor's file path)

Algorithm:
1. If there are no projects → `undefined`.
2. Find `byRoot` = project matching `selectedRoot` (normalized/case-insensitive on Windows).
3. If `followActiveEditor` is **false** and `byRoot` exists → return `byRoot` (pinned selection).
4. If `followActiveEditor` is **true** and `editorPath` is provided:
   - `projectForPath(projects, editorPath)` returns the deepest project whose root contains the file (longest root path wins; sibling prefix checks use path-relative containment, not string prefix).
   - If found → return it.
5. If `byRoot` exists → return it (fallback when the active editor is outside all projects).
6. Return the first project.

`ProjectManager` handles:
- `onDidChangeActiveTextEditor` → `handleActiveEditor()` only when in auto mode; fires `onDidChange` when the resolved project changes.
- `selectProject(root)` → sets `followActiveEditor = false`, persists both keys, resolves active, fires `onDidChange` (sidebar/pinned row switch).
- `followEditor()` → sets `followActiveEditor = true`, persists, resolves from current editor (fallback selected/first), fires `onDidChange`.
- `refresh()` → rediscover projects using current settings; if the pinned `selectedRoot` no longer exists it is cleared and selection falls back; fires `onDidChange` when the project list or active project changes.

### UI behavior

- Sidebar project selector shows **Auto (follow active editor)** + each project when more than one project exists; hidden for a single project.
- Choosing a project pins it; choosing Auto resumes following.
- The **All projects** health card lists every project; clicking a row sends `selectProject` (pins it).
- `uvMonorepo.selectProject` command opens a QuickPick with Auto + projects (or can be called with a root string / `null` for Auto).

## Adding or changing discovery behavior

- Keep pure logic in `projectDiscovery.ts` and cover it with tests in `src/test/projectDiscovery.test.ts`.
- `ProjectManager.refresh()` is the only place that reads `uvMonorepo.discovery.*`; pass options into `discoverUvProjects`.
- Do not add project-name/layout specific rules (e.g. hardcoded `api`, `bench`, `inference`); the extension must work for any uv monorepo.
