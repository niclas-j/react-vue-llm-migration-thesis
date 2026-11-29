/**
 * Sampling-Skript — Protokoll 05, Schritte 3–6.
 *
 * Eingabe: ein oder mehrere symbols.json (Discovery-Output) als Pool.
 * Schritte: Pool mergen -> Ketten markieren (S1⊂S2⊂S3 über Closure-Enthaltensein) ->
 * Seed-Ziehung (pro Richtung bis 5 Ketten, dann Zellen S1–S3 auf 10 auffüllen,
 * S4 = Vollerhebung 1/Repo) -> Snapshot + Ziehungslog schreiben.
 *
 * Nachrücken: --exclude=datei.json mit [{ "id": ..., "grund": ... }] entfernt Artefakte
 * vor der Ziehung; bei gleichem Seed rücken deterministisch die nächsten nach, das Log
 * dokumentiert die Ausschlüsse (Protokoll 05 C1).
 *
 * Usage: tsx src/sample.ts --seed=<seed> --out=<dir> [--exclude=excl.json] pool1.json [pool2.json ...]
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { SymbolStage } from "./types.js";
import { allGates, findChains, groupBy, loadPool, type Chain } from "./pool.js";
import { rng, shuffled } from "./rng.js";

const TARGET_PER_CELL = 10; // Protokoll 05 B1 [eigen]
const MIN_PER_CELL = 8;
const MAX_CHAINS_PER_DIRECTION = 5; // Protokoll 05 B4 [eigen]

// LOC-Terzilgrenzen (Protokoll 05 AM6): inclusive-Quantile bei 1/3 und 2/3,
// Methode wie Pythons statistics.quantiles(n=3, method="inclusive") — sortierte Werte,
// lineare Interpolation an Position (n-1)/3 bzw. 2(n-1)/3.
function terzilGrenzen(locs: number[]): [number, number] {
  const s = [...locs].sort((a, b) => a - b);
  const n = s.length;
  const q = (p: number): number => {
    const pos = p * (n - 1);
    const lo = Math.floor(pos);
    const hi = Math.ceil(pos);
    return lo === hi ? s[lo] : s[lo] + (pos - lo) * (s[hi] - s[lo]);
  };
  return [q(1 / 3), q(2 / 3)];
}

// Stratum-Zuordnung einer LOC-Größe zu den drei Terzilen (0=unten, 1=mitte, 2=oben).
function stratum(loc: number, [t1, t2]: [number, number]): number {
  if (loc <= t1) return 0;
  if (loc <= t2) return 1;
  return 2;
}

function main() {
  const args = process.argv.slice(2);
  const seed = args.find((a) => a.startsWith("--seed="))?.slice(7);
  const outDir = args.find((a) => a.startsWith("--out="))?.slice(6);
  const exclPath = args.find((a) => a.startsWith("--exclude="))?.slice(10);
  const poolFiles = args.filter((a) => !a.startsWith("--"));
  if (!seed || !outDir || poolFiles.length === 0) {
    console.error(
      "Usage: tsx src/sample.ts --seed=<seed> --out=<dir> [--exclude=excl.json] pool1.json ...",
    );
    process.exit(1);
  }

  const excluded: { id: string; grund: string }[] = exclPath
    ? JSON.parse(fs.readFileSync(exclPath, "utf8"))
    : [];
  const excludedIds = new Set(excluded.map((e) => e.id));

  // Pool mergen; deterministische Sortierung vor jeder Ziehung
  const { pool, repoMeta } = loadPool(poolFiles);

  const active = pool.filter((e) => !excludedIds.has(e.gid));
  const eligible = active.filter(allGates);
  const rand = rng(seed);
  const log: string[] = [];
  const selected = new Set<string>();
  const directions = [...new Set(pool.map((e) => e.direction))].sort();
  const byGid = new Map(active.map((e) => [e.gid, e]));

  // Vertrags-Exklusivität (Protokoll 05 Amendment 2026-07-06 / Befund A5): jede Testdatei
  // zählt in höchstens einem gezogenen Bündel als eingefrorener Vertrag — geteilte Verträge
  // erzeugen korrelierte PASS/FAIL-Beobachtungen (ein Defekt schlägt in mehreren Zellen durch).
  const usedTests = new Map<string, Set<string>>();
  const testsDisjoint = (e: (typeof active)[number]) => {
    const used = usedTests.get(e.repo);
    return !used || !e.tests.files.some((f) => used.has(f));
  };
  const claimTests = (e: (typeof active)[number]) => {
    const used = usedTests.get(e.repo) ?? new Set<string>();
    for (const f of e.tests.files) used.add(f);
    usedTests.set(e.repo, used);
  };

  // Schritt 3+4a: Ketten markieren und pro Richtung bis zu 5 ziehen (vollständige zuerst)
  const chains = findChains(active);
  const drawnChains: Chain[] = [];
  for (const dir of directions) {
    const full = shuffled(
      chains.filter((c) => c.direction === dir && c.vollstaendig),
      rand,
    );
    const partial = shuffled(
      chains.filter((c) => c.direction === dir && !c.vollstaendig),
      rand,
    );
    const picked: Chain[] = [];
    for (const c of [...full, ...partial]) {
      if (picked.length >= MAX_CHAINS_PER_DIRECTION) break;
      // Überlappung zwischen Ketten vermeiden, damit die Quoten nicht doppelt zählen
      if (c.members.some((m) => selected.has(m))) continue;
      // Vertrags-Exklusivität: auch innerhalb der Kette müssen die Verträge disjunkt sein
      const members = c.members.map((m) => byGid.get(m)!);
      const chainTests = members.flatMap((e) => e.tests.files);
      if (new Set(chainTests).size !== chainTests.length || !members.every(testsDisjoint)) {
        log.push(`[ketten] ${dir}: ${c.members.join(" + ")} übersprungen (Vertrags-Überlappung)`);
        continue;
      }
      picked.push(c);
      for (const e of members) {
        selected.add(e.gid);
        claimTests(e);
      }
    }
    drawnChains.push(...picked);
    log.push(
      `[ketten] ${dir}: ${picked.length} gezogen (${picked.filter((c) => c.vollstaendig).length} vollständig, Pool: ${full.length}+${partial.length})`,
    );
  }

  // Schritt 4b: Zellen S1–S3 per Zufall auf die Quote auffüllen
  const cells: Record<
    string,
    {
      target: number;
      min: number;
      drawn: string[];
      poolSize: number;
      defizit: number;
      strata?: { grenzen: [number, number]; soll: number[]; ist: number[] };
    }
  > = {};
  for (const dir of directions) {
    for (const stufe of ["S1", "S2", "S3"] as SymbolStage[]) {
      const key = `${dir}|${stufe}`;
      const cellPool = eligible.filter((e) => e.direction === dir && e.stufe === stufe);
      const drawnEntries = cellPool.filter((e) => selected.has(e.gid));
      const drawn = drawnEntries.map((e) => e.gid);
      const rest = cellPool.filter((e) => !selected.has(e.gid));
      let vertragskonflikte = 0;
      let strata: { grenzen: [number, number]; soll: number[]; ist: number[] } | undefined;

      // AM7: dünne oder LOC-arme Zellen unstratifiziert auffüllen (Fallback).
      const distinctLoc = new Set(cellPool.map((e) => e.locBundle)).size;
      const fallbackGrund =
        cellPool.length < 9
          ? `Pool ${cellPool.length} < 9`
          : distinctLoc < 3
            ? `nur ${distinctLoc} verschiedene LOC-Werte`
            : null;

      if (fallbackGrund) {
        for (const e of shuffled(rest, rand)) {
          if (drawn.length >= TARGET_PER_CELL) break;
          if (!testsDisjoint(e)) {
            vertragskonflikte++;
            continue;
          }
          selected.add(e.gid);
          claimTests(e);
          drawn.push(e.gid);
        }
        log.push(`[zelle] ${key}: unstratifiziert (Fallback AM7: ${fallbackGrund})`);
      } else {
        // AM6: LOC-Terzil-stratifizierte Auffüllung.
        const grenzen = terzilGrenzen(cellPool.map((e) => e.locBundle));
        const base = Math.floor(TARGET_PER_CELL / 3);
        const want = [base, base, base];
        for (let i = 0; i < TARGET_PER_CELL - base * 3; i++) want[i]++;
        // Ketten-Mitglieder auf ihr Stratum anrechnen.
        const have = [0, 0, 0];
        for (const e of drawnEntries) have[stratum(e.locBundle, grenzen)]++;
        // Rest-Kandidaten je Stratum; deterministisch in Reihenfolge 0,1,2 shuffeln.
        const restByStratum: (typeof rest)[] = [[], [], []];
        for (const e of rest) restByStratum[stratum(e.locBundle, grenzen)].push(e);
        for (let i = 0; i < 3; i++) restByStratum[i] = shuffled(restByStratum[i], rand);
        // Round-Robin über die Strata aufsteigend nach Defizit (have-want): Quote hat Vorrang.
        const order = [0, 1, 2].sort((a, b) => have[a] - want[a] - (have[b] - want[b]));
        const cursor = [0, 0, 0];
        let fortschritt = true;
        while (drawn.length < TARGET_PER_CELL && fortschritt) {
          fortschritt = false;
          for (const st of order) {
            if (drawn.length >= TARGET_PER_CELL) break;
            // Gesättigtes Stratum überspringen, solange ein Unter-Soll-Stratum noch auffüllbar ist
            // (Quote hat Vorrang: erst wenn kein solches mehr existiert, fangen gesättigte auf).
            if (
              have[st] >= want[st] &&
              order.some((o) => have[o] < want[o] && cursor[o] < restByStratum[o].length)
            )
              continue;
            while (cursor[st] < restByStratum[st].length) {
              const e = restByStratum[st][cursor[st]++];
              if (!testsDisjoint(e)) {
                vertragskonflikte++;
                continue;
              }
              selected.add(e.gid);
              claimTests(e);
              drawn.push(e.gid);
              have[st]++;
              fortschritt = true;
              break;
            }
          }
        }
        strata = { grenzen, soll: want, ist: [...have] };
        const abweichung = have.some((h, i) => h !== want[i]) ? ", Strata-Abweichung" : "";
        log.push(
          `[zelle] ${key}: ${drawn.length}/${TARGET_PER_CELL} (Pool ${cellPool.length}, Strata ${have.join("/")}, Grenzen ≤${grenzen[0]}/≤${grenzen[1]}${abweichung})`,
        );
      }

      if (vertragskonflikte > 0)
        log.push(
          `[zelle] ${key}: ${vertragskonflikte} Kandidat(en) wegen Vertrags-Überlappung übersprungen`,
        );
      cells[key] = {
        target: TARGET_PER_CELL,
        min: MIN_PER_CELL,
        drawn,
        poolSize: cellPool.length,
        defizit: Math.max(0, MIN_PER_CELL - drawn.length),
        ...(strata ? { strata } : {}),
      };
      if (fallbackGrund)
        log.push(
          `[zelle] ${key}: ${drawn.length}/${TARGET_PER_CELL} (Pool ${cellPool.length}${drawn.length < MIN_PER_CELL ? ", DEFIZIT" : ""})`,
        );
    }
  }

  // Schritt 4c: S4 Vollerhebung, 1 pro Repo
  const s4ByRepo = groupBy(
    eligible.filter((e) => e.stufe === "S4"),
    (e) => e.repo,
  );
  const s4drawn: string[] = [];
  for (const [repo, roots] of [...s4ByRepo].sort()) {
    const disjoint = roots.filter(testsDisjoint);
    if (disjoint.length === 0) {
      log.push(`[s4] ${repo}: alle ${roots.length} Kandidaten mit Vertrags-Überlappung (DEFIZIT)`);
      continue;
    }
    const pick = disjoint.length === 1 ? disjoint[0] : shuffled(disjoint, rand)[0];
    selected.add(pick.gid);
    claimTests(pick);
    s4drawn.push(pick.gid);
    log.push(`[s4] ${repo}: ${pick.gid}${roots.length > 1 ? ` (1 aus ${roots.length})` : ""}`);
  }
  for (const repo of Object.keys(repoMeta)) {
    if (!s4ByRepo.has(repo)) log.push(`[s4] ${repo}: kein gate-bestehendes S4-Artefakt (DEFIZIT)`);
  }

  const out = {
    meta: {
      seed,
      date: new Date().toISOString().slice(0, 10),
      poolFiles: poolFiles.map((f) => path.basename(f)),
      repos: repoMeta,
      poolTotal: pool.length,
      eligibleTotal: eligible.length,
      selectedTotal: selected.size,
      parameter: {
        targetPerCell: TARGET_PER_CELL,
        minPerCell: MIN_PER_CELL,
        maxChainsPerDirection: MAX_CHAINS_PER_DIRECTION,
      },
    },
    ausschluesse: excluded,
    ketten: drawnChains,
    zellen: cells,
    s4: s4drawn,
    selected: [...selected].sort(),
    log,
  };

  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(
    path.join(outDir, "pool-snapshot.json"),
    JSON.stringify({ repos: repoMeta, pool }, null, 2),
  );
  fs.writeFileSync(path.join(outDir, "ziehung.json"), JSON.stringify(out, null, 2));
  console.error(log.join("\n"));
  console.error(
    `[sample] ${selected.size} Artefakte gezogen -> ${outDir}/ziehung.json + pool-snapshot.json`,
  );
}

main();
