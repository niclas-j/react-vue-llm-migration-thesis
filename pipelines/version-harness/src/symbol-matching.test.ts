import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "vitest";
import {
  createBeforeFileIndex,
  findBefore,
  gitRenamePairs,
  isCodeComponent,
  parseRenameStatus,
} from "./symbol-matching.js";

function fixture(files: Record<string, string>): {
  root: string;
  index: ReturnType<typeof createBeforeFileIndex>;
} {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vh-matching-"));
  for (const [relative, content] of Object.entries(files)) {
    const absolute = path.join(root, relative);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, content);
  }
  const paths = Object.keys(files);
  return { root, index: createBeforeFileIndex(root, paths, paths) };
}

test("paart JSON nur mit JSON", () => {
  const { root, index } = fixture({ "src/app-config.ts": "export const config = {};\n" });
  try {
    assert.deepEqual(findBefore("src/app-config.json", [], index), {
      rel: null,
      method: "none",
      ambiguous: false,
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("disambiguiert gleiche Basisnamen über den eindeutigen Elternpfad", () => {
  const { root, index } = fixture({
    "examples/todomvc/components/App.vue": "<script>export default { name: 'App' }</script>\n",
    "examples/chat/components/App.vue": "<script>export default { name: 'App' }</script>\n",
  });
  try {
    assert.deepEqual(findBefore("examples/classic/todomvc/components/App.vue", ["App"], index), {
      rel: "examples/todomvc/components/App.vue",
      method: "same-basename",
      ambiguous: false,
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("erkennt eindeutige Umbenennungen über gemeinsame Exporte", () => {
  const { root, index } = fixture({
    "src/utils/routeMapper.ts": "export interface IMapper {}\nexport default {};\n",
    "src/other/constants.ts": "export const OTHER = 1;\n",
  });
  try {
    assert.deepEqual(
      findBefore("src/utils/useRouteMapper.ts", ["IMapper", "useRouteMapper"], index),
      {
        rel: "src/utils/routeMapper.ts",
        method: "export-name",
        ambiguous: false,
      },
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("paart eine eindeutige JS-Komponente mit ihrem Vue-SFC-Nachfolger", () => {
  const { root, index } = fixture({
    "src/h5-audio-controls.js":
      "export default { name: 'h5-audio-controls', template: '<div />' };\n",
    "src/index.js": "export default {};\n",
  });
  try {
    assert.deepEqual(findBefore("src/components/H5AudioControls.vue", [], index), {
      rel: "src/h5-audio-controls.js",
      method: "component-identity",
      ambiguous: false,
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("paart mehrdeutige JS-/SFC-Komponentenidentitäten nicht heuristisch", () => {
  const { root, index } = fixture({
    "src/legacy/h5-audio-controls.js":
      "export default { name: 'h5-audio-controls', template: '<div />' };\n",
    "src/other/H5AudioControls.ts": "export default { render() { return null; } };\n",
  });
  try {
    assert.deepEqual(findBefore("src/components/H5AudioControls.vue", [], index), {
      rel: null,
      method: "component-identity",
      ambiguous: true,
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("paart eine gleichnamige Utility-Datei nicht mit einem Vue-SFC", () => {
  const { root, index } = fixture({
    "src/legacy/Button.ts": "export const formatButton = () => 'button';\n",
  });
  try {
    assert.deepEqual(findBefore("src/components/Button.vue", [], index), {
      rel: null,
      method: "none",
      ambiguous: false,
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("paart eine benannt exportierte defineComponent-Komponente mit einem Vue-SFC", () => {
  const { root, index } = fixture({
    "src/legacy/Button.ts":
      "import { defineComponent } from 'vue'; export const Button = defineComponent({ props: ['label'] });\n",
  });
  try {
    assert.deepEqual(findBefore("src/components/Button.vue", [], index), {
      rel: "src/legacy/Button.ts",
      method: "component-identity",
      ambiguous: false,
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("indexiert den lokalen Namen einer Default-Deklaration nicht als Named Export", () => {
  const { root, index } = fixture({
    "src/old.ts": "export default class Shared {}\n",
  });
  try {
    assert.deepEqual(findBefore("src/new.ts", ["Shared"], index), {
      rel: null,
      method: "none",
      ambiguous: false,
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("paart normalisierte Komponentenidentitäten auch innerhalb derselben Dateiklasse", () => {
  const { root, index } = fixture({
    "src/components/svg-map.vue": "<template><svg /></template>\n",
    "src/legacy/av-bars.js": "export default { props: {}, data() { return {}; } };\n",
  });
  try {
    assert.deepEqual(findBefore("src/components/SvgMap.vue", [], index), {
      rel: "src/components/svg-map.vue",
      method: "component-identity",
      ambiguous: false,
    });
    assert.deepEqual(findBefore("src/lib/AVBars.ts", [], index, true), {
      rel: "src/legacy/av-bars.js",
      method: "component-identity",
      ambiguous: false,
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("erkennt `export default <Bezeichner>` als Code-Komponente", () => {
  assert.equal(
    isCodeComponent(
      "const AvBars = { props: {}, data() { return {}; } };\nexport default AvBars;\n",
      "AvBars.js",
    ),
    true,
  );
  assert.equal(
    isCodeComponent(
      "const AvBars = { props: {}, render(h) { return h('div'); } };\nexport { AvBars as default };\n",
      "AvBars.js",
    ),
    true,
  );
  assert.equal(
    isCodeComponent("const config = { url: '' };\nexport default config;\n", "config.js"),
    false,
  );
  const { root, index } = fixture({
    "src/components/AvBars.js":
      "const AvBars = { props: {}, data() { return {}; } };\nexport default AvBars;\n",
  });
  try {
    assert.deepEqual(findBefore("src/components/AVBars.vue", [], index), {
      rel: "src/components/AvBars.js",
      method: "component-identity",
      ambiguous: false,
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("parst Git-Umbenennungen aus --name-status -z", () => {
  assert.deepEqual(
    parseRenameStatus(
      [
        "R055",
        "src/StatusTag.vue",
        "src/GStatusTag.vue",
        "M",
        "src/a.ts",
        "C080",
        "src/b.ts",
        "src/c.ts",
        "",
      ].join("\0"),
    ),
    new Map([["src/GStatusTag.vue", "src/StatusTag.vue"]]),
  );
});

test("liest Umbenennungen zwischen den Commits zweier Worktrees", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vh-rename-"));
  const repo = path.join(root, "after");
  const before = path.join(root, "before");
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-C", cwd, ...args], { stdio: ["ignore", "pipe", "ignore"] });
  const body = Array.from({ length: 20 }, (_, i) => `  <li>row ${i}</li>`).join("\n");
  try {
    fs.mkdirSync(path.join(repo, "frontend/src"), { recursive: true });
    fs.mkdirSync(path.join(repo, "docs"), { recursive: true });
    git(repo, "init", "-q");
    fs.writeFileSync(
      path.join(repo, "frontend/src/StatusTag.vue"),
      `<template>\n${body}\n</template>\n`,
    );
    fs.writeFileSync(path.join(repo, "docs/old.md"), `${body}\n`);
    git(repo, "add", "-A");
    git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "before");
    git(repo, "worktree", "add", "-q", "--detach", before, "HEAD");
    git(repo, "mv", "frontend/src/StatusTag.vue", "frontend/src/GStatusTag.vue");
    git(repo, "mv", "docs/old.md", "docs/new.md");
    git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "after");

    assert.deepEqual(
      gitRenamePairs(repo, before, "frontend"),
      new Map([["frontend/src/GStatusTag.vue", "frontend/src/StatusTag.vue"]]),
    );
    assert.equal(gitRenamePairs(repo, before).size, 2);
    assert.deepEqual(gitRenamePairs(repo, path.join(root, "missing")), new Map());
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("ordnet Git-Umbenennungen nach exaktem Pfad und gleichem Stamm ein", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vh-matching-"));
  const files: Record<string, string> = {
    "src/StatusTag.vue": "<template><span /></template>\n",
    "src/Other.vue": "<template><div /></template>\n",
    "src/Keep.vue": "<template><b /></template>\n",
    "src/Keep.ts": "export const keep = 1;\n",
  };
  for (const [relative, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
    fs.writeFileSync(path.join(root, relative), content);
  }
  try {
    const paths = Object.keys(files);
    const index = createBeforeFileIndex(root, paths, paths, {
      gitRenames: new Map([
        ["src/GStatusTag.vue", "src/StatusTag.vue"],
        ["src/Keep.vue", "src/Other.vue"],
        ["src/Gone.vue", "src/NotIndexed.vue"],
      ]),
    });
    assert.deepEqual(findBefore("src/GStatusTag.vue", [], index), {
      rel: "src/StatusTag.vue",
      method: "git-rename",
      ambiguous: false,
    });
    assert.equal(findBefore("src/Keep.vue", [], index).method, "exact-path");
    assert.equal(findBefore("src/Gone.vue", [], index).method, "none");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("paart die einzige umbenannte Komponente eines Verzeichnisses, mehrdeutige nicht", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vh-matching-"));
  const files: Record<string, string> = {
    "packages/simplebar-vue/index.vue": "<template><div /></template>\n",
    "packages/simplebar-vue/utils.js": "export const x = 1;\n",
    "packages/other/Old.vue": "<template><div /></template>\n",
  };
  for (const [relative, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
    fs.writeFileSync(path.join(root, relative), content);
  }
  try {
    const paths = Object.keys(files);
    const index = createBeforeFileIndex(root, [], paths, {
      afterFiles: [
        { rel: "packages/simplebar-vue/component.js", isComponent: true },
        { rel: "packages/simplebar-vue/helpers.js", isComponent: false },
        { rel: "packages/other/First.vue", isComponent: true },
        { rel: "packages/other/Second.vue", isComponent: true },
      ],
    });
    assert.deepEqual(findBefore("packages/simplebar-vue/component.js", [], index, true), {
      rel: "packages/simplebar-vue/index.vue",
      method: "directory-rename",
      ambiguous: false,
    });
    assert.deepEqual(findBefore("packages/other/First.vue", [], index), {
      rel: null,
      method: "none",
      ambiguous: false,
    });
    assert.deepEqual(findBefore("packages/simplebar-vue/helpers.js", [], index), {
      rel: null,
      method: "none",
      ambiguous: false,
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("wertet Kommentare und Strings nicht als Exporte aus", () => {
  const { root, index } = fixture({
    "src/unrelated.ts": "// export const Shared = 1\nconst example = 'export const Shared = 1';\n",
  });
  try {
    assert.deepEqual(findBefore("src/renamed.ts", ["Shared"], index), {
      rel: null,
      method: "none",
      ambiguous: false,
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
