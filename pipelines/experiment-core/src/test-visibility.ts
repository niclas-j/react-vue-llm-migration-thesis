/** Experimentfaktor: wie viel des Zieltest-Quelltexts das Modell zu sehen bekommt. */
export const TEST_VISIBILITIES = ["none", "on-failure", "always", "tests-only"] as const;
export type TestVisibility = (typeof TEST_VISIBILITIES)[number];

export const DEFAULT_TEST_VISIBILITY: TestVisibility = "none";

/** Platzhalter, ohne den die jeweilige Stufe still wirkungslos bliebe. */
export const TEST_VISIBILITY_REQUIREMENT: Record<
  TestVisibility,
  { field: "initial" | "retryAssertion"; placeholder: string } | null
> = {
  none: null,
  always: { field: "initial", placeholder: "VISIBLE_TESTS_BLOCK" },
  "on-failure": { field: "retryAssertion", placeholder: "FAILING_TEST_SOURCES" },
  "tests-only": { field: "initial", placeholder: "VISIBLE_TESTS_BLOCK" },
};

/** Obergrenze des Testquelltexts je Block, damit sichtbare Tests das Kontextfenster nicht sprengen. */
export const TEST_SOURCE_BLOCK_CAP = 24_000;

export interface TestSourceFile {
  path: string;
  content: string;
}

const PROTECTION_NOTE = "Diese Dateien dürfen nicht verändert werden.";

/** Rendert einen Testquelltext-Block; die Dateien werden in Reihenfolge bis zum Cap aufgenommen. */
export function renderTestSourceBlock(intro: string, files: readonly TestSourceFile[]): string {
  if (!files.length) return "";
  let remaining = TEST_SOURCE_BLOCK_CAP;
  const blocks = files.map((file) => {
    const content =
      file.content.length > remaining
        ? `${file.content.slice(0, Math.max(remaining, 0))}\n… (gekürzt)`
        : file.content;
    remaining -= file.content.length;
    return { path: file.path, content };
  });
  return `${intro}\n${PROTECTION_NOTE}\n\n${renderFileBlocks(blocks)}\n\n`;
}

export const VISIBLE_TESTS_INTRO = "Zieltests (müssen nach der Migration unverändert bestehen):";
export const FAILING_TEST_SOURCES_INTRO = "Quelltext der fehlgeschlagenen Testdateien:";

/** Einheitlicher Dateiblock für Prompts: Pfadüberschrift plus gefencter Inhalt. */
export function renderFileBlocks(files: readonly TestSourceFile[]): string {
  return files.map((file) => `### ${file.path}\n\`\`\`\n${file.content}\n\`\`\``).join("\n\n");
}
