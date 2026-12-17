// Builds media/uv-icons.woff from media/icons/*.svg so the extension's own icons
// can be used as product icons — $(uv-run) — which VS Code tints with the
// active theme's icon colour, unlike plain SVG image icons.
// Run with: npm run build:icons
import fs from "node:fs";
import path from "node:path";
import SVGIcons2SVGFontStream from "svgicons2svgfont"; // CommonJS: default export is the stream class
import svg2ttf from "svg2ttf";
import ttf2woff from "ttf2woff";

const dir = "media/icons";
const glyphs = { "uv-run": 0xe000 };

const fontStream = new SVGIcons2SVGFontStream({ fontName: "uv-icons", normalize: true, fontHeight: 1000, centerHorizontally: true, log: () => {} });
let svgFont = "";
fontStream.on("data", (c) => (svgFont += c));
fontStream.on("end", () => {
	const ttf = svg2ttf(svgFont, {});
	const woff = ttf2woff(new Uint8Array(ttf.buffer));
	fs.writeFileSync("media/uv-icons.woff", Buffer.from(woff.buffer ?? woff));
	console.log("wrote media/uv-icons.woff");
});
for (const [name, code] of Object.entries(glyphs)) {
	const g = fs.createReadStream(path.join(dir, `${name}.svg`));
	g.metadata = { name, unicode: [String.fromCodePoint(code)] };
	fontStream.write(g);
}
fontStream.end();
