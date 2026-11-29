import { describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  chooseLock,
  lockMatchesPackageJson,
  DATASET_REPAIR_SCHEMA,
  type DatasetRepairSpec,
  mergeRepairSpec,
  mergeSealRepairs,
  resealedRepair,
  noCheckFilesFromReport,
  sealIdOfTask,
  validateResealSwap,
} from "./dataset-repair.js";
import {
  FEASIBILITY_SCHEMA,
  summarizeTask,
  type TypecheckDiagnostic,
} from "./feasibility-check.js";

function diagnostic(file: string, editable: boolean): TypecheckDiagnostic {
  return {
    file,
    line: 1,
    column: 1,
    code: "TS7006",
    message: "m",
    editable,
    blocking: false,
    cause: null,
  };
}

describe("noCheckFilesFromReport", () => {
  it("sammelt je Seal nur nicht editierbare Dateien mit Diagnosen", () => {
    const report = {
      schemaVersion: FEASIBILITY_SCHEMA,
      tasks: [
        summarizeTask("a", "k", 2, [diagnostic("src/b.ts", false), diagnostic("src/a.ts", false)]),
        summarizeTask("b", "k", 2, [diagnostic("src/entry.ts", true)]),
        summarizeTask("c", "k", 0, []),
      ],
    };
    const result = noCheckFilesFromReport(report, new Set(["a", "b", "c"]));
    expect([...result]).toEqual([["a", ["src/a.ts", "src/b.ts"]]]);
  });

  it("verweigert Berichte mit ungeprüften Tasks", () => {
    const report = {
      schemaVersion: FEASIBILITY_SCHEMA,
      tasks: [{ ...summarizeTask("a", "k", null, []), status: "deps-fehlen" as const }],
    };
    expect(() => noCheckFilesFromReport(report, new Set(["a"]))).toThrow(/nicht geprüft/);
  });
});

describe("mergeRepairSpec", () => {
  it("vereinigt Dateilisten und hängt die Evidenz an", () => {
    const base: DatasetRepairSpec = {
      schemaVersion: DATASET_REPAIR_SCHEMA,
      datasetId: "v4",
      from: { datasetId: "v3", datasetBundleSha256: "x" },
      evidence: [{ report: "r1", sha256: "1" }],
      seals: { a: { noCheckFiles: ["src/a.ts"] } },
    };
    const merged = mergeRepairSpec(
      base,
      new Map([
        ["a", ["src/b.ts", "src/a.ts"]],
        ["0", ["src/z.ts"]],
      ]),
      { report: "r2", sha256: "2" },
    );
    expect(merged.seals).toEqual({
      "0": { noCheckFiles: ["src/z.ts"] },
      a: { noCheckFiles: ["src/a.ts", "src/b.ts"] },
    });
    expect(Object.keys(merged.seals)).toEqual(["0", "a"]);
    expect(merged.evidence).toHaveLength(2);
    expect(base.seals.a.noCheckFiles).toEqual(["src/a.ts"]);
  });

  it("ordnet Replikat-Tasks ihrem Seal zu", () => {
    expect(sealIdOfTask("s__r2", new Set(["s"]))).toBe("s");
    expect(() => sealIdOfTask("t", new Set(["s"]))).toThrow(/ohne Seal/);
  });
});

describe("Seal-Tausch", () => {
  const sha = "a".repeat(64);

  it("behält das Lockfile der Quelle bei unveränderter package.json", () => {
    expect(chooseLock({ packageJsonUnchanged: true, sealHasLock: true })).toBe("keep-source");
    expect(chooseLock({ packageJsonUnchanged: true, sealHasLock: false })).toBe("keep-source");
    expect(chooseLock({ packageJsonUnchanged: false, sealHasLock: true })).toBe("seal");
    expect(chooseLock({ packageJsonUnchanged: false, sealHasLock: false })).toBe("generate");
  });

  it("erkennt ein Seal-Lock, das nicht zur package.json passt", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lock-sync-"));
    const pkg = path.join(dir, "package.json");
    const lock = path.join(dir, "package-lock.json");
    fs.writeFileSync(pkg, JSON.stringify({ dependencies: { b: "1", a: "2" } }));
    expect(lockMatchesPackageJson(pkg, lock)).toBe(false);
    fs.writeFileSync(
      lock,
      JSON.stringify({ packages: { "": { dependencies: { a: "2", b: "1" } } } }),
    );
    expect(lockMatchesPackageJson(pkg, lock)).toBe(true);
    fs.writeFileSync(pkg, JSON.stringify({ dependencies: { a: "2", b: "1", c: "3" } }));
    expect(lockMatchesPackageJson(pkg, lock)).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("verweigert unbekannte und doppelte Seals sowie ungültige Hashes", () => {
    const ids = new Set(["a", "b"]);
    const swap = (seals: Array<{ sealId: string; metaSha256: string; root?: string }>) => ({
      root: "r",
      seals,
    });
    expect(() => validateResealSwap(swap([{ sealId: "a", metaSha256: sha }]), ids)).not.toThrow();
    expect(() => validateResealSwap(swap([{ sealId: "x", metaSha256: sha }]), ids)).toThrow(
      /unbekannten/,
    );
    expect(() =>
      validateResealSwap(
        swap([
          { sealId: "a", metaSha256: sha },
          { sealId: "a", metaSha256: sha },
        ]),
        ids,
      ),
    ).toThrow(/doppelt/);
    expect(() => validateResealSwap(swap([{ sealId: "a", metaSha256: "x" }]), ids)).toThrow(
      /metaSha256/,
    );
  });

  it("erlaubt je Seal eine eigene relative Wurzel", () => {
    const ids = new Set(["a"]);
    const one = (root: string) => ({ root: "r", seals: [{ sealId: "a", metaSha256: sha, root }] });
    expect(() => validateResealSwap(one("sealed-gates-v6-repair"), ids)).not.toThrow();
    for (const bad of ["", "/abs", "../raus"]) {
      expect(() => validateResealSwap(one(bad), ids)).toThrow(/Tausch-Wurzel/);
    }
  });
});

describe("mergeSealRepairs", () => {
  it("vereinigt versiegelte und geerbte Reparaturen", () => {
    const merged = mergeSealRepairs(
      "s",
      { packageStubs: ["b"], runtimeStubs: ["x"], defines: { A: "1" } },
      { packageStubs: ["a", "b"], noCheckFiles: ["src/f.ts"], defines: { A: "1" } },
    );
    expect(merged).toEqual({
      noCheckFiles: ["src/f.ts"],
      runtimeStubs: ["x"],
      packageStubs: ["a", "b"],
      defines: { A: "1" },
    });
    expect(mergeSealRepairs("s", undefined, { noCheckFiles: ["a"] })).toEqual({
      noCheckFiles: ["a"],
    });
  });

  it("Spec-Eintrag ersetzt die geerbte Reparatur, Reseal-Stubs bleiben", () => {
    const sealed = { packageStubs: ["vue-i18n"] };
    const inherited = { noCheckFiles: ["src/alt.ts"], packageStubs: ["alt"] };
    expect(resealedRepair("s", sealed, undefined, inherited)).toEqual({
      noCheckFiles: ["src/alt.ts"],
      packageStubs: ["alt", "vue-i18n"],
    });
    expect(resealedRepair("s", sealed, { noCheckFiles: ["src/neu.ts"] }, inherited)).toEqual({
      noCheckFiles: ["src/neu.ts"],
      packageStubs: ["vue-i18n"],
    });
    expect(resealedRepair("s", sealed, {}, inherited)).toEqual({ packageStubs: ["vue-i18n"] });
    expect(resealedRepair("s", undefined, {}, inherited)).toEqual({});
  });

  it("verweigert widersprüchliche defines", () => {
    expect(() => mergeSealRepairs("s", { defines: { A: "1" } }, { defines: { A: "2" } })).toThrow(
      /defines\.A/,
    );
  });
});
