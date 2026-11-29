/**
 * Review-Server für die Stufe-5-Kuratierung (Amendment Protokoll 01).
 *
 * Start: npm run review  →  öffnet http://localhost:8731
 * Liest die Scan-Summaries bei jedem Seitenaufruf frisch (läuft auch parallel zum Scan)
 * und schreibt Entscheidungen DIREKT nach decisions/candidates/shortlist-scan/kuratierung.json
 * (= versionierte Provenienz der Endauswahl). Kein localStorage, kein Export/Import.
 */
import * as http from "node:http";
import * as fs from "node:fs";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { score, scoreFormel } from "./gates.js";
import type { ScanSummary } from "./types.js";

function loadDeepChecks(dir: string | undefined): Record<string, unknown> {
  if (!dir || !fs.existsSync(dir)) return {};
  const out: Record<string, unknown> = {};
  for (const slug of fs.readdirSync(dir)) {
    const f = path.join(dir, slug, "summary.json");
    if (!fs.existsSync(f)) continue;
    const s = JSON.parse(fs.readFileSync(f, "utf8"));
    out[s.full_name] = s;
  }
  return out;
}

function loadData(resultsDir: string) {
  const all: ScanSummary[] = fs
    .readdirSync(resultsDir)
    .filter((f) => f.endsWith(".json"))
    .map((f) => JSON.parse(fs.readFileSync(path.join(resultsDir, f), "utf8")));
  const byStatus: Record<string, number> = {};
  for (const s of all) byStatus[s.status] = (byStatus[s.status] ?? 0) + 1;
  const rows = all
    .filter((s) => s.status === "ok")
    .map((s) => ({
      repo: s.full_name,
      fw: s.framework,
      stars: s.stars,
      score: score(s),
      s1p: s.stufen?.S1?.passing ?? 0,
      s1t: s.stufen?.S1?.total ?? 0,
      s2p: s.stufen?.S2?.passing ?? 0,
      s2t: s.stufen?.S2?.total ?? 0,
      s3p: s.stufen?.S3?.passing ?? 0,
      s3t: s.stufen?.S3?.total ?? 0,
      s4p: s.stufen?.S4?.passing ?? 0,
      s4t: s.stufen?.S4?.total ?? 0,
      kv: s.chainsFull ?? 0,
      kt: s.chainsPartial ?? 0,
      s4tok: s.s4TokensMin ?? null,
      files: s.codeFiles ?? null,
      scanDate: s.scanDate,
    }));
  return { rows, byStatus, total: all.length };
}

function loadDecisions(file: string): Record<string, unknown> {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")).entscheidungen ?? {};
  } catch {
    return {};
  }
}

function saveDecision(file: string, repo: string, patch: Record<string, unknown>) {
  const entscheidungen = loadDecisions(file);
  const cur = (entscheidungen[repo] as Record<string, unknown>) ?? {
    entscheidung: "offen",
    grund: "",
    notiz: "",
  };
  entscheidungen[repo] = { ...cur, ...patch, decidedAt: new Date().toISOString().slice(0, 10) };
  fs.writeFileSync(
    file,
    JSON.stringify(
      {
        meta: {
          zweck: "Stufe-5-Endkuratierung (Amendment Protokoll 01)",
          updatedAt: new Date().toISOString(),
        },
        entscheidungen,
      },
      null,
      2,
    ),
  );
  return entscheidungen[repo];
}

const PAGE = `<!doctype html>
<html lang="de">
<head>
<meta charset="utf-8">
<title>Repo-Kuratierung — Stufe 5</title>
<style>
  :root { --ok:#1a7f37; --warn:#9a6700; --bad:#cf222e; --mut:#656d76; --line:#d0d7de; --bg:#f6f8fa; }
  * { box-sizing:border-box; }
  body { font:14px/1.45 -apple-system,"Segoe UI",sans-serif; margin:0; padding:16px 20px 60px; color:#1f2328; }
  h1 { font-size:18px; margin:0 0 4px; }
  .sub { color:var(--mut); font-size:12.5px; margin-bottom:12px; }
  .counter { display:inline-block; background:var(--bg); border:1px solid var(--line); border-radius:6px; padding:3px 10px; margin:0 6px 10px 0; font-size:13px; }
  .counter b.ok { color:var(--ok); }
  .controls { display:flex; flex-wrap:wrap; gap:8px; margin-bottom:10px; align-items:center; }
  .controls input, .controls select { padding:4px 8px; border:1px solid var(--line); border-radius:6px; font-size:13px; }
  .controls input[type=text] { width:220px; }
  table { border-collapse:collapse; width:100%; }
  th, td { padding:5px 8px; border-bottom:1px solid var(--line); text-align:right; white-space:nowrap; }
  th { background:var(--bg); cursor:pointer; user-select:none; position:sticky; top:0; font-size:12px; }
  th.l, td.l { text-align:left; }
  tr.row:hover { background:#fafbfc; }
  td.repo a { color:#0969da; text-decoration:none; font-weight:600; }
  .fw { font-size:11px; padding:1px 7px; border-radius:10px; border:1px solid var(--line); }
  .fw.react { background:#ddf4ff; } .fw.vue { background:#dafbe1; }
  .dec-btns button { border:1px solid var(--line); background:#fff; border-radius:6px; padding:2px 8px; margin-left:3px; cursor:pointer; font-size:12px; }
  .dec-btns button:hover { background:var(--bg); }
  tr.dec-aufnehmen td { background:#f0fff4; }
  tr.dec-ablehnen td { background:#fff5f5; opacity:.75; }
  tr.dec-unklar td { background:#fff8e6; }
  .badge { font-size:11px; font-weight:700; padding:1px 7px; border-radius:10px; }
  .badge.aufnehmen { color:var(--ok); background:#dafbe1; }
  .badge.ablehnen { color:var(--bad); background:#ffebe9; }
  .badge.unklar { color:var(--warn); background:#fff8c5; }
  .badge.offen { color:var(--mut); background:var(--bg); }
  tr.detail td { background:var(--bg); text-align:left; white-space:normal; padding:10px 14px; }
  tr.detail textarea { width:100%; min-height:50px; border:1px solid var(--line); border-radius:6px; padding:6px; font:13px/1.4 inherit; }
  tr.detail select { padding:4px 8px; border:1px solid var(--line); border-radius:6px; }
  .footer { position:fixed; bottom:0; left:0; right:0; background:#fff; border-top:1px solid var(--line); padding:8px 20px; display:flex; gap:10px; align-items:center; }
  .footer .hint { color:var(--mut); font-size:12px; }
  .footer #saved { font-size:12px; color:var(--ok); margin-left:auto; }
  .num { color:var(--mut); } .num b { color:#1f2328; }
</style>
</head>
<body>
<h1>Repo-Kuratierung — Protokoll 01, Stufe 5</h1>
<div class="sub" id="subline">lade …</div>
<div id="counters"></div>
<div class="controls">
  <input type="text" id="f-search" placeholder="Repo suchen …">
  <select id="f-fw"><option value="">Framework: alle</option><option value="react">react</option><option value="vue">vue</option></select>
  <select id="f-dec"><option value="">Entscheidung: alle</option><option value="offen">offen</option><option value="aufnehmen">aufnehmen</option><option value="unklar">unklar</option><option value="ablehnen">ablehnen</option></select>
  <label>Score ≥ <input type="number" id="f-score" value="0" style="width:60px"></label>
  <span class="num" id="rowcount"></span>
</div>
<table>
  <thead><tr>
    <th class="l" data-k="dec">Status</th>
    <th class="l" data-k="repo">Repo</th>
    <th data-k="fw">FW</th>
    <th data-k="stars">★</th>
    <th data-k="score">Score</th>
    <th data-k="s1p">S1✓</th>
    <th data-k="s2p">S2✓</th>
    <th data-k="s3p">S3✓</th>
    <th data-k="s4p">S4✓</th>
    <th data-k="kv">Ketten v/t</th>
    <th data-k="s4tok">S4-Tok min</th>
    <th data-k="files">Files</th>
    <th data-k="dc">Check</th>
    <th></th>
  </tr></thead>
  <tbody id="tbody"></tbody>
</table>
<div class="footer">
  <span class="hint">Entscheidungen werden direkt in <b>decisions/candidates/shortlist-scan/kuratierung.json</b> gespeichert. Seite neu laden = frischer Scan-Stand.</span>
  <span id="saved"></span>
</div>
<script>
const GRUENDE = ["", "library-statt-app", "testqualitaet-ungenuegend", "domaene-redundant",
  "kontaminationsverdacht", "zu-gross", "zu-klein-trivial", "build-probleme", "sonstiges"];
let DATA = [], dec = {}, DC = {}, sortKey = "score", sortDir = -1, expanded = null;

function decOf(repo) { return dec[repo] || { entscheidung: "offen", grund: "", notiz: "" }; }
function dcState(repo) {
  const c = DC[repo];
  if (!c) return "";
  if (c.status === "fehler") return "fehler";
  return c.testsuite && c.testsuite.gruen ? "gruen" : "rot";
}
function dcBadge(repo) {
  const st = dcState(repo);
  if (!st) return "—";
  const c = DC[repo];
  if (st === "fehler") return '<span class="badge ablehnen" title="' + esc(c.error || "") + '">Fehler</span>';
  const ts = c.testsuite;
  const label = (st === "gruen" ? "grün" : "ROT") + (ts.total != null ? " " + ts.passed + "/" + ts.total : "");
  return '<span class="badge ' + (st === "gruen" ? "aufnehmen" : "ablehnen") + '">' + label + "</span>";
}
function dcDetail(repo) {
  const c = DC[repo];
  if (!c) return "<i>kein Deep-Check vorhanden</i> — <code>npm run deepcheck</code> bzw. --repos=" + esc(repo);
  if (c.status === "fehler") return "<b>Deep-Check-Fehler:</b><pre style='white-space:pre-wrap'>" + esc(c.error || "") + "</pre>";
  const ts = c.testsuite || {}, cv = c.coverageVerify || {}, gh = c.github || {};
  const stufen = Object.entries(c.stufen || {}).map(([k, v]) => k + " " + v.allGates + "/" + v.total).join(" · ");
  return "<b>Faktenblatt (Deep-Check " + c.checkDate + ")</b><br>" +
    "Testsuite: <b>" + (ts.gruen ? "GRÜN" : "ROT") + "</b> (" + (ts.passed ?? "?") + "/" + (ts.total ?? "?") +
    ", Exit " + ts.exitCode + ", " + ts.durationSec + "s) · <code>" + esc(ts.command || "") + "</code><br>" +
    "Gates inkl. Coverage-Verify: " + (stufen || "—") + "<br>" +
    "Coverage-Verify: " + esc(JSON.stringify(cv.counts || {})) + " · Median Entry-Coverage " + (cv.medianEntryPct ?? "—") + "%<br>" +
    "GitHub: erstellt " + (gh.createdAt || "—") + " · letzter Push " + (gh.pushedAt || "—") +
    " · Lizenz " + (gh.license || "—") + (gh.archived ? " · <b>ARCHIVIERT</b>" : "") +
    (gh.description ? "<br><i>" + esc(gh.description) + "</i>" : "");
}
function setDec(repo, patch) {
  dec[repo] = { ...decOf(repo), ...patch };
  render();
  fetch("/api/decision", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ repo, patch }) })
    .then(r => { if (!r.ok) throw new Error(r.status); return r.json(); })
    .then(e => { dec[repo] = e; flash("gespeichert: " + repo); })
    .catch(() => flash("FEHLER beim Speichern — läuft der Server noch?", true));
}
let flashTimer;
function flash(msg, bad) {
  const el = document.getElementById("saved");
  el.textContent = msg;
  el.style.color = bad ? "var(--bad)" : "var(--ok)";
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => { el.textContent = ""; }, 2500);
}
function esc(s) { return String(s).replace(/[&<>"]/g, c => ({ "&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;" }[c])); }

function filtered() {
  const q = document.getElementById("f-search").value.toLowerCase();
  const fw = document.getElementById("f-fw").value;
  const fd = document.getElementById("f-dec").value;
  const ms = Number(document.getElementById("f-score").value || 0);
  let rows = DATA.filter(r =>
    (!q || r.repo.toLowerCase().includes(q)) &&
    (!fw || r.fw === fw) &&
    (!fd || decOf(r.repo).entscheidung === fd) &&
    r.score >= ms
  );
  rows.sort((a, b) => {
    let va = sortKey === "dec" ? decOf(a.repo).entscheidung : sortKey === "dc" ? dcState(a.repo) : a[sortKey];
    let vb = sortKey === "dec" ? decOf(b.repo).entscheidung : sortKey === "dc" ? dcState(b.repo) : b[sortKey];
    if (va == null) va = -1; if (vb == null) vb = -1;
    return (typeof va === "string" ? va.localeCompare(vb) : va - vb) * sortDir;
  });
  return rows;
}

function render() {
  const rows = filtered();
  const counts = { aufnehmen: { react: 0, vue: 0 }, unklar: 0, ablehnen: 0 };
  for (const r of DATA) {
    const e = decOf(r.repo).entscheidung;
    if (e === "aufnehmen") counts.aufnehmen[r.fw]++;
    else if (e === "unklar") counts.unklar++;
    else if (e === "ablehnen") counts.ablehnen++;
  }
  const tot = counts.aufnehmen.react + counts.aufnehmen.vue;
  document.getElementById("counters").innerHTML =
    '<span class="counter">aufgenommen: <b class="ok">' + tot + '</b> / Ziel 5–15 (React ' +
    counts.aufnehmen.react + " · Vue " + counts.aufnehmen.vue + ", Vue nachsteuern ~3:1)</span>" +
    '<span class="counter">unklar: ' + counts.unklar + "</span>" +
    '<span class="counter">abgelehnt: ' + counts.ablehnen + "</span>";
  document.getElementById("rowcount").textContent = rows.length + " / " + DATA.length + " Repos";

  document.getElementById("tbody").innerHTML = rows.map(r => {
    const d = decOf(r.repo);
    const p = (pp, tt) => "<b>" + pp + "</b>/" + tt;
    let html = '<tr class="row dec-' + d.entscheidung + '">' +
      '<td class="l"><span class="badge ' + d.entscheidung + '">' + d.entscheidung + "</span>" +
      '<span class="dec-btns">' +
      "<button onclick=\\"setDec('" + r.repo + "',{entscheidung:'aufnehmen'})\\">✓</button>" +
      "<button onclick=\\"setDec('" + r.repo + "',{entscheidung:'unklar'})\\">?</button>" +
      "<button onclick=\\"setDec('" + r.repo + "',{entscheidung:'ablehnen'})\\">✗</button>" +
      "</span></td>" +
      '<td class="l repo"><a href="https://github.com/' + r.repo + '" target="_blank">' + esc(r.repo) + "</a></td>" +
      '<td><span class="fw ' + r.fw + '">' + r.fw + "</span></td>" +
      "<td>" + r.stars + "</td><td><b>" + r.score + "</b></td>" +
      '<td class="num">' + p(r.s1p, r.s1t) + '</td><td class="num">' + p(r.s2p, r.s2t) + "</td>" +
      '<td class="num">' + p(r.s3p, r.s3t) + '</td><td class="num">' + p(r.s4p, r.s4t) + "</td>" +
      "<td>" + r.kv + "/" + r.kt + "</td>" +
      "<td>" + (r.s4tok == null ? "—" : r.s4tok.toLocaleString("de-DE")) + "</td>" +
      "<td>" + (r.files ?? "—") + "</td>" +
      "<td>" + dcBadge(r.repo) + "</td>" +
      "<td><button onclick=\\"toggle('" + r.repo + "')\\">" + (expanded === r.repo ? "▴" : "▾") + "</button></td></tr>";
    if (expanded === r.repo) {
      html += '<tr class="detail"><td colspan="14">' +
        '<div style="margin-bottom:10px">' + dcDetail(r.repo) + "</div>" +
        "<label>Grund (bei ablehnen/unklar): <select onchange=\\"setDec('" + r.repo + "',{grund:this.value})\\">" +
        GRUENDE.map(g => '<option value="' + g + '"' + (d.grund === g ? " selected" : "") + ">" + (g || "—") + "</option>").join("") +
        "</select></label><br><br>" +
        "<textarea placeholder=\\"Notiz (Domäne, Testqualität, Auffälligkeiten) …\\" " +
        "onblur=\\"setDec('" + r.repo + "',{notiz:this.value})\\">" + esc(d.notiz) + "</textarea>" +
        '<div class="num" style="margin-top:6px">Scan ' + r.scanDate + " · entschieden " + (d.decidedAt || "—") + "</div></td></tr>";
    }
    return html;
  }).join("");
}

function toggle(repo) { expanded = expanded === repo ? null : repo; render(); }

async function load() {
  const j = await (await fetch("/api/data")).json();
  DATA = j.rows;
  dec = j.entscheidungen;
  DC = j.deepchecks || {};
  document.getElementById("subline").innerHTML =
    "Scan-Status über " + j.total + " Repos: " +
    Object.entries(j.byStatus).map(([k, v]) => k + "&nbsp;" + v).join(" · ") +
    " · ${scoreFormel()} — Sortierhilfe, <b>Ranking ≠ Auswahl</b>";
  render();
}

document.querySelectorAll("th[data-k]").forEach(th => th.addEventListener("click", () => {
  const k = th.dataset.k;
  if (sortKey === k) sortDir *= -1; else { sortKey = k; sortDir = k === "repo" || k === "fw" || k === "dec" ? 1 : -1; }
  render();
}));
["f-search", "f-fw", "f-dec", "f-score"].forEach(id =>
  document.getElementById(id).addEventListener("input", render));
load();
</script>
</body>
</html>
`;

function main() {
  const args = process.argv.slice(2);
  const resultsDir = args.find((a) => !a.startsWith("--"));
  const decisionsFile = args.find((a) => a.startsWith("--decisions="))?.slice(12);
  const deepcheckDir = args.find((a) => a.startsWith("--deepcheck="))?.slice(12);
  const port = Number(args.find((a) => a.startsWith("--port="))?.slice(7) ?? 8731);
  if (!resultsDir || !decisionsFile) {
    console.error(
      "Usage: tsx src/review-server.ts <results-dir> --decisions=<kuratierung.json> [--deepcheck=<dir>] [--port=8731]",
    );
    process.exit(1);
  }

  const server = http.createServer((req, res) => {
    if (req.method === "GET" && req.url === "/") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(PAGE);
    } else if (req.method === "GET" && req.url === "/api/data") {
      const data = loadData(resultsDir);
      res.writeHead(200, { "Content-Type": "application/json" }).end(
        JSON.stringify({
          ...data,
          entscheidungen: loadDecisions(decisionsFile),
          deepchecks: loadDeepChecks(deepcheckDir),
        }),
      );
    } else if (req.method === "POST" && req.url === "/api/decision") {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        try {
          const { repo, patch } = JSON.parse(body);
          if (typeof repo !== "string" || typeof patch !== "object") throw new Error("bad request");
          const saved = saveDecision(decisionsFile, repo, patch);
          res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(saved));
        } catch (e) {
          res.writeHead(400).end(String(e));
        }
      });
    } else {
      res.writeHead(404).end();
    }
  });

  server.listen(port, () => {
    const url = `http://localhost:${port}`;
    console.error(
      `[review] läuft auf ${url} — Entscheidungen -> ${decisionsFile} (Strg-C zum Beenden)`,
    );
    if (process.platform === "darwin") spawn("open", [url], { stdio: "ignore" });
  });
}

main();
