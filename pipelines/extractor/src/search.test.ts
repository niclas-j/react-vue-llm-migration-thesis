import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { frameworkAus, ladeRepoListe, pruefeListenGates, type RepoListe } from "./search.js";

test("peerDependency vue zaehlt als Laufzeitsignal", () => {
  assert.equal(frameworkAus({ peerDependencies: { vue: "^3.5.0" } }), "vue");
});

test("vue nur als devDependency zaehlt ohne Laufzeitsignal", () => {
  assert.equal(frameworkAus({ devDependencies: { vue: "^3.5.0", typescript: "5" } }), "vue");
});

test("Laufzeit-react schlaegt dev-vue", () => {
  assert.equal(
    frameworkAus({ dependencies: { react: "18" }, devDependencies: { vue: "^3.5.0" } }),
    "react",
  );
});

test("beide Frameworks zur Laufzeit sind mehrdeutig", () => {
  assert.equal(frameworkAus({ dependencies: { react: "18", vue: "3" } }), "ambiguous");
});

function listeDatei(eintraege: Record<string, unknown>[]): RepoListe {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "search-liste-"));
  const datei = path.join(dir, "version-vue-kandidaten.json");
  fs.writeFileSync(datei, JSON.stringify(eintraege));
  return { path: datei, minStars: 100, pushedSince: "2024-09-18" };
}

const API_ANTWORT = {
  full_name: "acme/widgets",
  stargazers_count: 420,
  pushed_at: "2026-02-01T10:00:00Z",
  license: { spdx_id: "MIT" },
  default_branch: "main",
  fork: false,
  archived: false,
};

test("Listenmodus baut den RepoEintrag aus der API-Antwort, nicht aus der Liste", () => {
  const liste = listeDatei([{ full_name: "acme/widgets", stars: 1, license: "GPL-3.0" }]);
  const { repos, ablehnungen } = ladeRepoListe(liste, () => API_ANTWORT);
  assert.deepEqual(ablehnungen, []);
  assert.deepEqual(repos, [
    {
      full_name: "acme/widgets",
      source_query: "liste:version-vue-kandidaten.json",
      stars: 420,
      pushed_at: "2026-02-01T10:00:00Z",
      license: "MIT",
      default_branch: "main",
    },
  ]);
});

test("nicht erreichbares Repo (404) wird als Grund protokolliert statt abzubrechen", () => {
  const liste = listeDatei([{ full_name: "acme/weg" }, { full_name: "acme/widgets" }]);
  const { repos, ablehnungen } = ladeRepoListe(liste, (name) =>
    name === "acme/weg" ? null : API_ANTWORT,
  );
  assert.deepEqual(ablehnungen, [{ full_name: "acme/weg", grund: "repo-nicht-erreichbar" }]);
  assert.equal(repos.length, 1);
});

test("Fork und Archiv fliegen wie in den Query-Strings raus", () => {
  const liste = listeDatei([{ full_name: "acme/fork" }, { full_name: "acme/alt" }]);
  const { repos, ablehnungen } = ladeRepoListe(liste, (name) => ({
    ...API_ANTWORT,
    full_name: name,
    fork: name === "acme/fork",
    archived: name === "acme/alt",
  }));
  assert.deepEqual(repos, []);
  assert.deepEqual(
    ablehnungen.map((a) => a.grund),
    ["fork-archiviert", "fork-archiviert"],
  );
});

test("Sternschwelle und Push-Korridor lehnen mit eigenem Grund ab", () => {
  const liste: RepoListe = { path: "egal.json", minStars: 100, pushedSince: "2024-09-18" };
  const repo = {
    full_name: "acme/widgets",
    source_query: "liste:egal.json",
    stars: 100,
    pushed_at: "2024-09-18T00:00:00Z",
    license: "MIT",
    default_branch: "main",
  };
  assert.equal(pruefeListenGates(repo, liste), null);
  assert.equal(pruefeListenGates({ ...repo, stars: 99 }, liste), "sterne");
  assert.equal(
    pruefeListenGates({ ...repo, pushed_at: "2024-09-17T23:59:59Z" }, liste),
    "push-korridor",
  );
});
