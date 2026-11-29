/**
 * GitHub-Suchlauf (Protokoll 01, Stufen 0–2 + Dedup).
 *
 * Ablauf: SUCHLAUF unten ausfüllen (Name, Stichtag, Queries oder Repo-Liste) → `npm run search`
 * → das Ergebnis-Artefakt decisions/candidates/suchlauf-<name>.json hält fest, was rein ging
 * und was raus kam: aufgelöste Parameter, Trefferzahl je Query, Ablehnungsgrund je Repo,
 * Output-Pfade — analog zur run-result.json der Migration. Vergangene Läufe leben NICHT im
 * Code, sondern in ihren Artefakten (Runden 1+2 zusätzlich als archivierte
 * select_candidates*.sh, deren Parameter die Artefakte 1:1 spiegeln).
 *
 * Usage: npx tsx src/search.ts   (braucht `gh` authentifiziert)
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { researchCandidatesRoot } from "../../experiment-core/src/data-paths.js";
import { readJsonFile } from "../../experiment-core/src/fs.js";
import { ghText, type GhPolicy } from "../../experiment-core/src/github-cli.js";

interface QueryDef {
  label: string;
  q: string;
}

/** Listenmodus: feste Repo-Liste statt Query-Discovery. */
export interface RepoListe {
  /** JSON-Array mit mindestens `full_name`; weitere Felder ersetzt der API-Abruf. */
  path: string;
  minStars: number;
  /** ISO-Datum; `pushed_at` muss auf oder nach diesem Tag liegen. */
  pushedSince: string;
}

interface SuchlaufConfig {
  name: string;
  accessDate: string;
  notiz?: string;
  queries: QueryDef[];
  /** gesetzt: Discovery liest die Liste statt zu suchen; `queries` bleibt leer */
  repoList?: RepoListe;
  gates: {
    licenses: string[];
    /** erlaubte Framework-XOR-Verdicts ("ambiguous" lehnt immer ab) */
    frameworks: ("react" | "vue")[];
    requireTypescript: boolean;
    requireTestScript: boolean;
    /** Substring-Match gegen dependency-Namen */
    testFrameworks: string[];
    /** Test ist ">" (Kalliamvakou): 2 heißt mindestens 3 Committer */
    minCommittersExclusive: number;
  };
  /** discovered-Dateien früherer Läufe (relativ zu candidates/), gegen die dedupliziert wird */
  dedupAgainst?: string[];
  out: {
    discovered: string;
    /** nur bei dedupAgainst: die nach Dedup übrigen (= Filter-Input) */
    discoveredNew?: string;
    shortlist: string;
    result: string;
  };
}

// Der NÄCHSTE Suchlauf — vor dem Lauf ausfüllen (accessDate + queries bzw. repoList sind der
// Guard gegen versehentliche Läufe), danach mitsamt Artefakt committen und in Protokoll 01
// dokumentieren. Abgeschlossene Konfigurationen bleiben als Konstante stehen; SUCHLAUF unten
// zeigt auf den aktiven Lauf.
const RUNDE5: SuchlaufConfig = {
  name: "runde5",
  accessDate: "2026-09-13",
  notiz:
    "Zweiter Ausbau für vue→react (nach runde4 bei 119 Cap-5-Slots): Vue-Projekte mit TypeScript als Hauptsprache (Stichwortsuche) und Vue-nahe Topics (nuxt, vite, pinia, element-plus, vuetify, vue-components, vue-router, vue-plugin). Kriterien unverändert (≥100 Sterne, 24-Monats-Korridor, Gates aus Protokoll 01); Gate-Prüfung akzeptiert test:unit wie der Deep-Check und bewertet die Framework-Zugehörigkeit über Laufzeit-/Peer-Abhängigkeiten. Dedup gegen alle vier bisherigen Discovery-Pools.",
  queries: [
    {
      label: "vue keyword TS stars:100..300",
      q: "vue language:TypeScript stars:100..300 pushed:>=2024-09-13 fork:false archived:false",
    },
    {
      label: "vue keyword TS stars:>300",
      q: "vue language:TypeScript stars:>300 pushed:>=2024-09-13 fork:false archived:false",
    },
    {
      label: "topic:nuxt TS",
      q: "topic:nuxt language:TypeScript stars:>=100 pushed:>=2024-09-13 fork:false archived:false",
    },
    {
      label: "topic:nuxt Vue",
      q: "topic:nuxt language:Vue stars:>=100 pushed:>=2024-09-13 fork:false archived:false",
    },
    {
      label: "topic:vite Vue",
      q: "topic:vite language:Vue stars:>=100 pushed:>=2024-09-13 fork:false archived:false",
    },
    {
      label: "topic:pinia",
      q: "topic:pinia stars:>=100 pushed:>=2024-09-13 fork:false archived:false",
    },
    {
      label: "topic:element-plus",
      q: "topic:element-plus stars:>=100 pushed:>=2024-09-13 fork:false archived:false",
    },
    {
      label: "topic:vuetify",
      q: "topic:vuetify stars:>=100 pushed:>=2024-09-13 fork:false archived:false",
    },
    {
      label: "topic:vue-components",
      q: "topic:vue-components stars:>=100 pushed:>=2024-09-13 fork:false archived:false",
    },
    {
      label: "topic:vue-component",
      q: "topic:vue-component stars:>=100 pushed:>=2024-09-13 fork:false archived:false",
    },
    {
      label: "topic:vue-router",
      q: "topic:vue-router stars:>=100 pushed:>=2024-09-13 fork:false archived:false",
    },
    {
      label: "topic:vue-plugin",
      q: "topic:vue-plugin stars:>=100 pushed:>=2024-09-13 fork:false archived:false",
    },
  ],
  gates: {
    licenses: ["MIT", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause"],
    frameworks: ["react", "vue"],
    requireTypescript: true,
    requireTestScript: true,
    testFrameworks: [
      "vitest",
      "jest",
      "@testing-library",
      "cypress",
      "playwright",
      "@vue/test-utils",
      "@playwright/test",
    ],
    minCommittersExclusive: 2,
  },
  dedupAgainst: [
    "discovered.json",
    "discovered-vue2.json",
    "discovered-runde3.json",
    "discovered-runde4.json",
  ],
  out: {
    discovered: "discovered-runde5.json",
    discoveredNew: "discovered-runde5.neu.json",
    shortlist: "shortlist-runde5.json",
    result: "suchlauf-runde5.json",
  },
};

const RUNDE6_VERSIONSSTRANG: SuchlaufConfig = {
  name: "runde6-versionsstrang",
  accessDate: "2026-09-18",
  notiz:
    "Listenmodus statt Query-Discovery: Vue-Repositories aus dem Versionsstrang Vue 2→3, die im Cross-Strang nie geprüft wurden. Sternschwelle (≥ 100) und Push-Korridor (24 Monate, pushed_at ≥ 2024-09-18) stecken hier nicht im Query-String, sondern laufen als eigene Gates vor den Gates aus Protokoll 01; der Trichter weist sie damit aus. Dedup gegen die fünf bisherigen Discovery-Pools ist im Listenmodus ausgesetzt: ein Eintrag dort war nur Suchtreffer, nicht geprüfter Kandidat — die Liste ist bereits gegen die geprüften Repos gefiltert.",
  queries: [],
  repoList: {
    path: "/var/tmp/ma-akquise/version-vue-kandidaten.json",
    minStars: 100,
    pushedSince: "2024-09-18",
  },
  gates: { ...RUNDE5.gates, frameworks: ["vue"] },
  dedupAgainst: [
    "discovered.json",
    "discovered-vue2.json",
    "discovered-runde3.json",
    "discovered-runde4.json",
    "discovered-runde5.json",
  ],
  out: {
    discovered: "discovered-runde6-versionsstrang.json",
    discoveredNew: "discovered-runde6-versionsstrang.neu.json",
    shortlist: "shortlist-runde6-versionsstrang.json",
    result: "suchlauf-runde6-versionsstrang.json",
  },
};

const RUNDE6: SuchlaufConfig = {
  name: "runde6",
  accessDate: "2026-09-18",
  notiz:
    "Dritter Ausbau für vue→react nach Umstellung auf hartes Cap 2 je Repository (Protokoll 17): die bisherigen Pools (language:Vue vollständig gebändert, Stichwort vue mit TypeScript, Vue-Topics aus runde5) sind ohne Trefferabschneidung ausgeschöpft. Runde 6 sucht Repositories, die das Token „vue“ nicht tragen (Stichwörter vue3, vuejs, nuxt, composable jeweils mit TypeScript) und weitere Vue-Ökosystem-Topics. Kriterien unverändert (≥100 Sterne, 24-Monats-Korridor, Gates aus Protokoll 01); Dedup gegen alle sechs bisherigen Discovery-Pools.",
  queries: [
    {
      label: "vue3 keyword TS",
      q: "vue3 language:TypeScript stars:>=100 pushed:>=2024-09-18 fork:false archived:false",
    },
    {
      label: "vuejs keyword TS",
      q: "vuejs language:TypeScript stars:>=100 pushed:>=2024-09-18 fork:false archived:false",
    },
    {
      label: "nuxt keyword TS",
      q: "nuxt language:TypeScript stars:>=100 pushed:>=2024-09-18 fork:false archived:false",
    },
    {
      label: "composable keyword TS",
      q: "composable language:TypeScript stars:>=100 pushed:>=2024-09-18 fork:false archived:false",
    },
    {
      label: "topic:composables",
      q: "topic:composables stars:>=100 pushed:>=2024-09-18 fork:false archived:false",
    },
    {
      label: "topic:vue-composition-api",
      q: "topic:vue-composition-api stars:>=100 pushed:>=2024-09-18 fork:false archived:false",
    },
    {
      label: "topic:composition-api",
      q: "topic:composition-api stars:>=100 pushed:>=2024-09-18 fork:false archived:false",
    },
    {
      label: "topic:vueuse",
      q: "topic:vueuse stars:>=100 pushed:>=2024-09-18 fork:false archived:false",
    },
    {
      label: "topic:quasar",
      q: "topic:quasar stars:>=100 pushed:>=2024-09-18 fork:false archived:false",
    },
    {
      label: "topic:quasar-framework",
      q: "topic:quasar-framework stars:>=100 pushed:>=2024-09-18 fork:false archived:false",
    },
    {
      label: "topic:primevue",
      q: "topic:primevue stars:>=100 pushed:>=2024-09-18 fork:false archived:false",
    },
    {
      label: "topic:naive-ui",
      q: "topic:naive-ui stars:>=100 pushed:>=2024-09-18 fork:false archived:false",
    },
    {
      label: "topic:vue-directive",
      q: "topic:vue-directive stars:>=100 pushed:>=2024-09-18 fork:false archived:false",
    },
    {
      label: "topic:vue-library",
      q: "topic:vue-library stars:>=100 pushed:>=2024-09-18 fork:false archived:false",
    },
    {
      label: "topic:vue3-components",
      q: "topic:vue3-components stars:>=100 pushed:>=2024-09-18 fork:false archived:false",
    },
    {
      label: "topic:vue-ui",
      q: "topic:vue-ui stars:>=100 pushed:>=2024-09-18 fork:false archived:false",
    },
    {
      label: "topic:vue-typescript",
      q: "topic:vue-typescript stars:>=100 pushed:>=2024-09-18 fork:false archived:false",
    },
    {
      label: "topic:vue3-typescript",
      q: "topic:vue3-typescript stars:>=100 pushed:>=2024-09-18 fork:false archived:false",
    },
    {
      label: "topic:vitepress",
      q: "topic:vitepress stars:>=100 pushed:>=2024-09-18 fork:false archived:false",
    },
    {
      label: "topic:vuepress",
      q: "topic:vuepress stars:>=100 pushed:>=2024-09-18 fork:false archived:false",
    },
    {
      label: "topic:uniapp",
      q: "topic:uniapp stars:>=100 pushed:>=2024-09-18 fork:false archived:false",
    },
    {
      label: "topic:uni-app",
      q: "topic:uni-app stars:>=100 pushed:>=2024-09-18 fork:false archived:false",
    },
    {
      label: "topic:vue-i18n",
      q: "topic:vue-i18n stars:>=100 pushed:>=2024-09-18 fork:false archived:false",
    },
    {
      label: "topic:vue-admin",
      q: "topic:vue-admin stars:>=100 pushed:>=2024-09-18 fork:false archived:false",
    },
    {
      label: "topic:vue3-admin",
      q: "topic:vue3-admin stars:>=100 pushed:>=2024-09-18 fork:false archived:false",
    },
  ],
  gates: {
    licenses: ["MIT", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause"],
    frameworks: ["react", "vue"],
    requireTypescript: true,
    requireTestScript: true,
    testFrameworks: [
      "vitest",
      "jest",
      "@testing-library",
      "cypress",
      "playwright",
      "@vue/test-utils",
      "@playwright/test",
    ],
    minCommittersExclusive: 2,
  },
  dedupAgainst: [
    "discovered.json",
    "discovered-vue2.json",
    "discovered-runde3.json",
    "discovered-runde4.json",
    "discovered-runde5.json",
    "discovered-runde6-versionsstrang.json",
  ],
  out: {
    discovered: "discovered-runde6.json",
    discoveredNew: "discovered-runde6.neu.json",
    shortlist: "shortlist-runde6.json",
    result: "suchlauf-runde6.json",
  },
};

const RUNDE7: SuchlaufConfig = {
  name: "runde7",
  accessDate: "2026-09-18",
  notiz:
    "Vierter Ausbau für vue→react: der Pool ab 100 Sternen ist nach runde6 ausgeschöpft (128 von 140 Cap-2-Plätzen). Runde 7 senkt als einzige Kriterienänderung die Sternschwelle auf 50–99 (Korridor, Lizenz, TypeScript, Test-Gates unverändert) und fragt language:Vue vollständig gebändert sowie die Stichwort- und Topic-Queries der Runden 4–6 in diesem Sternband ab. Dedup gegen alle sieben bisherigen Discovery-Pools.",
  queries: [
    {
      label: "language:Vue stars:50..69",
      q: "language:Vue stars:50..69 pushed:>=2024-09-18 fork:false archived:false",
    },
    {
      label: "language:Vue stars:70..99",
      q: "language:Vue stars:70..99 pushed:>=2024-09-18 fork:false archived:false",
    },
    {
      label: "vue keyword TS stars:50..99",
      q: "vue language:TypeScript stars:50..99 pushed:>=2024-09-18 fork:false archived:false",
    },
    {
      label: "topic:vue TS stars:50..99",
      q: "topic:vue language:TypeScript stars:50..99 pushed:>=2024-09-18 fork:false archived:false",
    },
    {
      label: "topic:vue3 stars:50..99",
      q: "topic:vue3 stars:50..99 pushed:>=2024-09-18 fork:false archived:false",
    },
    {
      label: "topic:vuejs stars:50..99",
      q: "topic:vuejs stars:50..99 pushed:>=2024-09-18 fork:false archived:false",
    },
    {
      label: "topic:nuxt stars:50..99",
      q: "topic:nuxt stars:50..99 pushed:>=2024-09-18 fork:false archived:false",
    },
    {
      label: "vue3 keyword TS stars:50..99",
      q: "vue3 language:TypeScript stars:50..99 pushed:>=2024-09-18 fork:false archived:false",
    },
    {
      label: "nuxt keyword TS stars:50..99",
      q: "nuxt language:TypeScript stars:50..99 pushed:>=2024-09-18 fork:false archived:false",
    },
    {
      label: "topic:vue-components stars:50..99",
      q: "topic:vue-components stars:50..99 pushed:>=2024-09-18 fork:false archived:false",
    },
    {
      label: "topic:pinia stars:50..99",
      q: "topic:pinia stars:50..99 pushed:>=2024-09-18 fork:false archived:false",
    },
  ],
  gates: {
    licenses: ["MIT", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause"],
    frameworks: ["react", "vue"],
    requireTypescript: true,
    requireTestScript: true,
    testFrameworks: [
      "vitest",
      "jest",
      "@testing-library",
      "cypress",
      "playwright",
      "@vue/test-utils",
      "@playwright/test",
    ],
    minCommittersExclusive: 2,
  },
  dedupAgainst: [
    "discovered.json",
    "discovered-vue2.json",
    "discovered-runde3.json",
    "discovered-runde4.json",
    "discovered-runde5.json",
    "discovered-runde6-versionsstrang.json",
    "discovered-runde6.json",
  ],
  out: {
    discovered: "discovered-runde7.json",
    discoveredNew: "discovered-runde7.neu.json",
    shortlist: "shortlist-runde7.json",
    result: "suchlauf-runde7.json",
  },
};

const SUCHLAUF: SuchlaufConfig = RUNDE7;

type Ablehnungsgrund =
  | "lizenz"
  | "package-json"
  | "framework"
  | "typescript"
  | "test-script"
  | "test-framework"
  | "committers"
  // nur im Listenmodus: was die Query-Strings sonst implizit erledigen
  | "repo-nicht-erreichbar"
  | "fork-archiviert"
  | "sterne"
  | "push-korridor";

interface Ablehnung {
  full_name: string;
  grund: Ablehnungsgrund;
}

interface RepoEintrag {
  full_name: string;
  source_query: string;
  stars: number;
  pushed_at: string;
  license: string;
  default_branch: string;
  framework?: string;
  /** nur gesetzt, wenn die Zugehörigkeit aus den Workspace-Unterpaketen stammt */
  framework_source?: string;
  committers_min?: number;
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..", "..", "..");
const CANDIDATES_DIR = researchCandidatesRoot();

// Die Discovery-Laeufe brachen bisher an GitHubs Sekundaerlimits ab; die Politik entspricht
// der des Repository-Discovery-Pfads in version-harness/src/discover.ts.
const GH_POLICY: GhPolicy = {
  attempts: 4,
  retryPattern: /rate limit|secondary rate|abuse|\b(403|429|500|502|503|504)\b/i,
  waitSeconds: (attempt) => Math.min(15 * attempt, 45),
  retryNotice: "  [gh] Rate-Limit",
  failure: "error",
};

function gh(args: string[]): string {
  return ghText(args, GH_POLICY) ?? "";
}

function ghTry(args: string[]): string | null {
  return ghText(args, { ...GH_POLICY, failure: "null" }, 64 * 1024 * 1024);
}

function discover(query: QueryDef): RepoEintrag[] {
  const out = gh([
    "api",
    "-X",
    "GET",
    "search/repositories",
    "-f",
    `q=${query.q}`,
    "-f",
    "per_page=100",
    "--paginate",
    "--jq",
    '.items[] | {full_name, stars: .stargazers_count, pushed_at, license: (.license.spdx_id // "NONE"), default_branch}',
  ]);
  return out
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((l) => ({ ...JSON.parse(l), source_query: query.label }));
}

function repoMeta(fullName: string): any | null {
  const raw = ghTry(["api", `repos/${fullName}`]);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export type RepoAbruf = (fullName: string) => any | null;

/** Listenmodus: jedes Repo der Liste einmal über die API auflösen. Mitgelieferte Felder der
 *  Liste zählen nicht — maßgeblich ist der Stand am Stichtag. */
export function ladeRepoListe(
  liste: RepoListe,
  abruf: RepoAbruf = repoMeta,
): { repos: RepoEintrag[]; ablehnungen: Ablehnung[] } {
  const quelle = readJsonFile<{ full_name: string }[]>(liste.path);
  const label = `liste:${path.basename(liste.path)}`;
  const repos: RepoEintrag[] = [];
  const ablehnungen: Ablehnung[] = [];
  for (const eintrag of quelle) {
    const meta = abruf(eintrag.full_name);
    if (!meta) {
      ablehnungen.push({ full_name: eintrag.full_name, grund: "repo-nicht-erreichbar" });
      continue;
    }
    if (meta.fork || meta.archived) {
      ablehnungen.push({ full_name: eintrag.full_name, grund: "fork-archiviert" });
      continue;
    }
    repos.push({
      full_name: meta.full_name ?? eintrag.full_name,
      source_query: label,
      stars: meta.stargazers_count ?? 0,
      pushed_at: meta.pushed_at,
      license: meta.license?.spdx_id ?? "NONE",
      default_branch: meta.default_branch,
    });
  }
  return { repos, ablehnungen };
}

/** Sternschwelle und Push-Korridor stecken bei Query-Läufen im Query-String; im Listenmodus
 *  sind sie eigene Gates, damit das Protokoll den vollständigen Trichter zeigt. */
export function pruefeListenGates(repo: RepoEintrag, liste: RepoListe): Ablehnungsgrund | null {
  if (repo.stars < liste.minStars) return "sterne";
  if (repo.pushed_at.slice(0, 10) < liste.pushedSince) return "push-korridor";
  return null;
}

export type FrameworkVerdikt = "react" | "vue" | "ambiguous" | "none";

/** Framework-Zugehörigkeit einer package.json. Laufzeit- und Peer-Abhängigkeiten wiegen schwerer
 *  (Vue-Bibliotheken führen `vue` nur als peerDependency); erst wenn dort kein Signal steht,
 *  zählen die devDependencies mit — Plugins und Libraries führen ihr Framework oft nur dort. */
export function frameworkAus(pkg: any): FrameworkVerdikt {
  const waehle = (deps: Record<string, unknown>): FrameworkVerdikt | null => {
    const react = "react" in deps || "react-dom" in deps;
    const vue = "vue" in deps;
    if (react && vue) return "ambiguous";
    if (react) return "react";
    if (vue) return "vue";
    return null;
  };
  const runtime: Record<string, unknown> = {
    ...(pkg?.dependencies ?? {}),
    ...(pkg?.peerDependencies ?? {}),
  };
  return waehle(runtime) ?? waehle({ ...runtime, ...(pkg?.devDependencies ?? {}) }) ?? "none";
}

const MAX_SUBPAKETE = 12;

function inhaltJson(repo: RepoEintrag, pfad: string): any | null {
  const raw = ghTry([
    "api",
    `repos/${repo.full_name}/contents/${pfad}?ref=${repo.default_branch}`,
    "--jq",
    ".content",
  ]);
  if (!raw) return null;
  try {
    return JSON.parse(Buffer.from(raw.trim(), "base64").toString("utf8"));
  } catch {
    return null;
  }
}

/** Verzeichnisse, unter denen Workspace-Pakete liegen: immer `packages`, dazu das erste Segment
 *  der deklarierten Globs (`apps/*` -> `apps`). */
function workspaceVerzeichnisse(pkg: any): string[] {
  const globs: unknown[] = Array.isArray(pkg?.workspaces)
    ? pkg.workspaces
    : Array.isArray(pkg?.workspaces?.packages)
      ? pkg.workspaces.packages
      : [];
  const dirs = new Set<string>(["packages"]);
  for (const glob of globs) {
    const segment = String(glob).split("/")[0];
    if (segment && !segment.includes("*")) dirs.add(segment);
  }
  return [...dirs];
}

/** package.json der Workspace-Unterpakete (gedeckelt), um Repos zu bewerten, deren Root-Paket
 *  selbst kein Framework führt. */
function subPakete(repo: RepoEintrag, pkg: any): any[] {
  const pfade: string[] = [];
  for (const dir of workspaceVerzeichnisse(pkg)) {
    if (pfade.length >= MAX_SUBPAKETE) break;
    const out = ghTry([
      "api",
      `repos/${repo.full_name}/contents/${dir}?ref=${repo.default_branch}`,
      "--jq",
      '.[] | select(.type=="dir") | .name',
    ]);
    if (!out) continue;
    for (const name of out.trim().split("\n").filter(Boolean)) {
      if (pfade.length >= MAX_SUBPAKETE) break;
      pfade.push(`${dir}/${name}/package.json`);
    }
  }
  return pfade.map((p) => inhaltJson(repo, p)).filter(Boolean);
}

function pruefeRepo(
  repo: RepoEintrag,
  gates: SuchlaufConfig["gates"],
):
  | { ok: true; framework: string; frameworkQuelle: "root" | "workspace"; committers: number }
  | { ok: false; grund: Ablehnungsgrund } {
  if (!gates.licenses.includes(repo.license)) return { ok: false, grund: "lizenz" };

  const raw = ghTry([
    "api",
    `repos/${repo.full_name}/contents/package.json?ref=${repo.default_branch}`,
    "--jq",
    ".content",
  ]);
  if (!raw) return { ok: false, grund: "package-json" };
  let pkg: any;
  try {
    pkg = JSON.parse(Buffer.from(raw.trim(), "base64").toString("utf8"));
  } catch {
    return { ok: false, grund: "package-json" };
  }

  let framework: FrameworkVerdikt = frameworkAus(pkg);
  let frameworkQuelle: "root" | "workspace" = "root";
  const pakete: any[] = [pkg];
  if (framework === "none") {
    // Workspace-Root ohne eigenes Framework: die Zugehörigkeit steht in den Unterpaketen.
    const istWorkspace =
      Boolean(pkg.workspaces) ||
      ghTry([
        "api",
        `repos/${repo.full_name}/contents/pnpm-workspace.yaml?ref=${repo.default_branch}`,
        "--jq",
        ".name",
      ]) !== null;
    if (istWorkspace) {
      const subs = subPakete(repo, pkg);
      const gefunden = new Set(subs.map(frameworkAus).filter((f) => f !== "none"));
      if (gefunden.size === 1) {
        framework = [...gefunden][0];
        frameworkQuelle = "workspace";
        pakete.push(...subs);
      }
    }
  }
  if (!gates.frameworks.includes(framework as any)) return { ok: false, grund: "framework" };

  const deps: Record<string, string> = Object.assign(
    {},
    ...pakete.map((p) => ({ ...(p.dependencies ?? {}), ...(p.devDependencies ?? {}) })),
  );
  const scripts: Record<string, string> = Object.assign({}, ...pakete.map((p) => p.scripts ?? {}));

  if (gates.requireTypescript && !("typescript" in deps)) return { ok: false, grund: "typescript" };
  // Gleiche Skriptwahl wie runTestsuite im Deep-Check (test:unit vor test, E2E-Runner zählen nicht).
  const testScripts = ["test:unit", "test"].filter(
    (n) => typeof scripts[n] === "string" && !/playwright|cypress/.test(scripts[n]),
  );
  if (gates.requireTestScript && testScripts.length === 0)
    return { ok: false, grund: "test-script" };
  if (!Object.keys(deps).some((k) => gates.testFrameworks.some((f) => k.includes(f))))
    return { ok: false, grund: "test-framework" };

  const min = gates.minCommittersExclusive;
  const contrib = ghTry([
    "api",
    `repos/${repo.full_name}/contributors?per_page=${min + 1}&anon=1`,
    "--jq",
    "length",
  ]);
  const committers = contrib ? parseInt(contrib.trim(), 10) || 0 : 0;
  if (!(committers > min)) return { ok: false, grund: "committers" };

  return { ok: true, framework, frameworkQuelle, committers };
}

function main() {
  const config = SUCHLAUF;
  const liste = config.repoList;
  if (!config.accessDate || (config.queries.length === 0 && !liste)) {
    console.error(
      "[search] SUCHLAUF oben in src/search.ts ausfüllen (accessDate + queries bzw. repoList) — " +
        "vergangene Läufe siehe decisions/candidates/suchlauf-*.json",
    );
    process.exit(1);
  }
  const outPath = (rel: string) => path.join(CANDIDATES_DIR, rel);
  const resultBasis = {
    lauf: config.name,
    accessDate: config.accessDate,
    config,
    tool: { script: "pipelines/extractor/src/search.ts" },
    outputs: Object.fromEntries(
      Object.entries(config.out).map(([k, v]) => [k, `decisions/candidates/${v}`]),
    ),
  };

  console.error(`[search] Lauf "${config.name}" (Stichtag ${config.accessDate}) — Discovery …`);
  const queryStats: { label: string; q: string; hits: number }[] = [];
  const roh: RepoEintrag[] = [];
  const ablehnungen: Ablehnung[] = [];
  let listenEintraege = 0;
  if (liste) {
    const geladen = ladeRepoListe(liste);
    listenEintraege = geladen.repos.length + geladen.ablehnungen.length;
    roh.push(...geladen.repos);
    ablehnungen.push(...geladen.ablehnungen);
    console.error(
      `  [liste] ${liste.path}: ${listenEintraege} Einträge, ${geladen.repos.length} auflösbar`,
    );
  } else {
    for (const q of config.queries) {
      const hits = discover(q);
      queryStats.push({ ...q, hits: hits.length });
      roh.push(...hits);
      console.error(`  [query] ${q.label}: ${hits.length} Treffer`);
    }
  }
  const nichtAufloesbar = ablehnungen.length;
  const unique = [...new Map(roh.map((r) => [r.full_name, r])).values()];
  fs.mkdirSync(CANDIDATES_DIR, { recursive: true });
  fs.writeFileSync(outPath(config.out.discovered), JSON.stringify(unique, null, 2) + "\n");
  console.error(`  -> ${unique.length} Repos nach Dedup (roh: ${roh.length})`);

  let filterInput = unique;
  if (liste) {
    // Die Discovery-Pools halten Suchtreffer fest, keine geprüften Kandidaten: ein Listeneintrag
    // dort wäre nie durch die Gates gelaufen. Die Liste ist bereits gegen die geprüften Repos
    // gefiltert, deshalb bleibt die Dedup im Listenmodus aus.
    if (config.dedupAgainst?.length)
      console.error(`  -> Dedup gegen ${config.dedupAgainst.join(", ")} im Listenmodus ausgesetzt`);
    if (config.out.discoveredNew)
      fs.writeFileSync(
        outPath(config.out.discoveredNew),
        JSON.stringify(filterInput, null, 2) + "\n",
      );
  } else if (config.dedupAgainst?.length) {
    const gesehen = new Set<string>(
      config.dedupAgainst.flatMap((f) =>
        readJsonFile<any[]>(outPath(f)).map((r: any) => r.full_name),
      ),
    );
    filterInput = unique.filter((r) => !gesehen.has(r.full_name));
    if (config.out.discoveredNew)
      fs.writeFileSync(
        outPath(config.out.discoveredNew),
        JSON.stringify(filterInput, null, 2) + "\n",
      );
    console.error(
      `  -> ${filterInput.length} davon neu (Dedup gegen ${config.dedupAgainst.join(", ")})`,
    );
  }

  console.error(`[search] Filter (Stufen 0–2) über ${filterInput.length} Repos …`);
  const shortlist: RepoEintrag[] = [];
  for (let i = 0; i < filterInput.length; i++) {
    const repo = filterInput[i];
    const vorGrund = liste ? pruefeListenGates(repo, liste) : null;
    if (vorGrund) {
      ablehnungen.push({ full_name: repo.full_name, grund: vorGrund });
      continue;
    }
    const v = pruefeRepo(repo, config.gates);
    if (v.ok) {
      shortlist.push({
        ...repo,
        framework: v.framework,
        ...(v.frameworkQuelle === "workspace" ? { framework_source: "workspace" } : {}),
        committers_min: v.committers,
      });
      console.error(`  [${i + 1}/${filterInput.length}] ✓ ${repo.full_name}`);
    } else {
      ablehnungen.push({ full_name: repo.full_name, grund: v.grund });
    }
  }
  fs.writeFileSync(outPath(config.out.shortlist), JSON.stringify(shortlist, null, 2) + "\n");

  const nachGrund: Record<string, number> = {};
  for (const a of ablehnungen) nachGrund[a.grund] = (nachGrund[a.grund] ?? 0) + 1;
  const result = {
    ...resultBasis,
    reconstructed: false,
    executedAt: new Date().toISOString(),
    discovery: {
      modus: liste ? "liste" : "query",
      queries: queryStats,
      liste: liste
        ? {
            ...liste,
            eintraege: listenEintraege,
            abgelehnt: nichtAufloesbar,
            dedupUebersprungen: Boolean(config.dedupAgainst?.length),
            dedupHinweis:
              "Discovery-Pools halten Suchtreffer, keine geprüften Kandidaten — Listeneinträge würden dort sonst als 'alt' verworfen, ohne je die Gates gesehen zu haben.",
          }
        : null,
      raw: roh.length,
      unique: unique.length,
      neu: !liste && config.dedupAgainst?.length ? filterInput.length : null,
    },
    filter: {
      input: filterInput.length,
      accepted: shortlist.length,
      abgelehnt: ablehnungen.length - nichtAufloesbar,
      /** über den gesamten Trichter, inkl. der in der Discovery abgelehnten Listeneinträge */
      abgelehntNachGrund: nachGrund,
    },
    ablehnungen,
  };
  fs.writeFileSync(outPath(config.out.result), JSON.stringify(result, null, 2) + "\n");
  console.error(
    `[search] fertig: ${shortlist.length} Shortlist / ${filterInput.length} geprüft — ` +
      `Artefakt: ${outPath(config.out.result)}`,
  );
}

if (process.argv[1]?.endsWith("search.ts")) main();
