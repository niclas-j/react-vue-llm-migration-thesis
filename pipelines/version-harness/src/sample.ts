/** Seed-basierte Symbolziehung ohne Repo-Cap und mit kryptografischem Korpus-Freeze. */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { flag, hasFlag, loadConfig, num } from "./config.js";
import { hashFile, writeJsonAtomic } from "../../experiment-core/src/fs.js";
import { frameworkSpec } from "./framework-spec.js";
import { freezeAdmitsArtifact } from "./eligibility.js";
import { ELIGIBILITY_POLICY_VERSION } from "./harness-policy.js";
import { eligibilityBlocker } from "./preflight-report.js";
import { seededRandom } from "./seeded-random.js";
import { symbolFeaturesSha256 } from "../../experiment-core/src/symbol-features.js";
import {
  readVersionTestSynthesisManifest,
  versionTestSynthesisManifestPath,
} from "./test-synthesis-artifact.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..", "..", "..");

function main(): void {
  const cfg = loadConfig({ workRoot: flag("work"), dataRoot: flag("data") });
  const spec = frameworkSpec(flag("framework"));
  const seed = flag("seed") ?? `${spec.slug}-2026-07-15`;
  const sourceCorpusPath = flag("source-corpus");
  const sourceCorpus = sourceCorpusPath
    ? JSON.parse(fs.readFileSync(path.resolve(process.cwd(), sourceCorpusPath), "utf8"))
    : null;
  if (
    sourceCorpus &&
    (sourceCorpus.schemaVersion !== "version-corpus-v4" ||
      !Array.isArray(sourceCorpus.symbols) ||
      sourceCorpus.migration?.framework !== spec.framework)
  ) {
    throw new Error(
      `--source-corpus ist kein passender ${spec.framework}-Korpus: ${sourceCorpusPath}`,
    );
  }
  const poolPath = path.join(cfg.dataRoot, "symbol-pool.json");
  const pool = sourceCorpus
    ? { symbols: sourceCorpus.symbols }
    : JSON.parse(fs.readFileSync(poolPath, "utf8"));
  const qualified = (pool.symbols ?? []).filter((entry: any) => entry.status === "qualified");
  const pendingEligibility = (pool.symbols ?? []).filter(
    (entry: any) => entry.status === "pending_eligibility",
  );
  const all = hasFlag("all");
  const requireSynthesis = hasFlag("require-synthesis");
  if (all && flag("target") !== undefined) {
    throw new Error("--all und --target dürfen nicht gemeinsam gesetzt werden");
  }
  const target = all ? qualified.length : (num("target") ?? 50);
  if (!Number.isInteger(target) || target < 1) {
    throw new Error(
      all
        ? "--all kann keinen leeren qualifizierten Pool einfrieren"
        : "--target muss ganzzahlig >=1 sein",
    );
  }
  const qualification = sourceCorpus
    ? null
    : all
      ? JSON.parse(fs.readFileSync(path.join(cfg.dataRoot, "qualification-summary.json"), "utf8"))
      : null;
  const eligibilityPath = path.join(cfg.dataRoot, "eligibility-summary.json");
  const eligibility = sourceCorpus ? null : JSON.parse(fs.readFileSync(eligibilityPath, "utf8"));
  const eligibilityOffen = sourceCorpus
    ? []
    : eligibilityBlocker({
        qualified,
        pendingEligibility,
        eligibility,
        eligibilityPath,
        qualification,
      });
  if (eligibilityOffen.length) throw new Error(eligibilityOffen[0]);
  // Policy v7: an eligible symbol whose static gates predate the current rules is not frozen.
  const notAdmitted: { repo: string; symbolId: string; reason: "stale-static-gates" }[] = [];
  const eligibleQualified = sourceCorpus
    ? sourceCorpus.symbols
    : (() => {
        const eligibilityByKey = new Map(
          eligibility.entries.map((entry: any) => [`${entry.repo}\0${entry.symbolId}`, entry]),
        );
        return qualified
          .filter(
            (entry: any) =>
              (eligibilityByKey.get(`${entry.repo}\0${entry.symbolId}`) as any)?.status ===
              "eligible",
          )
          .map((entry: any) => {
            const evidence: any = eligibilityByKey.get(`${entry.repo}\0${entry.symbolId}`);
            const artifactAbsolute = path.join(cfg.dataRoot, evidence.artifactPath);
            if (
              !fs.existsSync(artifactAbsolute) ||
              hashFile(artifactAbsolute) !== evidence.artifactSha256
            ) {
              throw new Error(
                `Eligibility-Artefakt weicht von der Summary ab: ${artifactAbsolute}`,
              );
            }
            const artifact = JSON.parse(fs.readFileSync(artifactAbsolute, "utf8"));
            if (!freezeAdmitsArtifact(eligibility.policy, artifact)) {
              notAdmitted.push({
                repo: entry.repo,
                symbolId: entry.symbolId,
                reason: "stale-static-gates",
              });
              return null;
            }
            const synthesisPath = versionTestSynthesisManifestPath(
              cfg.dataRoot,
              entry.repo,
              entry.symbolId,
            );
            const synthesis = fs.existsSync(synthesisPath)
              ? (() => {
                  const manifest = readVersionTestSynthesisManifest({
                    file: synthesisPath,
                    expectedRepo: entry.repo,
                    expectedSymbolId: entry.symbolId,
                  });
                  return {
                    artifactPath: path.relative(REPO_ROOT, synthesisPath),
                    artifactSha256: hashFile(synthesisPath),
                    visibility: manifest.config.visibility,
                  };
                })()
              : null;
            return {
              ...entry,
              features: artifact.features,
              featureSha256: artifact.featureSha256,
              eligibility: {
                status: "eligible",
                artifactPath: path.relative(REPO_ROOT, artifactAbsolute),
                artifactSha256: evidence.artifactSha256,
                inputFingerprintSha256: evidence.inputFingerprintSha256,
                qualifiedAt: evidence.generatedAt,
              },
              synthesis,
            };
          })
          .filter((entry: any) => entry !== null);
      })();
  if (notAdmitted.length) {
    console.error(
      `[sample] ${notAdmitted.length} eligible symbols not admitted (stale-static-gates):\n` +
        notAdmitted.map((entry) => `  ${entry.repo} :: ${entry.symbolId}`).join("\n"),
    );
  }
  const random = seededRandom(seed);
  const shuffled = eligibleQualified
    .map((entry: any) => ({ entry, random: random() }))
    .sort((a: any, b: any) => a.random - b.random || a.entry.repo.localeCompare(b.entry.repo))
    .map((item: any) => item.entry);
  const perRepo = new Map<string, number>();
  const selected: any[] = [];
  const drawOrder: any[] = [];
  for (const entry of shuffled) {
    const count = perRepo.get(entry.repo) ?? 0;
    const accepted = selected.length < target;
    drawOrder.push({
      repo: entry.repo,
      symbolId: entry.symbolId,
      accepted,
      reason: accepted ? null : "Zielgröße-erreicht",
    });
    if (!accepted) continue;
    perRepo.set(entry.repo, count + 1);
    if (symbolFeaturesSha256(entry.features) !== entry.featureSha256) {
      throw new Error(`Feature-Artefakt ist inkonsistent: ${entry.repo} :: ${entry.symbolId}`);
    }
    selected.push(entry);
  }
  if (requireSynthesis) {
    const missingSynthesis = selected.filter((entry) => !entry.synthesis);
    if (missingSynthesis.length) {
      throw new Error(
        `--require-synthesis: ${missingSynthesis.length} gezogene Symbole ohne Synthese-Artefakt:\n` +
          missingSynthesis.map((entry) => `${entry.repo} :: ${entry.symbolId}`).join("\n"),
      );
    }
  }
  const aggregate = crypto
    .createHash("sha256")
    .update(
      selected
        .flatMap((entry) => [
          `${entry.repo}\0${entry.symbolId}\0symbol\0${entry.symbolFingerprintSha256}`,
          `${entry.repo}\0${entry.symbolId}\0before\0${entry.before.sha}`,
          `${entry.repo}\0${entry.symbolId}\0after\0${entry.after.sha}`,
          `${entry.repo}\0${entry.symbolId}\0eligibility\0${entry.eligibility.artifactSha256}`,
          `${entry.repo}\0${entry.symbolId}\0features\0${entry.featureSha256}`,
          ...(entry.synthesis
            ? [
                `${entry.repo}\0${entry.symbolId}\0synthesis\0${entry.synthesis.artifactSha256}\0${entry.synthesis.visibility}`,
              ]
            : []),
        ])
        .join("\n"),
    )
    .digest("hex");
  const corpusPath = flag("output")
    ? path.resolve(process.cwd(), flag("output")!)
    : path.join(cfg.dataRoot, "corpus.json");
  fs.mkdirSync(path.dirname(corpusPath), { recursive: true });
  const existingCorpus = fs.existsSync(corpusPath)
    ? JSON.parse(fs.readFileSync(corpusPath, "utf8"))
    : null;
  if (
    existingCorpus?.schemaVersion === "version-corpus-v4" &&
    existingCorpus?.aggregateSha256 === aggregate &&
    Number(existingCorpus?.symbols?.length ?? -1) === selected.length &&
    existingCorpus?.sampling?.seed === seed &&
    Number(existingCorpus?.sampling?.target ?? -1) === target
  ) {
    console.error(
      `[sample] Korpus unverändert (${selected.length} Symbole, ${aggregate.slice(0, 12)}), kein neuer Freeze`,
    );
    return;
  }
  let archiveName = flag("archive-existing");
  if (archiveName === "auto" && existingCorpus) {
    const date = String(existingCorpus.generatedAt ?? "historisch").slice(0, 10);
    const count = Number(existingCorpus?.symbols?.length ?? 0);
    const hash = String(existingCorpus.aggregateSha256 ?? "ohne-hash").slice(0, 12);
    archiveName = `corpus-archive-${date}-${count}-${hash}.json`;
  }
  if (archiveName && fs.existsSync(corpusPath)) {
    const archivePath = path.join(path.dirname(corpusPath), path.basename(archiveName));
    if (fs.existsSync(archivePath)) {
      if (hashFile(archivePath) !== hashFile(corpusPath)) {
        throw new Error(`Korpusarchiv existiert mit abweichendem Inhalt: ${archivePath}`);
      }
      console.error(`[sample] identisches Korpusarchiv bereits vorhanden -> ${archivePath}`);
    } else {
      fs.copyFileSync(corpusPath, archivePath);
      console.error(`[sample] bisherigen Korpus archiviert -> ${archivePath}`);
    }
  }
  writeJsonAtomic(corpusPath, {
    schemaVersion: "version-corpus-v4",
    generatedAt: new Date().toISOString(),
    migration: {
      framework: spec.framework,
      from: String(spec.fromMajor),
      to: String(spec.toMajor),
    },
    sampling: {
      seed,
      target,
      repoCap: null,
      structurallyQualifiedPool:
        sourceCorpus?.sampling?.structurallyQualifiedPool ?? qualified.length,
      eligibilityEvaluated:
        sourceCorpus?.sampling?.eligibilityEvaluated ?? eligibility.entries.length,
      eligiblePool: eligibleQualified.length,
      ...(eligibility?.policy === ELIGIBILITY_POLICY_VERSION ? { notAdmitted } : {}),
      excludedBaselinePassed:
        sourceCorpus?.sampling?.excludedBaselinePassed ?? eligibility.counts.excludedBaselinePassed,
      excludedGoldCanaryFailed:
        sourceCorpus?.sampling?.excludedGoldCanaryFailed ??
        eligibility.counts.excludedGoldCanaryFailed,
      selected: selected.length,
      targetReached: selected.length >= target,
      sourceCorpus: sourceCorpusPath
        ? {
            path: path.resolve(process.cwd(), sourceCorpusPath),
            aggregateSha256: sourceCorpus.aggregateSha256 ?? null,
          }
        : null,
    },
    analysisPlan: {
      primary: "symbol-weighted",
      sensitivity: "repository-balanced",
      clusterKey: "repo",
      stratifyBy: "languageClass",
    },
    languageCounts: Object.fromEntries(
      ["ts", "js", "mixed"].map((language) => [
        language,
        selected.filter((entry) => entry.languageClass === language).length,
      ]),
    ),
    aggregateSha256: aggregate,
    repositories: [...new Set(selected.map((entry) => entry.repo))].length,
    repositoryCounts: Object.fromEntries(
      [...perRepo.entries()].sort(([a], [b]) => a.localeCompare(b)),
    ),
    drawOrder,
    symbols: selected,
  });
  console.error(
    `[sample] ${selected.length}/${target} Symbole aus ${perRepo.size} Repositories -> ${corpusPath}`,
  );
}

main();
