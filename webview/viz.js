// UV Manager — interactive D3 visualisations for the sidebar / panel webview.
// Bundled by esbuild (see esbuild.js) into dist/webview/viz.js as an IIFE that
// exposes window.UvViz. Pure browser code: no Node APIs, no network access.
import * as d3 from "d3";
import "./viz.css";

// ─────────────────────────────────────────────────────────────────────────────
// Shared helpers
// ─────────────────────────────────────────────────────────────────────────────

/** Python logo paths (two interlocking snakes), drawn in a ~110×110 box. */
const PY_BLUE =
	"M54.919 0c-4.584.022-8.961.413-12.813 1.095C30.76 3.099 28.7 7.295 28.7 15.032v10.219h26.813v3.406H18.638c-7.793 0-14.616 4.684-16.75 13.594-2.462 10.213-2.571 16.586 0 27.25 1.905 7.938 6.457 13.594 14.25 13.594h9.218v-12.25c0-8.85 7.657-16.657 16.75-16.657h26.782c7.454 0 13.406-6.138 13.406-13.625V15.032c0-7.266-6.13-12.725-13.406-13.937C64.282.328 59.502-.02 54.918 0zm-14.5 8.219c2.77 0 5.031 2.299 5.031 5.125 0 2.816-2.262 5.093-5.031 5.093-2.78 0-5.031-2.277-5.031-5.093 0-2.826 2.252-5.125 5.031-5.125z";
const PY_YELLOW =
	"M85.638 28.657v11.906c0 9.231-7.826 17-16.75 17H42.106c-7.336 0-13.406 6.279-13.406 13.625v25.532c0 7.266 6.319 11.54 13.406 13.625 8.488 2.495 16.627 2.946 26.782 0 6.75-1.955 13.406-5.888 13.406-13.625V86.5H55.513v-3.405H95.7c7.793 0 10.696-5.436 13.406-13.594 2.8-8.399 2.68-16.476 0-27.25-1.926-7.758-5.604-13.594-13.406-13.594zM70.575 93.313c2.78 0 5.031 2.278 5.031 5.094 0 2.826-2.252 5.125-5.031 5.125-2.77 0-5.031-2.299-5.031-5.125 0-2.816 2.261-5.094 5.031-5.094z";
const PY_BOX = 110;

let uid = 0;
const nextId = (p) => `${p}-${++uid}`;

const fmtBytes = (b) => {
	if (!b) { return "0 B"; }
	const u = ["B", "KB", "MB", "GB"];
	const i = Math.min(u.length - 1, Math.floor(Math.log(b) / Math.log(1024)));
	return `${(b / 1024 ** i).toFixed(i ? 1 : 0)} ${u[i]}`;
};
const norm = (n) => String(n).toLowerCase().replace(/[-_.]+/g, "-");
const esc = (s) =>
	String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const reduceMotion = () => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

/** Add the Python-logo gradients to an <svg>'s defs; returns {blue, yellow, grey} fill urls. */
function pyGradients(svg) {
	const defs = svg.select("defs").empty() ? svg.append("defs") : svg.select("defs");
	const id = nextId("pyg");
	const mk = (suffix, a, b) => {
		const g = defs
			.append("linearGradient")
			.attr("id", `${id}-${suffix}`)
			.attr("x1", "0%").attr("y1", "0%").attr("x2", "100%").attr("y2", "100%");
		g.append("stop").attr("offset", "0%").attr("stop-color", a);
		g.append("stop").attr("offset", "100%").attr("stop-color", b);
		return `url(#${id}-${suffix})`;
	};
	return {
		blue: mk("b", "#5A9FD4", "#306998"),
		yellow: mk("y", "#FFE873", "#FFD43B"),
	};
}

/** Append a Python logo, centred at (0,0) in `g`, `size` px wide. */
function drawPyLogo(g, size, grad, { muted = false } = {}) {
	const s = size / PY_BOX;
	const inner = g.append("g").attr("class", "py-logo").attr("transform", `scale(${s}) translate(${-PY_BOX / 2},${-PY_BOX / 2})`);
	inner.append("path").attr("d", PY_BLUE).attr("class", "py-snake py-snake-blue").attr("fill", muted ? null : grad.blue);
	inner.append("path").attr("d", PY_YELLOW).attr("class", "py-snake py-snake-yellow").attr("fill", muted ? null : grad.yellow);
	if (muted) { inner.classed("muted", true); }
	return inner;
}

/** One floating tooltip shared by all charts. */
const tip = (() => {
	let el;
	const ensure = () => {
		if (!el) {
			el = document.createElement("div");
			el.className = "viz-tip";
			el.setAttribute("role", "tooltip");
			document.body.appendChild(el);
		}
		return el;
	};
	return {
		show(html, ev) {
			const t = ensure();
			t.innerHTML = html;
			t.classList.add("show");
			this.move(ev);
		},
		move(ev) {
			if (!el || !ev) { return; }
			const pad = 12;
			const r = el.getBoundingClientRect();
			let x = ev.clientX + pad;
			let y = ev.clientY + pad;
			if (x + r.width > window.innerWidth - 4) { x = ev.clientX - r.width - pad; }
			if (y + r.height > window.innerHeight - 4) { y = ev.clientY - r.height - pad; }
			el.style.left = `${Math.max(4, x)}px`;
			el.style.top = `${Math.max(4, y)}px`;
		},
		hide() { el?.classList.remove("show"); },
	};
})();

/**
 * Categorical palette as CSS custom properties (defined from --vscode-charts-*).
 * Returning var() references instead of computed hex means fills follow the
 * user's theme — including live theme switches — with no re-render.
 */
function chartPalette() {
	return ["var(--c1)", "var(--c2)", "var(--c3)", "var(--c4)", "var(--c5)", "var(--c6)", "var(--c7)", "var(--c8)", "var(--c9)", "var(--c10)"];
}

function observeSize(el, cb) {
	let last = "";
	const ro = new ResizeObserver(() => {
		const key = `${el.clientWidth}x${el.clientHeight}`;
		if (key !== last && el.clientWidth > 0) { last = key; cb(el.clientWidth, el.clientHeight); }
	});
	ro.observe(el);
	return () => ro.disconnect();
}

// ─────────────────────────────────────────────────────────────────────────────
// 1. Package dependency graph (force-directed)
// ─────────────────────────────────────────────────────────────────────────────

export function packageGraph(container, flat, opts = {}) {
	container.innerHTML = "";
	const root = d3.select(container).classed("viz-graph", true);

	if (!flat.length) {
		root.append("div").attr("class", "viz-empty").text("No packages to graph");
		return { setQuery() {}, select() {}, destroy() {} };
	}

	const byKey = new Map();
	const nodes = flat.map((p) => {
		const n = {
			id: norm(p.name),
			name: p.name,
			version: p.version,
			size: p.size || 0,
			files: p.files || 0,
			summary: p.summary || "",
			top: !!p.isTopLevel,
			requiredBy: p.requiredBy || [],
			requires: [],
		};
		byKey.set(n.id, n);
		return n;
	});
	const links = [];
	for (const p of flat) {
		const s = byKey.get(norm(p.name));
		for (const r of p.requires || []) {
			const t = byKey.get(norm(r));
			if (t && t !== s && !s.requires.includes(t)) {
				s.requires.push(t);
				links.push({ source: s, target: t });
			}
		}
	}
	for (const n of nodes) { n.dependents = links.filter((l) => l.target === n).map((l) => l.source); }

	const maxSize = d3.max(nodes, (d) => d.size) || 0;
	const rScale = maxSize
		? d3.scaleSqrt().domain([0, maxSize]).range([3.5, 16])
		: d3.scaleSqrt().domain([0, d3.max(nodes, (d) => d.dependents.length) || 1]).range([4, 12]);
	for (const n of nodes) { n.r = maxSize ? rScale(n.size) : rScale(n.dependents.length); if (n.top) { n.r = Math.max(n.r, 6); } }

	const svg = root.append("svg").attr("class", "viz-svg").attr("role", "img")
		.attr("aria-label", `Dependency graph of ${nodes.length} packages`);
	const defs = svg.append("defs");
	const arrowId = nextId("arrow");
	for (const [suffix, cls] of [["", "lk-arrow"], ["-out", "lk-arrow out"], ["-in", "lk-arrow in"]]) {
		defs.append("marker").attr("id", arrowId + suffix).attr("viewBox", "0 -4 8 8").attr("refX", 8).attr("refY", 0)
			.attr("markerWidth", 6).attr("markerHeight", 6).attr("orient", "auto")
			.append("path").attr("d", "M0,-4L8,0L0,4").attr("class", cls);
	}

	const view = svg.append("g");
	const linkG = view.append("g").attr("class", "lk-layer");
	const nodeG = view.append("g").attr("class", "nd-layer");

	const link = linkG.selectAll("line").data(links).join("line").attr("class", "lk").attr("marker-end", `url(#${arrowId})`);

	const node = nodeG.selectAll("g").data(nodes, (d) => d.id).join("g")
		.attr("class", (d) => `nd${d.top ? " top" : ""}`)
		.attr("tabindex", 0)
		.attr("role", "button")
		.attr("aria-label", (d) => `${d.name} ${d.version}`);
	node.append("circle").attr("class", "nd-halo").attr("r", (d) => d.r + 4);
	node.append("circle").attr("class", "nd-dot").attr("r", 0)
		.transition().duration(reduceMotion() ? 0 : 500).delay((_, i) => Math.min(i * 4, 400)).attr("r", (d) => d.r);
	node.append("text").attr("class", "nd-label").attr("dy", (d) => d.r + 10).text((d) => d.name);

	let W = container.clientWidth || 300;
	let H = container.clientHeight || 300;
	svg.attr("viewBox", [0, 0, W, H]);

	const sim = d3.forceSimulation(nodes)
		.force("link", d3.forceLink(links).id((d) => d.id).distance((l) => 26 + l.source.r + l.target.r).strength(0.6))
		.force("charge", d3.forceManyBody().strength((d) => (d.top ? -160 : -70)))
		.force("collide", d3.forceCollide().radius((d) => d.r + 3))
		.force("x", d3.forceX(W / 2).strength(() => (W < H ? 0.05 * Math.min(4, H / W) : 0.05)))
		.force("y", d3.forceY(H / 2).strength(() => (H < W ? 0.06 * Math.min(3, W / H) : 0.05)))
		.alphaDecay(0.03);

	const shorten = (l) => {
		const dx = l.target.x - l.source.x;
		const dy = l.target.y - l.source.y;
		const len = Math.hypot(dx, dy) || 1;
		return {
			x1: l.source.x + (dx / len) * l.source.r,
			y1: l.source.y + (dy / len) * l.source.r,
			x2: l.target.x - (dx / len) * (l.target.r + 2),
			y2: l.target.y - (dy / len) * (l.target.r + 2),
		};
	};
	sim.on("tick", () => {
		link.each(function (l) {
			const p = shorten(l);
			this.setAttribute("x1", p.x1); this.setAttribute("y1", p.y1);
			this.setAttribute("x2", p.x2); this.setAttribute("y2", p.y2);
		});
		node.attr("transform", (d) => `translate(${d.x},${d.y})`);
	});

	// Zoom / pan
	let k = 1;
	const zoom = d3.zoom().scaleExtent([0.2, 6]).on("zoom", (ev) => {
		view.attr("transform", ev.transform);
		k = ev.transform.k;
		node.select(".nd-label").style("font-size", `${10 / k}px`).style("stroke-width", `${3 / k}px`).attr("dy", (d) => d.r + 10 / k);
		root.classed("zoomed", k > 1.6);
	});
	svg.call(zoom).on("dblclick.zoom", null);

	const fit = (animate = true) => {
		if (!nodes.length) { return; }
		const [x0, x1] = d3.extent(nodes, (d) => d.x);
		const [y0, y1] = d3.extent(nodes, (d) => d.y);
		const pad = 28;
		const s = Math.min(1.8, 0.95 / Math.max((x1 - x0 + pad * 2) / W, (y1 - y0 + pad * 2) / H));
		const t = d3.zoomIdentity.translate(W / 2, H / 2).scale(s).translate(-(x0 + x1) / 2, -(y0 + y1) / 2);
		(animate && !reduceMotion() ? svg.transition().duration(600) : svg).call(zoom.transform, t);
	};
	let fitted = false;
	sim.on("end", () => { if (!fitted) { fitted = true; fit(); } });
	setTimeout(() => { if (!fitted) { fitted = true; fit(); } }, 2200);

	// Drag (pin on drop, double-click to release)
	node.call(d3.drag()
		.on("start", (ev, d) => { if (!ev.active) { sim.alphaTarget(0.25).restart(); } d.fx = d.x; d.fy = d.y; })
		.on("drag", (ev, d) => { d.fx = ev.x; d.fy = ev.y; tip.hide(); })
		.on("end", function (ev) { if (!ev.active) { sim.alphaTarget(0); } d3.select(this).classed("pinned", true); }));
	node.on("dblclick", (ev, d) => { d.fx = d.fy = null; d3.select(ev.currentTarget).classed("pinned", false); sim.alpha(0.3).restart(); });

	// Hover / focus highlighting
	let selected = null;
	let query = "";
	const neighbourhood = (d) => new Set([d, ...d.requires, ...d.dependents]);
	const highlight = (d) => {
		if (!d) {
			root.classed("focusing", false);
			node.classed("hl", false).classed("dep-out", false).classed("dep-in", false);
			link.classed("out", false).classed("in", false).attr("marker-end", `url(#${arrowId})`);
			applyQuery();
			return;
		}
		const nb = neighbourhood(d);
		root.classed("focusing", true);
		node.classed("hl", (n) => nb.has(n))
			.classed("dep-out", (n) => d.requires.includes(n))
			.classed("dep-in", (n) => d.dependents.includes(n));
		link.classed("out", (l) => l.source === d).classed("in", (l) => l.target === d)
			.attr("marker-end", (l) => `url(#${arrowId}${l.source === d ? "-out" : l.target === d ? "-in" : ""})`);
	};
	const tipHtml = (d) =>
		`<div class="tt-h"><b>${esc(d.name)}</b><span class="tt-v">${esc(d.version)}</span></div>` +
		(d.summary ? `<div class="tt-s">${esc(d.summary)}</div>` : "") +
		`<div class="tt-g">` +
		(d.size ? `<span>Size</span><span>${fmtBytes(d.size)} · ${d.files} files</span>` : "") +
		`<span class="c-out">Depends on</span><span>${d.requires.length ? d.requires.map((n) => esc(n.name)).join(", ") : "—"}</span>` +
		`<span class="c-in">Required by</span><span>${d.dependents.length ? d.dependents.map((n) => esc(n.name)).join(", ") : "<i>nothing (top-level)</i>"}</span>` +
		`</div><div class="tt-f">Click for details · drag to pin · double-click to release</div>`;

	node
		.on("mouseenter", (ev, d) => { highlight(d); tip.show(tipHtml(d), ev); })
		.on("mousemove", (ev) => tip.move(ev))
		.on("mouseleave", () => { highlight(selected); tip.hide(); })
		.on("focus", (ev, d) => highlight(d))
		.on("blur", () => highlight(selected))
		.on("click", (ev, d) => { ev.stopPropagation(); select(d.name, false); opts.onSelect?.(d.name); })
		.on("keydown", (ev, d) => { if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); select(d.name, false); opts.onSelect?.(d.name); } });
	svg.on("click", () => { select(null); });

	function applyQuery() {
		const q = query;
		root.classed("filtering", !!q);
		node.classed("match", (d) => !!q && d.name.toLowerCase().includes(q));
	}

	function select(name, center = true) {
		const d = name ? byKey.get(norm(name)) : null;
		selected = d || null;
		node.classed("selected", (n) => n === selected);
		highlight(selected);
		if (d && center && d.x != null) {
			svg.transition().duration(reduceMotion() ? 0 : 500)
				.call(zoom.transform, d3.zoomIdentity.translate(W / 2, H / 2).scale(Math.max(k, 1.6)).translate(-d.x, -d.y));
		}
	}

	// Overlay controls + legend
	const ctr = root.append("div").attr("class", "viz-ctrls");
	ctr.append("button").attr("class", "viz-btn").attr("title", "Fit to view").attr("aria-label", "Fit to view")
		.html('<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 3H5a2 2 0 0 0-2 2v3m18 0V5a2 2 0 0 0-2-2h-3m0 18h3a2 2 0 0 0 2-2v-3M3 16v3a2 2 0 0 0 2 2h3"/></svg>')
		.on("click", (ev) => { ev.stopPropagation(); fit(); });
	ctr.append("button").attr("class", "viz-btn").attr("title", "Release pinned nodes & re-layout").attr("aria-label", "Re-layout")
		.html('<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg>')
		.on("click", (ev) => {
			ev.stopPropagation();
			for (const n of nodes) { n.fx = n.fy = null; }
			node.classed("pinned", false);
			fitted = false;
			sim.alpha(0.9).restart();
		});
	const legend = root.append("div").attr("class", "viz-legend");
	legend.html(
		'<span><i class="lg-dot top"></i>top-level</span>' +
		'<span><i class="lg-dot"></i>dependency</span>' +
		'<span><i class="lg-line out"></i>uses</span>' +
		'<span><i class="lg-line in"></i>used by</span>' +
		(maxSize ? '<span class="lg-note">size = disk</span>' : ""),
	);

	const stop = observeSize(container, (w, h) => {
		W = w; H = h;
		svg.attr("viewBox", [0, 0, W, H]);
		sim.force("x").x(W / 2); sim.force("y").y(H / 2);
		sim.force("x").initialize(nodes); sim.force("y").initialize(nodes);
		if (fitted) { fit(false); }
	});

	return {
		setQuery(q) { query = (q || "").toLowerCase(); applyQuery(); },
		select,
		destroy() { sim.stop(); stop(); tip.hide(); },
	};
}

// ─────────────────────────────────────────────────────────────────────────────
// 2. Python interpreter matrix (Python logos by implementation × minor version)
// ─────────────────────────────────────────────────────────────────────────────

const VARIANTS = [
	{ key: "cpython", label: "CPython", req: (m) => m },
	{ key: "cpython-t", label: "free-thr.", req: (m) => `${m}t` },
	{ key: "pypy", label: "PyPy", req: (m) => `pypy@${m}` },
	{ key: "graalpy", label: "GraalPy", req: (m) => `graalpy@${m}` },
];
const minorOf = (short) => short.split(".").slice(0, 2).join(".");
const cmpMinor = (a, b) => {
	const [a1, a2] = a.split(".").map(Number);
	const [b1, b2] = b.split(".").map(Number);
	return a1 - b1 || a2 - b2;
};
const cmpPatch = (a, b) => d3.descending(a.short.split(".").map((x) => x.padStart(4, "0")).join("."), b.short.split(".").map((x) => x.padStart(4, "0")).join("."));

export function pythonMatrix(container, versions, opts = {}) {
	container.innerHTML = "";
	const root = d3.select(container).classed("viz-py", true);
	if (!versions.length) { return { destroy() {} }; }

	// Group into cells
	const cells = new Map();
	for (const v of versions) {
		if (!/^\d+\.\d+/.test(v.short)) { continue; }
		const variant = v.kind === "cpython" && (v.freethreaded || /freethreaded|\d+t-/.test(v.version)) ? "cpython-t" : v.kind;
		if (!VARIANTS.some((x) => x.key === variant)) { continue; }
		const minor = minorOf(v.short);
		const key = `${variant}|${minor}`;
		if (!cells.has(key)) { cells.set(key, { key, variant, minor, installed: [], available: [], active: false, pinned: false }); }
		const c = cells.get(key);
		(v.installed ? c.installed : c.available).push(v);
		c.active ||= !!v.active;
		c.pinned ||= !!v.pinned;
	}
	const all = [...cells.values()];
	const uniq = (arr) => { const seen = new Set(); return arr.filter((v) => !seen.has(v.short) && seen.add(v.short)); };
	for (const c of all) { c.installed = uniq(c.installed.sort(cmpPatch)); c.available = uniq(c.available.sort(cmpPatch)); }

	const installedCount = all.reduce((s, c) => s + c.installed.length, 0);
	const active = all.find((c) => c.active);
	const pinned = all.find((c) => c.pinned);

	// Header summary
	const head = root.append("div").attr("class", "viz-py-head");
	head.html(
		`<span class="vph-stat"><b>${installedCount}</b> installed</span>` +
		(active ? `<span class="vph-stat"><i class="vph-dot on"></i>venv <b>${esc(active.installed[0]?.short || active.minor)}</b></span>` : "") +
		(pinned ? `<span class="vph-stat"><i class="vph-pin"></i>pinned <b>${esc(pinned.minor)}</b></span>` : ""),
	);

	const svg = root.append("svg").attr("class", "viz-svg").attr("role", "group").attr("aria-label", "Python interpreters by version");
	const grad = pyGradients(svg);
	const glowId = nextId("glow");
	const f = svg.select("defs").append("filter").attr("id", glowId).attr("x", "-50%").attr("y", "-50%").attr("width", "200%").attr("height", "200%");
	f.append("feGaussianBlur").attr("stdDeviation", 3).attr("result", "b");
	const fm = f.append("feMerge"); fm.append("feMergeNode").attr("in", "b"); fm.append("feMergeNode").attr("in", "SourceGraphic");

	const g = svg.append("g");
	let showAll = false;

	function render(width) {
		g.selectAll("*").remove();
		const rows = VARIANTS.filter((v) => all.some((c) => c.variant === v.key));
		let minors = [...new Set(all.map((c) => c.minor))].sort(cmpMinor);
		// Keep it legible in a narrow sidebar: drop old minors with nothing installed.
		const labelW = 54;
		const maxCols = Math.max(4, Math.floor((width - labelW - 8) / 30));
		if (!showAll && minors.length > maxCols) {
			const keep = new Set(all.filter((c) => c.installed.length).map((c) => c.minor));
			const newest = minors.slice(-maxCols);
			minors = minors.filter((m) => keep.has(m) || newest.includes(m)).slice(-Math.max(maxCols, keep.size));
		}
		const hidden = [...new Set(all.map((c) => c.minor))].length - minors.length;

		const top = 18;
		const rowH = 40;
		const x = d3.scaleBand().domain(minors).range([labelW, width - 6]).padding(0.08);
		const y = d3.scaleBand().domain(rows.map((r) => r.key)).range([top, top + rows.length * rowH]);
		const logo = Math.max(16, Math.min(28, x.bandwidth() - 6, rowH - 12));
		const H = top + rows.length * rowH + 4;
		svg.attr("viewBox", [0, 0, width, H]).attr("height", H);

		// Column headers
		g.append("g").attr("class", "py-cols").selectAll("text").data(minors).join("text")
			.attr("x", (m) => x(m) + x.bandwidth() / 2).attr("y", 11).attr("text-anchor", "middle").text((m) => m);

		// Row labels + rails
		const rowG = g.append("g").selectAll("g").data(rows).join("g").attr("transform", (r) => `translate(0,${y(r.key) + rowH / 2})`);
		rowG.append("text").attr("class", "py-row").attr("x", 4).attr("dy", "0.35em").text((r) => r.label);
		rowG.append("line").attr("class", "py-rail").attr("x1", labelW).attr("x2", width - 6);
		rowG.each(function (r) {
			const inst = minors.filter((m) => cells.get(`${r.key}|${m}`)?.installed.length);
			if (inst.length > 1) {
				d3.select(this).append("line").attr("class", "py-rail on")
					.attr("x1", x(inst[0]) + x.bandwidth() / 2).attr("x2", x(inst[inst.length - 1]) + x.bandwidth() / 2);
			}
		});

		// Empty slots
		const slots = [];
		for (const r of rows) { for (const m of minors) { if (!cells.has(`${r.key}|${m}`)) { slots.push({ r, m }); } } }
		g.append("g").selectAll("circle").data(slots).join("circle").attr("class", "py-slot")
			.attr("cx", (d) => x(d.m) + x.bandwidth() / 2).attr("cy", (d) => y(d.r.key) + rowH / 2).attr("r", 1.5);

		// Logos
		const data = all.filter((c) => minors.includes(c.minor));
		const cell = g.append("g").selectAll("g.py-cell").data(data, (d) => d.key).join("g")
			.attr("class", (d) => `py-cell${d.installed.length ? " inst" : ""}${d.active ? " active" : ""}${d.pinned ? " pinned" : ""}`)
			.attr("transform", (d) => `translate(${x(d.minor) + x.bandwidth() / 2},${y(d.variant) + rowH / 2})`)
			.attr("tabindex", 0).attr("role", "button")
			.attr("aria-label", (d) => {
				const v = VARIANTS.find((q) => q.key === d.variant);
				return `${v.label} ${d.minor}: ${d.installed.length ? `installed, press Enter to pin` : `not installed, press Enter to install`}`;
			});

		cell.filter((d) => d.active).append("circle").attr("class", "py-ring").attr("r", logo / 2 + 5);
		cell.append("circle").attr("class", "py-hit").attr("r", logo / 2 + 4);
		const body = cell.append("g").attr("class", "py-body");
		body.each(function (d) {
			const b = d3.select(this);
			if (d.active) { b.attr("filter", `url(#${glowId})`); }
			drawPyLogo(b, d.installed.length ? logo : logo * 0.78, grad, { muted: !d.installed.length });
		});
		// Patch count badge
		cell.filter((d) => d.installed.length > 1).append("g").attr("class", "py-badge")
			.attr("transform", `translate(${logo / 2 - 1},${-logo / 2 + 1})`)
			.call((b) => { b.append("circle").attr("r", 6); b.append("text").attr("dy", "0.35em").text((d) => d.installed.length); });
		// Pin marker
		cell.filter((d) => d.pinned).append("g").attr("class", "py-pinmark")
			.attr("transform", `translate(${-logo / 2 + 1},${-logo / 2 + 1})`)
			.call((b) => { b.append("circle").attr("r", 5.5); b.append("path").attr("d", "M-1.6,-2.6h3.2v2.2l1.4,1.2h-6l1.4,-1.2zM0,0.8v2.4"); });

		// Enter animation
		if (!reduceMotion()) {
			body.attr("transform", "scale(0)").transition().duration(450).ease(d3.easeBackOut.overshoot(1.6))
				.delay((d) => minors.indexOf(d.minor) * 35 + rows.findIndex((r) => r.key === d.variant) * 60)
				.attr("transform", "scale(1)");
		}

		const tipHtml = (d) => {
			const v = VARIANTS.find((q) => q.key === d.variant);
			const list = (arr, cls) => arr.slice(0, 4).map((p) => `<div class="tt-row ${cls}"><b>${esc(p.short)}</b>${p.fullPath ? `<span class="tt-path">${esc(p.fullPath)}</span>` : ""}</div>`).join("");
			return `<div class="tt-h"><b>${esc(v.label)} ${esc(d.minor)}</b>${d.active ? '<span class="tt-tag ok">venv</span>' : ""}${d.pinned ? '<span class="tt-tag">pinned</span>' : ""}</div>` +
				(d.installed.length ? `<div class="tt-sec">Installed</div>${list(d.installed, "inst")}` : "") +
				(d.available.length ? `<div class="tt-sec">Available</div>${list(d.available, "")}${d.available.length > 4 ? `<div class="tt-more">+${d.available.length - 4} more</div>` : ""}` : "") +
				`<div class="tt-f">${d.installed.length ? `Click to pin <code>${esc(v.req(d.minor))}</code>` : `Click to install <code>${esc(v.req(d.minor))}</code>`}</div>`;
		};
		const act = (d) => {
			const req = VARIANTS.find((q) => q.key === d.variant).req(d.minor);
			if (d.installed.length) { opts.onPin?.(req); } else { opts.onInstall?.(req); }
		};
		cell
			.on("mouseenter", (ev, d) => { d3.select(ev.currentTarget).raise().classed("hover", true); tip.show(tipHtml(d), ev); })
			.on("mousemove", (ev) => tip.move(ev))
			.on("mouseleave", (ev) => { d3.select(ev.currentTarget).classed("hover", false); tip.hide(); })
			.on("click", (ev, d) => { tip.hide(); act(d); })
			.on("keydown", (ev, d) => { if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); act(d); } });

		// "show all" toggle
		root.select(".viz-py-more").remove();
		if (hidden > 0 || showAll) {
			root.append("button").attr("class", "viz-py-more").text(showAll ? "Show fewer versions" : `Show ${hidden} older version${hidden === 1 ? "" : "s"}`)
				.on("click", () => { showAll = !showAll; render(container.clientWidth); });
		}
	}

	render(container.clientWidth || 280);
	const stop = observeSize(container, (w) => render(w));
	return { destroy() { stop(); tip.hide(); } };
}

// ─────────────────────────────────────────────────────────────────────────────
// 3. Venv anatomy — zoomable sunburst (size on disk) + heaviest packages
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Turn the flat package list into a hierarchy where each package appears once:
 *   venv → top-level package → its *exclusive* deps (nested by first discovery)
 *        → "shared" group for deps pulled in by more than one top-level package.
 * This mirrors what `uv remove` would actually free up.
 */
function buildAnatomyTree(anatomy) {
	const pkgs = anatomy.packages || [];
	const byKey = new Map(pkgs.map((p) => [norm(p.name), p]));
	const deps = (p) => (p.requires || []).map((r) => byKey.get(norm(r))).filter(Boolean);
	const tops = pkgs.filter((p) => p.isTopLevel);

	// Which top-level packages reach each package?
	const owners = new Map();
	const parentIn = new Map(); // first BFS parent per (top, pkg)
	for (const t of tops) {
		const seen = new Set([norm(t.name)]);
		const q = [t];
		while (q.length) {
			const cur = q.shift();
			for (const d of deps(cur)) {
				const k = norm(d.name);
				if (seen.has(k)) { continue; }
				seen.add(k);
				if (!owners.has(k)) { owners.set(k, new Set()); }
				owners.get(k).add(norm(t.name));
				parentIn.set(`${norm(t.name)}|${k}`, norm(cur.name));
				q.push(d);
			}
		}
	}

	const mk = (p, kind) => ({ name: p.name, version: p.version, own: p.size || 0, files: p.files || 0, summary: p.summary || "", kind, pkg: p, children: [] });
	const nodeOf = new Map();
	const rootNode = { name: anatomy.name, kind: "root", own: 0, children: [] };
	for (const t of tops) {
		const n = mk(t, "top");
		nodeOf.set(`${norm(t.name)}|${norm(t.name)}`, n);
		rootNode.children.push(n);
	}
	const shared = { name: "shared dependencies", kind: "group", own: 0, children: [] };
	const orphan = { name: "other (cyclic)", kind: "group", own: 0, children: [] };

	// Exclusive deps: attach under their BFS parent within the owning top's subtree.
	const exclusive = pkgs.filter((p) => !p.isTopLevel && owners.get(norm(p.name))?.size === 1);
	// Order by BFS depth so parents exist before children
	const depthOf = (t, k) => { let d = 0; let c = k; while (c !== t && d < 50) { c = parentIn.get(`${t}|${c}`); d++; if (!c) { break; } } return d; };
	exclusive
		.map((p) => { const k = norm(p.name); const t = [...owners.get(k)][0]; return { p, k, t, d: depthOf(t, k) }; })
		.sort((a, b) => a.d - b.d)
		.forEach(({ p, k, t }) => {
			let pk = parentIn.get(`${t}|${k}`);
			// Walk up until we hit a node that exists in this top's subtree (parent might be shared)
			let parent = nodeOf.get(`${t}|${pk}`);
			while (!parent && pk && pk !== t) { pk = parentIn.get(`${t}|${pk}`); parent = nodeOf.get(`${t}|${pk}`); }
			parent ||= nodeOf.get(`${t}|${t}`);
			const n = mk(p, "dep");
			nodeOf.set(`${t}|${k}`, n);
			parent.children.push(n);
		});
	for (const p of pkgs) {
		if (p.isTopLevel) { continue; }
		const o = owners.get(norm(p.name));
		if (o && o.size > 1) { const n = mk(p, "shared"); n.sharedBy = [...o].map((k) => byKey.get(k)?.name || k); shared.children.push(n); }
		else if (!o) { orphan.children.push(mk(p, "dep")); }
	}
	if (shared.children.length) { rootNode.children.push(shared); }
	if (orphan.children.length) { rootNode.children.push(orphan); }

	// Ensure a tiny minimum so zero-size dists (no RECORD) stay visible.
	const floor = Math.max(1, (anatomy.totalSize || 0) * 0.0015);
	const fix = (n) => { if (n.kind !== "root" && n.kind !== "group") { n.own = Math.max(n.own, floor); } n.children.forEach(fix); if (!n.children.length) { delete n.children; } };
	fix(rootNode);
	return rootNode;
}

export function venvSunburst(container, anatomy, opts = {}) {
	container.innerHTML = "";
	const root = d3.select(container).classed("viz-venv", true);
	if (!anatomy) {
		root.append("div").attr("class", "viz-empty").text("Could not read this environment");
		return { destroy() {} };
	}

	const pkgs = anatomy.packages || [];
	const topCount = pkgs.filter((p) => p.isTopLevel).length;

	// Stat strip
	const stats = root.append("div").attr("class", "vz-stats");
	const stat = (label, val, title) => stats.append("div").attr("class", "vz-stat").attr("title", title || null)
		.html(`<span class="vz-sv">${val}</span><span class="vz-sl">${label}</span>`);
	stat("packages", pkgs.length);
	stat("top-level", topCount);
	stat("on disk", fmtBytes(anatomy.totalSize), "Sum of dist-info RECORD sizes");
	stat(anatomy.implementation || "Python", esc(anatomy.python || "?"), anatomy.home ? `home = ${anatomy.home}` : "");

	if (!pkgs.length) {
		root.append("div").attr("class", "viz-empty").text("This environment has no packages installed yet");
		return { destroy() {} };
	}

	const tree = buildAnatomyTree(anatomy);
	const hier = d3.hierarchy(tree).sum((d) => d.own).sort((a, b) => b.value - a.value);
	const total = hier.value;

	// Colour each top-level branch; descendants inherit with fading
	const pal = chartPalette();
	hier.children.forEach((c, i) => { c.color = c.data.kind === "group" ? null : pal[i % pal.length]; });
	hier.each((n) => { if (n.depth > 1) { n.color = n.parent.color; } });

	const wrap = root.append("div").attr("class", "vz-wrap");
	const svg = wrap.append("svg").attr("class", "viz-svg").attr("role", "img").attr("aria-label", `Sunburst of ${anatomy.name}: ${pkgs.length} packages, ${fmtBytes(anatomy.totalSize)}`);
	const grad = pyGradients(svg);
	const g = svg.append("g");
	const crumb = root.append("div").attr("class", "vz-crumb");

	const MAX_RINGS = 3;
	d3.partition().size([2 * Math.PI, hier.height + 1])(hier);
	hier.each((d) => { d.current = { x0: d.x0, x1: d.x1, y0: d.y0, y1: d.y1 }; });

	let R = 100;
	const arc = d3.arc()
		.startAngle((d) => d.x0).endAngle((d) => d.x1)
		.padAngle((d) => Math.min((d.x1 - d.x0) / 2, 0.004)).padRadius(() => R * 1.5)
		.innerRadius((d) => d.y0 * ringW()).outerRadius((d) => Math.max(d.y0 * ringW(), d.y1 * ringW() - 1.2))
		.cornerRadius(2);
	const ringW = () => R / (MAX_RINGS + 1);
	const visible = (d) => d.y1 <= MAX_RINGS + 1 && d.y0 >= 1 && d.x1 > d.x0;
	const labelVisible = (d) => d.y1 <= MAX_RINGS + 1 && d.y0 >= 1 && (d.x1 - d.x0) * ((d.y0 + d.y1) / 2) * ringW() > 11;
	const labelText = (d) => { const max = Math.max(3, Math.floor((ringW() - 6) / 5.6)); const n = d.data.name; return n.length > max ? `${n.slice(0, max - 1)}…` : n; };
	const labelTransform = (d) => {
		const x = (((d.x0 + d.x1) / 2) * 180) / Math.PI;
		const y = ((d.y0 + d.y1) / 2) * ringW();
		return `rotate(${x - 90}) translate(${y},0) rotate(${x < 180 ? 0 : 180})`;
	};
	const fillOf = (d) => (d.color ? d.color : null);
	const opacityOf = (d) => (d.data.kind === "shared" || d.data.kind === "group" ? null : Math.max(0.35, 1 - (d.depth - 1) * 0.22));

	const nodes = hier.descendants().slice(1);
	const path = g.append("g").selectAll("path").data(nodes).join("path")
		.attr("class", (d) => `sb-arc k-${d.data.kind}`)
		.classed("off", (d) => !visible(d.current))
		.style("fill", fillOf)
		.attr("fill-opacity", (d) => (visible(d.current) ? opacityOf(d) : 0))
		.attr("pointer-events", (d) => (visible(d.current) ? "auto" : "none"))
		.attr("tabindex", (d) => (visible(d.current) ? 0 : -1))
		.attr("role", "button")
		.attr("aria-label", (d) => `${d.data.name} ${fmtBytes(d.value)}`);

	const label = g.append("g").attr("class", "sb-labels").attr("pointer-events", "none").attr("text-anchor", "middle")
		.selectAll("text").data(nodes).join("text").attr("dy", "0.35em")
		.attr("opacity", (d) => +labelVisible(d.current))
		.text(labelText);

	// Centre: Python logo + venv name (click to zoom out)
	const centre = g.append("g").attr("class", "sb-centre").attr("tabindex", 0).attr("role", "button").attr("aria-label", "Zoom out");
	const hole = centre.append("circle").attr("class", "sb-hole");
	const logoG = centre.append("g").attr("class", "sb-logo");
	const cName = centre.append("text").attr("class", "sb-cname").attr("text-anchor", "middle");
	const cSize = centre.append("text").attr("class", "sb-csize").attr("text-anchor", "middle");
	const cBack = centre.append("text").attr("class", "sb-cback").attr("text-anchor", "middle");

	let focus = hier;
	const setCentre = () => {
		const r = ringW();
		hole.attr("r", r - 2);
		logoG.selectAll("*").remove();
		const atRoot = focus === hier;
		centre.classed("can-back", !atRoot);
		centre.select(".sb-cpct").remove();
		if (atRoot) {
			const ls = Math.min(r * 0.72, 44);
			drawPyLogo(logoG.attr("transform", `translate(0,${-r * 0.3})`), ls, grad);
			if (!reduceMotion()) {
				logoG.select(".py-logo").style("opacity", 0).transition().duration(500).style("opacity", 1);
			}
			cName.attr("y", r * 0.3 + 4).text(anatomy.name);
			cSize.attr("y", r * 0.3 + 16).text(fmtBytes(total));
			cBack.text("");
		} else {
			cBack.attr("y", -r * 0.3).text("↑ back");
			const n = focus.data.name;
			cName.attr("y", 2).text(n.length > 16 ? `${n.slice(0, 15)}…` : n);
			cSize.attr("y", 15).text(fmtBytes(focus.value));
			centre.select(".sb-cpct").remove();
			centre.append("text").attr("class", "sb-csize sb-cpct").attr("text-anchor", "middle").attr("y", 27).text(`${((focus.value / total) * 100).toFixed(1)}%`);
		}
	};

	const setCrumb = (d) => {
		const chain = (d || focus).ancestors().reverse();
		crumb.html(chain.map((n, i) => `<span class="${i === chain.length - 1 ? "cur" : ""}">${esc(n.data.name)}</span>`).join('<span class="sep">›</span>'));
	};

	const tipHtml = (d) => {
		const p = d.data;
		if (p.kind === "group") {
			return `<div class="tt-h"><b>${esc(p.name)}</b></div><div class="tt-g"><span>Packages</span><span>${d.children?.length || 0}</span><span>Size</span><span>${fmtBytes(d.value)} · ${((d.value / total) * 100).toFixed(1)}%</span></div>` +
				`<div class="tt-f">${p.name.startsWith("shared") ? "Needed by more than one top-level package — removing one won't free these" : ""}</div>`;
		}
		const pkg = p.pkg || {};
		return `<div class="tt-h"><b>${esc(p.name)}</b><span class="tt-v">${esc(p.version)}</span></div>` +
			(p.summary ? `<div class="tt-s">${esc(p.summary)}</div>` : "") +
			`<div class="tt-g"><span>Own size</span><span>${fmtBytes(pkg.size || 0)} · ${p.files} files</span>` +
			(d.children ? `<span>With deps</span><span>${fmtBytes(d.value)} · ${((d.value / total) * 100).toFixed(1)}%</span>` : `<span>Share</span><span>${((d.value / total) * 100).toFixed(1)}%</span>`) +
			(p.kind === "shared" ? `<span>Shared by</span><span>${p.sharedBy.map(esc).join(", ")}</span>` : "") +
			(p.kind === "dep" && pkg.requiredBy?.length ? `<span>Required by</span><span>${pkg.requiredBy.map(esc).join(", ")}</span>` : "") +
			`</div><div class="tt-f">${d.children ? "Click to zoom in" : p.kind === "top" ? "Top-level dependency" : ""}${p.kind === "top" && d.children ? " · removing frees ~" + fmtBytes(d.value) : ""}</div>`;
	};

	path
		.on("mouseenter", (ev, d) => {
			const anc = new Set(d.ancestors());
			path.classed("dim", (n) => !anc.has(n) && !n.ancestors().includes(d));
			tip.show(tipHtml(d), ev);
			setCrumb(d);
		})
		.on("mousemove", (ev) => tip.move(ev))
		.on("mouseleave", () => { path.classed("dim", false); tip.hide(); setCrumb(); })
		.on("click", (ev, d) => { tip.hide(); if (d.children) { zoomTo(d); } else if (d.data.pkg) { opts.onSelect?.(d.data.name); } })
		.on("keydown", (ev, d) => { if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); if (d.children) { zoomTo(d); } } });
	centre.on("click", () => { if (focus.parent) { zoomTo(focus.parent); } })
		.on("keydown", (ev) => { if ((ev.key === "Enter" || ev.key === " " || ev.key === "Backspace") && focus.parent) { ev.preventDefault(); zoomTo(focus.parent); } });

	function zoomTo(p) {
		focus = p;
		hier.each((d) => {
			d.target = {
				x0: Math.max(0, Math.min(1, (d.x0 - p.x0) / (p.x1 - p.x0))) * 2 * Math.PI,
				x1: Math.max(0, Math.min(1, (d.x1 - p.x0) / (p.x1 - p.x0))) * 2 * Math.PI,
				y0: Math.max(0, d.y0 - p.depth),
				y1: Math.max(0, d.y1 - p.depth),
			};
		});
		const t = svg.transition().duration(reduceMotion() ? 0 : 650).ease(d3.easeCubicInOut);
		path.classed("off", false);
		path.transition(t)
			.on("end", function (d) { d3.select(this).classed("off", !visible(d.target)); })
			.tween("data", (d) => { const i = d3.interpolate(d.current, d.target); return (tt) => { d.current = i(tt); }; })
			.filter(function (d) { return +this.getAttribute("fill-opacity") || visible(d.target); })
			.attr("fill-opacity", (d) => (visible(d.target) ? opacityOf(d) : 0))
			.attr("pointer-events", (d) => (visible(d.target) ? "auto" : "none"))
			.attr("tabindex", (d) => (visible(d.target) ? 0 : -1))
			.attrTween("d", (d) => () => arc(d.current));
		label.filter(function (d) { return +this.getAttribute("opacity") || labelVisible(d.target); }).transition(t)
			.attr("opacity", (d) => +labelVisible(d.target))
			.attrTween("transform", (d) => () => labelTransform(d.current));
		setCentre();
		setCrumb();
		bars.classed("on", (b) => b.node === p);
	}

	// Heaviest packages bar list (click → zoom sunburst to that package's branch)
	const heavy = hier.descendants().filter((d) => d.data.pkg).sort((a, b) => (b.data.pkg.size || 0) - (a.data.pkg.size || 0)).slice(0, 6);
	const barsWrap = root.append("div").attr("class", "vz-bars");
	barsWrap.append("div").attr("class", "vz-bars-h").text("Heaviest packages");
	const maxOwn = heavy[0]?.data.pkg.size || 1;
	const bars = barsWrap.selectAll("button").data(heavy.map((node) => ({ node, size: node.data.pkg.size || 0 }))).join("button")
		.attr("class", "vz-bar")
		.attr("title", (b) => `${b.node.data.name} — ${fmtBytes(b.size)}`)
		.on("click", (ev, b) => zoomTo(b.node.children ? b.node : b.node.parent))
		.on("mouseenter", (ev, b) => { const anc = new Set(b.node.ancestors()); path.classed("dim", (n) => !anc.has(n)); setCrumb(b.node); })
		.on("mouseleave", () => { path.classed("dim", false); setCrumb(); });
	bars.append("span").attr("class", "vz-bn").text((b) => b.node.data.name);
	bars.append("span").attr("class", "vz-bt").append("span").attr("class", "vz-bf")
		.style("background", (b) => b.node.color || "var(--fgm)")
		.style("width", "0%")
		.transition().duration(reduceMotion() ? 0 : 700).delay((_, i) => 150 + i * 60)
		.style("width", (b) => `${Math.max(2, (b.size / maxOwn) * 100)}%`);
	bars.append("span").attr("class", "vz-bs").text((b) => fmtBytes(b.size));

	const layout = (w) => {
		const size = Math.max(180, Math.min(w - 8, 460));
		R = size / 2;
		svg.attr("viewBox", [-R, -R, size, size]).attr("width", size).attr("height", size);
		path.attr("d", (d) => arc(d.current));
		label.attr("transform", (d) => labelTransform(d.current)).style("font-size", `${Math.max(8, Math.min(11, ringW() / 4.2))}px`).text(labelText);
		setCentre();
	};
	layout(container.clientWidth || 280);
	setCrumb();

	// Entrance: sweep the arcs open
	if (!reduceMotion()) {
		path.attr("fill-opacity", 0).transition().duration(700).delay((d) => d.depth * 120)
			.attr("fill-opacity", (d) => (visible(d.current) ? opacityOf(d) : 0))
			.attrTween("d", (d) => { const c = { ...d.current }; const i = d3.interpolate({ ...c, x1: c.x0 }, c); return (t) => arc(i(t)); });
	}

	const stop = observeSize(container, (w) => layout(w));
	return { destroy() { stop(); tip.hide(); } };
}


// ─────────────────────────────────────────────────────────────────────────────
// 4. Project health pipeline: uv → pyproject.toml → uv.lock → venv  (+ drift bar)
// ─────────────────────────────────────────────────────────────────────────────

const ICONS = {
	uv: "M13 2 3 14h9l-1 8 10-12h-9l1-8z",
	pyproject: "M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8zM14 2v6h6M8 13h8M8 17h5",
	lock: "M5 11h14v10H5zM8 11V7a4 4 0 0 1 8 0v4",
};
const STATUS_TEXT = { ok: "OK", warn: "Needs attention", error: "Problem", missing: "Missing" };

export function healthPipeline(container, h, opts = {}) {
	container.innerHTML = "";
	const root = d3.select(container).classed("viz-health", true);
	const run = (cmd, extra) => opts.onAction?.(cmd, extra);

	const stages = [
		{
			key: "uv", label: "uv", status: h.uv.status,
			sub: h.uv.version ? `v${h.uv.version}` : "not found",
			tip: h.uv.version ? `<div class="tt-g"><span>Version</span><span>${esc(h.uv.version)}</span></div>` : "uv is not on your PATH.",
			act: h.uv.status === "ok" ? { cmd: "selfUpdate", text: "Click to run <code>uv self update</code>" } : { cmd: "installUv", text: "Click to install uv" },
		},
		{
			key: "pyproject", label: "pyproject", status: h.pyproject.status,
			sub: h.pyproject.status === "missing" ? "none" : `${h.pyproject.dependencies} dep${h.pyproject.dependencies === 1 ? "" : "s"}`,
			tip: h.pyproject.status === "missing" ? "No pyproject.toml in this workspace." :
				`<div class="tt-g"><span>Project</span><span>${esc(h.pyproject.name)} ${esc(h.pyproject.version)}</span>` +
				`<span>Python</span><span>${esc(h.pyproject.requiresPython || "any")}</span>` +
				`<span>Dependencies</span><span>${h.pyproject.dependencies}</span></div>`,
			act: h.pyproject.status === "missing" ? { cmd: "init", text: "Click to run <code>uv init</code>" } : { cmd: "openFile", extra: { file: "pyproject.toml" }, text: "Click to open pyproject.toml" },
		},
		{
			key: "lock", label: "uv.lock", status: h.lock.status,
			sub: h.lock.status === "missing" ? "none" : h.lock.status === "warn" ? "stale" : `${h.lock.packages} locked`,
			tip: h.lock.status === "missing" ? "No lockfile yet." :
				`<div class="tt-g"><span>Locked</span><span>${h.lock.packages} packages</span></div>` +
				(h.lock.reason ? `<div class="tt-s tt-warn">${esc(h.lock.reason)}</div>` : "") +
				(h.lock.added.length + h.lock.removed.length + h.lock.changed.length
					? `<div class="tt-chips">${h.lock.added.map((n) => `<span class="ch add">+${esc(n)}</span>`).join("")}${h.lock.removed.map((n) => `<span class="ch rem">−${esc(n)}</span>`).join("")}${h.lock.changed.map((n) => `<span class="ch chg">~${esc(n)}</span>`).join("")}</div>` : ""),
			act: h.lock.status === "ok" ? { cmd: "openFile", extra: { file: "uv.lock" }, text: "Click to open uv.lock" } : { cmd: "lock", text: "Click to run <code>uv lock</code>" },
		},
		{
			key: "venv", label: h.venv.name || ".venv", status: h.venv.status, python: true,
			sub: h.venv.status === "missing" ? "none" : h.venv.python ? `py ${h.venv.python}` : "?",
			tip: h.venv.status === "missing" ? "No virtual environment found." :
				`<div class="tt-g"><span>Python</span><span>${esc(h.venv.python || "?")}</span>` +
				(h.venv.pin ? `<span>Pinned</span><span>${esc(h.venv.pin)}</span>` : "") +
				`<span>In sync</span><span>${h.drift.inSync} packages</span></div>` +
				(h.venv.pythonMismatch ? `<div class="tt-s tt-warn">Python doesn't match .python-version</div>` : ""),
			act: h.venv.status === "missing" ? { cmd: "sync", text: "Click to run <code>uv sync</code> (creates the venv)" }
				: h.venv.pythonMismatch ? { cmd: "createVenv", extra: { python: h.venv.pin }, text: `Click to recreate with Python ${esc(h.venv.pin)}` }
				: h.venv.status === "warn" ? { cmd: "sync", text: "Click to run <code>uv sync</code>" }
				: { cmd: "showTab", extra: { tab: "venvs" }, text: "Click to explore this venv" },
		},
	];

	const svg = root.append("svg").attr("class", "viz-svg").attr("role", "group").attr("aria-label", "Project health pipeline");
	const grad = pyGradients(svg);
	const g = svg.append("g");
	const H = 84;
	const nodeR = 15;

	function render(width) {
		g.selectAll("*").remove();
		svg.attr("viewBox", [0, 0, width, H]).attr("height", H);
		const x = d3.scalePoint().domain(stages.map((s) => s.key)).range([nodeR + 18, width - nodeR - 18]);
		const cy = 26;
		const motion = !reduceMotion();

		// Links
		const links = d3.pairs(stages).map(([a, b]) => ({ a, b, ok: a.status === "ok" && b.status === "ok" }));
		const lg = g.append("g").selectAll("g").data(links).join("g").attr("class", (l) => `hp-link ${l.ok ? "ok" : `to-${l.b.status}`}`);
		lg.append("line").attr("class", "hp-track")
			.attr("x1", (l) => x(l.a.key) + nodeR + 3).attr("x2", (l) => x(l.b.key) - nodeR - 3).attr("y1", cy).attr("y2", cy);
		lg.filter((l) => l.ok).append("line").attr("class", "hp-flow")
			.attr("x1", (l) => x(l.a.key) + nodeR + 3).attr("x2", (l) => x(l.b.key) - nodeR - 3).attr("y1", cy).attr("y2", cy);
		lg.filter((l) => !l.ok && l.a.status !== "missing").append("circle").attr("class", "hp-break")
			.attr("cx", (l) => (x(l.a.key) + x(l.b.key)) / 2).attr("cy", cy).attr("r", 2.5);
		if (motion) {
			lg.selectAll(".hp-track").each(function () {
				// Measure from coordinates: getTotalLength() throws while the tab is hidden.
				const len = Math.max(1, Math.abs(+this.getAttribute("x2") - +this.getAttribute("x1")));
				d3.select(this).attr("stroke-dasharray", `${len} ${len}`).attr("stroke-dashoffset", len)
					.transition().delay((_, i, n) => 150).duration(450).attr("stroke-dashoffset", 0)
					.on("end", function () { d3.select(this).attr("stroke-dasharray", null); });
			});
		}

		// Nodes
		const node = g.append("g").selectAll("g").data(stages).join("g")
			.attr("class", (d) => `hp-node s-${d.status}`)
			.attr("transform", (d) => `translate(${x(d.key)},${cy})`)
			.attr("tabindex", 0).attr("role", "button")
			.attr("aria-label", (d) => `${d.label}: ${STATUS_TEXT[d.status]}. ${d.act.text.replace(/<[^>]+>/g, "")}`);
		const body = node.append("g").attr("class", "hp-body");
		body.append("circle").attr("class", "hp-ring").attr("r", nodeR);
		body.each(function (d) {
			const b = d3.select(this);
			if (d.python) {
				drawPyLogo(b, 17, grad, { muted: d.status === "missing" });
			} else {
				b.append("path").attr("class", "hp-icon").attr("d", ICONS[d.key]).attr("transform", "translate(-7.2,-7.2) scale(0.6)");
			}
		});
		// status pip
		node.filter((d) => d.status !== "ok").append("g").attr("class", "hp-pip")
			.attr("transform", `translate(${nodeR * 0.72},${-nodeR * 0.72})`)
			.call((p) => { p.append("circle").attr("r", 5.5); p.append("text").attr("dy", "0.35em").text((d) => (d.status === "missing" ? "?" : "!")); });
		node.filter((d) => d.status === "warn" || d.status === "error").select(".hp-ring").classed("pulse", motion);

		node.append("text").attr("class", "hp-label").attr("y", nodeR + 14).text((d) => d.label);
		node.append("text").attr("class", "hp-sub").attr("y", nodeR + 26).text((d) => d.sub);

		if (motion) {
			body.attr("transform", "scale(0)").transition().duration(380).ease(d3.easeBackOut.overshoot(1.8))
				.delay((_, i) => i * 110).attr("transform", "scale(1)");
		}

		node
			.on("mouseenter", (ev, d) => {
				d3.select(ev.currentTarget).classed("hover", true);
				tip.show(`<div class="tt-h"><b>${esc(d.label)}</b><span class="tt-tag s-${d.status}">${STATUS_TEXT[d.status]}</span></div>${d.tip}<div class="tt-f">${d.act.text}</div>`, ev);
			})
			.on("mousemove", (ev) => tip.move(ev))
			.on("mouseleave", (ev) => { d3.select(ev.currentTarget).classed("hover", false); tip.hide(); })
			.on("click", (ev, d) => { tip.hide(); run(d.act.cmd, d.act.extra); })
			.on("keydown", (ev, d) => { if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); run(d.act.cmd, d.act.extra); } });
	}

	// Verdict / recommendation banner
	const verdict = root.append("div").attr("class", `hp-verdict ${h.recommended ? "warn" : "ok"}`);
	if (h.recommended) {
		verdict.append("span").attr("class", "hp-vtext").text(h.recommended.reason);
		verdict.append("button").attr("class", "btn p hp-fix").text(h.recommended.label)
			.on("click", () => run(h.recommended.command, h.recommended.command === "createVenv" ? { python: h.venv.pin } : undefined));
	} else if (h.pyproject.status === "ok") {
		verdict.append("span").attr("class", "hp-vtext").html('<i class="hp-okdot"></i>Environment matches uv.lock');
	}

	// Drift bar
	const d = h.drift;
	const total = d.inSync + d.changed.length + d.missing.length + d.extra.length;
	if (h.venv.status !== "missing" && h.lock.status !== "missing" && total) {
		const segs = [
			{ key: "sync", label: "in sync", n: d.inSync, list: [] },
			{ key: "changed", label: "wrong version", n: d.changed.length, list: d.changed },
			{ key: "missing", label: "not installed", n: d.missing.length, list: d.missing },
			{ key: "extra", label: "not in lock", n: d.extra.length, list: d.extra },
		].filter((s) => s.n);
		const dw = root.append("div").attr("class", "hp-drift");
		const head = dw.append("div").attr("class", "hp-dh");
		head.append("span").attr("class", "hp-dt").text("Lock vs installed");
		head.append("span").attr("class", "hp-dn").text(`${d.inSync}/${total - d.extra.length} match`);
		const bar = dw.append("div").attr("class", "hp-bar").attr("role", "list");
		const list = dw.append("div").attr("class", "hp-dlist");
		let open = null;
		const seg = bar.selectAll("button").data(segs).join("button")
			.attr("class", (s) => `hp-seg k-${s.key}`).attr("role", "listitem")
			.attr("aria-label", (s) => `${s.n} ${s.label}`)
			.style("flex-grow", 0)
			.on("mouseenter", (ev, s) => {
				const names = s.list.slice(0, 8).map((e) => esc(e.name)).join(", ");
				tip.show(`<div class="tt-h"><b>${s.n} ${s.label}</b></div>${names ? `<div class="tt-s">${names}${s.list.length > 8 ? "…" : ""}</div>` : ""}<div class="tt-f">${s.list.length ? "Click to list" : "Everything here matches uv.lock"}</div>`, ev);
			})
			.on("mousemove", (ev) => tip.move(ev))
			.on("mouseleave", () => tip.hide())
			.on("click", (ev, s) => { tip.hide(); open = open === s.key || !s.list.length ? null : s.key; showList(s); });
		seg.transition().duration(reduceMotion() ? 0 : 600).delay((_, i) => 300 + i * 80).style("flex-grow", (s) => s.n);
		const legend = dw.append("div").attr("class", "hp-legend");
		legend.selectAll("span").data(segs).join("span").attr("class", (s) => `k-${s.key}`)
			.html((s) => `<i></i>${s.n} ${s.label}`)
			.on("click", (ev, s) => { open = open === s.key || !s.list.length ? null : s.key; showList(s); });

		function showList(s) {
			seg.classed("on", (x) => x.key === open);
			list.html("");
			if (!open) { return; }
			const rows = list.selectAll("div").data(s.list).join("div").attr("class", "hp-drow");
			rows.append("span").attr("class", "hp-dname").text((e) => e.name)
				.on("click", (ev, e) => run("showDetail", { name: e.name }));
			rows.append("span").attr("class", "hp-dver").html((e) =>
				s.key === "changed" ? `<s>${esc(e.installed)}</s> → ${esc(e.locked)}` : s.key === "missing" ? `→ ${esc(e.locked)}` : esc(e.installed));
			list.append("div").attr("class", "hp-dfoot").call((f) => {
				f.append("button").attr("class", "btn p").text("uv sync")
					.attr("title", "Make the venv match uv.lock exactly")
					.on("click", () => run("sync", { direct: true }));
				f.append("span").attr("class", "hp-dhint").text(s.key === "extra" ? "uv sync removes packages not in uv.lock" : s.key === "changed" ? "reinstalls the locked versions" : "installs the missing packages");
			});
		}
	}

	render(container.clientWidth || 280);
	const stop = observeSize(container, (w) => render(w));
	return { destroy() { stop(); tip.hide(); } };
}

// ─────────────────────────────────────────────────────────────────────────────
// 5. Script run history — timeline of recent runs + per-script sparklines
// ─────────────────────────────────────────────────────────────────────────────

export const fmtDuration = (ms) => {
	if (ms == null || !isFinite(ms)) { return "—"; }
	if (ms < 1000) { return `${Math.round(ms)}ms`; }
	if (ms < 60000) { return `${(ms / 1000).toFixed(ms < 10000 ? 1 : 0)}s`; }
	const m = Math.floor(ms / 60000);
	return `${m}m ${Math.round((ms % 60000) / 1000)}s`;
};
export const fmtAgo = (t) => {
	const s = (Date.now() - t) / 1000;
	if (s < 45) { return "just now"; }
	if (s < 3600) { return `${Math.round(s / 60)}m ago`; }
	if (s < 86400) { return `${Math.round(s / 3600)}h ago`; }
	return `${Math.round(s / 86400)}d ago`;
};
const runStatus = (r) => (r.exitCode === 0 ? "ok" : r.exitCode == null ? "stopped" : "fail");
const STATUS_LABEL = { ok: "passed", fail: "failed", stopped: "stopped" };

export function runTimeline(container, history, opts = {}) {
	container.innerHTML = "";
	const root = d3.select(container).classed("viz-runs", true);
	const runs = history.filter((r) => r.end != null).slice(0, 40).reverse();
	if (!runs.length) {
		root.append("div").attr("class", "rt-empty").text("Run history appears here — exit codes and durations of every run.");
		return { destroy() {} };
	}
	const durs = runs.map((r) => r.end - r.start);
	const failed = runs.filter((r) => runStatus(r) === "fail").length;
	const head = root.append("div").attr("class", "rt-head");
	head.html(
		`<span class="rt-t">Recent runs</span>` +
		`<span class="rt-stat"><b>${runs.length}</b> runs</span>` +
		`<span class="rt-stat ${failed ? "bad" : "good"}"><b>${Math.round(((runs.length - failed) / runs.length) * 100)}%</b> pass</span>` +
		`<span class="rt-stat">median <b>${fmtDuration(d3.median(durs))}</b></span>`,
	);
	const svg = root.append("svg").attr("class", "viz-svg").attr("role", "list").attr("aria-label", "Recent script runs");
	const H = 56;
	const g = svg.append("g");

	function render(width) {
		g.selectAll("*").remove();
		svg.attr("viewBox", [0, 0, width, H]).attr("height", H);
		// Cap bar width (~14px) and anchor the newest run to the right edge ("now")
		const span = Math.min(width - 4, runs.length * 18);
		const x = d3.scaleBand().domain(runs.map((r) => r.runId)).range([width - 2 - span, width - 2]).paddingInner(0.25).paddingOuter(0.1);
		const y = d3.scaleSqrt().domain([0, d3.max(durs) || 1]).range([3, H - 14]);
		g.append("line").attr("class", "rt-base").attr("x1", 0).attr("x2", width).attr("y1", H - 10.5).attr("y2", H - 10.5);
		const bar = g.selectAll("rect").data(runs, (r) => r.runId).join("rect")
			.attr("class", (r) => `rt-bar s-${runStatus(r)}`)
			.attr("x", (r) => x(r.runId)).attr("width", Math.max(2, x.bandwidth()))
			.attr("rx", Math.min(2, x.bandwidth() / 2))
			.attr("y", H - 11).attr("height", 0)
			.attr("tabindex", 0).attr("role", "listitem")
			.attr("aria-label", (r) => `${r.name} ${STATUS_LABEL[runStatus(r)]} in ${fmtDuration(r.end - r.start)}, ${fmtAgo(r.end)}`);
		bar.transition().duration(reduceMotion() ? 0 : 500).delay((_, i) => i * 12)
			.attr("y", (r) => H - 11 - y(r.end - r.start)).attr("height", (r) => y(r.end - r.start));
		g.append("text").attr("class", "rt-axis").attr("x", width - 2 - span).attr("y", H - 1).text(fmtAgo(runs[0].start));
		g.append("text").attr("class", "rt-axis").attr("x", width - 2).attr("y", H - 1).attr("text-anchor", "end").text("now");
		bar
			.on("mouseenter", (ev, r) => {
				g.selectAll(".rt-bar").classed("dim", (o) => o.scriptId !== r.scriptId);
				const st = runStatus(r);
				tip.show(
					`<div class="tt-h"><b>${esc(r.name)}</b><span class="tt-tag s-${st}">${STATUS_LABEL[st]}${r.exitCode != null && r.exitCode !== 0 ? ` · exit ${r.exitCode}` : ""}</span></div>` +
					`<div class="tt-g"><span>Command</span><span><code>${esc(r.cmd)}</code></span><span>Duration</span><span>${fmtDuration(r.end - r.start)}</span><span>When</span><span>${new Date(r.start).toLocaleString()} · ${fmtAgo(r.end)}</span></div>` +
					`<div class="tt-f">Click to show the script · double-click to run again</div>`, ev);
			})
			.on("mousemove", (ev) => tip.move(ev))
			.on("mouseleave", () => { g.selectAll(".rt-bar").classed("dim", false); tip.hide(); })
			.on("click", (ev, r) => opts.onSelect?.(r.scriptId))
			.on("dblclick", (ev, r) => { tip.hide(); opts.onRun?.(r.scriptId); })
			.on("keydown", (ev, r) => { if (ev.key === "Enter") { opts.onRun?.(r.scriptId); } });
	}
	render(container.clientWidth || 280);
	const stop = observeSize(container, (w) => render(w));
	return { destroy() { stop(); tip.hide(); } };
}

/** Tiny bar sparkline of a script's last runs (oldest → newest). */
export function runSparkline(el, runs) {
	const data = runs.filter((r) => r.end != null).slice(0, 12).reverse();
	const W = 54, H = 16;
	const svg = d3.select(el).append("svg").attr("class", "rt-spark").attr("width", W).attr("height", H).attr("viewBox", [0, 0, W, H]).attr("aria-hidden", "true");
	if (!data.length) { return; }
	const x = d3.scaleBand().domain(d3.range(12)).range([0, W]).paddingInner(0.3);
	const y = d3.scaleSqrt().domain([0, d3.max(data, (r) => r.end - r.start) || 1]).range([2, H]);
	const off = 12 - data.length;
	svg.selectAll("rect").data(data).join("rect")
		.attr("class", (r) => `rt-bar s-${runStatus(r)}`)
		.attr("x", (_, i) => x(i + off)).attr("width", x.bandwidth()).attr("rx", 1)
		.attr("y", (r) => H - y(r.end - r.start)).attr("height", (r) => y(r.end - r.start))
		.append("title").text((r) => `${STATUS_LABEL[runStatus(r)]} · ${fmtDuration(r.end - r.start)} · ${fmtAgo(r.end)}`);
}

window.UvViz = { packageGraph, pythonMatrix, venvSunburst, healthPipeline, runTimeline, runSparkline, fmtBytes, fmtDuration, fmtAgo };
