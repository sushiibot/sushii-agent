// Run in a short-lived process so synchronous layout cannot block the gateway.
import { Resvg } from "@resvg/resvg-js";
import { renderMermaidSVG } from "beautiful-mermaid";

// resvg doesn't evaluate beautiful-mermaid's CSS variables or color-mix().
const colors: Record<string, string> = {
  bg: "#ffffff", fg: "#172641", _text: "#172641", "_text-sec": "#344666",
  "_text-muted": "#526580", "_text-faint": "#78879b", _line: "#476690",
  _arrow: "#245caa", "_node-fill": "#eff6ff", "_node-stroke": "#5476a5",
  "_group-fill": "#ffffff", "_group-hdr": "#e2edfb", "_inner-stroke": "#b2c5de",
  "_key-badge": "#d4e6ff",
};

const source = await Bun.stdin.text();
const svg = renderMermaidSVG(source, { font: "DejaVu Sans" })
  .replace(/<style>[\s\S]*?<\/style>/g, "")
  .replace(/var\(--([\w-]+)\)/g, (_, key) => colors[key] ?? colors.fg);

if (!svg.includes("<text ") || /<image\b|\bhref\s*=/i.test(svg)) process.exit(1);
const image = new Resvg(svg, {
  background: "white",
  font: { defaultFontFamily: "DejaVu Sans" },
  fitTo: { mode: "zoom", value: 2 },
});
if (!image.width || !image.height || image.width > 2048 || image.height > 2048) process.exit(1);
await Bun.write(Bun.stdout, image.render().asPng());
