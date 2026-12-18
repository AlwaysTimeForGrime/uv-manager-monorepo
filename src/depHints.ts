import * as vscode from "vscode";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	DepString,
	findDependencyStrings,
	findScriptBlock,
	parseRequirement,
	compareVersions,
	bumpSpec,
	bumpKind,
	specFloor,
	specAllows,
	isPrerelease,
	normalizeName,
} from "./deps";
import { PypiClient, PypiInfo, NameEntry, loadPopularPackages } from "./pypi";
import { readLock, readSitePackages, findVenvPath, findSpInVenv, runUv } from "./uvRunner";

// ---------------------------------------------------------------------------
// Dependency intelligence for pyproject.toml and PEP 723 script blocks:
//   inlay hints (locked / latest), hover card, "bump" quick fixes, completion.
// ---------------------------------------------------------------------------

const PYPROJECT: vscode.DocumentFilter = { pattern: "**/pyproject.toml" };
const PYTHON: vscode.DocumentFilter = { language: "python" };
const SELECTOR = [PYPROJECT, PYTHON];

const cfg = () => vscode.workspace.getConfiguration("uvMonorepo");
const hintsEnabled = () => cfg().get<boolean>("dependencyHints.enabled", true);
const checkLatest = () => cfg().get<boolean>("dependencyHints.checkLatest", true);

interface DocDeps {
	deps: DepString[];
	/** Lockfile for this document: uv.lock beside pyproject, or <script>.lock. */
	lockPath: string;
	kind: "pyproject" | "script";
}

function depsFor(doc: vscode.TextDocument): DocDeps | null {
	const file = doc.uri.fsPath;
	if (path.basename(file) === "pyproject.toml") {
		return { deps: findDependencyStrings(doc.getText()), lockPath: path.join(path.dirname(file), "uv.lock"), kind: "pyproject" };
	}
	if (doc.languageId === "python") {
		const block = findScriptBlock(doc.getText());
		return block ? { deps: block.dependencies, lockPath: `${file}.lock`, kind: "script" } : null;
	}
	return null;
}

// Lockfile reads are cached by mtime — inlay hints are requested often.
const lockCache = new Map<string, { mtime: number; map: Map<string, string> }>();
function lockedVersions(lockPath: string): Map<string, string> {
	try {
		const mtime = fs.statSync(lockPath).mtimeMs;
		const hit = lockCache.get(lockPath);
		if (hit && hit.mtime === mtime) {
			return hit.map;
		}
		const map = new Map<string, string>();
		for (const p of readLock(fs.readFileSync(lockPath, "utf8"))) {
			if (!/virtual|editable/.test(p.source)) {
				map.set(normalizeName(p.name), p.version);
			}
		}
		lockCache.set(lockPath, { mtime, map });
		return map;
	} catch {
		return new Map();
	}
}

function depAt(dd: DocDeps, offset: number): DepString | undefined {
	return dd.deps.find((d) => offset >= d.start && offset <= d.end);
}

/** Position just after the closing quote(s) of a string literal. */
function afterQuote(doc: vscode.TextDocument, d: DepString): vscode.Position {
	const text = doc.getText();
	let i = d.end;
	const q = text[i];
	while (i < text.length && text[i] === q && i - d.end < 3) {
		i++;
	}
	return doc.positionAt(i);
}

/** Version the hint compares against: what's locked, else the specifier's floor. */
function currentVersion(d: DepString, locked: Map<string, string>): string {
	return (d.req && (locked.get(d.req.norm) || specFloor(d.req.spec))) || "";
}

function outdated(d: DepString, locked: Map<string, string>, info: PypiInfo | undefined): string | null {
	if (!d.req || d.req.url || !info || info.notFound || !info.latest) {
		return null;
	}
	const cur = currentVersion(d, locked);
	if (cur) {
		return compareVersions(info.latest, cur) > 0 ? info.latest : null;
	}
	// Nothing locked and no floor (e.g. "httpx<0.20"): outdated only if the spec shuts latest out.
	return d.req.spec && !specAllows(d.req.spec, info.latest) ? info.latest : null;
}

// ── Inlay hints ─────────────────────────────────────────────────────────────

class DependencyInlayHints implements vscode.InlayHintsProvider {
	private readonly _onDidChange = new vscode.EventEmitter<void>();
	readonly onDidChangeInlayHints = this._onDidChange.event;
	private timer: ReturnType<typeof setTimeout> | undefined;

	constructor(private readonly pypi: PypiClient) {
		pypi.onDidUpdate(() => {
			clearTimeout(this.timer);
			this.timer = setTimeout(() => this._onDidChange.fire(), 150);
		});
	}
	refresh() {
		this._onDidChange.fire();
	}

	provideInlayHints(doc: vscode.TextDocument, range: vscode.Range): vscode.InlayHint[] {
		if (!hintsEnabled()) {
			return [];
		}
		const dd = depsFor(doc);
		if (!dd) {
			return [];
		}
		const locked = lockedVersions(dd.lockPath);
		const wantLatest = checkLatest();
		if (wantLatest) {
			this.pypi.prefetch(dd.deps.filter((d) => d.req && !d.req.url).map((d) => d.req!.norm));
		}
		const hints: vscode.InlayHint[] = [];
		for (const d of dd.deps) {
			if (!d.req || d.req.url) {
				continue;
			}
			const pos = afterQuote(doc, d);
			if (!range.contains(pos)) {
				continue;
			}
			const lockedV = locked.get(d.req.norm);
			const info = wantLatest ? this.pypi.peek(d.req.norm) : undefined;
			const parts: vscode.InlayHintLabelPart[] = [];
			if (lockedV) {
				const p = new vscode.InlayHintLabelPart(`locked ${lockedV}`);
				p.tooltip = `${d.req.name} ${lockedV} is pinned in ${path.basename(dd.lockPath)}`;
				parts.push(p);
			}
			if (info && !info.notFound && info.latest) {
				const newer = outdated(d, locked, info);
				if (newer) {
					const cur = currentVersion(d, locked);
					const kind = cur ? bumpKind(cur, newer) : "none";
					const why = !cur ? " · excluded by spec" : kind !== "none" ? ` ${kind}` : "";
					const p = new vscode.InlayHintLabelPart(`${parts.length ? " · " : ""}↑ ${newer}${why}`);
					p.tooltip = new vscode.MarkdownString(`**${d.req.name} ${newer}** is available${info.released ? ` (released ${info.released})` : ""}.\n\nClick to bump the specifier.`);
					p.command = { title: "Bump", command: "uvMonorepo.bumpDependency", arguments: [doc.uri, d.start] };
					parts.push(p);
				} else if (lockedV || specFloor(d.req.spec)) {
					parts.push(new vscode.InlayHintLabelPart(`${parts.length ? " · " : ""}latest ✓`));
				} else {
					parts.push(new vscode.InlayHintLabelPart(`latest ${info.latest}`));
				}
			}
			if (!parts.length) {
				continue;
			}
			const hint = new vscode.InlayHint(pos, parts);
			hint.paddingLeft = true;
			hints.push(hint);
		}
		return hints;
	}
}

// ── Hover ───────────────────────────────────────────────────────────────────

class DependencyHover implements vscode.HoverProvider {
	constructor(private readonly pypi: PypiClient) {}

	async provideHover(doc: vscode.TextDocument, pos: vscode.Position): Promise<vscode.Hover | null> {
		const dd = depsFor(doc);
		const d = dd && depAt(dd, doc.offsetAt(pos));
		if (!dd || !d || !d.req) {
			return null;
		}
		const locked = lockedVersions(dd.lockPath);
		const info = checkLatest() ? await this.pypi.get(d.req.norm) : null;
		const md = new vscode.MarkdownString(undefined, true);
		md.isTrusted = { enabledCommands: ["uvMonorepo.bumpDependency"] };
		md.supportThemeIcons = true;
		md.appendMarkdown(`**${d.req.name}**${d.req.extras ? ` \`${d.req.extras}\`` : ""}`);
		if (info?.summary) {
			md.appendMarkdown(` — ${info.summary}`);
		}
		md.appendMarkdown("\n\n");
		const rows: [string, string][] = [];
		rows.push(["Specified", d.req.url ? `\`@ ${d.req.url}\`` : d.req.spec ? `\`${d.req.spec}\`` : "_any version_"]);
		const lockedV = locked.get(d.req.norm);
		rows.push(["Locked", lockedV ? `\`${lockedV}\`` : `_not in ${path.basename(dd.lockPath)}_`]);
		if (info?.latest) {
			rows.push(["Latest", `\`${info.latest}\`${info.released ? ` · ${info.released}` : ""}`]);
		}
		if (info?.requiresPython) {
			rows.push(["Python", `\`${info.requiresPython}\``]);
		}
		if (d.req.marker) {
			rows.push(["Only when", `\`${d.req.marker}\``]);
		}
		md.appendMarkdown(rows.map(([k, v]) => `${k}: ${v}`).join("  \n"));
		const newer = outdated(d, locked, info ?? undefined);
		md.appendMarkdown("\n\n");
		const links: string[] = [];
		if (newer) {
			const args = encodeURIComponent(JSON.stringify([doc.uri.toString(), d.start]));
			links.push(`[$(arrow-up) Bump to ${newer}](command:uvMonorepo.bumpDependency?${args})`);
		}
		links.push(`[$(link-external) PyPI](https://pypi.org/project/${d.req.norm}/)`);
		if (info?.homepage) {
			links.push(`[$(home) Homepage](${info.homepage})`);
		}
		md.appendMarkdown(links.join(" · "));
		const range = new vscode.Range(doc.positionAt(d.start), doc.positionAt(d.end));
		return new vscode.Hover(md, range);
	}
}

// ── Quick fixes ─────────────────────────────────────────────────────────────

function bumpEdit(doc: vscode.TextDocument, d: DepString, latest: string): { edit: vscode.TextEdit; label: string } | null {
	if (!d.req || d.req.url) {
		return null;
	}
	const b = bumpSpec(d.req.spec, latest);
	if (!b) {
		return null;
	}
	const range = new vscode.Range(doc.positionAt(d.start + d.req.specStart), doc.positionAt(d.start + d.req.specEnd));
	return {
		edit: vscode.TextEdit.replace(range, b.spec),
		label: `Bump ${d.req.name} to ${b.spec}${b.droppedCap ? ` (drops ${b.droppedCap})` : ""}`,
	};
}

class DependencyActions implements vscode.CodeActionProvider {
	static readonly kinds = [vscode.CodeActionKind.QuickFix, vscode.CodeActionKind.Source.append("uvMonorepo.bumpAll")];
	constructor(private readonly pypi: PypiClient) {}

	provideCodeActions(doc: vscode.TextDocument, range: vscode.Range): vscode.CodeAction[] {
		const dd = depsFor(doc);
		if (!dd) {
			return [];
		}
		const locked = lockedVersions(dd.lockPath);
		const actions: vscode.CodeAction[] = [];
		const all: { d: DepString; latest: string }[] = [];
		for (const d of dd.deps) {
			const newer = outdated(d, locked, d.req ? this.pypi.peek(d.req.norm) : undefined);
			if (newer) {
				all.push({ d, latest: newer });
			}
		}
		const off = doc.offsetAt(range.start);
		const here = all.find(({ d }) => off >= d.start && off <= d.end);
		if (here) {
			const e = bumpEdit(doc, here.d, here.latest);
			if (e) {
				const a = new vscode.CodeAction(e.label, vscode.CodeActionKind.QuickFix);
				a.edit = new vscode.WorkspaceEdit();
				a.edit.set(doc.uri, [e.edit]);
				a.command = { title: "Re-lock", command: "uvMonorepo.afterBump", arguments: [doc.uri, 1] };
				a.isPreferred = true;
				actions.push(a);
			}
		}
		if (all.length >= 2) {
			const edits = all.map(({ d, latest }) => bumpEdit(doc, d, latest)).filter((x): x is { edit: vscode.TextEdit; label: string } => !!x);
			const a = new vscode.CodeAction(`Bump all ${edits.length} outdated dependencies in this file`, here ? vscode.CodeActionKind.QuickFix : DependencyActions.kinds[1]);
			a.edit = new vscode.WorkspaceEdit();
			a.edit.set(doc.uri, edits.map((e) => e.edit));
			a.command = { title: "Re-lock", command: "uvMonorepo.afterBump", arguments: [doc.uri, edits.length] };
			actions.push(a);
		}
		return actions;
	}
}

// ── Completion ──────────────────────────────────────────────────────────────

class DependencyCompletion implements vscode.CompletionItemProvider {
	private names: Promise<NameEntry[]> | null = null;
	private builtAt = 0;

	constructor(
		private readonly pypi: PypiClient,
		private readonly storage: vscode.Uri,
		private readonly getProjectRoots: () => readonly string[],
	) {}

	invalidate() {
		this.names = null;
	}

	private nameIndex(): Promise<NameEntry[]> {
		if (this.names && Date.now() - this.builtAt < 5 * 60 * 1000) {
			return this.names;
		}
		this.builtAt = Date.now();
		this.names = (async () => {
			const out = new Map<string, NameEntry>();
			const add = (e: NameEntry) => {
				const k = normalizeName(e.name);
				const prev = out.get(k);
				if (!prev || prev.rank > e.rank) {
					out.set(k, e);
				}
			};
			const roots = this.getProjectRoots().length
				? this.getProjectRoots()
				: (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath);
			for (const root of roots) {
				const venv = findVenvPath(root);
				const sp = venv && findSpInVenv(venv);
				if (sp) {
					for (const p of readSitePackages(sp)) {
						add({ name: p.name, source: "installed", detail: `installed ${p.version}`, rank: 0 });
					}
				}
				for (const [n, v] of lockedVersions(path.join(root, "uv.lock"))) {
					add({ name: n, source: "locked", detail: `locked ${v}`, rank: 1 });
				}
			}
			// Every package uv has ever downloaded on this machine
			try {
				const dir = (await runUv(["cache", "dir"])).trim();
				for (const bucket of fs.readdirSync(dir).filter((d) => /^simple-v\d+$/.test(d))) {
					const pypiDir = path.join(dir, bucket, "pypi");
					for (const f of fs.existsSync(pypiDir) ? fs.readdirSync(pypiDir) : []) {
						const n = f.replace(/\.(rkyv|msgpack|json)$/, "");
						if (n !== f) {
							add({ name: n, source: "cache", detail: "in your uv cache", rank: 2 });
						}
					}
				}
			} catch {
				/* no uv / no cache */
			}
			const popular = await loadPopularPackages(this.storage);
			popular.slice(0, 15000).forEach((r, i) =>
				add({ name: r.project, source: "popular", detail: `popular · ${fmtCount(r.download_count)}/mo`, rank: 3 + i / 1e5 }),
			);
			return [...out.values()];
		})();
		return this.names;
	}

	async provideCompletionItems(doc: vscode.TextDocument, pos: vscode.Position): Promise<vscode.CompletionItem[] | vscode.CompletionList | null> {
		const dd = depsFor(doc);
		const off = doc.offsetAt(pos);
		const d = dd && depAt(dd, off);
		if (!dd || !d) {
			return null;
		}
		const rel = off - d.start;
		const typed = d.text.slice(0, rel);
		const req = parseRequirement(typed) ?? null;

		// Version position: after an operator, e.g. "requests>=2.3|"
		const vm = /^\s*([A-Za-z0-9][A-Za-z0-9._-]*)\s*(\[[^\]]*\])?\s*(?:.*,\s*)?(===|==|~=|!=|>=|<=|>|<)\s*([0-9A-Za-z.*+!-]*)$/.exec(typed);
		if (vm) {
			const info = await this.pypi.get(vm[1]);
			if (!info) {
				return null;
			}
			const start = doc.positionAt(off - vm[4].length);
			const range = new vscode.Range(start, pos);
			const stable = info.versions.filter((v) => !isPrerelease(v));
			const pre = info.versions.filter((v) => isPrerelease(v)).slice(0, 5);
			return [...stable.slice(0, 40), ...pre].map((v, i) => {
				const item = new vscode.CompletionItem(v, vscode.CompletionItemKind.Constant);
				item.range = range;
				item.sortText = String(i).padStart(4, "0");
				item.detail = v === info.latest ? "latest" : isPrerelease(v) ? "pre-release" : undefined;
				if (i === 0) {
					item.preselect = true;
				}
				return item;
			});
		}

		// Name position: nothing but a (partial) name typed so far
		if (typed.trim() === "" || (req && rel <= req.nameEnd && !req.spec && !req.extras)) {
			const nameStart = d.start + (req ? req.nameStart : typed.length - typed.trimStart().length);
			const nameEnd = d.start + (parseRequirement(d.text)?.nameEnd ?? rel);
			const range = new vscode.Range(doc.positionAt(nameStart), doc.positionAt(Math.max(nameEnd, off)));
			const existing = new Set(dd.deps.filter((x) => x !== d && x.req).map((x) => x.req!.norm));
			const names = await this.nameIndex();
			const items = names
				.filter((n) => !existing.has(normalizeName(n.name)))
				.map((n) => {
					const item = new vscode.CompletionItem(n.name, n.source === "popular" ? vscode.CompletionItemKind.Module : vscode.CompletionItemKind.Reference);
					item.range = range;
					item.detail = n.detail;
					item.sortText = `${n.rank.toFixed(5)}`;
					return item;
				});
			return new vscode.CompletionList(items, false);
		}
		return null;
	}

	async resolveCompletionItem(item: vscode.CompletionItem): Promise<vscode.CompletionItem> {
		if (item.kind === vscode.CompletionItemKind.Constant) {
			return item;
		}
		const info = checkLatest() ? await this.pypi.get(String(item.label)) : null;
		if (info) {
			const md = new vscode.MarkdownString();
			md.appendMarkdown(`**${info.name}** \`${info.latest}\`\n\n${info.summary || ""}`);
			if (info.requiresPython) {
				md.appendMarkdown(`\n\nRequires Python \`${info.requiresPython}\``);
			}
			item.documentation = md;
		}
		return item;
	}
}

const fmtCount = (n: number) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)}B` : n >= 1e6 ? `${(n / 1e6).toFixed(0)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(0)}K` : String(n));

// ── Registration ────────────────────────────────────────────────────────────

export function registerDependencyHints(
	context: vscode.ExtensionContext,
	getProjectRoots: () => readonly string[] = () =>
		(vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath),
	getProjectRootForFile?: (fsPath: string) => string | undefined,
): PypiClient {
	const pypi = new PypiClient(context.globalState);
	const hints = new DependencyInlayHints(pypi);
	const completion = new DependencyCompletion(pypi, context.globalStorageUri, getProjectRoots);

	context.subscriptions.push(
		pypi,
		vscode.languages.registerInlayHintsProvider(SELECTOR, hints),
		vscode.languages.registerHoverProvider(SELECTOR, new DependencyHover(pypi)),
		vscode.languages.registerCodeActionsProvider(SELECTOR, new DependencyActions(pypi), {
			providedCodeActionKinds: DependencyActions.kinds,
		}),
		vscode.languages.registerCompletionItemProvider(SELECTOR, completion, '"', "'", "=", ">", "<", "~"),

		vscode.commands.registerCommand("uvMonorepo.bumpDependency", async (uriArg: vscode.Uri | string, start: number) => {
			const uri = typeof uriArg === "string" ? vscode.Uri.parse(uriArg) : uriArg;
			const doc = await vscode.workspace.openTextDocument(uri);
			const dd = depsFor(doc);
			const d = dd && depAt(dd, start);
			if (!dd || !d || !d.req) {
				return;
			}
			const info = await pypi.get(d.req.norm);
			const latest = info && outdated(d, lockedVersions(dd.lockPath), info);
			if (!latest) {
				vscode.window.showInformationMessage(`${d.req.name} is already up to date.`);
				return;
			}
			const e = bumpEdit(doc, d, latest);
			if (!e) {
				return;
			}
			const we = new vscode.WorkspaceEdit();
			we.set(uri, [e.edit]);
			await vscode.workspace.applyEdit(we);
			await vscode.commands.executeCommand("uvMonorepo.afterBump", uri, 1);
		}),

		// After editing specifiers the lock is stale — offer the right follow-up.
		vscode.commands.registerCommand("uvMonorepo.afterBump", async (uri: vscode.Uri, count: number) => {
			const doc = await vscode.workspace.openTextDocument(uri);
			await doc.save();
			const isScript = doc.languageId === "python";
			const what = count === 1 ? "Dependency updated" : `${count} dependencies updated`;
			if (isScript) {
				if (!fs.existsSync(`${uri.fsPath}.lock`)) {
					return;
				}
				const pick = await vscode.window.showInformationMessage(`${what}. Re-lock the script?`, "Lock script");
				if (pick) {
					await vscode.commands.executeCommand("uvMonorepo.script.lock", uri);
				}
				return;
			}
			const root = getProjectRootForFile?.(uri.fsPath);
			const pick = await vscode.window.showInformationMessage(`${what} in pyproject.toml.`, "uv sync", "uv lock");
			if (pick === "uv sync") {
				await vscode.commands.executeCommand("uvMonorepo.sync", { direct: true, root });
			} else if (pick === "uv lock") {
				await vscode.commands.executeCommand("uvMonorepo.lock", root);
			}
		}),

		vscode.commands.registerCommand("uvMonorepo.refreshDependencyHints", () => {
			lockCache.clear();
			completion.invalidate();
			hints.refresh();
		}),
		vscode.workspace.onDidChangeConfiguration((e) => {
			if (e.affectsConfiguration("uvMonorepo")) {
				hints.refresh();
			}
		}),
	);

	// Lockfile changed (uv lock / uv sync) → hints show new locked versions
	const w = vscode.workspace.createFileSystemWatcher("**/{uv.lock,*.py.lock}");
	const bump = () => {
		lockCache.clear();
		completion.invalidate();
		hints.refresh();
	};
	w.onDidChange(bump);
	w.onDidCreate(bump);
	w.onDidDelete(bump);
	context.subscriptions.push(w);
	return pypi;
}
