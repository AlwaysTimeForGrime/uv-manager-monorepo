# Project health, lock freshness, and drift

Health is computed by `getProjectHealth(root)` in `src/uvRunner.ts`; pure pieces live in `src/lockHealth.ts` (`evaluateLockStatus`), `src/healthSummary.ts` (`summarizeHealth`), and `src/venvPaths.ts` (`findSitePackagesInVenv`). The UI renders the pipeline in the Actions tab's **Project Health** card and the compact **All projects** card above it.

## Pipeline stages

```
uv ──▶ pyproject.toml ──▶ uv.lock ──▶ .venv
```

1. **uv** — `uv --version`, cached for 60 seconds (`_uvVersionCache`). Status `ok` when a version is returned, `error` otherwise. Recommendation `installUv` when missing.
2. **pyproject.toml** — file read and parsed with a minimal regex TOML reader: `[project].name`, `version`, `requires-python`, and the `dependencies = [...]` array. Missing → status `missing`, recommendation `init` ("No pyproject.toml in this workspace").
3. **uv.lock** — see below.
4. **.venv** — `findVenvPath(root)` finds a venv under the project root (`.venv`, `venv`, `env`, `.env`, or any direct child directory containing `pyvenv.cfg`). An ambient `VIRTUAL_ENV` is only used when it resolves inside the project root, so one project's environment never leaks into another. Reads `pyvenv.cfg` for the Python version and compares it with `.python-version` (`pythonMismatch` → recommendation `createVenv`).

Recommendation priority (the first applicable becomes the banner/badge):

1. uv not installed → `installUv`
2. pyproject missing → `init`
3. uv.lock missing → `lock`
4. uv.lock stale (`status === "warn"`) → `lock`
5. venv missing → `sync`
6. Python version mismatch vs `.python-version` → `createVenv`
7. drift present → `sync`
8. otherwise `null` (healthy)

## Lock freshness: `uv lock --check`

`getProjectHealth` runs `uv lock --check` in the project root when `uv.lock` exists and `pyproject.toml` parsed successfully:

- exit 0 → `lockCheck = "ok"`
- non-zero → `lockCheck = "stale"`

`evaluateLockStatus({ lockExists, lockCheck, declared, rootRequiresDist })` then decides:

| Condition | Result |
|---|---|
| `lockExists === false` | `status: "missing"` |
| `lockCheck === "ok"` | `status: "ok"`, no diffs |
| `lockCheck === "stale"` and root metadata has `requires-dist` | `status: "warn"` with added/removed/changed names and reason `pyproject.toml changed since last lock (N dependencies)` when diffs exist |
| `lockCheck === "stale"` and no metadata/diffs | `status: "warn"`, reason `uv.lock is out of date with pyproject.toml` |

### Why `uv lock --check` matters (preview lockfiles)

Modern uv versions can write preview lockfiles with:

```toml
requires-preview-features = ["lock-without-metadata"]
```

These lockfiles omit `[package.metadata]` / `requires-dist` for every package (including the project root). A parser that compares `pyproject.toml` dependencies to `requires-dist` then sees an empty metadata set and reports misleading "changed since last lock" warnings even when the lockfile is perfectly current. Upstream UV Manager did exactly that. This fork uses `uv lock --check` as the source of truth (it understands preview features) and only uses `requires-dist` metadata to name changed dependencies when it is present.

`readLock()` still parses `[[package]]` blocks for package counts, dependency edges (`dependencies` / dev-dependencies), source kind (`virtual`/`editable` roots vs third-party registry packages), and optional `requires-dist` metadata.

## Lock vs installed drift

When a venv exists, health reads installed distributions directly from `.dist-info/METADATA` files using `readSitePackages(sitePackages)` (pure fs reads; no `pip list` subprocess). `findSitePackagesInVenv(venv)` checks:

1. `<venv>/Lib/site-packages` (Windows layout) **first**
2. `<venv>/lib/<python>/site-packages` (POSIX layout)

Checking Windows layout first matters on case-insensitive filesystems: `path.join(venv, "lib")` resolves to `Lib` on Windows, so the old `lib`-first logic looked for `Lib/<entry>/site-packages` and returned null, causing every installed package to look missing. This is covered by `src/test/venvPaths.test.ts`.

Package names are PEP 503-normalized (`typing_extensions` == `typing-extensions`).

### What is counted as drift

`lockMap`: all non-virtual/editable packages in `uv.lock`, mapping normalized name → set of locked versions.

`roots`: packages in the lock whose `source` contains `virtual` or `editable` (the project root). The `required` set is computed by traversing dependency edges (`dependencies` and dev-dependencies) from the roots, skipping edges with a marker (`cond = true`). When roots exist, `strict = true`.

Drift entries:

- **missing**: locked package reachable from the project root through unconditional edges (`required.has(name)`) but not installed. With no roots found (`strict = false`), all locked-but-uninstalled packages are reported.
- **changed**: installed package whose version is not in the locked version set.
- **in sync**: installed package whose version matches a locked version.
- **extra**: installed package not in `lockMap` and not the project package itself.

Conditional/optional/platform/other-Python packages in the lock are not reachable via unconditional edges, so they are neither "missing" nor "in sync". This is why the pipeline's lock count and the drift bar intentionally differ:

- **locked** = every third-party package in `uv.lock` (`health.lock.packages`)
- **in sync / total** = `drift.inSync / (inSync + changed + missing + extra)`

Example from a real monorepo project on Python 3.14/Windows:

```
uv.lock: 346 locked  (all resolution markers/platforms/extras)
installed: 283 in sync, 0 missing, 0 changed, 0 extra → 283/283 match
```

A non-zero `changed`/`missing`/`extra` marks the venv stage as `warn` and recommends `sync`.

## All-projects health overview

`getProjectsHealth(projects)` runs `getProjectHealth` sequentially for each discovered project and maps each result through `summarizeHealth()`:

```ts
{
  status: "ok" | "warn",
  reason: string,       // recommended.reason or "Environment matches uv.lock"
  python: string,       // venv Python version, e.g. "3.11"
  inSync: number,
  total: number
}
```

plus `root` and `name`. Failures are reported as `status: "warn", reason: "Health check failed"`.

The provider sends this as an `allHealth` message with a monotonically increasing `seq`; the webview ignores older responses. The all-projects card is only shown when more than once project exists. To avoid spawning `uv lock --check` processes for every project on every active-editor switch, the provider only requests `allHealth` when the project list changes, on initial load, or when health is refreshed by the file watcher / refresh button.

## Refresh triggers

A workspace file watcher watches:

`**/{pyproject.toml,uv.lock,.python-version,pyvenv.cfg,*.dist-info/METADATA}`

Changes are debounced (600 ms) and call `_provider.refreshHealth()`, which re-sends active project health and all-projects health. Commands (sync, lock, create/delete venv, package add/remove) also call `provider.refresh()`/`statusBar.refresh()` after attempting an operation.

## Testing

- `src/test/lockHealth.test.ts` — preview lock without metadata + clean/stale `uv lock --check`; metadata diff reporting; missing lock.
- `src/test/healthSummary.test.ts` — ok/warn/missing summaries and sync counts.
- `src/test/venvPaths.test.ts` — Windows and POSIX site-packages discovery.

Keep health logic pure where possible so it stays testable without a VS Code host.
