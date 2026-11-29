export interface MigrationPromptSource {
  targetPath: string;
  sourcePath: string;
  content: string;
}

export interface VersionMigrationPromptOptions {
  framework: string;
  fromMajor: number;
  toMajor: number;
  dependency: string;
  entryFile: string;
  entrySymbol: string;
  stage: string;
  dependencyDiff: string[];
  sources: MigrationPromptSource[];
  allowedFiles: string[];
  expectedExports: string[];
  visibleSynthesizedTests?: Array<{ path: string; content: string }>;
  /** Read-only project files in their after-upgrade state (`{{READONLY_FILES_BLOCK}}`). */
  contextFiles?: Array<{ path: string; content: string }>;
}

export interface VersionMigrationPrompts {
  systemPrompt: string;
  initialPrompt: string;
  /** Only for a v2 edit profile: `retrySystem` with the system values substituted. */
  retrySystemPrompt?: string;
  /** Only when the profile carries the advisor templates: bundle blocks filled, the runner's
   *  placeholders literal. */
  advisorSystem?: string;
  advisorRequest?: string;
  advisorHandover?: string;
}

export interface VersionMigrationPromptTemplate {
  schemaVersion: "version-migration-prompt-v1" | "version-migration-prompt-v2";
  name: string;
  description: string;
  system: string;
  initial: string;
  retryStatic: string;
  retryAssertion: string;
  retrySystem?: string;
  retryConversationStatic?: string;
  retryConversationAssertion?: string;
  conversationEditFormat?: string;
  advisorSystem?: string;
  advisorRequest?: string;
  advisorHandover?: string;
}

const V2_OPTIONAL_FIELDS = [
  "retrySystem",
  ...CONVERSATION_PROMPT_FIELDS,
  ...ADVISOR_PROMPT_FIELDS,
] as const;

const REQUIRED_PLACEHOLDERS: Record<
  VersionMigrationPromptTemplate["schemaVersion"],
  Record<string, string[]>
> = {
  "version-migration-prompt-v1": {
    system: ["FRAMEWORK", "FROM_MAJOR", "TO_MAJOR"],
    initial: [
      "FRAMEWORK",
      "FROM_MAJOR",
      "TO_MAJOR",
      "STAGE",
      "ENTRY_FILE",
      "ENTRY_SYMBOL",
      "DEPENDENCY_BLOCK",
      "SOURCE_BLOCKS",
      "EXPORTS_BLOCK",
      "SYNTHESIZED_TESTS_BLOCK",
    ],
    retryStatic: ["ERROR", "CURRENT_FILES"],
    retryAssertion: ["FAILURES", "CURRENT_FILES"],
  },
  "version-migration-prompt-v2": {
    system: ["FRAMEWORK", "FROM_MAJOR", "TO_MAJOR"],
    initial: [
      "FRAMEWORK",
      "FROM_MAJOR",
      "TO_MAJOR",
      "DEPENDENCY_BLOCK",
      "SOURCE_BLOCKS",
      "EXPORTS_BLOCK",
    ],
    retryStatic: ["ERROR", "ERROR_KIND|ERROR_SUMMARY", "CURRENT_FILES"],
    retryAssertion: ["FAILURES", "CURRENT_FILES"],
  },
};

/** Lightweight file loader of the version harness; `loadMigrationPromptProfile` in experiment-core
 *  is the full validation (edit markers, conversation placeholders) used by experiments. */
export function loadVersionMigrationPromptTemplate(file: string): VersionMigrationPromptTemplate {
  const value = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
  const fields = [
    "schemaVersion",
    "name",
    "description",
    "system",
    "initial",
    "retryStatic",
    "retryAssertion",
  ];
  const schema = value.schemaVersion as VersionMigrationPromptTemplate["schemaVersion"];
  if (!Object.hasOwn(REQUIRED_PLACEHOLDERS, String(schema))) {
    throw new Error(`Promptdatei hat eine unbekannte schemaVersion: ${file}`);
  }
  const optional: readonly string[] =
    schema === "version-migration-prompt-v2" ? V2_OPTIONAL_FIELDS : [];
  const unknown = Object.keys(value).filter(
    (key) => !fields.includes(key) && !optional.includes(key),
  );
  if (unknown.length)
    throw new Error(`Promptdatei enthält unbekannte Felder: ${unknown.join(", ")}`);
  for (const field of [
    ...fields.slice(1),
    ...optional.filter((field) => value[field] !== undefined),
  ]) {
    if (typeof value[field] !== "string" || !value[field].trim()) {
      throw new Error(`Promptdatei benötigt ${field}: ${file}`);
    }
  }
  for (const [field, placeholders] of Object.entries(REQUIRED_PLACEHOLDERS[schema])) {
    const template = value[field] as string;
    const missing = placeholders.filter(
      (alternatives) =>
        !alternatives.split("|").some((placeholder) => template.includes(`{{${placeholder}}}`)),
    );
    if (missing.length) {
      throw new Error(`Promptdatei ${field} benötigt Platzhalter: ${missing.join(", ")}`);
    }
  }
  return value as unknown as VersionMigrationPromptTemplate;
}

export interface VersionSymbolIdentity {
  stage: string;
  entryFile: string;
  entrySymbol: string;
}

export function parseVersionSymbolIdentity(symbolId: string): VersionSymbolIdentity {
  const colon = symbolId.indexOf(":");
  const hash = symbolId.lastIndexOf("#");
  if (colon <= 0 || hash <= colon + 1 || hash === symbolId.length - 1) {
    throw new Error(`Ungültige Symbol-ID: ${symbolId}`);
  }
  return {
    stage: symbolId.slice(0, colon),
    entryFile: symbolId.slice(colon + 1, hash),
    entrySymbol: symbolId.slice(hash + 1),
  };
}

function unique(values: string[], label: string): string[] {
  const result = [...new Set(values)];
  if (result.length !== values.length) throw new Error(`${label} enthält Duplikate`);
  return result;
}

export function buildVersionMigrationPrompts(
  options: VersionMigrationPromptOptions,
  template: VersionMigrationPromptTemplate,
): VersionMigrationPrompts {
  const allowedFiles = unique(options.allowedFiles, "allowedFiles");
  if (allowedFiles.length === 0) throw new Error("allowedFiles darf nicht leer sein");
  const allowed = new Set(allowedFiles);
  const sourceTargets = unique(
    options.sources.map((source) => source.targetPath),
    "sources.targetPath",
  );
  const missingSources = allowedFiles.filter((file) => !sourceTargets.includes(file));
  const unexpectedSources = sourceTargets.filter((file) => !allowed.has(file));
  if (missingSources.length || unexpectedSources.length) {
    throw new Error(
      [
        missingSources.length ? `Quelldateien fehlen: ${missingSources.join(", ")}` : "",
        unexpectedSources.length ? `Unerwartete Quelldateien: ${unexpectedSources.join(", ")}` : "",
      ]
        .filter(Boolean)
        .join("; "),
    );
  }
  if (!allowed.has(options.entryFile)) {
    throw new Error(`Entry-Datei liegt nicht in der Closure: ${options.entryFile}`);
  }

  const orderedSources = [...options.sources].sort((left, right) => {
    if (left.targetPath === options.entryFile) return -1;
    if (right.targetPath === options.entryFile) return 1;
    return left.targetPath.localeCompare(right.targetPath);
  });
  const sourceBlocks = orderedSources
    .map((source) => {
      const role = source.targetPath === options.entryFile ? "ENTRY" : "CLOSURE";
      const sourceMapping =
        source.sourcePath === source.targetPath ? "" : ` (Before-Quellpfad: ${source.sourcePath})`;
      return (
        `### ${role}: ${source.targetPath}${sourceMapping}\n` + `\`\`\`\n${source.content}\n\`\`\``
      );
    })
    .join("\n\n");
  const diffBlock = options.dependencyDiff.length
    ? `Relevanter package.json-Diff (Dependencies vorher -> nachher; "entfernt" = im Nachher-Stand nicht mehr vorhanden, "neu" = im Nachher-Stand hinzugekommen):\n\`\`\`\n${options.dependencyDiff.join("\n")}\n\`\`\`\n\n`
    : `Ziel: ${options.dependency} von Major ${options.fromMajor} auf ${options.toMajor} anheben.\n\n`;
  const exportsBlock = options.expectedExports.length
    ? `Erwartete Export-Namen der Entry-Datei: ${options.expectedExports.join(", ")}\n\n`
    : "";
  const synthesizedTestsBlock = options.visibleSynthesizedTests?.length
    ? `Zusätzliche synthetische Before-Tests beschreiben weitere geforderte, auf der Before-Referenz validierte Verhaltensfälle:\n` +
      renderFileBlocks(options.visibleSynthesizedTests) +
      "\n\n"
    : "";
  const contextFiles = options.contextFiles ?? [];
  unique(
    contextFiles.map((file) => file.path),
    "contextFiles",
  );
  const editableContext = contextFiles.filter((file) => allowed.has(file.path));
  if (editableContext.length) {
    throw new Error(
      `contextFiles overlap allowedFiles: ${editableContext.map((file) => file.path).join(", ")}`,
    );
  }
  if (contextFiles.length && !template.initial.includes("{{READONLY_FILES_BLOCK}}")) {
    throw new Error(
      `Prompt ${template.name} lacks {{READONLY_FILES_BLOCK}} in initial, but the task has contextFiles`,
    );
  }
  const readOnlyFilesBlock = contextFiles.length
    ? "Weitere Projektdateien im Stand nach dem Upgrade (schreibgeschützt, nur zur Orientierung; gib sie NICHT aus und editiere sie nicht):\n" +
      contextFiles
        .map((file) => `### KONTEXT: ${file.path}\n\`\`\`\n${file.content}\n\`\`\``)
        .join("\n\n") +
      "\n\n"
    : "";
  const values = {
    FRAMEWORK: options.framework,
    FROM_MAJOR: String(options.fromMajor),
    TO_MAJOR: String(options.toMajor),
    DEPENDENCY: options.dependency,
    STAGE: options.stage,
    ENTRY_FILE: options.entryFile,
    ENTRY_SYMBOL: options.entrySymbol,
    DEPENDENCY_BLOCK: diffBlock,
    SOURCE_BLOCKS: sourceBlocks,
    EXPORTS_BLOCK: exportsBlock,
    SYNTHESIZED_TESTS_BLOCK: synthesizedTestsBlock,
    READONLY_FILES_BLOCK: readOnlyFilesBlock,
  };
  const systemPrompt = renderVersionPromptTemplate(template.system, values, "system");
  const initialPrompt = renderVersionPromptTemplate(template.initial, values, "initial");
  // The runner fills the conversation templates; a compile-time placeholder there would stay literal.
  for (const field of CONVERSATION_PROMPT_FIELDS) {
    const conversationTemplate = template[field];
    if (conversationTemplate === undefined) continue;
    const compileTime = [
      ...new Set(
        [...conversationTemplate.matchAll(/\{\{([A-Z_]+)\}\}/g)]
          .map((match) => match[1])
          .filter((name) => Object.hasOwn(values, name)),
      ),
    ];
    if (compileTime.length) {
      throw new Error(
        `Prompt ${field} contains compile-time placeholders: ${compileTime.join(", ")}`,
      );
    }
  }
  const advisorValues = { ...values, SOURCE_MODULES_BLOCK: sourceBlocks };
  return {
    systemPrompt,
    initialPrompt,
    ...(template.retrySystem === undefined
      ? {}
      : {
          retrySystemPrompt: renderVersionPromptTemplate(
            template.retrySystem,
            values,
            "retrySystem",
          ),
        }),
    ...Object.fromEntries(
      ADVISOR_PROMPT_FIELDS.filter((field) => template[field] !== undefined).map((field) => [
        field,
        renderVersionPromptTemplate(
          template[field]!,
          advisorValues,
          field,
          new Set(ADVISOR_RUNTIME_PLACEHOLDERS[field]),
        ),
      ]),
    ),
  };
}

/** Optionale Platzhalter, die erst der Runner mit Laufzeitwissen füllt; hier bleiben sie literal. */
const DEFERRED_PLACEHOLDERS = new Set<string>(RUNTIME_PLACEHOLDERS);

function renderVersionPromptTemplate(
  template: string,
  values: Record<string, string>,
  label: string,
  deferred: ReadonlySet<string> = DEFERRED_PLACEHOLDERS,
): string {
  const placeholders = [...template.matchAll(/\{\{([A-Z_]+)\}\}/g)].map((match) => match[1]);
  const unknown = [
    ...new Set(placeholders.filter((name) => values[name] === undefined && !deferred.has(name))),
  ];
  if (unknown.length) {
    throw new Error(`Prompt ${label} enthält unbekannte Platzhalter: ${unknown.join(", ")}`);
  }
  let rendered = template;
  for (const [name, value] of Object.entries(values)) {
    rendered = rendered.replaceAll(`{{${name}}}`, () => value);
  }
  return rendered;
}

export function buildExecutionRetryPrompt(
  options: {
    error: string;
    currentFiles: string;
  },
  template: string,
): string {
  return renderVersionPromptTemplate(
    template,
    { ERROR: fatalErrorExcerpt(options.error, 6000), CURRENT_FILES: options.currentFiles },
    "retryStatic",
  );
}

export function buildAssertionRetryPrompt(
  options: {
    failures: string[];
    currentFiles: string;
  },
  template: string,
): string {
  return renderVersionPromptTemplate(
    template,
    {
      FAILURES: fatalErrorExcerpt(options.failures.join("\n\n"), 6000),
      CURRENT_FILES: options.currentFiles,
    },
    "retryAssertion",
  );
}
import * as fs from "node:fs";
import {
  CONVERSATION_PROMPT_FIELDS,
  RUNTIME_PLACEHOLDERS,
} from "../../experiment-core/src/migration-task.js";
import { fatalErrorExcerpt } from "../../experiment-core/src/error-excerpt.js";
import {
  ADVISOR_PROMPT_FIELDS,
  ADVISOR_RUNTIME_PLACEHOLDERS,
} from "../../experiment-core/src/migration-strategy.js";
import { renderFileBlocks } from "../../experiment-core/src/test-visibility.js";
