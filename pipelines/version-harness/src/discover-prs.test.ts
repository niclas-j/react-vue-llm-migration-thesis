import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "vitest";
import {
  buildReuseIndex,
  flushSearchState,
  frozenQuerySet,
  insertCandidate,
  isMetadataRejection,
  queryPhrases,
  recordPage,
  resolveQuerySet,
  reusableQualification,
  searchQuery,
  type PrEvent,
  type PrHit,
  type RejectionEntry,
  type SearchContext,
} from "./discover-prs.js";
import { frameworkSpec } from "./framework-spec.js";
import type { Candidate } from "./types.js";

const VUE = frameworkSpec("vue");
const REACT = frameworkSpec("react");

function event(url: string, baseSha = "base1", afterSha = "after1"): PrEvent {
  return { url, baseSha, afterSha };
}

function candidate(
  fullName: string,
  url: string,
  changedImplementationFiles: number,
  commits = 3,
): Candidate {
  return {
    schemaVersion: "version-candidate-v2",
    full_name: fullName,
    framework: "vue",
    stars: 42,
    license: "MIT",
    url: `https://github.com/${fullName}`,
    packageRoot: ".",
    discoveredAt: "2026-09-17T00:00:00.000Z",
    discovery: {
      pairDiscovery: "migration_pr",
      snapshot: "2026-08-04-prs",
      queries: ["vue3"],
      changedImplementationFiles,
      evidence: [{ sha: "after1", url, message: "PR" }],
    },
    before: { ref: "PR base", sha: "base1", version: "^2.6.14" },
    after: { ref: "PR merge", sha: "after1", version: "^3.4.0" },
    distance: { commits, filesChanged: 5, additions: 10, deletions: 4 },
    scripts: {
      before: { test: "vitest", build: "vite build" },
      after: { test: "vitest", build: "vite build" },
    },
    typescriptHint: true,
  };
}

function hit(url: string, number: number): PrHit {
  return {
    id: `id-${number}`,
    url,
    number,
    title: `PR ${number}`,
    mergedAt: `2024-01-${String(number).padStart(2, "0")}T00:00:00Z`,
    baseSha: "base1",
    afterSha: "after1",
    additions: 1,
    deletions: 1,
    changedFiles: 1,
    commits: 1,
    repository: {
      fullName: "o/r",
      url: "https://github.com/o/r",
      stars: 11,
      isFork: false,
      isArchived: false,
      license: "MIT",
    },
    sourceQueries: ['"vue 3"'],
  };
}

function searchFixture(): { ctx: SearchContext; hits: Map<string, PrHit>; segments: Segment[] } {
  const snapshotDir = fs.mkdtempSync("/var/tmp/version-harness-suche-");
  return {
    ctx: {
      snapshotDir,
      interval: { from: "2018-01-01", to: "2026-09-17" },
      querySet: "extended",
      phrases: ['"vue 3"', "nuxt3"],
      botExcluded: new Set(['"vue 3"']),
      pendingPages: 0,
    },
    hits: new Map(),
    segments: [],
  };
}

type Segment = Parameters<typeof flushSearchState>[1][number];

function readState(ctx: SearchContext): { hits: PrHit[]; manifest: any } {
  return {
    hits: JSON.parse(fs.readFileSync(path.join(ctx.snapshotDir, "pull-requests.json"), "utf8")),
    manifest: JSON.parse(
      fs.readFileSync(path.join(ctx.snapshotDir, "query-manifest.json"), "utf8"),
    ),
  };
}

test("schließt Bot-Autoren nur bei den markierten Phrasen aus", () => {
  const botExcluded = new Set(['"vue 3"']);
  assert.equal(
    searchQuery('"vue 3"', botExcluded),
    '"vue 3" in:title is:pr is:merged -author:app/dependabot -author:app/renovate',
  );
  assert.equal(
    searchQuery('"vue 3"', botExcluded, { from: "2018-01-01", to: "2026-09-17" }),
    '"vue 3" in:title is:pr is:merged merged:2018-01-01..2026-09-17 -author:app/dependabot -author:app/renovate',
  );
  assert.equal(searchQuery("vue3", botExcluded), "vue3 in:title is:pr is:merged");
});

test("persistiert Treffer und Cursor gemeinsam und ohne Zwischendateien", () => {
  const { ctx, hits, segments } = searchFixture();
  hits.set("https://github.com/o/r/pull/1", hit("https://github.com/o/r/pull/1", 1));
  segments.push({
    phrase: '"vue 3"',
    query: searchQuery('"vue 3"', ctx.botExcluded, ctx.interval),
    from: "2018-01-01",
    to: "2026-09-17",
    totalCount: 1,
    fetched: 1,
    split: false,
    incomplete: false,
    cursor: null,
  });
  flushSearchState(hits, segments, ctx);
  const state = readState(ctx);
  assert.equal(state.hits.length, 1);
  assert.equal(state.manifest.querySet, "extended");
  assert.equal(state.manifest.counts.uniquePullRequests, 1);
  assert.ok(state.manifest.baseQueries[0].endsWith("-author:app/dependabot -author:app/renovate"));
  assert.equal(state.manifest.baseQueries[1], "nuxt3 in:title is:pr is:merged");
  assert.equal(ctx.pendingPages, 0);
  assert.deepEqual(fs.readdirSync(ctx.snapshotDir).sort(), [
    "pull-requests.json",
    "query-manifest.json",
  ]);
  fs.rmSync(ctx.snapshotDir, { recursive: true, force: true });
});

test("schreibt erst nach 20 Seiten, der Zwischenstand bleibt in sich stimmig", () => {
  const { ctx, hits, segments } = searchFixture();
  const segment: Segment = {
    phrase: '"vue 3"',
    query: searchQuery('"vue 3"', ctx.botExcluded, ctx.interval),
    from: "2018-01-01",
    to: "2026-09-17",
    totalCount: 100,
    fetched: 0,
    split: false,
    incomplete: true,
    cursor: null,
  };
  segments.push(segment);
  flushSearchState(hits, segments, ctx);
  for (let page = 1; page <= 19; page++) {
    hits.set(
      `https://github.com/o/r/pull/${page}`,
      hit(`https://github.com/o/r/pull/${page}`, page),
    );
    Object.assign(segment, { fetched: page, cursor: `cursor-${page}` });
    recordPage(hits, segments, ctx);
  }
  const zwischen = readState(ctx);
  assert.equal(zwischen.hits.length, 0);
  assert.equal(zwischen.manifest.segments[0].cursor, null);
  assert.equal(ctx.pendingPages, 19);

  hits.set("https://github.com/o/r/pull/20", hit("https://github.com/o/r/pull/20", 20));
  Object.assign(segment, { fetched: 20, cursor: "cursor-20" });
  recordPage(hits, segments, ctx);
  const nachher = readState(ctx);
  assert.equal(nachher.hits.length, 20);
  assert.equal(nachher.manifest.segments[0].cursor, "cursor-20");
  assert.equal(nachher.manifest.segments[0].fetched, 20);
  assert.equal(ctx.pendingPages, 0);
  fs.rmSync(ctx.snapshotDir, { recursive: true, force: true });
});

test("löst das Query-Set auf und lehnt unbekannte Werte ab", () => {
  assert.equal(resolveQuerySet(undefined), "base");
  assert.equal(resolveQuerySet("extended"), "extended");
  assert.throws(() => resolveQuerySet("weit"), /base\|extended/);
});

test("extended hängt die Erweiterung dedupliziert hinter die Basisphrasen", () => {
  assert.deepEqual(queryPhrases(VUE, "base"), VUE.prQueries);
  const extended = queryPhrases(VUE, "extended");
  assert.deepEqual(extended.slice(0, VUE.prQueries.length), VUE.prQueries);
  assert.deepEqual(extended, [...new Set(extended)]);
  assert.ok(extended.includes('"vue compat"'));
  assert.ok(queryPhrases(REACT, "extended").includes("createRoot"));
  assert.equal(
    queryPhrases(REACT, "extended").length,
    new Set([...REACT.prQueries, ...REACT.prQueriesExtension]).size,
  );
});

test("friert das Query-Set eines bestehenden Snapshots ein", () => {
  assert.equal(frozenQuerySet(null, "extended"), "extended");
  assert.equal(frozenQuerySet({ querySet: "extended" }, "extended"), "extended");
  assert.equal(frozenQuerySet({ querySet: "base" }, "base"), "base");
  // Altmanifeste ohne Feld sind base.
  assert.throws(() => frozenQuerySet({ interval: {} }, "extended"), /eingefroren: base/);
  assert.throws(() => frozenQuerySet({ querySet: "extended" }, "base"), /eingefroren: extended/);
});

test("erkennt Metadatenablehnungen als nicht übernehmbar", () => {
  assert.ok(isMetadataRejection("Fork"));
  assert.ok(isMetadataRejection("archiviert"));
  assert.ok(isMetadataRejection("weniger als 10 Stars"));
  assert.ok(isMetadataRejection("Lizenz ISC"));
  assert.equal(isMetadataRejection("kein package.json im PR geändert"), false);
});

test("übernimmt frühere Qualifikationen nur bei identischem Ereignis", () => {
  const url = "https://github.com/o/r/pull/7";
  const rejectedUrl = "https://github.com/o/s/pull/9";
  const index = buildReuseIndex(
    "2026-08-04-prs",
    [event(url), event(rejectedUrl, "base2", "after2"), event("https://github.com/o/t/pull/1")],
    {
      accepted: [candidate("o/r", url, 4)],
      rejected: [
        { url: rejectedUrl, repo: "o/s", number: 9, reason: "kein package.json im PR geändert" },
        { url: "https://github.com/o/t/pull/1", repo: "o/t", number: 1, reason: "Fork" },
      ] satisfies RejectionEntry[],
    },
  );
  assert.deepEqual([...index.entries.keys()], [url, rejectedUrl]);
  assert.equal(reusableQualification(index, event(url))?.candidate?.full_name, "o/r");
  assert.equal(
    reusableQualification(index, event(rejectedUrl, "base2", "after2"))?.reason,
    "kein package.json im PR geändert",
  );
  assert.equal(reusableQualification(index, event(url, "base1", "andere")), null);
  assert.equal(reusableQualification(index, event(url, "andere")), null);
  assert.equal(reusableQualification(index, event("https://github.com/o/u/pull/2")), null);
});

test("hält je Repository das ertragreichste PR-Paar", () => {
  const accepted = new Map<string, Candidate>();
  const rejected: RejectionEntry[] = [];
  insertCandidate(accepted, rejected, candidate("o/r", "https://github.com/o/r/pull/1", 2));
  insertCandidate(accepted, rejected, candidate("o/r", "https://github.com/o/r/pull/2", 5));
  insertCandidate(accepted, rejected, candidate("o/r", "https://github.com/o/r/pull/3", 1));
  assert.equal(accepted.size, 1);
  assert.equal(accepted.get("o/r")!.discovery.evidence![0].url, "https://github.com/o/r/pull/2");
  assert.deepEqual(
    rejected.map((entry) => entry.number),
    [1, 3],
  );
  assert.ok(
    rejected.every((entry) => entry.repo === "o/r" && /weiterer geeigneter/.test(entry.reason)),
  );
});

test("bevorzugt bei gleichem Ertrag das engere Ereignis", () => {
  const accepted = new Map<string, Candidate>();
  const rejected: RejectionEntry[] = [];
  insertCandidate(accepted, rejected, candidate("o/r", "https://github.com/o/r/pull/1", 3, 9));
  insertCandidate(accepted, rejected, candidate("o/r", "https://github.com/o/r/pull/2", 3, 2));
  assert.equal(accepted.get("o/r")!.distance.commits, 2);
  assert.deepEqual(
    rejected.map((entry) => entry.number),
    [1],
  );
});
