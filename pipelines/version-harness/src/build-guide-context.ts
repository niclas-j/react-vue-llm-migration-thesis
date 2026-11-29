/** Erzeugt den eingefrorenen V1-Guide-Core mechanisch aus dem offiziellen Vue-Repository. */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { harnessTempBase } from "../../experiment-core/src/infrastructure.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(HERE, "..");
const REPOSITORY = "https://github.com/vuejs/v3-migration-guide.git";
const COMMIT = "0deb64017c39bcc50787b25596783b9825e956a4";
const CONTEXT_ID = "vue3-migration-guide-core-v1";

interface SectionSelection {
  heading: string;
  includeChildren?: boolean;
}

interface SnippetSpec {
  id: string;
  title: string;
  file: string;
  sections?: SectionSelection[];
  matchingLines?: string[];
}

const SPECS: SnippetSpec[] = [
  {
    id: "guide-lifecycle",
    title: "Lifecycle option renames",
    file: "src/breaking-changes/index.md",
    matchingLines: ["The `destroyed` lifecycle", "The `beforeDestroy` lifecycle"],
  },
  {
    id: "guide-global-api",
    title: "Global API and application instance",
    file: "src/breaking-changes/global-api.md",
    sections: [
      { heading: "## A New Global API: `createApp`", includeChildren: false },
      { heading: "### `Vue.prototype` Replaced by `config.globalProperties`" },
      { heading: "### `Vue.extend` Removed" },
    ],
  },
  {
    id: "guide-global-api-treeshaking",
    title: "Global API treeshaking",
    file: "src/breaking-changes/global-api-treeshaking.md",
    sections: [{ heading: "## 3.x Syntax" }, { heading: "## Affected APIs" }],
  },
  {
    id: "guide-v-model",
    title: "Component v-model",
    file: "src/breaking-changes/v-model.md",
    sections: [
      { heading: "## Overview" },
      { heading: "## 2.x Syntax" },
      { heading: "## 3.x Syntax" },
      { heading: "## Migration Strategy" },
    ],
  },
  {
    id: "guide-emits",
    title: "Emits option",
    file: "src/breaking-changes/emits-option.md",
    sections: [
      { heading: "## Overview" },
      { heading: "## 3.x Behavior" },
      { heading: "## Migration Strategy" },
    ],
  },
  {
    id: "guide-slots",
    title: "Slots unification",
    file: "src/breaking-changes/slots-unification.md",
    sections: [
      { heading: "## Overview" },
      { heading: "## 2.x Syntax" },
      { heading: "## 3.x Syntax" },
      { heading: "## Migration Strategy" },
    ],
  },
  {
    id: "guide-listeners",
    title: "$listeners removal",
    file: "src/breaking-changes/listeners-removed.md",
    sections: [
      { heading: "## Overview" },
      { heading: "## 2.x Syntax" },
      { heading: "## 3.x Syntax" },
      { heading: "## Migration Strategy" },
    ],
  },
  {
    id: "guide-attrs",
    title: "$attrs class and style behavior",
    file: "src/breaking-changes/attrs-includes-class-style.md",
    sections: [
      { heading: "## Overview" },
      { heading: "## 2.x Behavior" },
      { heading: "## 3.x Behavior" },
      { heading: "## Migration Strategy" },
    ],
  },
  {
    id: "guide-render-function",
    title: "Render function API",
    file: "src/breaking-changes/render-function-api.md",
    sections: [
      { heading: "## Overview" },
      { heading: "## Render Function Argument" },
      { heading: "## VNode Props Format" },
      { heading: "## Registered Component" },
    ],
  },
  {
    id: "guide-custom-directives",
    title: "Custom directives",
    file: "src/breaking-changes/custom-directives.md",
    sections: [
      { heading: "## Overview" },
      { heading: "## 2.x Syntax" },
      { heading: "## 3.x Syntax" },
    ],
  },
];

const digest = (text: string): string => crypto.createHash("sha256").update(text).digest("hex");

function extractSection(document: string, selection: SectionSelection): string {
  const lines = document.split("\n");
  const start = lines.findIndex((line) => line.trim() === selection.heading);
  if (start < 0) throw new Error(`Überschrift fehlt: ${selection.heading}`);
  const level = selection.heading.match(/^#+/)?.[0].length ?? 0;
  let end = lines.length;
  for (let index = start + 1; index < lines.length; index++) {
    const nextLevel = lines[index].match(/^(#+)\s/)?.[1].length;
    if (nextLevel && (selection.includeChildren === false || nextLevel <= level)) {
      end = index;
      break;
    }
  }
  return lines.slice(start, end).join("\n").trim();
}

function extractSnippet(repo: string, spec: SnippetSpec): string {
  const document = fs.readFileSync(path.join(repo, spec.file), "utf8");
  if (spec.sections)
    return spec.sections.map((section) => extractSection(document, section)).join("\n\n");
  const lines = spec.matchingLines!.map((marker) => {
    const matches = document.split("\n").filter((line) => line.includes(marker));
    if (matches.length !== 1)
      throw new Error(`Marker nicht eindeutig (${matches.length}): ${marker}`);
    return matches[0].trim();
  });
  return lines.join("\n");
}

function main(): void {
  const temp = fs.mkdtempSync(path.join(harnessTempBase(), "vue-migration-guide-"));
  const repo = path.join(temp, "repo");
  fs.mkdirSync(repo);
  execFileSync("git", ["init", "--quiet"], { cwd: repo });
  execFileSync("git", ["remote", "add", "origin", REPOSITORY], { cwd: repo });
  execFileSync("git", ["fetch", "--quiet", "--depth=1", "origin", COMMIT], { cwd: repo });
  execFileSync("git", ["checkout", "--quiet", "--detach", "FETCH_HEAD"], { cwd: repo });
  const resolved = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: repo,
    encoding: "utf8",
  }).trim();
  if (resolved !== COMMIT) throw new Error(`Falscher Source-Commit: ${resolved}`);

  const snippets = SPECS.map((spec) => ({ ...spec, content: extractSnippet(repo, spec) }));
  const blocks = snippets.map(
    (snippet) =>
      `## [${snippet.id}] ${snippet.title}\n\n` +
      `Source: ${REPOSITORY.replace(/\.git$/, "")}/blob/${COMMIT}/${snippet.file}\n\n` +
      snippet.content,
  );
  const content =
    `# Official Vue 2 to Vue 3 migration context\n\n` +
    `The following excerpts are an immutable reference from the official Vue migration guide. ` +
    `Apply only passages relevant to the supplied code and preserve its tested behavior and public API.\n\n` +
    blocks.join("\n\n---\n\n") +
    "\n";
  const outputDir = path.join(PKG_ROOT, "contexts", CONTEXT_ID);
  fs.mkdirSync(outputDir, { recursive: true });
  fs.writeFileSync(path.join(outputDir, "context.md"), content);
  const manifest = {
    schemaVersion: "version-context-v1",
    id: CONTEXT_ID,
    contentFile: "context.md",
    contentSha256: digest(content),
    retrievedAt: "2026-07-14",
    source: { repository: REPOSITORY.replace(/\.git$/, ""), commit: COMMIT },
    snippets: snippets.map((snippet) => ({
      id: snippet.id,
      title: snippet.title,
      sourceFile: snippet.file,
      sourceUrl: `${REPOSITORY.replace(/\.git$/, "")}/blob/${COMMIT}/${snippet.file}`,
      sha256: digest(snippet.content),
    })),
    statistics: {
      bytes: Buffer.byteLength(content),
      words: content.trim().split(/\s+/).length,
      snippets: snippets.length,
    },
  };
  fs.writeFileSync(path.join(outputDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  console.error(
    `[context] ${CONTEXT_ID}: ${manifest.statistics.snippets} Snippets, ${manifest.statistics.words} Wörter, sha256=${manifest.contentSha256}`,
  );
}

main();
