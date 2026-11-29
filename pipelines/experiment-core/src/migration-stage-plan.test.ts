import { strict as assert } from "node:assert";
import { test } from "vitest";
import {
  bundleImportGraph,
  importSpecifiers,
  planMigrationStages,
  resolveWithinBundle,
} from "./migration-stage-plan.js";

function file(rel: string, content: string) {
  return { rel, content };
}

function chain(length: number) {
  return Array.from({ length }, (_, position) =>
    file(
      position === length - 1 ? "src/entry.ts" : `src/l${position}.ts`,
      position === 0 ? "export const x = 1;\n" : `import "./l${position - 1}";\n`,
    ),
  );
}

test("groups files by level and puts the entry last", () => {
  const stages = planMigrationStages({
    entryRel: "src/App.vue",
    maxStages: 4,
    files: [
      file("src/App.vue", 'import Card from "./Card.vue";\nimport { fmt } from "./format";\n'),
      file("src/Card.vue", 'import { fmt } from "./format";\nimport "./util";\n'),
      file("src/Badge.vue", 'import "./util";\n'),
      file("src/format.ts", "export const fmt = () => 1;\n"),
      file("src/util.ts", "export const u = 1;\n"),
    ],
  });

  assert.deepEqual(stages, [
    {
      index: 1,
      files: ["src/format.ts", "src/util.ts"],
      dependencies: [],
      users: ["src/App.vue", "src/Badge.vue", "src/Card.vue"],
    },
    {
      index: 2,
      files: ["src/Badge.vue", "src/Card.vue"],
      dependencies: ["src/format.ts", "src/util.ts"],
      users: ["src/App.vue"],
    },
    {
      index: 3,
      files: ["src/App.vue"],
      dependencies: ["src/Badge.vue", "src/Card.vue", "src/format.ts", "src/util.ts"],
      users: [],
    },
  ]);
});

test("the last stage depends on every earlier file, earlier stages only along the graph", () => {
  const stages = planMigrationStages({
    entryRel: "src/App.vue",
    maxStages: 4,
    files: [
      file("src/App.vue", 'import "./mid";\n'),
      file("src/mid.ts", 'import "./leaf";\n'),
      file("src/leaf.ts", "export const leaf = 1;\n"),
      file("src/test-utils.ts", "export const render = 1;\n"),
      file("src/Sibling.vue", 'import "./test-utils";\n'),
    ],
  });

  assert.deepEqual(
    stages.map((stage) => [stage.files, stage.dependencies]),
    [
      [["src/leaf.ts", "src/test-utils.ts"], []],
      [
        ["src/Sibling.vue", "src/mid.ts"],
        ["src/leaf.ts", "src/test-utils.ts"],
      ],
      [["src/App.vue"], ["src/Sibling.vue", "src/leaf.ts", "src/mid.ts", "src/test-utils.ts"]],
    ],
  );
  assert.deepEqual(stages[1].users, ["src/App.vue"]);

  const split = planMigrationStages({
    entryRel: "src/App.vue",
    maxStages: 4,
    files: [
      file("src/App.vue", 'import "./b";\n'),
      file("src/b.ts", 'import "./a";\n'),
      file("src/a.ts", "export const a = 1;\n"),
      file("src/free.ts", "export const free = 1;\n"),
    ],
  });
  assert.deepEqual(
    split.map((stage) => stage.dependencies),
    [[], ["src/a.ts"], ["src/a.ts", "src/b.ts", "src/free.ts"]],
  );
});

test("resolves an alias onto the bundle root", () => {
  const known = new Set(["components/ui/button.tsx", "lib/utils.ts", "index.ts"]);
  const aliases = [
    { prefix: "@/", target: "" },
    { prefix: "~", target: "" },
  ];

  assert.equal(
    resolveWithinBundle("@/components/ui/button", "app/page.tsx", known, aliases),
    "components/ui/button.tsx",
  );
  assert.equal(
    resolveWithinBundle("@/lib/utils.ts", "app/page.tsx", known, aliases),
    "lib/utils.ts",
  );
  assert.equal(resolveWithinBundle("~", "app/page.tsx", known, aliases), "index.ts");
  assert.equal(resolveWithinBundle("@/missing", "app/page.tsx", known, aliases), null);
});

test("resolves an alias hit without sub-path and a directory specifier onto the index", () => {
  const known = new Set(["__workspace__/packages/hooks/index.ts", "src/types/index.ts"]);
  const aliases = [{ prefix: "@scope/hooks", target: "__workspace__/packages/hooks" }];

  assert.equal(
    resolveWithinBundle("@scope/hooks", "form/src/item.vue", known, aliases),
    "__workspace__/packages/hooks/index.ts",
  );
  assert.equal(
    resolveWithinBundle("../types/", "src/app/state.ts", known, aliases),
    "src/types/index.ts",
  );
  assert.equal(resolveWithinBundle("..", "src/types/a.ts", known, aliases), null);
});

test("resolves the bare directory of an alias whose prefix ends in a slash", () => {
  const known = new Set(["src/hooks/index.ts", "src/hooks/useTheme.tsx", "src/db/index.ts"]);
  const aliases = [
    { prefix: "hooks/", target: "src/hooks" },
    { prefix: "db/", target: "src/db" },
  ];

  assert.equal(
    resolveWithinBundle("hooks", "src/test-utils.tsx", known, aliases),
    "src/hooks/index.ts",
  );
  assert.equal(
    resolveWithinBundle("hooks/useTheme", "src/test-utils.tsx", known, aliases),
    "src/hooks/useTheme.tsx",
  );
  assert.equal(
    resolveWithinBundle("db", "src/hooks/useTheme.tsx", known, aliases),
    "src/db/index.ts",
  );
  assert.equal(resolveWithinBundle("hooksmith", "src/test-utils.tsx", known, aliases), null);
  assert.equal(resolveWithinBundle("react", "src/test-utils.tsx", known, aliases), null);
});

test("a bare @ alias does not capture scoped packages", () => {
  const known = new Set(["src/a.ts", "scope/pkg.ts"]);
  const aliases = [{ prefix: "@", target: "src" }];

  assert.equal(resolveWithinBundle("@/a", "src/b.ts", known, aliases), "src/a.ts");
  assert.equal(resolveWithinBundle("@scope/pkg", "src/b.ts", known, aliases), null);
});

test("the plan follows an import over an alias onto the bundle root", () => {
  const stages = planMigrationStages({
    entryRel: "components/Tab.vue",
    maxStages: 4,
    aliases: [{ prefix: "@shell/", target: "" }],
    files: [
      file("components/Tab.vue", 'import "@shell/composables/useI18n";\n'),
      file("composables/useI18n.ts", 'import "@shell/plugins";\n'),
    ],
    passThroughFiles: [file("plugins/index.js", "export const i18n = 1;\n")],
  });

  assert.deepEqual(stages, [
    {
      index: 1,
      files: ["composables/useI18n.ts"],
      dependencies: [],
      users: ["components/Tab.vue"],
    },
    {
      index: 2,
      files: ["components/Tab.vue"],
      dependencies: ["composables/useI18n.ts"],
      users: [],
    },
  ]);
});

test("keeps a cycle in one stage", () => {
  const stages = planMigrationStages({
    entryRel: "src/App.vue",
    maxStages: 4,
    files: [
      file("src/App.vue", 'import { a } from "./a";\n'),
      file("src/a.ts", 'import { b } from "./b";\nexport const a = 1;\n'),
      file("src/b.ts", 'import { a } from "./a";\nimport "./leaf";\nexport const b = 1;\n'),
      file("src/leaf.ts", "export const leaf = 1;\n"),
    ],
  });

  assert.deepEqual(
    stages.map((stage) => stage.files),
    [["src/leaf.ts"], ["src/a.ts", "src/b.ts"], ["src/App.vue"]],
  );
});

test("puts the entry last even when the alphabet says otherwise", () => {
  const stages = planMigrationStages({
    entryRel: "src/a-entry.ts",
    maxStages: 4,
    files: [
      file("src/a-entry.ts", "export const entry = 1;\n"),
      file("src/z-free.ts", "export const z = 1;\n"),
    ],
  });

  assert.deepEqual(
    stages.map((stage) => stage.files),
    [["src/z-free.ts"], ["src/a-entry.ts"]],
  );
});

test("puts a bundle file that imports the entry into the last stage", () => {
  const stages = planMigrationStages({
    entryRel: "src/entry.ts",
    maxStages: 4,
    files: [
      file("src/entry.ts", 'import "./leaf";\n'),
      file("src/leaf.ts", "export const leaf = 1;\n"),
      file("src/wrapper.ts", 'import "./entry";\n'),
      file("src/outer.ts", 'import "./wrapper";\nimport "./leaf";\n'),
    ],
  });

  assert.deepEqual(
    stages.map((stage) => stage.files),
    [["src/leaf.ts"], ["src/entry.ts", "src/outer.ts", "src/wrapper.ts"]],
  );
  assert.deepEqual(stages[1].dependencies, ["src/leaf.ts"]);
  assert.deepEqual(stages[1].users, []);
});

test("merges the middle levels of a five-level chain down to maxStages", () => {
  const files = chain(6);
  const stagesOf = (maxStages: number) =>
    planMigrationStages({ entryRel: "src/entry.ts", maxStages, files }).map((stage) => stage.files);

  assert.deepEqual(stagesOf(6), [
    ["src/l0.ts"],
    ["src/l1.ts"],
    ["src/l2.ts"],
    ["src/l3.ts"],
    ["src/l4.ts"],
    ["src/entry.ts"],
  ]);
  assert.deepEqual(stagesOf(2), [
    ["src/l0.ts", "src/l1.ts", "src/l2.ts", "src/l3.ts", "src/l4.ts"],
    ["src/entry.ts"],
  ]);
  assert.deepEqual(stagesOf(3), [
    ["src/l0.ts"],
    ["src/l1.ts", "src/l2.ts", "src/l3.ts", "src/l4.ts"],
    ["src/entry.ts"],
  ]);
  assert.deepEqual(stagesOf(4), [
    ["src/l0.ts"],
    ["src/l1.ts", "src/l2.ts"],
    ["src/l3.ts", "src/l4.ts"],
    ["src/entry.ts"],
  ]);
  assert.deepEqual(stagesOf(5), [
    ["src/l0.ts"],
    ["src/l1.ts", "src/l2.ts"],
    ["src/l3.ts"],
    ["src/l4.ts"],
    ["src/entry.ts"],
  ]);
});

test("a merged stage does not list its own files as dependencies", () => {
  const stages = planMigrationStages({ entryRel: "src/entry.ts", maxStages: 3, files: chain(5) });

  assert.deepEqual(stages[1].files, ["src/l1.ts", "src/l2.ts", "src/l3.ts"]);
  assert.deepEqual(stages[1].dependencies, ["src/l0.ts"]);
  assert.deepEqual(stages[1].users, ["src/entry.ts"]);
});

test("plans a single file as one stage", () => {
  assert.deepEqual(
    planMigrationStages({
      entryRel: "src/useX.ts",
      maxStages: 4,
      files: [file("src/useX.ts", 'import { ref } from "vue";\n')],
    }),
    [{ index: 1, files: ["src/useX.ts"], dependencies: [], users: [] }],
  );
});

test("ignores bare modules and counts re-exports and dynamic imports as edges", () => {
  const files = [
    file(
      "src/index.ts",
      'import { ref } from "vue";\nimport React from "react";\n' +
        'export * from "./reexport";\nconst lazy = () => import("./dynamic");\n',
    ),
    file("src/reexport.ts", 'export { x } from "@/deep/x";\n'),
    file("src/dynamic.ts", "export const d = 1;\n"),
    file("src/deep/x.ts", "export const x = 1;\n"),
  ];
  const aliases = [{ prefix: "@/", target: "src" }];

  assert.deepEqual(importSpecifiers(files[0].content), ["vue", "react", "./reexport", "./dynamic"]);
  assert.deepEqual(
    bundleImportGraph({ entryRel: "src/index.ts", files, aliases }).get("src/index.ts"),
    ["src/dynamic.ts", "src/reexport.ts"],
  );
  assert.deepEqual(
    planMigrationStages({ entryRel: "src/index.ts", files, aliases, maxStages: 4 }).map(
      (stage) => stage.files,
    ),
    [["src/deep/x.ts", "src/dynamic.ts"], ["src/reexport.ts"], ["src/index.ts"]],
  );
});

test("is deterministic regardless of the input order", () => {
  const files = [
    file("src/App.vue", 'import "./b";\nimport "./a";\n'),
    file("src/b.ts", 'import "./c";\n'),
    file("src/a.ts", 'import "./c";\n'),
    file("src/c.ts", "export const c = 1;\n"),
  ];
  const plan = (input: typeof files) =>
    planMigrationStages({ entryRel: "src/App.vue", maxStages: 4, files: input });

  assert.deepEqual(plan(files), plan([...files].reverse()));
  assert.deepEqual(plan(files), plan(files));
});

test("rejects a missing entry and an invalid stage cap", () => {
  assert.throws(
    () => planMigrationStages({ entryRel: "src/missing.ts", maxStages: 4, files: chain(2) }),
    /entry file missing/,
  );
  assert.throws(
    () => planMigrationStages({ entryRel: "src/entry.ts", maxStages: 1, files: chain(2) }),
    /maxStages/,
  );
});

test("an import through a pass-through file is a dependency between the staged files", () => {
  const files = [
    file("src/A.vue", 'import "./helper";\n'),
    file("src/B.ts", "export const b = 1;\n"),
  ];
  const passThroughFiles = [file("src/helper.js", 'import "./B";\n')];

  assert.deepEqual(planMigrationStages({ entryRel: "src/A.vue", maxStages: 4, files }), [
    { index: 1, files: ["src/B.ts"], dependencies: [], users: [] },
    { index: 2, files: ["src/A.vue"], dependencies: ["src/B.ts"], users: [] },
  ]);
  assert.deepEqual(
    planMigrationStages({ entryRel: "src/A.vue", maxStages: 4, files, passThroughFiles }),
    [
      { index: 1, files: ["src/B.ts"], dependencies: [], users: ["src/A.vue"] },
      { index: 2, files: ["src/A.vue"], dependencies: ["src/B.ts"], users: [] },
    ],
  );
});

test("follows a chain through two pass-through files and resolves aliases in them", () => {
  const stages = planMigrationStages({
    entryRel: "src/A.vue",
    maxStages: 4,
    aliases: [{ prefix: "@/", target: "src" }],
    files: [
      file("src/A.vue", 'import "@/mixins/h1";\n'),
      file("src/B.ts", 'import "./C";\n'),
      file("src/C.ts", "export const c = 1;\n"),
    ],
    passThroughFiles: [
      file("src/mixins/h1.js", 'import "@/utils/h2";\n'),
      file("src/utils/h2.js", 'import "../B";\n'),
    ],
  });

  assert.deepEqual(stages, [
    { index: 1, files: ["src/C.ts"], dependencies: [], users: ["src/B.ts"] },
    { index: 2, files: ["src/B.ts"], dependencies: ["src/C.ts"], users: ["src/A.vue"] },
    { index: 3, files: ["src/A.vue"], dependencies: ["src/B.ts", "src/C.ts"], users: [] },
  ]);
});

test("terminates on a cycle among pass-through files and keeps the edge behind it", () => {
  const options = {
    entryRel: "src/A.vue",
    files: [file("src/A.vue", 'import "./h1";\n'), file("src/B.ts", "export const b = 1;\n")],
    passThroughFiles: [
      file("src/h1.js", 'import "./h2";\n'),
      file("src/h2.js", 'import "./h1";\nimport "./B";\n'),
    ],
  };

  assert.deepEqual(bundleImportGraph(options).get("src/A.vue"), ["src/B.ts"]);
  assert.deepEqual(
    planMigrationStages({ ...options, maxStages: 4 }).map((stage) => stage.files),
    [["src/B.ts"], ["src/A.vue"]],
  );
});

test("a cycle that closes only through a pass-through file is one component", () => {
  const options = {
    entryRel: "src/App.vue",
    files: [
      file("src/App.vue", 'import "./A";\n'),
      file("src/A.ts", 'import "./h";\n'),
      file("src/B.ts", 'import "./A";\nimport "./leaf";\n'),
      file("src/leaf.ts", "export const leaf = 1;\n"),
    ],
    passThroughFiles: [file("src/h.js", 'import "./B";\n')],
  };

  assert.deepEqual(
    planMigrationStages({ ...options, maxStages: 4 }).map((stage) => stage.files),
    [["src/leaf.ts"], ["src/A.ts", "src/B.ts"], ["src/App.vue"]],
  );
  // A staged file that reaches itself through a pass-through file gets no self-edge.
  assert.deepEqual(
    bundleImportGraph({
      entryRel: "src/A.ts",
      files: [file("src/A.ts", 'import "./h";\n')],
      passThroughFiles: [file("src/h.js", 'import "./A";\n')],
    }).get("src/A.ts"),
    [],
  );
});

test("the entry stage includes a file that depends on the entry only through a pass-through file", () => {
  const options = {
    entryRel: "src/entry.ts",
    maxStages: 4,
    files: [
      file("src/entry.ts", 'import "./leaf";\n'),
      file("src/leaf.ts", "export const leaf = 1;\n"),
      file("src/wrapper.ts", 'import "./registry";\n'),
    ],
  };
  const stagesOf = (passThroughFiles?: ReturnType<typeof file>[]) =>
    planMigrationStages({ ...options, passThroughFiles }).map((stage) => stage.files);

  assert.deepEqual(stagesOf(), [["src/leaf.ts", "src/wrapper.ts"], ["src/entry.ts"]]);
  assert.deepEqual(stagesOf([file("src/registry.js", 'import "./entry";\n')]), [
    ["src/leaf.ts"],
    ["src/entry.ts", "src/wrapper.ts"],
  ]);
});

test("pass-through files without a path between staged files leave the plan unchanged", () => {
  const options = {
    entryRel: "src/App.vue",
    maxStages: 4,
    files: [
      file("src/App.vue", 'import Card from "./Card.vue";\nimport "./plain";\n'),
      file("src/Card.vue", 'import "./plain";\n'),
    ],
  };

  assert.deepEqual(
    planMigrationStages({
      ...options,
      passThroughFiles: [file("src/plain.js", "export const plain = 1;\n")],
    }),
    planMigrationStages(options),
  );
});
