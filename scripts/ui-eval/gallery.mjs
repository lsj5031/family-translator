import fs from "node:fs/promises";
import path from "node:path";

const escape = (value) =>
  String(value).replace(/[&<>"]/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[character]);

export async function writeGallery(outDir, report) {
  const groups = new Map();
  for (const file of report.screenshots || []) {
    const relative = path.relative(outDir, file);
    const group = relative.split(path.sep)[1] || "other";
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group).push(relative);
  }
  const sections = [...groups.entries()]
    .map(
      ([group, files]) => `
  <section>
    <h2>${escape(group)}</h2>
    <div class="grid">
      ${files
        .map(
          (file) => `<figure><a href="${escape(file)}"><img loading="lazy" src="${escape(file)}" alt="${escape(file)}"></a><figcaption>${escape(path.basename(file, ".png"))}</figcaption></figure>`,
        )
        .join("\n      ")}
    </div>
  </section>`,
    )
    .join("\n");
  const live = (report.live || []).filter((run) => run.timeline);
  const liveRows = live
    .map(
      (run) =>
        `<tr><td>${escape(run.name)}</td><td>${run.timeline.firstDraftMs ?? "—"} ms</td><td>${run.timeline.firstFinalMs ?? "—"} ms</td><td>${run.render?.medianFrameMs ?? "—"} ms / ${run.render?.p95FrameMs ?? "—"} ms</td><td>${run.render?.clsTotal ?? "—"}</td></tr>`,
    )
    .join("\n");
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Family Translator UI evaluation</title>
<style>
  :root { color-scheme: light dark; font-family: system-ui, -apple-system, sans-serif; }
  body { margin: 0; padding: 32px; background: #f3f1e9; color: #1e2b26; }
  @media (prefers-color-scheme: dark) { body { background: #0e1411; color: #edf3ee; } a { color: #5ad39a; } }
  h1 { font-size: 22px; margin: 0 0 6px; }
  h2 { font-size: 15px; letter-spacing: .08em; text-transform: uppercase; color: #5d6c63; margin: 34px 0 12px; }
  p { max-width: 70ch; line-height: 1.6; color: #5d6c63; }
  table { border-collapse: collapse; margin: 8px 0 24px; font-size: 14px; }
  th, td { padding: 6px 14px 6px 0; text-align: left; border-bottom: 1px solid #cfcabb; }
  .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(190px, 1fr)); gap: 18px; }
  figure { margin: 0; }
  img { width: 100%; height: auto; border: 1px solid #cfcabb; border-radius: 10px; background: #fff; }
  figcaption { font-size: 12px; margin-top: 6px; color: #5d6c63; }
</style>
</head>
<body>
<h1>Family Translator · UI evaluation</h1>
<p>${escape(report.meta?.startedAt || "")} · commit ${escape(report.meta?.gitHead || "")} · ${escape(report.meta?.note || "")}. Every file is a real page render; drafts, history and failures use a scripted WebSocket so the state is reproducible.</p>
${liveRows ? `<h2>Live model runs</h2><table><thead><tr><th>Run</th><th>First draft</th><th>First final</th><th>Frame median / p95</th><th>CLS</th></tr></thead><tbody>${liveRows}</tbody></table>` : ""}
${sections}
</body>
</html>
`;
  await fs.writeFile(path.join(outDir, "index.html"), html);
  return path.join(outDir, "index.html");
}

if (process.argv[1] && process.argv[1].endsWith("gallery.mjs")) {
  const outDir = path.resolve(process.argv[2] || ".amp/out/ui-eval");
  const report = JSON.parse(await fs.readFile(path.join(outDir, "report.json"), "utf8"));
  await writeGallery(outDir, report);
  process.stdout.write(`Gallery: ${path.join(outDir, "index.html")}\n`);
}
