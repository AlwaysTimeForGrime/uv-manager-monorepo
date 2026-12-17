import * as vscode from "vscode";
import { compareVersions, isPrerelease, normalizeName } from "./deps";

// ---------------------------------------------------------------------------
// Minimal PyPI JSON-API client with a two-level cache (memory + globalState),
// a small concurrency limit and silent failure for private/offline indexes.
// ---------------------------------------------------------------------------

export interface PypiInfo {
	name: string;
	latest: string;
	summary: string;
	homepage: string;
	requiresPython: string;
	/** ISO date of the latest release's first upload. */
	released: string;
	/** Non-yanked versions, newest first (capped). */
	versions: string[];
	notFound?: boolean;
	fetchedAt: number;
}

const TTL = 3 * 60 * 60 * 1000; // 3 h
const STORE_KEY = "uvMonorepo.pypiCache.v1";
const MAX_STORED = 600;

export class PypiClient {
	private readonly mem = new Map<string, PypiInfo>();
	private readonly inflight = new Map<string, Promise<PypiInfo | null>>();
	private readonly queue: (() => void)[] = [];
	private active = 0;
	private persistTimer: ReturnType<typeof setTimeout> | undefined;
	private readonly _onDidUpdate = new vscode.EventEmitter<string>();
	/** Fires with the normalised package name whenever fresh info arrives. */
	readonly onDidUpdate = this._onDidUpdate.event;

	constructor(private readonly store: vscode.Memento) {
		const saved = store.get<Record<string, PypiInfo>>(STORE_KEY) ?? {};
		for (const [k, v] of Object.entries(saved)) {
			this.mem.set(k, v);
		}
	}

	private get base(): string {
		return (vscode.workspace.getConfiguration("uvMonorepo").get<string>("pypiUrl") || "https://pypi.org").replace(/\/+$/, "");
	}

	/** Cached info without triggering a request (undefined = unknown yet). */
	peek(name: string): PypiInfo | undefined {
		return this.mem.get(normalizeName(name));
	}

	/** Cached info if fresh, otherwise fetch (deduplicated). Never throws. */
	get(name: string): Promise<PypiInfo | null> {
		const key = normalizeName(name);
		const hit = this.mem.get(key);
		if (hit && Date.now() - hit.fetchedAt < TTL) {
			return Promise.resolve(hit.notFound ? null : hit);
		}
		const running = this.inflight.get(key);
		if (running) {
			return running;
		}
		const p = this.schedule(() => this.fetchInfo(key)).finally(() => this.inflight.delete(key));
		this.inflight.set(key, p);
		return p;
	}

	/** Fire-and-forget fetch for everything not cached yet. */
	prefetch(names: string[]) {
		for (const n of names) {
			const hit = this.mem.get(normalizeName(n));
			if (!hit || Date.now() - hit.fetchedAt >= TTL) {
				void this.get(n);
			}
		}
	}

	private schedule<T>(fn: () => Promise<T>): Promise<T> {
		return new Promise<T>((resolve, reject) => {
			const run = () => {
				this.active++;
				fn().then(resolve, reject).finally(() => {
					this.active--;
					this.queue.shift()?.();
				});
			};
			if (this.active < 6) {
				run();
			} else {
				this.queue.push(run);
			}
		});
	}

	private async fetchInfo(key: string): Promise<PypiInfo | null> {
		const ctrl = new AbortController();
		const timer = setTimeout(() => ctrl.abort(), 8000);
		try {
			const res = await fetch(`${this.base}/pypi/${encodeURIComponent(key)}/json`, {
				headers: { Accept: "application/json", "User-Agent": "uv-manager-vscode" },
				signal: ctrl.signal,
			});
			if (res.status === 404) {
				this.remember(key, { name: key, latest: "", summary: "", homepage: "", requiresPython: "", released: "", versions: [], notFound: true, fetchedAt: Date.now() });
				return null;
			}
			if (!res.ok) {
				return null; // transient: don't cache
			}
			const j: any = await res.json();
			const releases: Record<string, any[]> = j.releases ?? {};
			const versions = Object.keys(releases)
				.filter((v) => (releases[v] ?? []).length === 0 || releases[v].some((f) => !f.yanked))
				.sort((a, b) => compareVersions(b, a));
			const latest: string = j.info?.version || versions.find((v) => !isPrerelease(v)) || versions[0] || "";
			const urls = j.info?.project_urls ?? {};
			const info: PypiInfo = {
				name: j.info?.name || key,
				latest,
				summary: j.info?.summary || "",
				homepage: j.info?.home_page || urls.Homepage || urls.homepage || urls.Source || urls.Repository || "",
				requiresPython: j.info?.requires_python || "",
				released: (releases[latest]?.[0]?.upload_time_iso_8601 || releases[latest]?.[0]?.upload_time || "").slice(0, 10),
				versions: versions.slice(0, 80),
				fetchedAt: Date.now(),
			};
			this.remember(key, info);
			return info;
		} catch {
			return null; // offline, proxy, timeout — stay quiet
		} finally {
			clearTimeout(timer);
		}
	}

	private remember(key: string, info: PypiInfo) {
		this.mem.set(key, info);
		this._onDidUpdate.fire(key);
		clearTimeout(this.persistTimer);
		this.persistTimer = setTimeout(() => {
			const entries = [...this.mem.entries()].sort((a, b) => b[1].fetchedAt - a[1].fetchedAt).slice(0, MAX_STORED);
			void this.store.update(STORE_KEY, Object.fromEntries(entries));
		}, 2000);
	}

	dispose() {
		clearTimeout(this.persistTimer);
		this._onDidUpdate.dispose();
	}
}

// ---------------------------------------------------------------------------
// Package-name index for autocomplete. PyPI has no search API, so names come
// from (best first): the lockfile, the venv, uv's own cache (every package you
// have ever downloaded), and a list of the most-downloaded PyPI projects.
// ---------------------------------------------------------------------------

export interface NameEntry {
	name: string;
	source: "installed" | "locked" | "cache" | "popular";
	detail: string;
	rank: number;
}

const POPULAR_URL = "https://hugovk.github.io/top-pypi-packages/top-pypi-packages.min.json";
const POPULAR_TTL = 7 * 24 * 60 * 60 * 1000;

export async function loadPopularPackages(storageDir: vscode.Uri): Promise<{ project: string; download_count: number }[]> {
	const file = vscode.Uri.joinPath(storageDir, "top-pypi-packages.json");
	try {
		const stat = await vscode.workspace.fs.stat(file);
		if (Date.now() - stat.mtime < POPULAR_TTL) {
			return JSON.parse(Buffer.from(await vscode.workspace.fs.readFile(file)).toString("utf8"));
		}
	} catch {
		/* not cached yet */
	}
	try {
		const ctrl = new AbortController();
		const t = setTimeout(() => ctrl.abort(), 15000);
		const res = await fetch(POPULAR_URL, { signal: ctrl.signal });
		clearTimeout(t);
		if (!res.ok) {
			throw new Error(String(res.status));
		}
		const j: any = await res.json();
		const rows: { project: string; download_count: number }[] = (j.rows ?? j).map((r: any) => ({ project: r.project, download_count: r.download_count }));
		await vscode.workspace.fs.createDirectory(storageDir);
		await vscode.workspace.fs.writeFile(file, Buffer.from(JSON.stringify(rows)));
		return rows;
	} catch {
		// Fall back to a stale copy if we have one
		try {
			return JSON.parse(Buffer.from(await vscode.workspace.fs.readFile(file)).toString("utf8"));
		} catch {
			return [];
		}
	}
}
