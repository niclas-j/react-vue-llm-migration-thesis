/**
 * Reproduzierbare Discovery für framework-interne Major-Migrationskandidaten.
 *
 * `--search` friert ausschließlich den GitHub-Rohpool ein. Die API-Grenze von 1.000 Treffern je
 * Query wird durch deterministische Sternsegmente umgangen; überfüllte Segmente werden rekursiv
 * geteilt. `--analyze=<snapshot|latest>` bestimmt anschließend resumierbar die Tag-Grenze. Diese
 * Trennung verhindert, dass Tag-/Rate-Limit-Fehler den ursprünglichen Suchraum unsichtbar machen.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { flag, hasFlag, loadConfig, num, positional } from "./config.js";
import { ghApi, ghGraphql, type GhPolicy } from "../../experiment-core/src/github-cli.js";
import { candidateManifestPath } from "./candidate-manifest.js";
import { frameworkSpec, migrationLabel } from "./framework-spec.js";
import type { Candidate, SearchLanguage, SearchRepository, SearchSegment } from "./types.js";
import { resolveSnapshot, writeCandidates as writeCandidateManifest } from "./candidates-store.js";
import { declaredMajor, installedDependencyRange } from "./version-range.js";
import { detectTestPlanFromPackage } from "./test-runner.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SPEC = frameworkSpec(flag("framework"));
const CANDIDATES = candidateManifestPath(flag("candidates"));
const LICENSES = new Set(["MIT", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause"]);
const TAG_CAP = 300;
const ANCESTOR_ATTEMPT_CAP = 12;
const BOUNDARY_SCAN_CAP = 24;
const MAX_STARS = 1_000_000;
const ANALYZER_VERSION = 5;
const DEFAULT_SEARCH_LANGUAGES: SearchLanguage[] = SPEC.searchLanguages;
const COMMIT_QUERIES = SPEC.commitQueries;
const COMMIT_SEARCH_FROM = "2018-01-01";
const COMMIT_SEARCH_TO = "2026-07-15";

interface Semver {
  major: number;
  minor: number;
  patch: number;
  pre: string[];
  raw: string;
}

const GH_POLICY: GhPolicy = {
  attempts: 4,
  retryPattern: /rate limit|secondary rate|\b(403|429)\b/i,
  waitSeconds: (attempt) => Math.min(15 * attempt, 45),
  retryNotice: "  [gh] Rate-Limit",
  failure: "null",
};

function apiJson(endpoint: string, fields: Record<string, string> = {}): any | null {
  return ghApi(endpoint, fields, GH_POLICY);
}

function graphqlJson(query: string): any | null {
  return ghGraphql(query, GH_POLICY);
}

function parseSemver(tag: string): Semver | null {
  const m = tag.match(/^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:[-+](.+))?$/);
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2] ?? 0),
    patch: Number(m[3] ?? 0),
    pre: m[4] ? m[4].split(".") : [],
    raw: tag,
  };
}

function cmpSemver(a: Semver, b: Semver): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  if (a.pre.length === 0 && b.pre.length > 0) return 1;
  if (a.pre.length > 0 && b.pre.length === 0) return -1;
  return a.raw.localeCompare(b.raw);
}

function isStable(v: Semver): boolean {
  return v.pre.length === 0 && !/alpha|beta|rc|next|canary|dev|pre/i.test(v.raw);
}

function parseDepMajor(range: string): number | null {
  const cleaned = range.trim().replace(/^[\^~>=<]*\s*/, "");
  const m = cleaned.match(/v?(\d+)/);
  return m ? Number(m[1]) : null;
}

function depRange(pkg: any, dep: string): string | null {
  return installedDependencyRange(pkg, dep);
}

function packageJsonAt(full: string, ref: string): any | null {
  const doc = apiJson(`repos/${full}/contents/package.json`, { ref });
  if (!doc?.content) return null;
  try {
    return JSON.parse(
      Buffer.from(String(doc.content).replace(/\n/g, ""), "base64").toString("utf8"),
    );
  } catch {
    return null;
  }
}

function hasTypeScriptHint(full: string, ref: string, pkg: any): boolean {
  const deps = { ...(pkg?.dependencies ?? {}), ...(pkg?.devDependencies ?? {}) };
  return "typescript" in deps || Boolean(apiJson(`repos/${full}/contents/tsconfig.json`, { ref }));
}

function tagsOf(full: string): { name: string; sha: string }[] {
  const out: { name: string; sha: string }[] = [];
  for (let page = 1; out.length < TAG_CAP; page++) {
    const docs = apiJson(`repos/${full}/tags`, { per_page: "100", page: String(page) });
    if (!Array.isArray(docs) || docs.length === 0) break;
    for (const d of docs) {
      if (d?.name && d?.commit?.sha) out.push({ name: d.name, sha: d.commit.sha });
    }
    if (docs.length < 100) break;
  }
  return out.slice(0, TAG_CAP);
}

function commitDate(full: string, sha: string): string | undefined {
  const doc = apiJson(`repos/${full}/commits/${sha}`);
  return doc?.commit?.committer?.date ?? doc?.commit?.author?.date ?? undefined;
}

function compareCommits(full: string, beforeSha: string, afterSha: string): any | null {
  return apiJson(`repos/${full}/compare/${beforeSha}...${afterSha}`);
}

function metadataRejection(repo: any): string | null {
  if (Boolean(repo?.fork)) return "Fork";
  if (Boolean(repo?.archived)) return "archiviert";
  if (Number(repo?.stargazers_count ?? repo?.stars ?? 0) < 10) return "weniger als 10 Stars";
  const license = repo?.license?.spdx_id ?? "NONE";
  if (!LICENSES.has(license)) return `Lizenz ${license}`;
  return null;
}

function analyze(full: string, meta?: SearchRepository, snapshot = "probe"): Candidate | string {
  const needsRemoteMeta = !meta?.default_branch || !meta?.license?.spdx_id;
  const remote = needsRemoteMeta ? apiJson(`repos/${full}`) : null;
  const repo = remote
    ? {
        ...remote,
        sourceQueries: meta?.sourceQueries ?? [],
        migrationEvidence: meta?.migrationEvidence ?? [],
      }
    : meta;
  if (!repo) return "Repository-Metadaten nicht abrufbar";
  const metaReason = metadataRejection(repo);
  if (metaReason) return metaReason;
  const license = repo.license?.spdx_id ?? "NONE";

  // Günstiges technisches Vorsieb vor der Tag-Historie: Die Harness arbeitet am Root-Paket. Ein
  // heutiges Root-Paket ohne Ziel-Major-Bezug kann unter diesem Mechanismus kein auswertbares Paar
  // liefern. JavaScript ist ausdrücklich zulässig; TypeScript bleibt nur Beobachtungsmerkmal.
  const defaultRef = String(repo.default_branch ?? "HEAD");
  const defaultPkg = packageJsonAt(full, defaultRef);
  if (!defaultPkg) return "Root-package.json am Default-Branch fehlt";
  const currentFramework = depRange(defaultPkg, SPEC.dependency);
  if (declaredMajor(currentFramework) !== SPEC.toMajor)
    return `Default-Branch hat keinen ${SPEC.framework}-${SPEC.toMajor}-Bezug`;

  const rawTags = tagsOf(full);
  const tagByName = new Map(rawTags.map((t) => [t.name, t]));
  const versions = rawTags
    .map((t) => parseSemver(t.name))
    .filter((v): v is Semver => v !== null)
    .sort(cmpSemver);
  if (versions.length < 2) return "zu wenige versionsartige Tags";

  const pkgCache = new Map<string, any | null>();
  const pkgAt = (tag: string): any | null => {
    if (!pkgCache.has(tag)) pkgCache.set(tag, packageJsonAt(full, tag));
    return pkgCache.get(tag) ?? null;
  };
  const majorAt = (v: Semver): number | null => {
    const range = depRange(pkgAt(v.raw), SPEC.dependency);
    return range ? parseDepMajor(range) : null;
  };

  // Binäre Grenzsuche; die benachbarten stabilen Repräsentanten werden anschließend explizit
  // auf Major 2/3 geprüft. Nichtmonotone Tagfolgen werden dadurch als Ablehnung sichtbar.
  let lo = 0;
  let hi = versions.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const major = majorAt(versions[mid]);
    if (major !== null && major >= SPEC.toMajor) hi = mid;
    else lo = mid + 1;
  }
  const boundary = lo;
  if (boundary <= 0 || boundary >= versions.length)
    return `keine ${SPEC.framework}-${SPEC.fromMajor}→${SPEC.toMajor}-Tag-Grenze`;

  let after: Semver | undefined;
  let afterScanned = 0;
  for (let i = boundary; i < versions.length; i++) {
    if (!isStable(versions[i])) continue;
    if (afterScanned >= BOUNDARY_SCAN_CAP) break;
    afterScanned++;
    if (majorAt(versions[i]) === SPEC.toMajor && isStable(versions[i])) {
      after = versions[i];
      break;
    }
  }
  if (!after) return `kein stabiler ${SPEC.framework}-${SPEC.toMajor}-Tag an der Major-Grenze`;

  const afterTag = tagByName.get(after.raw);
  if (!afterTag) return `${SPEC.framework}-${SPEC.toMajor}-Tag-SHA nicht auflösbar`;

  // Parallel gepflegte Alt-Major-Zweige können nach dem Ziel-Major-Release höhere Projekt-Tags erhalten.
  // Deshalb ist „semver-näher“ allein keine Zeitordnung: gewählt wird der semver-nächste stabile
  // Alt-Major-Tag, dessen Commit tatsächlich Vorfahr des Ziel-Major-Commits ist.
  let before: Semver | undefined;
  let beforeTag: { name: string; sha: string } | undefined;
  let comparison: any | null = null;
  let ancestorAttempts = 0;
  let beforeScanned = 0;
  for (let i = boundary - 1; i >= 0; i--) {
    const candidate = versions[i];
    if (!isStable(candidate)) continue;
    if (beforeScanned >= BOUNDARY_SCAN_CAP) break;
    beforeScanned++;
    if (majorAt(candidate) !== SPEC.fromMajor) continue;
    const tag = tagByName.get(candidate.raw);
    if (!tag) continue;
    if (ancestorAttempts >= ANCESTOR_ATTEMPT_CAP) break;
    ancestorAttempts++;
    const cmp = compareCommits(full, tag.sha, afterTag.sha);
    if (cmp?.status === "ahead" && Number(cmp.ahead_by ?? 0) > 0) {
      before = candidate;
      beforeTag = tag;
      comparison = cmp;
      break;
    }
  }
  if (!before || !beforeTag || !comparison) {
    return `kein stabiler ${SPEC.framework}-${SPEC.fromMajor}-Tag ist binnen ${ANCESTOR_ATTEMPT_CAP} Kandidaten Vorfahr des ${SPEC.framework}-${SPEC.toMajor}-Tags`;
  }
  const beforePkg = pkgAt(before.raw);
  const afterPkg = pkgAt(after.raw);
  const beforeRange = depRange(beforePkg, SPEC.dependency);
  const afterRange = depRange(afterPkg, SPEC.dependency);
  if (!beforeRange || !afterRange) return `${SPEC.framework}-Version nicht aus package.json lesbar`;
  const beforeTest = String(beforePkg?.scripts?.test ?? "").trim();
  const afterTest = String(afterPkg?.scripts?.test ?? "").trim();
  const beforeTestPlan = detectTestPlanFromPackage(beforePkg);
  const afterTestPlan = detectTestPlanFromPackage(afterPkg);
  if (beforeTestPlan.runner === "unknown" || afterTestPlan.runner === "unknown")
    return "strukturierter Test-Runner fehlt in mindestens einem Stand";
  const beforeBuild = String(beforePkg?.scripts?.build ?? "").trim();
  const afterBuild = String(afterPkg?.scripts?.build ?? "").trim();
  if (!beforeBuild || !afterBuild) return "Buildskript fehlt in mindestens einem Stand";
  const typescriptHint =
    hasTypeScriptHint(full, before.raw, beforePkg) && hasTypeScriptHint(full, after.raw, afterPkg);

  return {
    schemaVersion: "version-candidate-v2",
    full_name: full,
    framework: SPEC.framework,
    stars: Number(repo.stargazers_count ?? repo.stars ?? 0),
    license,
    url: repo.html_url ?? `https://github.com/${full}`,
    discoveredAt: new Date().toISOString(),
    discovery: {
      pairDiscovery: meta?.migrationEvidence?.length ? "migration_commit" : "release_pair",
      snapshot,
      queries: meta?.sourceQueries ?? [],
      ...(meta?.migrationEvidence?.length ? { evidence: meta.migrationEvidence } : {}),
    },
    before: {
      ref: before.raw,
      sha: beforeTag.sha,
      version: beforeRange,
      committedAt: commitDate(full, beforeTag.sha),
    },
    after: {
      ref: after.raw,
      sha: afterTag.sha,
      version: afterRange,
      committedAt: commitDate(full, afterTag.sha),
    },
    distance: {
      commits: Number(comparison.ahead_by ?? comparison.total_commits ?? 0),
      filesChanged: Array.isArray(comparison.files) ? comparison.files.length : 0,
      additions: Array.isArray(comparison.files)
        ? comparison.files.reduce((sum: number, file: any) => sum + Number(file.additions ?? 0), 0)
        : 0,
      deletions: Array.isArray(comparison.files)
        ? comparison.files.reduce((sum: number, file: any) => sum + Number(file.deletions ?? 0), 0)
        : 0,
    },
    scripts: {
      before: { test: beforeTest || beforeTestPlan.runner, build: beforeBuild },
      after: { test: afterTest || afterTestPlan.runner, build: afterBuild },
    },
    typescriptHint,
  };
}

function queryFor(language: SearchLanguage, minStars: number, maxStars: number): string {
  return `topic:${SPEC.topic} language:${language} stars:${minStars}..${maxStars} fork:false archived:false`;
}

function searchPage(query: string, page: number): any | null {
  return apiJson("search/repositories", {
    q: query,
    per_page: "100",
    page: String(page),
  });
}

function collectSegment(
  language: SearchLanguage,
  minStars: number,
  maxStars: number,
  repos: Map<string, SearchRepository>,
  segments: SearchSegment[],
): void {
  const query = queryFor(language, minStars, maxStars);
  const first = searchPage(query, 1);
  if (!first || !Array.isArray(first.items))
    throw new Error(`GitHub-Suche fehlgeschlagen: ${query}`);
  const total = Number(first.total_count ?? first.items.length);
  if (total > 1000 && minStars < maxStars) {
    const mid = Math.floor((minStars + maxStars) / 2);
    collectSegment(language, minStars, mid, repos, segments);
    collectSegment(language, mid + 1, maxStars, repos, segments);
    return;
  }

  const items = [...first.items];
  const pages = Math.min(10, Math.ceil(total / 100));
  for (let page = 2; page <= pages; page++) {
    const doc = searchPage(query, page);
    if (!doc || !Array.isArray(doc.items))
      throw new Error(`GitHub-Suchseite fehlgeschlagen: ${query}, Seite ${page}`);
    items.push(...doc.items);
  }
  for (const item of items) {
    const full = String(item.full_name ?? "");
    if (!full) continue;
    const existing = repos.get(full);
    const sourceQueries = [...new Set([...(existing?.sourceQueries ?? []), query])];
    repos.set(full, {
      full_name: full,
      html_url: item.html_url,
      stargazers_count: item.stargazers_count,
      license: item.license,
      default_branch: item.default_branch,
      fork: item.fork,
      archived: item.archived,
      pushed_at: item.pushed_at,
      created_at: item.created_at,
      sourceQueries,
      ...(existing?.migrationEvidence ? { migrationEvidence: existing.migrationEvidence } : {}),
    });
  }
  segments.push({
    language,
    minStars,
    maxStars,
    query,
    totalCount: total,
    fetched: items.length,
    incomplete: total > items.length,
  });
  console.error(`  ${language} ${minStars}..${maxStars}: ${items.length}/${total}`);
}

function runCommitSearch(dataRoot: string): void {
  const snapshotId = safeSnapshotId(flag("snapshot"));
  const snapshotDir = path.join(dataRoot, "discovery", snapshotId);
  if (fs.existsSync(snapshotDir)) throw new Error(`Snapshot existiert bereits: ${snapshotDir}`);
  fs.mkdirSync(snapshotDir, { recursive: true });

  type CommitHit = { repo: string; sha: string; url: string; message: string; query: string };
  const hitsByRepo = new Map<
    string,
    { sha: string; url: string; message: string; query: string }[]
  >();
  const repoBasics = new Map<string, { html_url: string; fork: boolean }>();
  const allHits = new Map<string, CommitHit>();
  const queryStats: {
    baseQuery: string;
    query: string;
    from: string;
    to: string;
    totalCount: number;
    fetched: number;
    incomplete: boolean;
  }[] = [];

  const asDate = (value: string): Date => new Date(`${value}T00:00:00Z`);
  const day = (date: Date): string => date.toISOString().slice(0, 10);
  const collect = (baseQuery: string, from: string, to: string): void => {
    const query = `${baseQuery} committer-date:${from}..${to}`;
    const first = apiJson("search/commits", { q: query, per_page: "100", page: "1" });
    if (!first || !Array.isArray(first.items))
      throw new Error(`Commit-Suche fehlgeschlagen: ${query}`);
    const total = Number(first.total_count ?? first.items.length);
    if (total > 1000 && from !== to) {
      const startMs = asDate(from).getTime();
      const endMs = asDate(to).getTime();
      const mid = new Date(Math.floor((startMs + endMs) / 2));
      const right = new Date(mid.getTime() + 86_400_000);
      collect(baseQuery, from, day(mid));
      collect(baseQuery, day(right), to);
      return;
    }
    const items = [...first.items];
    const pages = Math.min(10, Math.ceil(total / 100));
    for (let page = 2; page <= pages; page++) {
      const doc = apiJson("search/commits", { q: query, per_page: "100", page: String(page) });
      if (!doc || !Array.isArray(doc.items))
        throw new Error(`Commit-Suchseite fehlgeschlagen: ${query}, Seite ${page}`);
      items.push(...doc.items);
    }
    for (const item of items) {
      const full = String(item.repository?.full_name ?? "");
      if (!full) continue;
      repoBasics.set(full, {
        html_url: String(item.repository?.html_url ?? `https://github.com/${full}`),
        fork: Boolean(item.repository?.fork),
      });
      const evidence = {
        sha: String(item.sha ?? ""),
        url: String(item.html_url ?? ""),
        message: String(item.commit?.message ?? "")
          .split("\n")[0]
          .slice(0, 500),
        query,
      };
      const existing = hitsByRepo.get(full) ?? [];
      if (!existing.some((e) => e.sha === evidence.sha)) existing.push(evidence);
      hitsByRepo.set(full, existing);
      allHits.set(`${full}:${evidence.sha}`, { repo: full, ...evidence });
    }
    queryStats.push({
      baseQuery,
      query,
      from,
      to,
      totalCount: total,
      fetched: items.length,
      incomplete: total > items.length,
    });
    console.error(`  [commits] ${query}: ${items.length}/${total}`);
  };

  for (const query of COMMIT_QUERIES) {
    collect(query, COMMIT_SEARCH_FROM, COMMIT_SEARCH_TO);
  }

  const repositories: SearchRepository[] = [];
  for (const [full, evidence] of hitsByRepo) {
    const basic = repoBasics.get(full)!;
    repositories.push({
      full_name: full,
      html_url: basic.html_url,
      stargazers_count: 0,
      license: null,
      default_branch: "",
      fork: basic.fork,
      archived: false,
      pushed_at: null,
      created_at: "",
      sourceQueries: [...new Set(evidence.map((e) => `commit:${e.query}`))],
      migrationEvidence: evidence.map(({ sha, url, message }) => ({ sha, url, message })),
    });
  }
  repositories.sort((a, b) => a.full_name.localeCompare(b.full_name));
  fs.writeFileSync(
    path.join(snapshotDir, "commits.json"),
    JSON.stringify([...allHits.values()], null, 2) + "\n",
  );
  fs.writeFileSync(
    path.join(snapshotDir, "repositories.json"),
    JSON.stringify(repositories, null, 2) + "\n",
  );
  fs.writeFileSync(
    path.join(snapshotDir, "query-manifest.json"),
    JSON.stringify(
      {
        schemaVersion: "version-commit-search-v1",
        snapshotId,
        generatedAt: new Date().toISOString(),
        provider: "GitHub Commit Search API",
        queries: COMMIT_QUERIES,
        dateRange: { from: COMMIT_SEARCH_FROM, to: COMMIT_SEARCH_TO, qualifier: "committer-date" },
        segmentation: "rekursive Datumsintervalle; jedes Segment höchstens 1.000 Treffer",
        queryStats,
        counts: {
          repositories: repositories.length,
          commits: allHits.size,
          incompleteQueries: queryStats.filter((s) => s.incomplete).length,
        },
      },
      null,
      2,
    ) + "\n",
  );
  console.error(
    `[search-commits] ${repositories.length} eindeutige Repositories -> ${snapshotDir}`,
  );
}

function safeSnapshotId(raw?: string): string {
  const value = raw ?? new Date().toISOString().replace(/[:.]/g, "-");
  if (!/^[A-Za-z0-9._-]+$/.test(value)) throw new Error(`ungültige Snapshot-ID: ${value}`);
  return value;
}

function writeCandidates(candidates: Candidate[]): void {
  // Ein unlesbares Altmanifest wird nicht still übernommen; die neu analysierten Kandidaten
  // bleiben dennoch schreibbar und das Problem ist im Git-Diff sichtbar.
  writeCandidateManifest(CANDIDATES, candidates, { tolerateUnreadable: true });
}

function runSearch(dataRoot: string): void {
  const snapshotId = safeSnapshotId(flag("snapshot"));
  const snapshotDir = path.join(dataRoot, "discovery", snapshotId);
  if (fs.existsSync(snapshotDir)) throw new Error(`Snapshot existiert bereits: ${snapshotDir}`);
  fs.mkdirSync(snapshotDir, { recursive: true });
  const languagesRaw = flag("languages");
  const languages = languagesRaw
    ? languagesRaw
        .split(",")
        .map((value) => value.trim())
        .filter(Boolean)
    : DEFAULT_SEARCH_LANGUAGES;
  const invalidLanguages = languages.filter(
    (language) => !DEFAULT_SEARCH_LANGUAGES.includes(language as SearchLanguage),
  );
  if (invalidLanguages.length) {
    throw new Error(
      `--languages enthält ungültige Werte: ${invalidLanguages.join(", ")}; erlaubt: ${DEFAULT_SEARCH_LANGUAGES.join(", ")}`,
    );
  }
  const selectedLanguages = [...new Set(languages)] as SearchLanguage[];
  if (!selectedLanguages.length) throw new Error("--languages darf nicht leer sein");
  const repos = new Map<string, SearchRepository>();
  const segments: SearchSegment[] = [];
  for (const language of selectedLanguages) {
    collectSegment(language, 10, MAX_STARS, repos, segments);
  }
  const list = [...repos.values()].sort(
    (a, b) => b.stargazers_count - a.stargazers_count || a.full_name.localeCompare(b.full_name),
  );
  const excludeSnapshotRaw = flag("exclude-snapshot");
  let deltaList: SearchRepository[] | null = null;
  let excludeSnapshot: string | null = null;
  if (excludeSnapshotRaw) {
    const priorDir = resolveSnapshot(dataRoot, excludeSnapshotRaw);
    const priorFile = path.join(priorDir, "repositories.json");
    if (!fs.existsSync(priorFile)) {
      throw new Error(`Vergleichssnapshot besitzt keine repositories.json: ${priorFile}`);
    }
    const prior = JSON.parse(fs.readFileSync(priorFile, "utf8")) as SearchRepository[];
    const priorNames = new Set(prior.map((repo) => repo.full_name));
    deltaList = list.filter((repo) => !priorNames.has(repo.full_name));
    excludeSnapshot = path.basename(priorDir);
  }
  const generatedAt = new Date().toISOString();
  fs.writeFileSync(
    path.join(snapshotDir, "repositories.json"),
    JSON.stringify(list, null, 2) + "\n",
  );
  if (deltaList) {
    fs.writeFileSync(
      path.join(snapshotDir, "repositories-delta.json"),
      JSON.stringify(deltaList, null, 2) + "\n",
    );
  }
  fs.writeFileSync(
    path.join(snapshotDir, "query-manifest.json"),
    JSON.stringify(
      {
        schemaVersion: "version-search-v2",
        snapshotId,
        generatedAt,
        provider: "GitHub Search API",
        languages: selectedLanguages,
        baseQueries: selectedLanguages.map(
          (language) =>
            `topic:${SPEC.topic} language:${language} stars:>=10 fork:false archived:false`,
        ),
        deltaAgainstSnapshot: excludeSnapshot,
        segmentation: "rekursive Sternintervalle; jedes Segment höchstens 1.000 Treffer",
        segments,
        counts: {
          repositories: list.length,
          overlapRepositories: deltaList ? list.length - deltaList.length : null,
          deltaRepositories: deltaList?.length ?? null,
          incompleteSegments: segments.filter((s) => s.incomplete).length,
        },
      },
      null,
      2,
    ) + "\n",
  );
  console.error(
    `[search] ${list.length} eindeutige Rohrepositorien` +
      (deltaList ? `; ${deltaList.length} neu gegenüber ${excludeSnapshot}` : "") +
      ` -> ${snapshotDir}`,
  );
}

function runAnalyze(dataRoot: string, rawSnapshot: string): void {
  const snapshotDir = resolveSnapshot(dataRoot, rawSnapshot);
  const scope = flag("scope") ?? "all";
  if (scope !== "all" && scope !== "delta") {
    throw new Error(`--scope erwartet all|delta, erhielt ${scope}`);
  }
  const repositoriesFile = scope === "delta" ? "repositories-delta.json" : "repositories.json";
  const reposPath = path.join(snapshotDir, repositoriesFile);
  if (!fs.existsSync(reposPath)) throw new Error(`repositories.json fehlt: ${reposPath}`);
  const repos: SearchRepository[] = JSON.parse(fs.readFileSync(reposPath, "utf8"));
  const outPath = path.join(snapshotDir, "pair-analysis.json");
  const cached = fs.existsSync(outPath)
    ? JSON.parse(fs.readFileSync(outPath, "utf8"))
    : { accepted: [], rejected: [] };
  const previous =
    cached.analyzerVersion === ANALYZER_VERSION ? cached : { accepted: [], rejected: [] };
  if (cached.analyzerVersion && cached.analyzerVersion !== ANALYZER_VERSION) {
    console.error(
      `[analyze] Cache v${cached.analyzerVersion} wird wegen Analyzer v${ANALYZER_VERSION} neu aufgebaut.`,
    );
  }
  if (previous.scope && previous.scope !== scope) {
    throw new Error(
      `Vorhandene pair-analysis.json verwendet scope=${previous.scope}; angefordert wurde ${scope}`,
    );
  }
  const accepted = new Map<string, Candidate>(
    (previous.accepted ?? []).map((c: Candidate) => [c.full_name, c]),
  );
  const obsoleteTypeScriptReasons = new Set([
    "Default-Branch ohne TypeScript-Hinweis",
    "kein beidseitiger TypeScript-Hinweis",
  ]);
  const rejected = new Map<string, { full_name: string; reason: string }>(
    (previous.rejected ?? [])
      .filter((entry: any) => !obsoleteTypeScriptReasons.has(entry.reason))
      .map((entry: any) => [entry.full_name, entry]),
  );
  // Vollständiger, kostenloser Metadaten-Funnel vor den API-intensiven historischen Prüfungen.
  for (const repo of repos) {
    if (accepted.has(repo.full_name) || rejected.has(repo.full_name)) continue;
    const reason = metadataRejection(repo);
    if (reason) rejected.set(repo.full_name, { full_name: repo.full_name, reason });
  }
  const done = new Set([...accepted.keys(), ...rejected.keys()]);
  const limit = num("limit") ?? Number.POSITIVE_INFINITY;
  let processed = 0;
  for (const repo of repos) {
    if (done.has(repo.full_name) || processed >= limit) continue;
    processed++;
    console.error(`  [${done.size + processed}/${repos.length}] ${repo.full_name} …`);
    const result = analyze(repo.full_name, repo, path.basename(snapshotDir));
    if (typeof result === "string")
      rejected.set(repo.full_name, { full_name: repo.full_name, reason: result });
    else accepted.set(repo.full_name, result);
    fs.writeFileSync(
      outPath,
      JSON.stringify(
        {
          schemaVersion: "version-pair-analysis-v1",
          analyzerVersion: ANALYZER_VERSION,
          snapshotId: path.basename(snapshotDir),
          scope,
          repositoriesFile,
          updatedAt: new Date().toISOString(),
          accepted: [...accepted.values()],
          rejected: [...rejected.values()],
        },
        null,
        2,
      ) + "\n",
    );
  }
  writeCandidates([...accepted.values()]);
  console.error(
    `[analyze] akzeptiert=${accepted.size}, verworfen=${rejected.size}, offen=${repos.length - accepted.size - rejected.size}`,
  );
  console.error(`  -> ${outPath}\n  -> ${CANDIDATES}`);
}

function runEnrich(dataRoot: string, rawSnapshot: string): void {
  const snapshotDir = resolveSnapshot(dataRoot, rawSnapshot);
  const reposPath = path.join(snapshotDir, "repositories.json");
  if (!fs.existsSync(reposPath)) throw new Error(`repositories.json fehlt: ${reposPath}`);
  const repos: SearchRepository[] = JSON.parse(fs.readFileSync(reposPath, "utf8"));
  const batchSize = 50;
  for (let offset = 0; offset < repos.length; offset += batchSize) {
    const batch = repos.slice(offset, offset + batchSize);
    const aliases = batch
      .map((repo, index) => {
        const [owner, name] = repo.full_name.split("/");
        return `r${index}: repository(owner:${JSON.stringify(owner)}, name:${JSON.stringify(name)}) { nameWithOwner url stargazerCount isFork isArchived pushedAt createdAt defaultBranchRef { name } licenseInfo { spdxId } }`;
      })
      .join("\n");
    const doc = graphqlJson(`query { ${aliases} }`);
    if (!doc?.data) throw new Error(`GraphQL-Enrichment fehlgeschlagen ab Offset ${offset}`);
    for (let index = 0; index < batch.length; index++) {
      const enriched = doc.data[`r${index}`];
      if (!enriched) continue;
      const repo = batch[index];
      repo.html_url = enriched.url ?? repo.html_url;
      repo.stargazers_count = Number(enriched.stargazerCount ?? 0);
      repo.license = enriched.licenseInfo ? { spdx_id: enriched.licenseInfo.spdxId } : null;
      repo.default_branch = enriched.defaultBranchRef?.name ?? "";
      repo.fork = Boolean(enriched.isFork);
      repo.archived = Boolean(enriched.isArchived);
      repo.pushed_at = enriched.pushedAt ?? null;
      repo.created_at = enriched.createdAt ?? "";
    }
    console.error(`  [enrich] ${Math.min(offset + batchSize, repos.length)}/${repos.length}`);
  }
  repos.sort(
    (a, b) => b.stargazers_count - a.stargazers_count || a.full_name.localeCompare(b.full_name),
  );
  fs.writeFileSync(reposPath, JSON.stringify(repos, null, 2) + "\n");
  fs.writeFileSync(
    path.join(snapshotDir, "enrichment.json"),
    JSON.stringify(
      {
        schemaVersion: "version-search-enrichment-v1",
        generatedAt: new Date().toISOString(),
        provider: "GitHub GraphQL API",
        batchSize,
        repositories: repos.length,
        eligibleMetadata: repos.filter(
          (r) =>
            r.stargazers_count >= 10 &&
            !r.fork &&
            !r.archived &&
            LICENSES.has(r.license?.spdx_id ?? "NONE"),
        ).length,
      },
      null,
      2,
    ) + "\n",
  );
  console.error(`[enrich] Metadaten angereichert und nach Stars sortiert -> ${reposPath}`);
}

const USAGE = `Usage:
  tsx src/discover.ts --framework=vue|react --search [--snapshot=<id>]
      [--languages=TypeScript,JavaScript,Vue] [--exclude-snapshot=<id>]
      [--data=<root>] [--candidates=<manifest>]
  tsx src/discover.ts --framework=vue|react --search-commits [--snapshot=<id>] [--data=<root>]
  tsx src/discover.ts --framework=vue|react --enrich=<snapshot|latest> [--data=<root>]
  tsx src/discover.ts --framework=vue|react --analyze=<snapshot|latest> [--scope=all|delta]
      [--limit=N] [--data=<root>] [--candidates=<manifest>]
  tsx src/discover.ts --framework=vue|react --probe <owner/repo> [--candidates=<manifest>]

search friert den Rohpool ein; analyze bestimmt resumierbar ${migrationLabel(SPEC)}-Tag-Paare.`;

function main(): void {
  const cfg = loadConfig({ dataRoot: flag("data") });
  if (hasFlag("help") || hasFlag("h") || process.argv.slice(2).length === 0) {
    console.log(USAGE);
    return;
  }
  if (hasFlag("search")) return runSearch(cfg.dataRoot);
  if (hasFlag("search-commits")) return runCommitSearch(cfg.dataRoot);
  const enrichFlag = flag("enrich");
  if (enrichFlag) return runEnrich(cfg.dataRoot, enrichFlag);
  const analyzeFlag = flag("analyze");
  if (analyzeFlag) return runAnalyze(cfg.dataRoot, analyzeFlag);
  const probe = flag("probe") ?? positional();
  if (probe) {
    if (!/^[^/]+\/[^/]+$/.test(probe))
      throw new Error(`--probe erwartet owner/repo, erhielt ${probe}`);
    const result = analyze(probe);
    if (typeof result === "string") {
      console.error(`[probe] abgelehnt: ${result}`);
      process.exitCode = 2;
      return;
    }
    writeCandidates([result]);
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  console.error(USAGE);
  process.exitCode = 1;
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
