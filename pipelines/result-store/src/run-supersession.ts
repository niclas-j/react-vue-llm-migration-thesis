import type { Database } from "bun:sqlite";

export interface RunSupersessionSummary {
  /** Zeilen, die in diesem Durchlauf neu auf eine Ersatzzeile gezeigt haben. */
  supersededRuns: number;
  /** Alle als ersetzt markierten Zeilen im betrachteten Ausschnitt. */
  totalSuperseded: number;
}

interface RunRow {
  id: number;
  experimentId: string;
  cellId: string;
  artifactId: string;
  replicate: number;
  terminalOutcome: string | null;
  supersededByRunId: number | null;
}

/**
 * Wiederholte Läufe ersetzen ihre abgestürzten Vorgänger. Die Zuordnung wird aus den Daten
 * abgeleitet — nicht aus dem Bundle —, damit sie auch nach einem Neuaufbau des Stores oder nach
 * `db:import` wieder genau so entsteht: je (Experiment, Zelle, Artefakt, Replikat) gewinnt die
 * zuletzt gestartete Zeile, alle früheren nicht auswertbaren Zeilen zeigen auf sie.
 */
export function applyRunSupersession(
  sqlite: Database,
  options: { experimentId?: string } = {},
): RunSupersessionSummary {
  const where = options.experimentId ? "WHERE experiment_id = ?" : "";
  const parameter = options.experimentId ? [options.experimentId] : [];
  const rows = sqlite
    .query(
      `SELECT
         id AS id,
         experiment_id AS experimentId,
         COALESCE(cell_id, '') AS cellId,
         COALESCE(artifact_id, '') AS artifactId,
         COALESCE(replicate, 1) AS replicate,
         terminal_outcome AS terminalOutcome,
         superseded_by_run_id AS supersededByRunId
       FROM runs
       ${where}
       ORDER BY experiment_id, cellId, artifactId, replicate,
                COALESCE(started_at, ingested_at), id`,
    )
    .all(...parameter) as RunRow[];

  const gruppen = new Map<string, RunRow[]>();
  for (const row of rows) {
    const schluessel = [row.experimentId, row.cellId, row.artifactId, row.replicate].join("\u0000");
    const gruppe = gruppen.get(schluessel);
    if (gruppe) gruppe.push(row);
    else gruppen.set(schluessel, [row]);
  }

  const zuSetzen: Array<{ id: number; ersatz: number }> = [];
  const zuLoesen: number[] = [];
  let totalSuperseded = 0;
  for (const gruppe of gruppen.values()) {
    const letzte = gruppe[gruppe.length - 1]!;
    const frueher = gruppe.slice(0, -1);
    const ersetzbar = frueher.filter((row) => row.terminalOutcome === "not-evaluable");
    if (!ersetzbar.length) {
      // Ein vollständig wiederholtes Experiment (alle Zeilen auswertbar) bleibt unangetastet;
      // die Ersetzung greift nur dort, wo ein Absturz durch einen Lauf ersetzt wurde.
      if (letzte.supersededByRunId !== null) zuLoesen.push(letzte.id);
      continue;
    }
    const verdeckt = frueher.filter((row) => row.terminalOutcome !== "not-evaluable");
    if (verdeckt.length) {
      throw new Error(
        `Mehrfachlauf verdeckt ein auswertbares Ergebnis: Lauf ${verdeckt[0]!.id} ` +
          `(${verdeckt[0]!.experimentId}, Zelle ${verdeckt[0]!.cellId || "-"}, ` +
          `Artefakt ${verdeckt[0]!.artifactId || "-"}, Replikat ${verdeckt[0]!.replicate}) hat ` +
          `terminal_outcome=${verdeckt[0]!.terminalOutcome ?? "null"}, wird aber von Lauf ` +
          `${letzte.id} gefolgt`,
      );
    }
    for (const row of ersetzbar) {
      totalSuperseded += 1;
      if (row.supersededByRunId !== letzte.id) zuSetzen.push({ id: row.id, ersatz: letzte.id });
    }
    if (letzte.supersededByRunId !== null) zuLoesen.push(letzte.id);
  }

  const setzen = sqlite.query("UPDATE runs SET superseded_by_run_id = ? WHERE id = ?");
  for (const eintrag of zuSetzen) setzen.run(eintrag.ersatz, eintrag.id);
  const loesen = sqlite.query("UPDATE runs SET superseded_by_run_id = NULL WHERE id = ?");
  for (const id of zuLoesen) loesen.run(id);
  return { supersededRuns: zuSetzen.length, totalSuperseded };
}
