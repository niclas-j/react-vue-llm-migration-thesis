import { afterEach, describe, expect, test } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  befundBetrieb,
  befundEligibilityOffen,
  befundGitProvenienz,
  befundKorpus,
  befundProvider,
  eligibilityBlocker,
  formatPreflightBericht,
  istBlockiert,
  preflightZusammenfassung,
  sammlePreflightBefunde,
  type PreflightBefund,
} from "./preflight-report.js";

const temporaer: string[] = [];

afterEach(() => {
  for (const dir of temporaer.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "preflight-"));
  temporaer.push(dir);
  return dir;
}

function schreibe(file: string, value: unknown): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value));
  return file;
}

function korpus(symbolCount: number): unknown {
  return {
    schemaVersion: "version-corpus-v4",
    aggregateSha256: "a".repeat(64),
    symbols: Array.from({ length: symbolCount }, (_, index) => ({
      repo: `org/repo${index}`,
      symbolId: `S1:src/a${index}.ts#a`,
    })),
  };
}

describe("formatPreflightBericht", () => {
  const befunde: PreflightBefund[] = [
    {
      pruefung: "Git-Provenienz",
      status: "blockiert",
      detail: "2 Dateien dirty:\na.ts\nb.ts",
      fix: "committen oder stashen",
    },
    { pruefung: "Korpus", status: "ok", detail: "111 Symbole" },
    { pruefung: "Sicherung", status: "warnung", detail: "älter als 24 h" },
  ];

  test("bündelt alle Befunde in einer Tabelle mit Fix-Zeile", () => {
    const bericht = formatPreflightBericht(befunde);
    expect(bericht).toContain("✗ Git-Provenienz  2 Dateien dirty:");
    expect(bericht).toContain("✓ Korpus          111 Symbole");
    expect(bericht).toContain("! Sicherung       älter als 24 h");
    expect(bericht).toContain("→ Fix: committen oder stashen");
    expect(bericht).toContain("1 ok, 1 blockiert, 1 Warnung");
    const dirtyZeile = bericht.split("\n").find((zeile) => zeile.trim() === "b.ts");
    expect(dirtyZeile).toBeDefined();
  });

  test("meldet Blockade und fasst den Grünfall in einer Zeile zusammen", () => {
    expect(istBlockiert(befunde)).toBe(true);
    const gruen = befunde.filter((befund) => befund.status !== "blockiert");
    expect(istBlockiert(gruen)).toBe(false);
    expect(preflightZusammenfassung(gruen)).toBe("[preflight] 1 Prüfungen ok, 1 Warnungen");
  });
});

describe("befundGitProvenienz", () => {
  test("meldet einen sauberen Baum als ok", () => {
    const befund = befundGitProvenienz(() => ({
      sha: "0123456789abcdef0123",
      dirty: false,
      dirtyFiles: [],
    }));
    expect(befund).toMatchObject({ status: "ok" });
    expect(befund.detail).toContain("0123456789ab");
  });

  test("meldet dirty nicht blockierend und listet höchstens zehn Dateien plus Zähler", () => {
    const dirtyFiles = Array.from(
      { length: 13 },
      (_, index) => `pipelines/version-harness/src/f${index}.ts`,
    );
    const befund = befundGitProvenienz(() => ({ sha: "abc", dirty: true, dirtyFiles }));
    expect(befund.status).toBe("warnung");
    expect(befund.fix).toBeUndefined();
    expect(befund.detail).toContain("13 experimentrelevante Dateien dirty");
    expect(befund.detail).toContain("f9.ts");
    expect(befund.detail).not.toContain("f10.ts");
    expect(befund.detail).toContain("… 3 weitere");
  });

  test("fängt Fehler des Provenienz-Aufrufs als Warnung statt zu werfen", () => {
    const befund = befundGitProvenienz(() => {
      throw new Error("git rev-parse fehlgeschlagen");
    });
    expect(befund).toMatchObject({ status: "warnung", detail: "git rev-parse fehlgeschlagen" });
  });
});

describe("befundProvider", () => {
  test("bestätigt eine vollständige Umgebung", () => {
    expect(befundProvider(["deepseek"], { DEEPSEEK_API_KEY: "x" })).toMatchObject({ status: "ok" });
  });

  test("nennt die fehlende Env-Variable als Fix", () => {
    const befund = befundProvider(["deepseek"], {});
    expect(befund.status).toBe("blockiert");
    expect(befund.detail).toContain("DEEPSEEK_API_KEY");
    expect(befund.fix).toBe("Env-Variablen setzen: DEEPSEEK_API_KEY");
  });

  test("prüft OpenCode Go über sein separates Credential", () => {
    expect(befundProvider(["opencode-go"], { OPENCODE_GO_API_KEY: "fake" })).toMatchObject({
      status: "ok",
    });
    const befund = befundProvider(["opencode-go"], {});
    expect(befund).toMatchObject({
      status: "blockiert",
      fix: "Env-Variablen setzen: OPENCODE_GO_API_KEY",
    });
  });
});

describe("befundKorpus", () => {
  test("liest Symbolanzahl aus einem gültigen Korpus", () => {
    const file = schreibe(path.join(tempDir(), "corpus.json"), korpus(3));
    const befund = befundKorpus(file);
    expect(befund.status).toBe("ok");
    expect(befund.detail).toContain("3 Symbole");
  });

  test("blockiert bei fehlender Datei", () => {
    const befund = befundKorpus(path.join(tempDir(), "fehlt.json"));
    expect(befund).toMatchObject({ status: "blockiert" });
    expect(befund.detail).toContain("fehlt");
  });

  test("blockiert bei kaputtem JSON", () => {
    const file = schreibe(path.join(tempDir(), "corpus.json"), "{kaputt");
    expect(befundKorpus(file)).toMatchObject({ status: "blockiert" });
    expect(befundKorpus(file).detail).toContain("nicht parsebar");
  });

  test("blockiert bei falschem Schema, leerem Korpus und fehlendem aggregateSha256", () => {
    const dir = tempDir();
    const falsch = schreibe(path.join(dir, "v3.json"), {
      schemaVersion: "version-corpus-v3",
      symbols: [],
    });
    expect(befundKorpus(falsch).detail).toContain("Ungültiger version-corpus-v4-Korpus");
    const leer = schreibe(path.join(dir, "leer.json"), {
      schemaVersion: "version-corpus-v4",
      aggregateSha256: "a",
      symbols: [],
    });
    expect(befundKorpus(leer).detail).toContain("keine Tasks");
    const ohneSha = schreibe(path.join(dir, "ohne-sha.json"), {
      schemaVersion: "version-corpus-v4",
      symbols: [{ repo: "org/r", symbolId: "S1:a#a" }],
    });
    expect(befundKorpus(ohneSha).detail).toContain("aggregateSha256 fehlt");
  });
});

describe("eligibilityBlocker", () => {
  const eligibility = (entries: unknown[], counts: Record<string, number> = {}) => ({
    schemaVersion: "version-eligibility-summary-v1",
    counts,
    entries,
  });

  test("bleibt bei vollständig geklärter Eligibility leer", () => {
    expect(
      eligibilityBlocker({
        qualified: [{ repo: "org/r", symbolId: "S1:a#a" }],
        pendingEligibility: [],
        eligibility: eligibility([{ repo: "org/r", symbolId: "S1:a#a", status: "eligible" }]),
        eligibilityPath: "/tmp/eligibility-summary.json",
        qualification: { counts: { pendingPreflight: 0 } },
      }),
    ).toEqual([]);
  });

  test("meldet offene Repositoryqualifikation", () => {
    const blocker = eligibilityBlocker({
      qualified: [],
      pendingEligibility: [],
      eligibility: eligibility([]),
      eligibilityPath: "/tmp/e.json",
      qualification: { counts: { pendingValidation: 2, needsDiagnosis: 1 } },
    });
    expect(blocker[0]).toContain("Repositoryqualifikation ist noch in 3 Fällen offen");
  });

  test("ignoriert die Qualifikation ohne --all", () => {
    expect(
      eligibilityBlocker({
        qualified: [],
        pendingEligibility: [],
        eligibility: eligibility([]),
        eligibilityPath: "/tmp/e.json",
        qualification: null,
      }),
    ).toEqual([]);
  });

  test("bricht bei ungültiger Summary sofort ab", () => {
    const blocker = eligibilityBlocker({
      qualified: [{ repo: "org/r", symbolId: "S1:a#a" }],
      pendingEligibility: [],
      eligibility: { schemaVersion: "kaputt" },
      eligibilityPath: "/tmp/e.json",
      qualification: null,
    });
    expect(blocker).toEqual(["Ungültige Eligibility-Summary: /tmp/e.json"]);
  });

  test("meldet technisch offene und ungeklärte Eligibility zusammen", () => {
    const blocker = eligibilityBlocker({
      qualified: [
        { repo: "org/r", symbolId: "S1:a#a" },
        { repo: "org/r", symbolId: "S1:b#b" },
      ],
      pendingEligibility: [{ repo: "org/r", symbolId: "S1:c#c" }],
      eligibility: eligibility([{ repo: "org/r", symbolId: "S1:a#a", status: "eligible" }], {
        missing: 1,
        setupErrors: 2,
      }),
      eligibilityPath: "/tmp/e.json",
      qualification: null,
    });
    expect(blocker).toHaveLength(2);
    expect(blocker[0]).toBe(
      "Eligibility ist technisch offen: pending=1, missing=1, setupErrors=2; Korpus-Freeze abgebrochen",
    );
    expect(blocker[1]).toBe(
      "Eligibility nicht vollständig geklärt (1 Symbole); Korpus-Freeze abgebrochen",
    );
  });
});

describe("befundBetrieb", () => {
  test("warnt bei alter Sicherung und meldet frischen Lauf als ok", () => {
    const home = tempDir();
    const marker = path.join(home, "ma-backup", "ma-data-mirror", ".letzter-lauf.json");
    const jetzt = Date.parse("2026-07-31T12:00:00Z");
    schreibe(marker, { zeitpunkt: "2026-07-31T11:00:00Z", exitcode: 0 });
    const frisch = befundBetrieb({ home, jetzt });
    expect(frisch[0]).toMatchObject({ pruefung: "Sicherung", status: "ok" });
    expect(frisch.every((befund) => befund.status !== "blockiert")).toBe(true);

    schreibe(marker, { zeitpunkt: "2026-07-28T11:00:00Z", exitcode: 0 });
    const alt = befundBetrieb({ home, jetzt });
    expect(alt[0]).toMatchObject({ status: "warnung" });
    expect(alt[0].detail).toContain("älter als 24 h");
  });

  test("warnt ohne Sicherungsprotokoll, blockiert aber nie", () => {
    const befunde = befundBetrieb({ home: tempDir() });
    expect(befunde[0]).toMatchObject({ pruefung: "Sicherung", status: "warnung" });
    expect(befunde[1].pruefung).toBe("Plattenplatz");
    expect(istBlockiert(befunde)).toBe(false);
  });
});

describe("sammlePreflightBefunde", () => {
  test("führt nur die Sammler mit Eingaben aus, Betrieb immer", () => {
    const befunde = sammlePreflightBefunde({
      gitProvenienz: () => ({ sha: "abc", dirty: false, dirtyFiles: [] }),
      corpusPath: schreibe(path.join(tempDir(), "corpus.json"), korpus(2)),
      providers: null,
      home: tempDir(),
    });
    expect(befunde.map((befund) => befund.pruefung)).toEqual([
      "Git-Provenienz",
      "Korpus",
      "Sicherung",
      "Plattenplatz",
    ]);
  });

  test("bewertet Eligibility als Warnung, solange die Artefakte fehlen", () => {
    const befunde = sammlePreflightBefunde({
      gitProvenienz: null,
      eligibilityDataRoot: tempDir(),
      home: tempDir(),
    });
    expect(befunde[0]).toMatchObject({ pruefung: "Eligibility", status: "warnung" });
    expect(befunde[0].detail).toContain("symbol-pool.json");
  });

  test("blockiert bei offener Eligibility gegen echte Artefaktdateien", () => {
    const dataRoot = tempDir();
    schreibe(path.join(dataRoot, "symbol-pool.json"), {
      symbols: [
        { repo: "org/r", symbolId: "S1:a#a", status: "qualified" },
        { repo: "org/r", symbolId: "S1:c#c", status: "pending_eligibility" },
      ],
    });
    schreibe(path.join(dataRoot, "eligibility-summary.json"), {
      schemaVersion: "version-eligibility-summary-v1",
      counts: { missing: 0, setupErrors: 0 },
      entries: [{ repo: "org/r", symbolId: "S1:a#a", status: "eligible" }],
    });
    const befunde = sammlePreflightBefunde({
      gitProvenienz: null,
      eligibilityDataRoot: dataRoot,
      home: tempDir(),
    });
    expect(befunde[0]).toMatchObject({ pruefung: "Eligibility", status: "blockiert" });
    expect(befunde[0].detail).toContain("pending=1");
  });

  test("meldet vollständige Eligibility als ok", () => {
    const dataRoot = tempDir();
    schreibe(path.join(dataRoot, "symbol-pool.json"), {
      symbols: [{ repo: "org/r", symbolId: "S1:a#a", status: "qualified" }],
    });
    schreibe(path.join(dataRoot, "eligibility-summary.json"), {
      schemaVersion: "version-eligibility-summary-v1",
      counts: { missing: 0, setupErrors: 0 },
      entries: [{ repo: "org/r", symbolId: "S1:a#a", status: "eligible" }],
    });
    schreibe(path.join(dataRoot, "qualification-summary.json"), {
      counts: { pendingPreflight: 0 },
    });
    const befunde = sammlePreflightBefunde({
      gitProvenienz: null,
      eligibilityDataRoot: dataRoot,
      requireQualification: true,
      home: tempDir(),
    });
    expect(befunde[0]).toMatchObject({ pruefung: "Eligibility", status: "ok" });
    expect(befunde[0].detail).toContain("1 qualifizierte Symbole");
  });

  test("bewertet bei einem Plan nur dessen eingefrorene Tasks", () => {
    const dataRoot = tempDir();
    schreibe(path.join(dataRoot, "eligibility-summary.json"), {
      schemaVersion: "version-eligibility-summary-v1",
      counts: { missing: 0, setupErrors: 4 },
      entries: [
        { repo: "org/r", symbolId: "S1:selected#a", status: "eligible" },
        { repo: "org/r", symbolId: "S1:unselected#b", status: "setup-error" },
      ],
    });

    const befund = befundEligibilityOffen({
      dataRoot,
      selectedTasks: [{ repo: "org/r", symbolId: "S1:selected#a", status: "eligible" }],
    });

    expect(befund).toMatchObject({ pruefung: "Eligibility", status: "ok" });
    expect(befund.detail).toContain("1 geplante Tasks");
  });
});
