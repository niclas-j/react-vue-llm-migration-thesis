import { createHash } from "node:crypto";

type Language = "ts" | "js" | "mixed";
type Stage = "S1" | "S2" | "S3" | "S4";

interface CorpusInput {
  framework: "vue" | "react";
  from: string;
  to: string;
  path: string;
  corpus: any;
  pool: any;
  eligibility: any;
}

const LANGUAGES: Language[] = ["ts", "js", "mixed"];
const STAGES: Stage[] = ["S1", "S2", "S3", "S4"];

function distribution(entries: any[]): {
  languages: Record<Language, number>;
  stages: Record<Stage, number>;
} {
  return {
    languages: Object.fromEntries(
      LANGUAGES.map((language) => [
        language,
        entries.filter((entry) => entry.languageClass === language).length,
      ]),
    ) as Record<Language, number>,
    stages: Object.fromEntries(
      STAGES.map((stage) => [stage, entries.filter((entry) => entry.stufe === stage).length]),
    ) as Record<Stage, number>,
  };
}

function structurallyQualified(pool: any): any[] {
  return (pool?.symbols ?? []).filter(
    (entry: any) =>
      ["pending_eligibility", "qualified"].includes(entry.status) ||
      (entry.status === "excluded" &&
        (entry.exclusionReasons ?? []).some((reason: string) => reason.startsWith("eligibility-"))),
  );
}

export function createDatasetIndex(inputs: CorpusInput[], generatedAt: string): any {
  if (
    inputs.length !== 2 ||
    new Set(inputs.map((input) => input.framework)).size !== 2 ||
    !inputs.some((input) => input.framework === "vue") ||
    !inputs.some((input) => input.framework === "react")
  ) {
    throw new Error("Dataset-Index erwartet genau Vue und React");
  }
  const analysed = inputs.map((input) => {
    if (
      Number(input.eligibility?.counts?.missing ?? 0) > 0 ||
      Number(input.eligibility?.counts?.setupErrors ?? 0) > 0
    ) {
      throw new Error(
        `${input.framework}: Dataset-Index kann keinen technisch offenen Korpus referenzieren`,
      );
    }
    const symbols = input.corpus?.symbols ?? [];
    const structural = structurallyQualified(input.pool);
    const pending = structural.filter((entry) => entry.status === "pending_eligibility").length;
    if (pending > 0 || symbols.length !== Number(input.eligibility.counts.eligible)) {
      throw new Error(
        `${input.framework}: Freeze, Pool und Eligibility-Summary sind nicht vollständig konsistent`,
      );
    }
    const corpusDistribution = distribution(symbols);
    return {
      structural,
      corpus: {
        framework: input.framework,
        from: input.from,
        to: input.to,
        path: input.path,
        aggregateSha256: input.corpus.aggregateSha256,
        symbols: symbols.length,
        repositories: new Set(symbols.map((entry: any) => entry.repo)).size,
        languages: corpusDistribution.languages,
        eligibility: {
          structurallyQualified: structural.length,
          eligible: input.eligibility.counts.eligible,
          excludedBaselinePassed: input.eligibility.counts.excludedBaselinePassed,
          excludedGoldCanaryFailed: input.eligibility.counts.excludedGoldCanaryFailed,
          setupErrors: input.eligibility.counts.setupErrors,
          missing: input.eligibility.counts.missing,
        },
      },
    };
  });
  const corpora = analysed.map((entry) => entry.corpus);
  const selectedEntries = inputs.flatMap((input) => input.corpus?.symbols ?? []);
  const structuralEntries = analysed.flatMap((entry) => entry.structural);
  const selectedDistribution = distribution(selectedEntries);
  const structuralDistribution = distribution(structuralEntries);
  const aggregateSha256 = createHash("sha256")
    .update(
      corpora
        .map(
          (corpus) =>
            `${corpus.framework}\0${corpus.from}\0${corpus.to}\0${corpus.aggregateSha256}`,
        )
        .join("\n"),
    )
    .digest("hex");

  return {
    schemaVersion: "version-migration-dataset-index-v3",
    generatedAt,
    description:
      "Gemeinsamer Index der automatisch qualifizierten und vollständig eingefrorenen Vue-2→3- und React-17→18-Experimentkorpora.",
    aggregateMethod:
      "sha256(framework\\0from\\0to\\0corpusAggregateSha256, zeilenweise in Korpusreihenfolge)",
    aggregateSha256,
    counts: {
      symbols: selectedEntries.length,
      repositories: corpora.reduce((sum, corpus) => sum + corpus.repositories, 0),
      languages: selectedDistribution.languages,
      stages: selectedDistribution.stages,
    },
    structuralPools: {
      symbols: structuralEntries.length,
      repositories: analysed.reduce(
        (sum, entry) => sum + new Set(entry.structural.map((symbol: any) => symbol.repo)).size,
        0,
      ),
      languages: structuralDistribution.languages,
      stages: structuralDistribution.stages,
    },
    corpora,
  };
}
