/**
 * Ablage der Kandidatendatei. Sie liegt im Verzeichnis der vorhandenen Testdateien und folgt
 * deren Namensmuster mit dem Infix `synth`, damit jest/vitest sie ohne Konfigurationsänderung
 * als Testdatei erkennen (`**\/*.test.*` bzw. `**\/*.spec.*`).
 */

import { symbolDigest } from "./manifest.js";

const TEST_SUFFIX = /^(.*?)\.(test|spec)(\.[mc]?[jt]sx?)$/;
const CANDIDATE_SUFFIX = /^(.*?)\.synth(\.(?:test|spec)\.[mc]?[jt]sx?)$/;

export function candidateTestPath(originalTestPath: string): string {
  const normalized = originalTestPath.replaceAll("\\", "/");
  const match = normalized.match(TEST_SUFFIX);
  if (match) return `${match[1]}.synth.${match[2]}${match[3]}`;
  const extension = normalized.match(/(\.[mc]?[jt]sx?)$/)?.[1];
  if (!extension) {
    throw new Error(`Testdateiendung nicht erkannt: ${originalTestPath}`);
  }
  return `${normalized.slice(0, -extension.length)}.synth.test${extension}`;
}

/**
 * Zwei Symbole derselben Quelldatei erzeugen denselben Kandidatenpfad (etwa
 * `Template.tsx#TemplateAppContainer` und `#TemplateContentSidebar`). Der Symbol-Fingerabdruck
 * wandert deshalb als Infix vor die Runner-Endung — die Globs `*.test.*`/`*.spec.*` greifen weiter.
 */
export function uniqueCandidateTestPath(candidatePath: string, symbolId: string): string {
  const match = candidatePath.replaceAll("\\", "/").match(CANDIDATE_SUFFIX);
  if (!match) throw new Error(`Kein Kandidatenpfad: ${candidatePath}`);
  return `${match[1]}.synth-${symbolDigest(symbolId)}${match[2]}`;
}

export interface CandidateProvenance {
  provider: string;
  model: string;
  responseModel: string | null;
  promptSha256: string;
  promptVersion: string;
  samplingSeed: number;
  temperature: number;
  /** Nur gesetzt, wenn der Generator mit Reasoning lief; Temperatur wird dann nicht gesendet. */
  thinking?: "enabled";
  reasoningEffort?: string;
  generatedAt: string;
}

const HEADER_NOTICE = "synthetisch erzeugt — nicht Teil der Original-Suite des Repositories";

function headerLines(provenance: CandidateProvenance): string[] {
  return [
    HEADER_NOTICE,
    `Generator: ${provenance.provider}/${provenance.model}` +
      (provenance.responseModel ? ` (Antwortmodell: ${provenance.responseModel})` : ""),
    `Prompt: ${provenance.promptVersion} sha256=${provenance.promptSha256}`,
    `Seed: ${provenance.samplingSeed} · Temperatur: ${provenance.temperature}` +
      (provenance.thinking ? ` · Reasoning: ${provenance.reasoningEffort}` : ""),
    `Erzeugt: ${provenance.generatedAt}`,
  ];
}

/** Kommentarsyntax nach Dateityp; .vue-Testdateien tragen einen HTML-Kommentar. */
export function candidateHeader(candidatePath: string, provenance: CandidateProvenance): string {
  const lines = headerLines(provenance);
  if (candidatePath.endsWith(".vue")) {
    return `<!--\n${lines.map((line) => `  ${line}`).join("\n")}\n-->\n`;
  }
  return `/*\n${lines.map((line) => ` * ${line}`).join("\n")}\n */\n`;
}

export function withCandidateHeader(
  candidatePath: string,
  code: string,
  provenance: CandidateProvenance,
): string {
  return `${candidateHeader(candidatePath, provenance)}${code.replace(/^\n+/, "")}`;
}
