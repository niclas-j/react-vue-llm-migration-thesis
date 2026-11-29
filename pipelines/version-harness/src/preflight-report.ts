/**
 * Konsolidierter Preflight-Bericht für den Messgang. Die Einzelprüfungen leben unverändert in
 * ihren Modulen (Git-Provenienzbeobachtung, Providerumgebung, Korpus, Eligibility, Betrieb); hier werden sie
 * gebündelt ausgeführt und als EIN Bericht mit EINEM Abbruch berichtet, statt beim ersten Fehler
 * abzubrechen. Die bestehenden Throws bleiben als Backstop erhalten.
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { assertProviderEnvironment, type ProviderId } from "../../experiment-core/src/llm.js";
import { resolveGitProvenance, type GitProvenance } from "./provenance.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..", "..", "..");

const SICHERUNG_MAX_ALTER_MS = 24 * 60 * 60 * 1000;
const PLATTE_MIN_FREI_BYTES = 15 * 1024 * 1024 * 1024;
const MAX_DIRTY_ZEILEN = 10;

export interface PreflightBefund {
  pruefung: string;
  status: "ok" | "blockiert" | "warnung";
  detail: string;
  fix?: string;
}

const SYMBOL: Record<PreflightBefund["status"], string> = {
  ok: "✓",
  blockiert: "✗",
  warnung: "!",
};

function fehlertext(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function istBlockiert(befunde: readonly PreflightBefund[]): boolean {
  return befunde.some((befund) => befund.status === "blockiert");
}

export function preflightZusammenfassung(befunde: readonly PreflightBefund[]): string {
  const ok = befunde.filter((befund) => befund.status === "ok").length;
  const warnungen = befunde.filter((befund) => befund.status === "warnung").length;
  return `[preflight] ${ok} Prüfungen ok, ${warnungen} Warnungen`;
}

export function formatPreflightBericht(befunde: readonly PreflightBefund[]): string {
  const breite = befunde.reduce((max, befund) => Math.max(max, befund.pruefung.length), 0);
  const einzug = " ".repeat(breite + 6);
  const zeilen = ["── Preflight ─────────────────────────────────────────────"];
  for (const befund of befunde) {
    const [erste = "", ...weitere] = befund.detail.split("\n");
    zeilen.push(`  ${SYMBOL[befund.status]} ${befund.pruefung.padEnd(breite)}  ${erste}`.trimEnd());
    for (const zeile of weitere) zeilen.push(`${einzug}${zeile}`);
    if (befund.status === "blockiert" && befund.fix) zeilen.push(`${einzug}→ Fix: ${befund.fix}`);
  }
  const blockiert = befunde.filter((befund) => befund.status === "blockiert").length;
  const warnungen = befunde.filter((befund) => befund.status === "warnung").length;
  const ok = befunde.filter((befund) => befund.status === "ok").length;
  zeilen.push(
    "",
    `  ${ok} ok, ${blockiert} blockiert, ${warnungen} ${warnungen === 1 ? "Warnung" : "Warnungen"}`,
    "──────────────────────────────────────────────────────────",
  );
  return zeilen.join("\n");
}

/** Druckt den Bericht (blockiert oder `bericht`) bzw. eine Zeile und meldet, ob etwas blockiert. */
export function druckePreflight(
  befunde: readonly PreflightBefund[],
  options: { bericht: boolean; schreibe?: (text: string) => void },
): boolean {
  const schreibe = options.schreibe ?? ((text: string) => process.stderr.write(`${text}\n`));
  const blockiert = istBlockiert(befunde);
  schreibe(
    blockiert || options.bericht
      ? formatPreflightBericht(befunde)
      : preflightZusammenfassung(befunde),
  );
  return blockiert;
}

// ── Git-Provenienz ────────────────────────────────────────────────────────────

export function befundGitProvenienz(
  ladeProvenienz: () => GitProvenance = () => resolveGitProvenance(REPO_ROOT),
): PreflightBefund {
  const pruefung = "Git-Provenienz";
  try {
    const git = ladeProvenienz();
    if (!git.dirty) {
      return { pruefung, status: "ok", detail: `sauber · sha=${git.sha.slice(0, 12)}` };
    }
    const gezeigt = git.dirtyFiles.slice(0, MAX_DIRTY_ZEILEN);
    const rest = git.dirtyFiles.length - gezeigt.length;
    return {
      pruefung,
      status: "warnung",
      detail: [
        `${git.dirtyFiles.length} experimentrelevante Dateien dirty (sha=${git.sha.slice(0, 12)}):`,
        ...gezeigt,
        ...(rest > 0 ? [`… ${rest} weitere`] : []),
      ].join("\n"),
    };
  } catch (error) {
    return {
      pruefung,
      status: "warnung",
      detail: fehlertext(error),
    };
  }
}

// ── Providerumgebung ──────────────────────────────────────────────────────────

export function befundProvider(
  providers: readonly ProviderId[],
  env: Readonly<Record<string, string | undefined>> = process.env,
): PreflightBefund {
  const pruefung = "Providerumgebung";
  const liste = [...new Set(providers)].join(", ") || "keine";
  try {
    assertProviderEnvironment(providers, env);
    return { pruefung, status: "ok", detail: `${liste} vollständig konfiguriert` };
  } catch (error) {
    const detail = fehlertext(error);
    const variablen = [...new Set(detail.match(/[A-Z][A-Z0-9_]{3,}/g) ?? [])];
    return {
      pruefung,
      status: "blockiert",
      detail: `${liste}: ${detail}`,
      fix: variablen.length
        ? `Env-Variablen setzen: ${variablen.join(", ")}`
        : "Providerumgebung vollständig setzen",
    };
  }
}

// ── Korpus ────────────────────────────────────────────────────────────────────

export function befundKorpus(corpusPath: string): PreflightBefund {
  const pruefung = "Korpus";
  const fix = `Korpus neu einfrieren (ma plan) oder Pfad prüfen: ${corpusPath}`;
  if (!fs.existsSync(corpusPath)) {
    return { pruefung, status: "blockiert", detail: `fehlt: ${corpusPath}`, fix };
  }
  let corpus: any;
  try {
    corpus = JSON.parse(fs.readFileSync(corpusPath, "utf8"));
  } catch (error) {
    return {
      pruefung,
      status: "blockiert",
      detail: `nicht parsebar: ${corpusPath}: ${fehlertext(error)}`,
      fix,
    };
  }
  if (corpus?.schemaVersion !== "version-corpus-v4" || !Array.isArray(corpus.symbols)) {
    return {
      pruefung,
      status: "blockiert",
      detail: `Ungültiger version-corpus-v4-Korpus: ${corpusPath} (schemaVersion=${
        corpus?.schemaVersion ?? "–"
      })`,
      fix,
    };
  }
  if (corpus.symbols.length === 0) {
    return {
      pruefung,
      status: "blockiert",
      detail: `Korpus enthält keine Tasks: ${corpusPath}`,
      fix,
    };
  }
  if (typeof corpus.aggregateSha256 !== "string" || !corpus.aggregateSha256) {
    return { pruefung, status: "blockiert", detail: `aggregateSha256 fehlt: ${corpusPath}`, fix };
  }
  return {
    pruefung,
    status: "ok",
    detail:
      `${corpus.symbols.length} Symbole · sha=${corpus.aggregateSha256.slice(0, 12)} · ` +
      corpusPath,
  };
}

// ── Eligibility-Vollständigkeit (geteilte Quelle mit sample.ts) ───────────────

export function offeneQualifikation(summary: any): number {
  return [
    "pendingPreflight",
    "pendingValidation",
    "infrastructureRetry",
    "technicalRetry",
    "needsDiagnosis",
  ].reduce((sum, key) => sum + Number(summary?.counts?.[key] ?? 0), 0);
}

export interface EligibilityVollstaendigkeit {
  qualified: readonly any[];
  pendingEligibility: readonly any[];
  eligibility: any;
  eligibilityPath: string;
  /** Nur beim vollständigen Korpus-Freeze (`--all`) geprüft, sonst `null`. */
  qualification: any | null;
  /** Wenn gesetzt, wird nur die eingefrorene Task-Menge statt des Gesamtpools bewertet. */
  selectedTasks?: readonly EligibilityPlanTask[];
}

export interface EligibilityPlanTask {
  repo: string;
  symbolId: string;
  status?: string;
}

/**
 * Blockergründe des Korpus-Freeze in der Reihenfolge, in der `sample.ts` sie historisch geworfen
 * hat. Leeres Array = Eligibility vollständig geklärt.
 */
export function eligibilityBlocker(eingabe: EligibilityVollstaendigkeit): string[] {
  const blocker: string[] = [];
  const eligibility = eingabe.eligibility;
  if (
    eligibility?.schemaVersion !== "version-eligibility-summary-v1" ||
    !Array.isArray(eligibility.entries)
  ) {
    blocker.push(`Ungültige Eligibility-Summary: ${eingabe.eligibilityPath}`);
    return blocker;
  }

  if (eingabe.selectedTasks) {
    if (eingabe.selectedTasks.length === 0) {
      blocker.push("Der eingefrorene Plan enthält keine Tasks; Preflight abgebrochen");
      return blocker;
    }
    const withoutFreeze = eingabe.selectedTasks.filter((task) => task.status !== "eligible");
    if (withoutFreeze.length) {
      blocker.push(
        `Eligibility-Freeze fehlt für ${withoutFreeze.length} geplante Tasks; ` +
          `Ausführung abgebrochen`,
      );
    }
    const eligibilityByKey = new Map<string, any>(
      eligibility.entries.map((entry: any) => [`${entry.repo}\0${entry.symbolId}`, entry]),
    );
    const unresolved = eingabe.selectedTasks.filter((task) => {
      const evidence = eligibilityByKey.get(`${task.repo}\0${task.symbolId}`);
      return !evidence || evidence.status !== "eligible";
    });
    if (unresolved.length) {
      blocker.push(
        `Eligibility der geplanten Tasks nicht vollständig geklärt (${unresolved.length} von ` +
          `${eingabe.selectedTasks.length}); Ausführung abgebrochen`,
      );
    }
    return blocker;
  }

  if (eingabe.qualification !== null) {
    const offen = offeneQualifikation(eingabe.qualification);
    if (offen > 0) {
      blocker.push(
        `Repositoryqualifikation ist noch in ${offen} Fällen offen; ` +
          `vollständiger Korpus-Freeze abgebrochen`,
      );
    }
  }
  const missing = Number(eligibility.counts?.missing ?? 0);
  const setupErrors = Number(eligibility.counts?.setupErrors ?? 0);
  if (eingabe.pendingEligibility.length || missing > 0 || setupErrors > 0) {
    blocker.push(
      `Eligibility ist technisch offen: pending=${eingabe.pendingEligibility.length}, ` +
        `missing=${missing}, setupErrors=${setupErrors}; Korpus-Freeze abgebrochen`,
    );
  }
  const eligibilityByKey = new Map<string, any>(
    eligibility.entries.map((entry: any) => [`${entry.repo}\0${entry.symbolId}`, entry]),
  );
  const unresolved = eingabe.qualified.filter((entry: any) => {
    const evidence = eligibilityByKey.get(`${entry.repo}\0${entry.symbolId}`);
    return !evidence || evidence.status === "missing" || evidence.status === "setup-error";
  });
  if (unresolved.length) {
    blocker.push(
      `Eligibility nicht vollständig geklärt (${unresolved.length} Symbole); Korpus-Freeze abgebrochen`,
    );
  }
  return blocker;
}

export function befundEligibilityOffen(options: {
  dataRoot: string;
  requireQualification?: boolean;
  selectedTasks?: readonly EligibilityPlanTask[];
}): PreflightBefund {
  const pruefung = "Eligibility";
  const poolPath = path.join(options.dataRoot, "symbol-pool.json");
  const eligibilityPath = path.join(options.dataRoot, "eligibility-summary.json");
  const qualificationPath = path.join(options.dataRoot, "qualification-summary.json");
  const fehlend = (options.selectedTasks ? [eligibilityPath] : [poolPath, eligibilityPath]).filter(
    (file) => !fs.existsSync(file),
  );
  if (fehlend.length) {
    return {
      pruefung,
      status: "warnung",
      detail: `nicht bewertbar, Artefakte fehlen: ${fehlend.join(", ")}`,
    };
  }
  try {
    const pool = options.selectedTasks ? null : JSON.parse(fs.readFileSync(poolPath, "utf8"));
    const symbols: any[] = Array.isArray(pool?.symbols) ? pool.symbols : [];
    const qualified = symbols.filter((entry) => entry.status === "qualified");
    const pendingEligibility = symbols.filter((entry) => entry.status === "pending_eligibility");
    const eligibility = JSON.parse(fs.readFileSync(eligibilityPath, "utf8"));
    const qualification =
      options.requireQualification && fs.existsSync(qualificationPath)
        ? JSON.parse(fs.readFileSync(qualificationPath, "utf8"))
        : null;
    const blocker = eligibilityBlocker({
      qualified,
      pendingEligibility,
      eligibility,
      eligibilityPath,
      qualification,
      selectedTasks: options.selectedTasks,
    });
    if (blocker.length) {
      return {
        pruefung,
        status: "blockiert",
        detail: blocker.join("\n"),
        fix: "Eligibility-Läufe abschließen (eligibility-batch.ts), danach erneut prüfen",
      };
    }
    return {
      pruefung,
      status: "ok",
      detail: options.selectedTasks
        ? `${options.selectedTasks.length} geplante Tasks vollständig geklärt · ${eligibilityPath}`
        : `${qualified.length} qualifizierte Symbole vollständig geklärt · ${eligibilityPath}`,
    };
  } catch (error) {
    return {
      pruefung,
      status: "blockiert",
      detail: fehlertext(error),
      fix: "Eligibility-Artefakte reparieren oder neu erzeugen",
    };
  }
}

// ── Betrieb (nur Warnungen) ───────────────────────────────────────────────────

function formatDauer(ms: number): string {
  if (ms < 60_000) return `${Math.round(ms / 1000)} s`;
  if (ms < 3_600_000) return `${(ms / 60_000).toFixed(1).replace(".", ",")} min`;
  return `${(ms / 3_600_000).toFixed(1).replace(".", ",")} h`;
}

function befundSicherung(home: string, jetzt: number): PreflightBefund {
  const pruefung = "Sicherung";
  const marker = path.join(home, "ma-backup", "ma-data-mirror", ".letzter-lauf.json");
  try {
    if (!fs.existsSync(marker)) {
      return { pruefung, status: "warnung", detail: `kein Protokoll: ${marker}` };
    }
    const letzter = JSON.parse(fs.readFileSync(marker, "utf8"));
    const zeitpunkt = Date.parse(String(letzter?.zeitpunkt ?? ""));
    if (!Number.isFinite(zeitpunkt)) {
      return { pruefung, status: "warnung", detail: `Zeitpunkt unlesbar: ${marker}` };
    }
    const alter = jetzt - zeitpunkt;
    const detail = `letzter Lauf vor ${formatDauer(alter)} (${letzter.zeitpunkt}), exit=${
      letzter.exitcode ?? "?"
    }`;
    return alter > SICHERUNG_MAX_ALTER_MS
      ? { pruefung, status: "warnung", detail: `älter als 24 h: ${detail}` }
      : { pruefung, status: "ok", detail };
  } catch (error) {
    return { pruefung, status: "warnung", detail: fehlertext(error) };
  }
}

function befundPlattenplatz(): PreflightBefund {
  const pruefung = "Plattenplatz";
  try {
    const ausgabe = execFileSync("df", ["-Pk", "/"], { encoding: "utf8" });
    const spalten = (ausgabe.trim().split("\n").at(-1) ?? "").split(/\s+/);
    const freiBytes = Number(spalten[3]) * 1024;
    if (!Number.isFinite(freiBytes)) {
      return { pruefung, status: "warnung", detail: `df-Ausgabe unlesbar: ${ausgabe.trim()}` };
    }
    const frei = `${(freiBytes / 1024 ** 3).toFixed(1).replace(".", ",")} GB frei auf /`;
    return freiBytes < PLATTE_MIN_FREI_BYTES
      ? { pruefung, status: "warnung", detail: `unter 15 GB: ${frei}` }
      : { pruefung, status: "ok", detail: frei };
  } catch (error) {
    return { pruefung, status: "warnung", detail: fehlertext(error) };
  }
}

/** Betriebszustand: blockiert nie, warnt nur (Sicherungsalter, freier Plattenplatz). */
export function befundBetrieb(options: { home?: string; jetzt?: number } = {}): PreflightBefund[] {
  return [
    befundSicherung(options.home ?? os.homedir(), options.jetzt ?? Date.now()),
    befundPlattenplatz(),
  ];
}

// ── Komposition ───────────────────────────────────────────────────────────────

export interface PreflightKontext {
  gitProvenienz?: (() => GitProvenance) | null;
  corpusPath?: string | null;
  providers?: readonly ProviderId[] | null;
  eligibilityDataRoot?: string | null;
  eligibilityTasks?: readonly EligibilityPlanTask[] | null;
  requireQualification?: boolean;
  home?: string;
  jetzt?: number;
  env?: Readonly<Record<string, string | undefined>>;
}

/** Führt genau die Sammler aus, für die der Kontext Eingaben liefert; Betrieb immer. */
export function sammlePreflightBefunde(kontext: PreflightKontext = {}): PreflightBefund[] {
  const befunde: PreflightBefund[] = [];
  if (kontext.gitProvenienz !== null) befunde.push(befundGitProvenienz(kontext.gitProvenienz));
  if (kontext.corpusPath) befunde.push(befundKorpus(kontext.corpusPath));
  if (kontext.providers?.length) befunde.push(befundProvider(kontext.providers, kontext.env));
  if (kontext.eligibilityDataRoot) {
    befunde.push(
      befundEligibilityOffen({
        dataRoot: kontext.eligibilityDataRoot,
        requireQualification: kontext.requireQualification,
        selectedTasks: kontext.eligibilityTasks ?? undefined,
      }),
    );
  }
  befunde.push(...befundBetrieb({ home: kontext.home, jetzt: kontext.jetzt }));
  return befunde;
}
