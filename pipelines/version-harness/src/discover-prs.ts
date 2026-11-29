/**
 * Ereigniszentrierte Discovery framework-interner Major-Migrationen über gemergte Pull Requests.
 *
 * Stufe 1 (`--search-prs`): friert einen vollständigen, nach Merge-Datum segmentierten
 * GraphQL-Snapshot ein. Stufe 2 (`--qualify-prs=<snapshot|latest>`): lädt nur für
 * metadatengeeignete Treffer die PR-Dateiliste und package.json an Base-/Merge-SHA und erzeugt
 * daraus Kandidaten. Keine Installation und keine Codeänderung in Fremdrepositories.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { flag, hasFlag, loadConfig } from "./config.js";
import { ghApi, ghGraphql, type GhPolicy } from "../../experiment-core/src/github-cli.js";
import { candidateManifestPath } from "./candidate-manifest.js";
import { writeJsonAtomic } from "../../experiment-core/src/fs.js";
import { frameworkSpec, migrationLabel, type FrameworkMigrationSpec } from "./framework-spec.js";
import type { Candidate } from "./types.js";
import { resolveSnapshot, writeCandidates as writeCandidateManifest } from "./candidates-store.js";
import { declaredMajor, installedDependencyRange } from "./version-range.js";
import { detectTestPlanFromPackage } from "./test-runner.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SPEC = frameworkSpec(flag("framework"));
const CANDIDATES = candidateManifestPath(flag("candidates"));
const LICENSES = new Set(["MIT", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause", "ISC"]);
const DEFAULT_FROM = "2018-01-01";
const DEFAULT_TO = new Date().toISOString().slice(0, 10);
const QUALIFIER_VERSION = 8;
/**
 * Qualifikationsstände, die unter der aktuellen Gate-Version wiederverwendbar sind. v8 hat
 * ausschließlich die Lizenz-Whitelist erweitert; dieses Metadatengate wird beim Reuse ohnehin
 * gegen den neuen Suchstand neu ausgewertet, die teuren API-Gates sind identisch.
 */
const REUSABLE_QUALIFIER_VERSIONS = new Set([7, QUALIFIER_VERSION]);
const SEARCH_RESULT_CAP = 100;
const BOT_EXCLUSION = "-author:app/dependabot -author:app/renovate";
/** Seiten zwischen zwei Schreibvorgängen; ein Absturz kostet höchstens so viele Suchseiten. */
const FLUSH_PAGES = 20;

export type QuerySet = "base" | "extended";

export interface PrHit {
  id: string;
  url: string;
  number: number;
  title: string;
  mergedAt: string;
  baseSha: string;
  afterSha: string;
  additions: number;
  deletions: number;
  changedFiles: number;
  commits: number;
  repository: {
    fullName: string;
    url: string;
    stars: number;
    isFork: boolean;
    isArchived: boolean;
    license: string;
  };
  sourceQueries: string[];
}

interface Segment {
  phrase: string;
  query: string;
  from: string;
  to: string;
  totalCount: number;
  fetched: number;
  split: boolean;
  incomplete: boolean;
  /** GraphQL-Cursor für einen resumierbaren Blattabruf; null nach vollständigem Abschluss. */
  cursor?: string | null;
}

export interface SearchContext {
  snapshotDir: string;
  interval: { from: string; to: string };
  querySet: QuerySet;
  phrases: string[];
  botExcluded: ReadonlySet<string>;
  /** Seit dem letzten Persistieren geholte Suchseiten; siehe `recordPage`. */
  pendingPages: number;
}

export function resolveQuerySet(raw?: string): QuerySet {
  const value = (raw ?? "base").trim().toLowerCase();
  if (value !== "base" && value !== "extended") {
    throw new Error(`--query-set erwartet base|extended, erhielt ${raw}`);
  }
  return value;
}

export function queryPhrases(spec: FrameworkMigrationSpec, querySet: QuerySet): string[] {
  const phrases =
    querySet === "extended" ? [...spec.prQueries, ...spec.prQueriesExtension] : spec.prQueries;
  return [...new Set(phrases)];
}

/** Das Query-Set ist wie das Intervall Teil des Snapshots; Altmanifeste ohne Feld sind `base`. */
export function frozenQuerySet(priorManifest: unknown, requested: QuerySet): QuerySet {
  const manifest = priorManifest as { querySet?: string } | null | undefined;
  if (!manifest) return requested;
  const prior = resolveQuerySet(manifest.querySet ?? "base");
  if (prior !== requested) {
    throw new Error(`Snapshot-Query-Set ist eingefroren: ${prior}`);
  }
  return requested;
}

const GH_POLICY: GhPolicy = {
  attempts: 8,
  retryPattern:
    /rate limit|secondary rate|abuse|stream error|received from peer|unexpected end of JSON input|\bCANCEL\b|ECONNRESET|ETIMEDOUT|\b(403|429|500|502|503|504)\b/i,
  waitSeconds: (attempt) => Math.min(10 * attempt, 60),
  retryNotice: "  [GitHub] temporäres Limit",
  failure: "error",
  salvagePartial: true,
};

function graphql(query: string): any {
  const doc = ghGraphql(query, GH_POLICY);
  if (doc?.errors?.length && !doc?.data)
    throw new Error(`GraphQL: ${JSON.stringify(doc.errors).slice(0, 1200)}`);
  if (doc?.errors?.length) {
    console.error(
      `  [GitHub] GraphQL-Teilantwort mit ${doc.errors.length} Aliasfehler(n) wird fortgesetzt.`,
    );
  }
  return doc?.data;
}

function api(endpoint: string, fields: Record<string, string> = {}): any {
  return ghApi(endpoint, fields, GH_POLICY);
}

function isoDay(value: Date): string {
  return value.toISOString().slice(0, 10);
}

function splitRange(from: string, to: string): [string, string, string, string] | null {
  const start = new Date(`${from}T00:00:00Z`);
  const end = new Date(`${to}T00:00:00Z`);
  const days = Math.floor((end.getTime() - start.getTime()) / 86_400_000);
  if (days < 1) return null;
  const midpoint = new Date(start.getTime() + Math.floor(days / 2) * 86_400_000);
  const right = new Date(midpoint.getTime() + 86_400_000);
  return [from, isoDay(midpoint), isoDay(right), to];
}

/**
 * Baut den Suchstring einer Phrase. Ohne Intervall entsteht die Manifestform; der Bot-Ausschluss
 * gehört zur Phrase und steht damit auch im Manifest bei den tatsächlich gesendeten Queries.
 */
export function searchQuery(
  phrase: string,
  botExcluded: ReadonlySet<string>,
  range?: { from: string; to: string },
): string {
  const parts = [phrase, "in:title", "is:pr", "is:merged"];
  if (range) parts.push(`merged:${range.from}..${range.to}`);
  if (botExcluded.has(phrase)) parts.push(BOT_EXCLUSION);
  return parts.join(" ");
}

function searchPage(query: string, after: string | null, first: number): any {
  return graphql(`query {
    search(query: ${JSON.stringify(query)}, type: ISSUE, first: ${first}, after: ${after ? JSON.stringify(after) : "null"}) {
      issueCount
      pageInfo { hasNextPage endCursor }
      nodes {
        ... on PullRequest {
          id number title url merged mergedAt baseRefOid headRefOid
          mergeCommit { oid committedDate }
          additions deletions changedFiles
          repository {
            nameWithOwner url stargazerCount isFork isArchived
            licenseInfo { spdxId }
          }
        }
      }
    }
    rateLimit { cost remaining resetAt }
  }`);
}

/**
 * Schreibt Treffer und Segmentfortschritt atomar. Die Reihenfolge ist bewusst: erst die Treffer,
 * dann das Manifest mit dem Cursor. Bricht der Lauf dazwischen ab, holt der Resume die zuletzt
 * geholten Seiten erneut (Treffer sind über die PR-URL dedupliziert); umgekehrt gingen Treffer
 * verloren, weil der Cursor bereits weiter stünde.
 */
export function flushSearchState(
  hits: Map<string, PrHit>,
  segments: Segment[],
  ctx: SearchContext,
): void {
  const snapshotDir = ctx.snapshotDir;
  fs.mkdirSync(snapshotDir, { recursive: true });
  const list = [...hits.values()].sort(
    (a, b) =>
      a.mergedAt.localeCompare(b.mergedAt) ||
      a.repository.fullName.localeCompare(b.repository.fullName) ||
      a.number - b.number,
  );
  writeJsonAtomic(path.join(snapshotDir, "pull-requests.json"), list);
  writeJsonAtomic(path.join(snapshotDir, "query-manifest.json"), {
    schemaVersion: "version-pr-search-v1",
    snapshotId: path.basename(snapshotDir),
    updatedAt: new Date().toISOString(),
    provider: "GitHub GraphQL Search",
    querySet: ctx.querySet,
    baseQueries: ctx.phrases.map((phrase) => searchQuery(phrase, ctx.botExcluded)),
    interval: { ...ctx.interval, qualifier: "merged" },
    segmentation: `rekursive, disjunkte Tagesintervalle; jedes neue Blatt höchstens ${SEARCH_RESULT_CAP} Treffer`,
    segments,
    counts: {
      uniquePullRequests: list.length,
      incompleteSegments: segments.filter((segment) => !segment.split && segment.incomplete).length,
    },
  });
  ctx.pendingPages = 0;
}

/**
 * Persistiert den Stand nur alle `FLUSH_PAGES` Seiten: der vollständige Trefferstand nach jeder
 * Seite zu schreiben wächst quadratisch mit der Snapshotgröße und dominiert bei sechsstelligen
 * Trefferzahlen die Laufzeit.
 */
export function recordPage(
  hits: Map<string, PrHit>,
  segments: Segment[],
  ctx: SearchContext,
): void {
  ctx.pendingPages++;
  if (ctx.pendingPages >= FLUSH_PAGES) flushSearchState(hits, segments, ctx);
}

function hitFromNode(node: any, phrase: string): PrHit | null {
  if (!node?.merged || !node?.mergedAt || !node?.baseRefOid || !node?.repository?.nameWithOwner)
    return null;
  const afterSha = node.mergeCommit?.oid ?? node.headRefOid;
  if (!afterSha) return null;
  return {
    id: String(node.id),
    url: String(node.url),
    number: Number(node.number),
    title: String(node.title),
    mergedAt: String(node.mergedAt),
    baseSha: String(node.baseRefOid),
    afterSha: String(afterSha),
    additions: Number(node.additions ?? 0),
    deletions: Number(node.deletions ?? 0),
    changedFiles: Number(node.changedFiles ?? 0),
    commits: Number(node.commits?.totalCount ?? 0),
    repository: {
      fullName: String(node.repository.nameWithOwner),
      url: String(node.repository.url),
      stars: Number(node.repository.stargazerCount ?? 0),
      isFork: Boolean(node.repository.isFork),
      isArchived: Boolean(node.repository.isArchived),
      license: String(node.repository.licenseInfo?.spdxId ?? "NONE"),
    },
    sourceQueries: [phrase],
  };
}

function collectSegment(
  phrase: string,
  from: string,
  to: string,
  hits: Map<string, PrHit>,
  segments: Segment[],
  ctx: SearchContext,
): void {
  const existing = segments.find(
    (segment) => segment.phrase === phrase && segment.from === from && segment.to === to,
  );
  if (existing?.split) {
    const ranges = splitRange(from, to);
    if (!ranges) return;
    collectSegment(phrase, ranges[0], ranges[1], hits, segments, ctx);
    collectSegment(phrase, ranges[2], ranges[3], hits, segments, ctx);
    return;
  }
  if (existing && !existing.incomplete && existing.fetched === existing.totalCount) return;

  const query = searchQuery(phrase, ctx.botExcluded, { from, to });
  const first = searchPage(query, null, 1);
  const total = Number(first?.search?.issueCount ?? 0);
  if (total > SEARCH_RESULT_CAP) {
    const ranges = splitRange(from, to);
    if (!ranges) {
      const leaf: Segment = {
        phrase,
        query,
        from,
        to,
        totalCount: total,
        fetched: 0,
        split: false,
        incomplete: true,
      };
      if (existing) Object.assign(existing, leaf);
      else segments.push(leaf);
      flushSearchState(hits, segments, ctx);
      return;
    }
    const parent: Segment = {
      phrase,
      query,
      from,
      to,
      totalCount: total,
      fetched: 0,
      split: true,
      incomplete: false,
    };
    if (existing) Object.assign(existing, parent);
    else segments.push(parent);
    flushSearchState(hits, segments, ctx);
    collectSegment(phrase, ranges[0], ranges[1], hits, segments, ctx);
    collectSegment(phrase, ranges[2], ranges[3], hits, segments, ctx);
    return;
  }

  const progress: Segment = existing ?? {
    phrase,
    query,
    from,
    to,
    totalCount: total,
    fetched: 0,
    split: false,
    incomplete: true,
    cursor: null,
  };
  if (!existing) segments.push(progress);
  Object.assign(progress, { query, totalCount: total, split: false, incomplete: true });
  let after: string | null = progress.cursor ?? null;
  let fetched = Number(progress.fetched ?? 0);
  do {
    // Commitanzahl wird erst für metadata-geeignete PRs geladen; ohne diese teure Unterconnection
    // bleiben 50er-Suchseiten stabil.
    const page = searchPage(query, after, 50);
    for (const node of page?.search?.nodes ?? []) {
      const hit = hitFromNode(node, phrase);
      if (!hit) continue;
      const previous = hits.get(hit.url);
      if (previous)
        previous.sourceQueries = [...new Set([...previous.sourceQueries, phrase])].sort();
      else hits.set(hit.url, hit);
    }
    fetched += (page?.search?.nodes ?? []).length;
    after = page?.search?.pageInfo?.hasNextPage ? page.search.pageInfo.endCursor : null;
    Object.assign(progress, {
      fetched,
      cursor: after,
      incomplete: Boolean(after) || fetched < total,
    });
    recordPage(hits, segments, ctx);
    console.error(`  [PR-Suche] ${phrase} ${from}..${to}: ${Math.min(fetched, total)}/${total}`);
  } while (after && fetched < SEARCH_RESULT_CAP);
  Object.assign(progress, { fetched, cursor: null, incomplete: fetched < total });
  flushSearchState(hits, segments, ctx);
}

function searchPrs(dataRoot: string): void {
  const snapshot = flag("snapshot") ?? `${DEFAULT_TO}-prs-${SPEC.framework}`;
  if (!/^[A-Za-z0-9._-]+$/.test(snapshot)) throw new Error(`ungültige Snapshot-ID: ${snapshot}`);
  const snapshotDir = path.join(dataRoot, "discovery", snapshot);
  const hitsPath = path.join(snapshotDir, "pull-requests.json");
  const manifestPath = path.join(snapshotDir, "query-manifest.json");
  const hits = new Map<string, PrHit>();
  if (fs.existsSync(hitsPath)) {
    for (const hit of JSON.parse(fs.readFileSync(hitsPath, "utf8")) as PrHit[])
      hits.set(hit.url, hit);
  }
  const priorManifest = fs.existsSync(manifestPath)
    ? JSON.parse(fs.readFileSync(manifestPath, "utf8"))
    : null;
  const interval = {
    from: flag("from") ?? priorManifest?.interval?.from ?? DEFAULT_FROM,
    to: flag("to") ?? priorManifest?.interval?.to ?? DEFAULT_TO,
  };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(interval.from) || !/^\d{4}-\d{2}-\d{2}$/.test(interval.to)) {
    throw new Error(`--from/--to erwarten YYYY-MM-DD, erhielt ${interval.from}..${interval.to}`);
  }
  if (
    priorManifest?.interval &&
    (priorManifest.interval.from !== interval.from || priorManifest.interval.to !== interval.to)
  ) {
    throw new Error(
      `Snapshot-Intervall ist eingefroren: ${priorManifest.interval.from}..${priorManifest.interval.to}`,
    );
  }
  const querySet = frozenQuerySet(priorManifest, resolveQuerySet(flag("query-set")));
  const ctx: SearchContext = {
    snapshotDir,
    interval,
    querySet,
    phrases: queryPhrases(SPEC, querySet),
    botExcluded: new Set(SPEC.prQueriesBotExcluded),
    pendingPages: 0,
  };
  const segments: Segment[] = priorManifest?.segments ?? [];
  for (const phrase of ctx.phrases)
    collectSegment(phrase, interval.from, interval.to, hits, segments, ctx);
  flushSearchState(hits, segments, ctx);
  console.error(
    `[PR-Suche] ${hits.size} eindeutige gemergte PRs (${querySet}, ${ctx.phrases.length} Queries) -> ${snapshotDir}`,
  );
}

function snapshotPath(dataRoot: string, raw: string): string {
  return resolveSnapshot(dataRoot, raw, { marker: "pull-requests.json", label: "PR" });
}

function depRange(pkg: any, name: string): string | null {
  return installedDependencyRange(pkg, name);
}

function parsePackage(text: string | null | undefined): any | null {
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

function scriptsOf(pkg: any): { test: string; build: string } | null {
  const test = typeof pkg?.scripts?.test === "string" ? pkg.scripts.test.trim() : "";
  const build = typeof pkg?.scripts?.build === "string" ? pkg.scripts.build.trim() : "";
  const plan = detectTestPlanFromPackage(pkg);
  if (!build || plan.runner === "unknown") return null;
  if (/\b(echo|printf)\b.*\b(test|todo|not specified|no test)\b/i.test(test)) return null;
  return { test: test || plan.runner, build };
}

function packageRoot(packageJsonPath: string): string {
  const directory = path.posix.dirname(packageJsonPath);
  return directory === "." ? "." : directory;
}

function packagePaths(files: string[]): string[] {
  return files
    .filter((file) => path.posix.basename(file) === "package.json")
    .sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b));
}

function filesBelow(root: string, files: string[]): number {
  const prefix = root === "." ? "" : `${root}/`;
  return files.filter((file) => file.startsWith(prefix) && isImplementation(file)).length;
}

interface PackagePair {
  path: string;
  before: any | null;
  after: any | null;
}

/** Lädt die in den PRs tatsächlich geänderten Manifeste in gebündelten GraphQL-Abfragen. */
function fetchPackagePairs(
  hits: PrHit[],
  pathsByUrl: Map<string, string[]>,
): Map<string, PackagePair[]> {
  const requests = hits.flatMap((hit) =>
    (pathsByUrl.get(hit.url) ?? []).map((packagePath) => ({ hit, packagePath })),
  );
  const result = new Map<string, PackagePair[]>();
  const chunkSize = 40;
  for (let offset = 0; offset < requests.length; offset += chunkSize) {
    const chunk = requests.slice(offset, offset + chunkSize);
    const fields = chunk
      .map(({ hit, packagePath }, index) => {
        const [owner, name] = hit.repository.fullName.split("/");
        return `r${index}: repository(owner:${JSON.stringify(owner)}, name:${JSON.stringify(name)}) {
          before: object(expression:${JSON.stringify(`${hit.baseSha}:${packagePath}`)}) { ... on Blob { text } }
          after: object(expression:${JSON.stringify(`${hit.afterSha}:${packagePath}`)}) { ... on Blob { text } }
        }`;
      })
      .join("\n");
    const doc = graphql(`query { ${fields} rateLimit { cost remaining resetAt } }`);
    for (let index = 0; index < chunk.length; index++) {
      const { hit, packagePath } = chunk[index];
      const node = doc?.[`r${index}`];
      const pairs = result.get(hit.url) ?? [];
      pairs.push({
        path: packagePath,
        before: parsePackage(node?.before?.text),
        after: parsePackage(node?.after?.text),
      });
      result.set(hit.url, pairs);
    }
  }
  return result;
}

function isImplementation(pathname: string): boolean {
  if (/\b(test|tests|spec|specs|__tests__)\b/i.test(pathname)) return false;
  return SPEC.framework === "vue"
    ? /\.[cm]?[jt]sx?$|\.vue$/.test(pathname)
    : /\.[cm]?[jt]sx?$/.test(pathname);
}

function isTest(pathname: string): boolean {
  return /(^|\/)(__tests__|test|tests|spec|specs)(\/|$)|\.(test|spec)\.[cm]?[jt]sx?$/i.test(
    pathname,
  );
}

function fullFiles(hit: PrHit, initial: string[], truncated: boolean): string[] {
  if (!truncated) return initial;
  const [owner, repo] = hit.repository.fullName.split("/");
  const files: string[] = [];
  for (let page = 1; ; page++) {
    const docs = api(`repos/${owner}/${repo}/pulls/${hit.number}/files`, {
      per_page: "100",
      page: String(page),
    });
    if (!Array.isArray(docs)) break;
    for (const file of docs) if (file?.filename) files.push(String(file.filename));
    if (docs.length < 100 || files.length >= 3000) break;
  }
  return [...new Set(files)];
}

export interface RejectionEntry {
  url: string;
  repo: string;
  number: number;
  reason: string;
  /** Snapshot, aus dem das Qualifikationsergebnis unverändert übernommen wurde. */
  reusedFrom?: string;
}

export type PrEvent = Pick<PrHit, "url" | "baseSha" | "afterSha">;

export interface ReuseEntry {
  baseSha: string;
  afterSha: string;
  candidate?: Candidate;
  reason?: string;
}

export interface ReuseIndex {
  snapshotId: string;
  entries: Map<string, ReuseEntry>;
}

const METADATA_REJECTIONS = [/^Fork$/, /^archiviert$/, /^weniger als \d+ Stars$/, /^Lizenz /];

export function isMetadataRejection(reason: string): boolean {
  return METADATA_REJECTIONS.some((pattern) => pattern.test(reason));
}

/**
 * Baut aus einem früheren Snapshot den Übernahmeindex. Metadatenablehnungen bleiben außen vor:
 * Fork-, Archiv-, Stern- und Lizenzgate kosten keine API-Abfrage und werden gegen den neuen
 * Suchstand neu ausgewertet.
 */
export function buildReuseIndex(
  snapshotId: string,
  events: readonly PrEvent[],
  qualification: { accepted?: Candidate[]; rejected?: RejectionEntry[] },
): ReuseIndex {
  const shas = new Map(events.map((event) => [event.url, event]));
  const entries = new Map<string, ReuseEntry>();
  for (const candidate of qualification.accepted ?? []) {
    const url = candidate.discovery?.evidence?.[0]?.url;
    const event = url ? shas.get(url) : undefined;
    if (!url || !event) continue;
    entries.set(url, { baseSha: event.baseSha, afterSha: event.afterSha, candidate });
  }
  for (const entry of qualification.rejected ?? []) {
    if (isMetadataRejection(entry.reason)) continue;
    const event = shas.get(entry.url);
    if (!event || entries.has(entry.url)) continue;
    entries.set(entry.url, {
      baseSha: event.baseSha,
      afterSha: event.afterSha,
      reason: entry.reason,
    });
  }
  return { snapshotId, entries };
}

/** Übernahme nur beim identischen Ereignis: gleiche PR-URL und gleiche Base-/Merge-SHA. */
export function reusableQualification(index: ReuseIndex, event: PrEvent): ReuseEntry | null {
  const entry = index.entries.get(event.url);
  if (!entry) return null;
  return entry.baseSha === event.baseSha && entry.afterSha === event.afterSha ? entry : null;
}

function loadReuseIndex(dataRoot: string, raw: string): ReuseIndex {
  const dir = snapshotPath(dataRoot, raw);
  const qualificationFile = path.join(dir, "qualification.json");
  if (!fs.existsSync(qualificationFile)) {
    throw new Error(`--reuse-qualification: kein qualification.json unter ${dir}`);
  }
  const qualification = JSON.parse(fs.readFileSync(qualificationFile, "utf8")) as {
    qualifierVersion?: number;
    accepted?: Candidate[];
    rejected?: RejectionEntry[];
  };
  if (!REUSABLE_QUALIFIER_VERSIONS.has(Number(qualification.qualifierVersion))) {
    throw new Error(
      `--reuse-qualification: Gate-Version ${qualification.qualifierVersion} ist unter v${QUALIFIER_VERSION} nicht übernehmbar`,
    );
  }
  const events: PrEvent[] = JSON.parse(
    fs.readFileSync(path.join(dir, "pull-requests.json"), "utf8"),
  );
  const index = buildReuseIndex(path.basename(dir), events, qualification);
  console.error(
    `[PR-Qualifikation] Übernahme aus ${index.snapshotId}: ${index.entries.size} geprüfte Ereignisse.`,
  );
  return index;
}

/** Ein Repository liefert höchstens ein PR-Paar: höherer Symbolertrag, sonst engeres Ereignis. */
export function insertCandidate(
  accepted: Map<string, Candidate>,
  rejected: RejectionEntry[],
  candidate: Candidate,
): void {
  const entryOf = (value: Candidate): RejectionEntry => {
    const url = value.discovery.evidence?.[0]?.url ?? value.url;
    return {
      url,
      repo: value.full_name,
      number: Number(url.match(/\/pull\/(\d+)/)?.[1] ?? 0),
      reason: "",
    };
  };
  const prior = accepted.get(candidate.full_name);
  if (!prior) {
    accepted.set(candidate.full_name, candidate);
    return;
  }
  const candidateYield = candidate.discovery.changedImplementationFiles ?? 0;
  const priorYield = prior.discovery.changedImplementationFiles ?? 0;
  if (
    candidateYield > priorYield ||
    (candidateYield === priorYield && candidate.distance.commits < prior.distance.commits)
  ) {
    rejected.push({
      ...entryOf(prior),
      reason:
        "weiterer geeigneter PR desselben Repositories; höherer statischer Symbolertrag gewählt",
    });
    accepted.set(candidate.full_name, candidate);
    return;
  }
  rejected.push({
    ...entryOf(candidate),
    reason:
      "weiterer geeigneter PR desselben Repositories; höherer statischer Symbolertrag beziehungsweise engeres Ereignis gewählt",
  });
}

function writeCandidates(candidates: Candidate[]): void {
  // Der qualifizierte Snapshot ist für diesen Discovery-Pfad vollständig. Alte PR-Kandidaten
  // müssen deshalb entfernt werden; sonst überleben nach einer Gate-Korrektur ungültige Treffer.
  // Ein aktueller PR-Beleg ersetzt außerdem denselben Repo-Treffer aus dem Vergleichspfad.
  writeCandidateManifest(CANDIDATES, candidates, { replaceSource: "migration_pr" });
}

function qualifyPrs(dataRoot: string, raw: string, reuseSnapshot?: string): void {
  const snapshotDir = snapshotPath(dataRoot, raw);
  const hits: PrHit[] = JSON.parse(
    fs.readFileSync(path.join(snapshotDir, "pull-requests.json"), "utf8"),
  );
  const reuse = reuseSnapshot ? loadReuseIndex(dataRoot, reuseSnapshot) : null;
  const accepted = new Map<string, Candidate>();
  const rejected: RejectionEntry[] = [];
  const qualificationFile = path.join(snapshotDir, "qualification.json");
  let processed = new Set<string>();
  if (fs.existsSync(qualificationFile)) {
    const prior = JSON.parse(fs.readFileSync(qualificationFile, "utf8")) as {
      qualifierVersion?: number;
      counts?: { raw?: number; metadataEligible?: number; rejectedEvents?: number };
      accepted?: Candidate[];
      rejected?: RejectionEntry[];
    };
    const priorAccepted = prior.accepted ?? [];
    const priorRejected = prior.rejected ?? [];
    const obsoleteTypeScriptReasons = new Set([
      "keine TypeScript-/Vue-Implementierungsdatei im PR geändert",
      "kein beidseitiger TypeScript-Hinweis",
    ]);
    const complete =
      prior.counts?.raw === priorAccepted.length + priorRejected.length &&
      Number(prior.counts.raw) <= hits.length;
    // v1 konnte nur zusätzliche False Positives erzeugen: Die alte Ziffernsuche verwarf keinen
    // echten 2→3-Range. Ein vollständiger v1-Stand ist daher nach Prüfung aller akzeptierten
    // Hauptversionen sicher als v2-Cache übernehmbar.
    const compatibleLegacy =
      prior.qualifierVersion === 1 &&
      complete &&
      priorAccepted.every(
        (candidate) =>
          candidate.framework === SPEC.framework &&
          declaredMajor(candidate.before.version) === SPEC.fromMajor &&
          declaredMajor(candidate.after.version) === SPEC.toMajor,
      );
    if (prior.qualifierVersion === QUALIFIER_VERSION || compatibleLegacy) {
      const reusableRejected =
        prior.qualifierVersion === QUALIFIER_VERSION
          ? priorRejected
          : priorRejected.filter((entry) => !obsoleteTypeScriptReasons.has(entry.reason));
      const currentUrls = new Set(hits.map((hit) => hit.url));
      const priorUrls = [
        ...priorAccepted.map((candidate) => candidate.discovery.evidence?.[0]?.url),
        ...reusableRejected.map((entry) => entry.url),
      ].filter((url): url is string => Boolean(url));
      if (priorUrls.every((url) => currentUrls.has(url))) {
        for (const candidate of priorAccepted) accepted.set(candidate.full_name, candidate);
        rejected.push(...reusableRejected);
        processed = new Set(priorUrls);
        console.error(
          `[PR-Qualifikation] Resume: ${processed.size} bereits geprüfte PRs übernommen.`,
        );
      }
    }
  }
  const metadataReason = (hit: PrHit): string => {
    if (hit.repository.isFork) return "Fork";
    if (hit.repository.isArchived) return "archiviert";
    if (hit.repository.stars < 10) return "weniger als 10 Stars";
    if (!LICENSES.has(hit.repository.license)) return `Lizenz ${hit.repository.license}`;
    return "";
  };
  const metadataEligible = hits.filter((hit) => !metadataReason(hit)).length;
  let reused = 0;
  const eligible = hits.filter((hit) => {
    if (processed.has(hit.url)) return false;
    const reason = metadataReason(hit);
    if (reason) {
      rejected.push({ url: hit.url, repo: hit.repository.fullName, number: hit.number, reason });
      return false;
    }
    const carried = reuse ? reusableQualification(reuse, hit) : null;
    if (!carried) return true;
    reused++;
    if (carried.candidate) {
      insertCandidate(accepted, rejected, {
        ...carried.candidate,
        discovery: { ...carried.candidate.discovery, reusedFrom: reuse!.snapshotId },
      });
    } else {
      rejected.push({
        url: hit.url,
        repo: hit.repository.fullName,
        number: hit.number,
        reason: carried.reason!,
        reusedFrom: reuse!.snapshotId,
      });
    }
    return false;
  });
  if (reuse) {
    console.error(
      `[PR-Qualifikation] ${reused} Ereignisse aus ${reuse.snapshotId} übernommen, ${eligible.length} neu zu prüfen.`,
    );
  }

  const writeQualification = (): void => {
    const out = {
      schemaVersion: "version-pr-qualification-v1",
      qualifierVersion: QUALIFIER_VERSION,
      snapshotId: path.basename(snapshotDir),
      updatedAt: new Date().toISOString(),
      ...(reuse ? { reusedFrom: reuse.snapshotId } : {}),
      counts: {
        raw: hits.length,
        metadataEligible,
        processedEvents: [...accepted.values()].length + rejected.length,
        acceptedRepositories: accepted.size,
        rejectedEvents: rejected.length,
        ...(reuse ? { reusedEvents: reused } : {}),
      },
      accepted: [...accepted.values()],
      rejected,
    };
    fs.writeFileSync(qualificationFile, JSON.stringify(out, null, 2) + "\n");
  };

  for (let offset = 0; offset < eligible.length; offset += 10) {
    const batch = eligible.slice(offset, offset + 10);
    const fields = batch
      .map((hit, index) => {
        const [owner, name] = hit.repository.fullName.split("/");
        return `r${index}: repository(owner:${JSON.stringify(owner)}, name:${JSON.stringify(name)}) {
          pr: pullRequest(number:${hit.number}) {
            commits { totalCount }
            files(first:100) { nodes { path } pageInfo { hasNextPage } }
          }
        }`;
      })
      .join("\n");
    const doc = graphql(`query { ${fields} rateLimit { cost remaining resetAt } }`);
    const filesByUrl = new Map<string, string[]>();
    const nodeByUrl = new Map<string, any>();
    for (let index = 0; index < batch.length; index++) {
      const hit = batch[index];
      const node = doc?.[`r${index}`];
      nodeByUrl.set(hit.url, node);
      if (!node) continue;
      const initialFiles = (node.pr?.files?.nodes ?? []).map((file: any) => String(file.path));
      filesByUrl.set(
        hit.url,
        fullFiles(hit, initialFiles, Boolean(node.pr?.files?.pageInfo?.hasNextPage)),
      );
    }
    const pathsByUrl = new Map(
      batch.map((hit) => [hit.url, packagePaths(filesByUrl.get(hit.url) ?? [])]),
    );
    const packagePairs = fetchPackagePairs(batch, pathsByUrl);

    for (let index = 0; index < batch.length; index++) {
      const hit = batch[index];
      const node = nodeByUrl.get(hit.url);
      const reject = (reason: string) =>
        rejected.push({ url: hit.url, repo: hit.repository.fullName, number: hit.number, reason });
      if (!node) {
        reject("PR oder Repository nicht mehr abrufbar");
        continue;
      }
      const files = filesByUrl.get(hit.url) ?? [];
      if (!(pathsByUrl.get(hit.url) ?? []).length) {
        reject("kein package.json im PR geändert");
        continue;
      }
      if (!files.some(isImplementation)) {
        reject("keine JS-/TS-/Vue-Implementierungsdatei im PR geändert");
        continue;
      }
      const matchingPackages = (packagePairs.get(hit.url) ?? [])
        .map((pair) => {
          const beforeFramework = depRange(pair.before, SPEC.dependency);
          const afterFramework = depRange(pair.after, SPEC.dependency);
          const beforeScripts = scriptsOf(pair.before);
          const afterScripts = scriptsOf(pair.after);
          const root = packageRoot(pair.path);
          return {
            ...pair,
            root,
            beforeFramework,
            afterFramework,
            beforeScripts,
            afterScripts,
            below: filesBelow(root, files),
          };
        })
        .filter(
          (pair) =>
            declaredMajor(pair.beforeFramework) === SPEC.fromMajor &&
            declaredMajor(pair.afterFramework) === SPEC.toMajor &&
            pair.beforeScripts &&
            pair.afterScripts &&
            pair.below > 0,
        )
        .sort(
          (a, b) =>
            b.below - a.below ||
            a.root.split("/").length - b.root.split("/").length ||
            a.root.localeCompare(b.root),
        );
      const selectedPackage = matchingPackages[0];
      if (!selectedPackage) {
        reject(
          `kein geändertes Paket kombiniert ${migrationLabel(SPEC)} mit Build und strukturiertem Test-Runner`,
        );
        continue;
      }
      const beforeTs = Boolean(depRange(selectedPackage.before, "typescript"));
      const afterTs = Boolean(depRange(selectedPackage.after, "typescript"));
      const candidate: Candidate = {
        schemaVersion: "version-candidate-v2",
        full_name: hit.repository.fullName,
        framework: SPEC.framework,
        stars: hit.repository.stars,
        license: hit.repository.license,
        url: hit.repository.url,
        packageRoot: selectedPackage.root,
        discoveredAt: new Date().toISOString(),
        discovery: {
          pairDiscovery: "migration_pr",
          snapshot: path.basename(snapshotDir),
          queries: hit.sourceQueries,
          changedImplementationFiles: selectedPackage.below,
          evidence: [
            { sha: hit.afterSha, url: hit.url, message: `PR #${hit.number}: ${hit.title}` },
          ],
        },
        before: {
          ref: `PR #${hit.number} base`,
          sha: hit.baseSha,
          version: selectedPackage.beforeFramework!,
          committedAt: undefined,
        },
        after: {
          ref: `PR #${hit.number} merge`,
          sha: hit.afterSha,
          version: selectedPackage.afterFramework!,
          committedAt: hit.mergedAt,
        },
        distance: {
          commits: Number(node.pr?.commits?.totalCount ?? hit.commits),
          filesChanged: hit.changedFiles,
          additions: hit.additions,
          deletions: hit.deletions,
        },
        scripts: {
          before: selectedPackage.beforeScripts!,
          after: selectedPackage.afterScripts!,
        },
        typescriptHint: beforeTs && afterTs,
      };
      insertCandidate(accepted, rejected, candidate);
      console.error(
        `  [PR-Qualifikation ${offset + index + 1}/${eligible.length}] ${hit.repository.fullName}#${hit.number}`,
      );
    }
    writeQualification();
  }
  writeQualification();
  writeCandidates([...accepted.values()]);
  console.error(
    `[PR-Qualifikation] ${accepted.size} Repository-Kandidaten aus ${hits.length} PRs -> ${snapshotDir}`,
  );
}

function syncPrCandidates(dataRoot: string, raw: string): void {
  const snapshotDir = snapshotPath(dataRoot, raw);
  const qualification = JSON.parse(
    fs.readFileSync(path.join(snapshotDir, "qualification.json"), "utf8"),
  ) as { accepted?: Candidate[] };
  const accepted = qualification.accepted ?? [];
  writeCandidates(accepted);
  console.error(
    `[PR-Sync] ${accepted.length} qualifizierte Repository-Kandidaten -> ${CANDIDATES}`,
  );
}

const USAGE = `Usage:
  tsx src/discover-prs.ts --framework=vue|react --search-prs [--snapshot=<id>]
      [--query-set=base|extended] [--from=YYYY-MM-DD] [--to=YYYY-MM-DD] [--data=<root>]
  tsx src/discover-prs.ts --framework=vue|react --qualify-prs=<snapshot|latest>
      [--reuse-qualification=<snapshot>] [--data=<root>] [--candidates=<manifest>]
  tsx src/discover-prs.ts --framework=vue|react --sync-pr-candidates=<snapshot|latest>
      [--data=<root>] [--candidates=<manifest>]`;

function main(): void {
  const cfg = loadConfig({ dataRoot: flag("data") });
  if (hasFlag("search-prs")) return searchPrs(cfg.dataRoot);
  const qualify = flag("qualify-prs");
  if (qualify) return qualifyPrs(cfg.dataRoot, qualify, flag("reuse-qualification"));
  const sync = flag("sync-pr-candidates");
  if (sync) return syncPrCandidates(cfg.dataRoot, sync);
  console.log(USAGE);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main();
}
