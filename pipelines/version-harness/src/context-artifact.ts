import * as fs from "node:fs";
import * as path from "node:path";
import { sha256Bytes } from "../../experiment-core/src/fs.js";

export interface ContextConfiguration {
  id: string;
  placement: "initial-only";
  sha256: string;
  snippetIds: string[];
  sourceRepository: string;
  sourceCommit: string;
}

interface ContextManifest {
  schemaVersion: "version-context-v1";
  id: string;
  contentFile: string;
  contentSha256: string;
  source: { repository: string; commit: string };
  snippets: { id: string; sha256: string }[];
}

export interface LoadedContext {
  content: string;
  configuration: ContextConfiguration;
}

export function promptArtifactId(context: LoadedContext | null): string {
  return context
    ? `version-migration-prompt-v1+${context.configuration.id}-${context.configuration.placement}`
    : "version-migration-prompt-v1";
}

export function loadContextArtifact(
  rawContext: string | undefined,
  rawPlacement: string | undefined,
  packageRoot: string,
): LoadedContext | null {
  if (!rawContext) {
    if (rawPlacement) throw new Error("--context-placement benötigt --context");
    return null;
  }
  const placement = rawPlacement ?? "initial-only";
  if (placement !== "initial-only") {
    throw new Error(`Nicht unterstützte Kontextplatzierung: ${placement}`);
  }

  const contextDir = path.isAbsolute(rawContext)
    ? rawContext
    : rawContext.includes("/") || rawContext.startsWith(".")
      ? path.resolve(process.cwd(), rawContext)
      : path.join(packageRoot, "contexts", rawContext);
  const manifestPath = path.join(contextDir, "manifest.json");
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`Kontext-Manifest fehlt: ${manifestPath}`);
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as ContextManifest;
  if (
    manifest.schemaVersion !== "version-context-v1" ||
    !manifest.id ||
    !manifest.contentFile ||
    !manifest.contentSha256 ||
    !manifest.source?.repository ||
    !manifest.source?.commit ||
    !Array.isArray(manifest.snippets) ||
    manifest.snippets.length === 0
  ) {
    throw new Error(`Ungültiges Kontext-Manifest: ${manifestPath}`);
  }
  const contentPath = path.join(contextDir, manifest.contentFile);
  const content = fs.readFileSync(contentPath, "utf8");
  const actualHash = sha256Bytes(content);
  if (actualHash !== manifest.contentSha256) {
    throw new Error(
      `Kontext-Hash weicht ab: Manifest=${manifest.contentSha256}, tatsächlich=${actualHash}`,
    );
  }
  const snippetIds = manifest.snippets.map((snippet) => snippet.id);
  if (new Set(snippetIds).size !== snippetIds.length) {
    throw new Error(`Doppelte Snippet-ID im Kontext-Manifest: ${manifestPath}`);
  }
  return {
    content,
    configuration: {
      id: manifest.id,
      placement: "initial-only",
      sha256: actualHash,
      snippetIds,
      sourceRepository: manifest.source.repository,
      sourceCommit: manifest.source.commit,
    },
  };
}
