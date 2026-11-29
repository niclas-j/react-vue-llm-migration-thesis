import type { PreAnalysis } from "./migration-strategy.js";

/** Obergrenze des eingesetzten Voranalyse-Texts, damit ein ausufernder Plan im Initialprompt des
 *  Hauptlaufs nicht den Aufgabenkontext aus dem Kontextfenster verdrängt. */
export const PRE_ANALYSIS_BLOCK_CAP = 8_000;

export const PRE_ANALYSIS_INTRO = "Migrationsplan (Voranalyse):";

/** Platzhalter, ohne den die Voranalyse still wirkungslos bliebe. */
export const PRE_ANALYSIS_REQUIREMENT: Record<
  PreAnalysis,
  { field: "initial"; placeholder: string } | null
> = {
  off: null,
  brief: { field: "initial", placeholder: "PRE_ANALYSIS_BLOCK" },
  placebo: { field: "initial", placeholder: "PRE_ANALYSIS_BLOCK" },
};

/** Rendert den Voranalyse-Block; ohne Text bleibt der Platzhalter leer und der Prompt damit
 *  byteidentisch zum Lauf ohne Voranalyse. */
export function renderPreAnalysisBlock(text: string): string {
  if (!text) return "";
  const gekappt =
    text.length > PRE_ANALYSIS_BLOCK_CAP
      ? `${text.slice(0, PRE_ANALYSIS_BLOCK_CAP)}\n… (gekürzt)`
      : text;
  return `${PRE_ANALYSIS_INTRO}\n${gekappt}\n\n`;
}
