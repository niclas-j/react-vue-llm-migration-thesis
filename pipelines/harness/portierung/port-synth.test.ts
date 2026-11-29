import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { codeSha256 } from "../../experiment-core/src/test-synthesis.js";
import { sha256Bytes } from "../../experiment-core/src/fs.js";
import type { BundleContext } from "../shared/bundle.js";
import { Logger } from "../shared/io.js";
import { STANDARD_TEST_TRANSFORMS } from "../shared/test-transforms.js";
import type { BudgetAResult, C2Result, PortExtras } from "./port.js";
import {
  diffSnapshots,
  fixtureLlm,
  portSynthTask,
  readSynthesisInput,
  selectReferencePorts,
  snapshotSha256,
  snapshotTree,
  SYNTH_C4_OPTIONS,
  SYNTH_PORT_PROMPT_VERSION,
  SYNTH_PORT_RESULT_FILE,
  SYNTH_PORT_STATUSES,
  SYNTH_PORT_TRANSFORMS,
  SYNTH_TESTCODE_SIGNATURES,
  synthPortRules,
  twinPath,
  type SynthPortDeps,
} from "./port-synth.js";
import { NICHT_PORTIERBAR_GRUENDE } from "./nicht-portierbar.js";

const SEAL_ID = "acme__counter__useCounter__vue-to-react";
const SYNTH_REL = "src/useCounter.synth.test.ts";
const SYNTH_TARGET = "src/useCounter.synth.test.tsx";
const ORIGINAL_SOURCE =
  'import { useCounter } from "./useCounter";\ntest("zählt", () => expect(useCounter().count).toBe(0));\n';
const ORIGINAL_TARGET = ORIGINAL_SOURCE.replace("zählt", "zählt (React)");
const SYNTH_SOURCE =
  'import { useCounter } from "./useCounter";\ntest("erhöht", () => expect(useCounter().step).toBe(1));\n';
const SYNTH_PORT = `// portiert\n${SYNTH_SOURCE}`;
const HELPER = "export const wrap = (value: number) => value;\n";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function write(root: string, rel: string, content: string): void {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function setup(extraScaffold: Record<string, string> = {}, synthSource = SYNTH_SOURCE) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "port-synth-"));
  roots.push(root);
  const sealDir = path.join(root, "bundle", "seals", SEAL_ID);
  write(
    sealDir,
    "meta.json",
    JSON.stringify({
      artifactId: "S1:src/useCounter.ts#useCounter",
      sourceFramework: "vue",
      targetFramework: "react",
      direction: "vue->react",
      stufe: "S1",
      aliases: [],
      provenance: { packageRoot: "." },
    }),
  );
  write(sealDir, "entry.json", JSON.stringify({ file: "src/useCounter.ts", symbol: "useCounter" }));
  write(sealDir, "freeze.json", JSON.stringify({ sealId: SEAL_ID, gateVersion: "v9" }));
  write(
    sealDir,
    "closure/src/useCounter.ts",
    'import { ref } from "vue";\nexport function useCounter() {\n  return { count: ref(0).value, step: 1 };\n}\n',
  );
  write(sealDir, "tests/src/useCounter.test.ts", ORIGINAL_SOURCE);
  write(sealDir, "tests/src/helpers.ts", HELPER);
  write(sealDir, "raw/portierung/llm/01.json", "{}");
  const scaffold: Record<string, string> = {
    "package.json": JSON.stringify({ name: "scaffold", devDependencies: {} }),
    "vite.config.ts": "export default {};\n",
    "src/useCounter.ts": "export const useCounter: any = (..._a: any[]) => undefined;\n",
    "src/useCounter.test.tsx": ORIGINAL_TARGET,
    "src/helpers.tsx": HELPER,
    ...extraScaffold,
  };
  for (const [rel, content] of Object.entries(scaffold))
    write(sealDir, `target_scaffold/${rel}`, content);
  const record = {
    lineageId: "og:case:001",
    benchmarkId: "case",
    origin: "original",
    focalSymbolId: "useCounter",
  };
  write(
    sealDir,
    "test-contract.json",
    JSON.stringify({
      schemaVersion: "test-contract-v1",
      visibility: "visible",
      records: [
        {
          ...record,
          testId: "og:case:001:source",
          side: "source",
          transformation: "none",
          parentTestId: null,
          artifact: "tests/src/useCounter.test.ts",
          testSha256: codeSha256(ORIGINAL_SOURCE),
          visibilityToMigration: "visible",
        },
        {
          ...record,
          testId: "og:case:001:target",
          side: "target",
          transformation: "framework-ported",
          parentTestId: "og:case:001:source",
          artifact: "target_scaffold/src/useCounter.test.tsx",
          testSha256: codeSha256(ORIGINAL_TARGET),
          visibilityToMigration: "hidden",
        },
      ],
    }),
  );
  const synthesis = path.join(root, "synthesis");
  write(synthesis, `${SEAL_ID}/useCounter.synth.test.ts`, synthSource);
  write(
    synthesis,
    `${SEAL_ID}/manifest.json`,
    JSON.stringify({
      schemaVersion: "test-synthesis-candidate-manifest-v1",
      sealId: SEAL_ID,
      direction: "vue->react",
      status: "passed",
      sourceTestPath: SYNTH_REL,
      candidate: {
        executionPath: SYNTH_REL,
        artifact: "useCounter.synth.test.ts",
        sha256: sha256Bytes(synthSource),
      },
      generator: { model: "synth-modell" },
    }),
  );
  return { root, sealDir, synthesis };
}

const c2Ok = (): C2Result =>
  ({
    ok: true,
    ranTests: 1,
    failedAgainstStub: 1,
    sensitiveFailures: 1,
    execError: false,
    assertionFailures: 1,
    sensitivityRatio: 1,
    perTestSensitivity: [
      { file: SYNTH_TARGET, title: "erhöht", statusAgainstStub: "failed", sensitive: true },
    ],
    testcodeFailures: [],
    testExecution: {},
  }) as unknown as C2Result;

interface PortCall {
  targets: string[];
  fixedHelpers: string[];
  otherTestTargets: string[];
  label: string;
}

interface RunOptions {
  sideEffect?: (ctx: BundleContext) => void;
  port?: string;
  c2?: () => C2Result;
  extras?: PortExtras[];
  c2Signatures?: unknown[];
}

function deps(calls: PortCall[], options: RunOptions = {}): Partial<SynthPortDeps> {
  const sideEffect = options.sideEffect ?? (() => undefined);
  return {
    setupNodeModules: () => true,
    typecheck: async () => ({ ok: true, stderr: "" }),
    c2StubFail: (_ctx, _logger, _files, signatures) => {
      options.c2Signatures?.push(signatures);
      return (options.c2 ?? c2Ok)();
    },
    portTests: async (ctx, llm, _logger, capN, capM, ports, label, fixed, others, extras) => {
      if (extras) options.extras?.push(extras);
      calls.push({
        targets: (ports ?? []).map((port) => port.target),
        fixedHelpers: (fixed ?? []).map((helper) => helper.target),
        otherTestTargets: [...(others ?? [])],
        label: label ?? "",
      });
      const code = await llm("system", "prompt", `${label}#1`);
      for (const port of ports ?? []) write(ctx.scaffold, port.target, code);
      sideEffect(ctx);
      return {
        usedN: 1,
        usedM: 1,
        nSaturated: capN <= 1,
        mSaturated: capM <= 1,
        rounds: [],
        ported: true,
        testExecutions: [],
      } as BudgetAResult;
    },
  };
}

async function run(
  env: ReturnType<typeof setup>,
  calls: PortCall[],
  sideEffectOrOptions?: ((ctx: BundleContext) => void) | RunOptions,
) {
  const options: RunOptions =
    typeof sideEffectOrOptions === "function"
      ? { sideEffect: sideEffectOrOptions }
      : (sideEffectOrOptions ?? {});
  const lookup = readSynthesisInput(env.synthesis, SEAL_ID);
  if (lookup.kind !== "input") throw new Error("Synthese-Eingabe erwartet");
  return portSynthTask({
    sealDir: env.sealDir,
    synth: lookup.input,
    workRoot: path.join(env.root, "work"),
    outRoot: path.join(env.root, "out"),
    cacheRoot: path.join(env.root, "cache"),
    llm: fixtureLlm(options.port ?? SYNTH_PORT),
    logger: new Logger(),
    capN: 20,
    capM: 10,
    provenance: { provider: "fixture", model: "fixture", config: {} },
    deps: deps(calls, options),
  });
}

describe("Synth-Port auf bestehende Seals", () => {
  it("portiert nur den Zusatztest und lässt den Seal unverändert", async () => {
    const env = setup();
    const before = snapshotSha256(snapshotTree(env.sealDir));
    const calls: PortCall[] = [];

    const result = await run(env, calls);

    expect(result.status).toBe("ported");
    expect(snapshotSha256(snapshotTree(env.sealDir))).toBe(before);
    expect(result.hashes.sealTreeBefore).toBe(before);
    expect(result.hashes.sealTreeAfter).toBe(before);
    expect(calls).toEqual([
      {
        targets: [SYNTH_TARGET],
        fixedHelpers: ["src/helpers.tsx"],
        otherTestTargets: ["src/useCounter.test.tsx", "src/helpers.tsx"],
        label: "portierung-syn",
      },
    ]);
    expect(result.targetTestRel).toBe(SYNTH_TARGET);
    expect(result.gates.c3?.portedNumTests).toBe(1);
    expect(result.gates.scaffoldInvariance).toMatchObject({ ok: true, deviations: [] });
    expect(result.c2Sensitivity.map((test) => test.sensitive)).toEqual([true]);
    expect(result.contractRecords?.source).toMatchObject({
      origin: "synthesized",
      side: "source",
      artifact: `tests/${SYNTH_REL}`,
    });
    expect(result.contractRecords?.target.artifact).toBe(`target_scaffold/${SYNTH_TARGET}`);
    expect(result.provenance.promptSha256?.system).toBe(sha256Bytes("system"));
    expect(result.provenance.synthesisGenerator).toEqual({ model: "synth-modell" });

    const outDir = path.join(env.root, "out", SEAL_ID);
    expect(fs.readFileSync(path.join(outDir, SYNTH_TARGET), "utf8")).toBe(SYNTH_PORT);
    expect(result.hashes.portedTestSha256).toBe(sha256Bytes(SYNTH_PORT));
    expect(JSON.parse(fs.readFileSync(path.join(outDir, SYNTH_PORT_RESULT_FILE), "utf8"))).toEqual(
      JSON.parse(JSON.stringify(result)),
    );
    expect(fs.existsSync(path.join(env.root, "work", SEAL_ID))).toBe(false);
  });

  it("meldet scaffold-drift bei geänderter Konfiguration und neuer Datei", async () => {
    const env = setup();
    const before = snapshotSha256(snapshotTree(env.sealDir));

    const result = await run(env, [], (ctx) => {
      write(ctx.scaffold, "vite.config.ts", "export default { test: { setupFiles: ['x'] } };\n");
      write(ctx.scaffold, "tests/jest-dom.setup.ts", "import '@testing-library/jest-dom';\n");
    });

    expect(result.status).toBe("scaffold-drift");
    expect(result.gates.scaffoldInvariance?.deviations).toEqual([
      { file: "tests/jest-dom.setup.ts", change: "neu" },
      { file: "vite.config.ts", change: "geändert" },
    ]);
    expect(snapshotSha256(snapshotTree(env.sealDir))).toBe(before);
  });

  it("meldet scaffold-drift, wenn die Portierung eine Gerüstdatei entfernt", async () => {
    const env = setup();
    const result = await run(env, [], (ctx) =>
      fs.rmSync(path.join(ctx.scaffold, "src/helpers.tsx")),
    );
    expect(result.status).toBe("scaffold-drift");
    expect(result.gates.scaffoldInvariance?.deviations).toEqual([
      { file: "src/helpers.tsx", change: "entfernt" },
    ]);
  });

  it("lehnt einen .ts-Zwilling des .tsx-Ziels vor dem ersten Modellaufruf ab", async () => {
    const env = setup({ "src/useCounter.synth.test.ts": "test('alt', () => {});\n" });
    const calls: PortCall[] = [];

    const result = await run(env, calls);

    expect(result.status).toBe("error");
    expect(result.note).toContain("src/useCounter.synth.test.ts");
    expect(calls).toEqual([]);
  });

  it("weist einen strukturell abweichenden Port als c3-failed aus", async () => {
    const env = setup();
    const result = await run(env, [], (ctx) =>
      write(ctx.scaffold, SYNTH_TARGET, `${SYNTH_PORT}test("zusatz", () => expect(1).toBe(1));\n`),
    );
    expect(result.status).toBe("c3-failed");
    expect(result.gates.scaffoldInvariance?.ok).toBe(true);
  });
});

describe("Treue des Synth-Ports", () => {
  it("gibt die Originaltests des Seals als Referenzports und die Zusatzregeln mit", async () => {
    const env = setup();
    const extras: PortExtras[] = [];
    const c2Signatures: unknown[] = [];

    const result = await run(env, [], { extras, c2Signatures });

    expect(result.status).toBe("ported");
    expect(result.promptVersion).toBe("framework-port-prompt-v3.2");
    expect(result.synthPromptVersion).toBe(SYNTH_PORT_PROMPT_VERSION);
    expect(result.referencePorts).toEqual({ shown: ["src/useCounter.test.ts"], omitted: [] });
    expect(extras).toHaveLength(1);
    expect(extras[0].referencePorts).toEqual([
      {
        rel: "src/useCounter.test.ts",
        target: "src/useCounter.test.tsx",
        source: ORIGINAL_SOURCE,
        ported: ORIGINAL_TARGET,
      },
    ]);
    expect(extras[0].extraRules).toEqual(synthPortRules("react"));
    expect(extras[0].extraRules?.[2]).toMatch(/^React-Ziel: .*act\(/);
    expect(extras[0].testcodeSignatures).toEqual(SYNTH_TESTCODE_SIGNATURES);
    expect(extras[0].nichtPortierbar).toBe(true);
    expect(extras[0].c4).toEqual({ propsData: true, slots: true, setProps: true });
    expect(extras[0].geruestFest).toBe(true);
    expect(extras[0].zusatzmuster).toBeTypeOf("function");
    expect(extras[0].meldevorgabe).toBeUndefined();
    expect(
      extras[0].pflichtmeldungen?.(
        { rel: SYNTH_REL, target: SYNTH_TARGET, content: SYNTH_SOURCE },
        SYNTH_PORT,
      ),
    ).toEqual([]);
    expect(c2Signatures).toEqual([SYNTH_TESTCODE_SIGNATURES]);
    expect(result.interfaceGaps).toEqual([]);
    expect(result.notPortable).toEqual([]);
    expect(result.notPortableShareHigh).toBe(false);
  });

  it("Zusatzregeln v4: drei bisherige Regeln unverändert vorn, neue je Ziel, Meldung am Ende", () => {
    expect(SYNTH_PORT_PROMPT_VERSION).toBe("framework-synth-port-prompt-v4");
    expect(SYNTH_TESTCODE_SIGNATURES).toEqual([
      "matcher-fehlt",
      "children-als-prop",
      "element-abfrage",
      "test-utility-fremdimport",
      "dispatch-ohne-bubbles",
      "setup-global-ueberschrieben",
      "setvalue-als-change",
      "kein-spy",
      "vue-text-vorfahr",
      "classname-split",
      "text-ohne-trim",
      "farbe-literal",
      "fireevent-ereignisinstanz",
      "spyon-existiert-nicht",
      "projektimport-fehlt",
      "fremdimport-zusatz",
    ]);
    expect(SYNTH_C4_OPTIONS).toEqual({ propsData: true, slots: true, setProps: true });
    expect(SYNTH_PORT_TRANSFORMS).toEqual([
      ...STANDARD_TEST_TRANSFORMS,
      "getattribute-undefined",
      "vue-auto-unmount",
    ]);
    const vue = synthPortRules("vue");
    const react = synthPortRules("react");
    expect(vue).toHaveLength(16);
    expect(react).toHaveLength(16);
    expect(vue.slice(0, 2)).toEqual(react.slice(0, 2));
    expect(vue[0]).toMatch(/^Bilde die Komponenten-API exakt so ab wie die Referenzports/);
    expect(vue[1]).toMatch(/^Verwende nur Matcher/);
    expect(vue[2]).toMatch(/^Vue-Ziel: Refs in Renderfunktionen/);
    for (const rules of [vue, react]) {
      expect(rules[3]).toMatch(/^Eingaben des Quelltests .* nie stillschweigend weglassen/);
      expect(rules[4]).toMatch(/^Globale Mocks, .* nicht überschreiben/);
      expect(rules.at(-1)).toMatch(/^Nicht portierbar: /);
      for (const reason of NICHT_PORTIERBAR_GRUENDE)
        expect(rules.at(-1)).toContain(`\`${reason}\``);
      expect(rules.at(-1)).toContain(
        '`// NICHT-PORTIERBAR: "<exakter Testtitel der Quelle>" — <grund-code>`',
      );
    }
    expect(vue[5]).toBe(react[5]);
    expect(vue[5]).toMatch(/^Wartepunkte des Quelltests .* in gleicher Zahl und Reihenfolge/);
    expect(vue.slice(6, 15).every((rule) => rule.startsWith("Vue-Ziel: "))).toBe(true);
    expect(vue[6]).toContain("`slots: { default: … }`");
    expect(vue[7]).toContain("`container.querySelector(X)` wird zu `wrapper.find(X)`");
    expect(vue[8]).toContain("`await nextTick()`");
    expect(vue[9]).toContain("`mount(…, { attachTo: document.body })`");
    expect(vue[9]).toContain(
      "`wrapper.unmount()`, sofern nicht `enableAutoUnmount(afterEach)` gesetzt ist.",
    );
    expect(vue[10]).toContain("`getComputedStyle(el)`");
    expect(vue[10]).toContain("Farbwerte nie als Literal vergleichen");
    expect(vue[10]).toContain("expect(el.style.color).toBe(probe.style.color)");
    expect(vue[11]).toContain("den inneren Spy prüfen");
    expect(vue[12]).toContain("nicht einmalig in `onMounted`");
    expect(vue[13]).toContain("das innerste Element");
    expect(vue[13]).toContain("die verketteten direkten Textknoten");
    expect(vue[13]).toContain("`replace(/\\s+/g, ' ').trim()`");
    expect(vue[14]).toContain("`getByRole(…, { name })`");
    expect(vue[14]).toContain("`aria-labelledby`-Text, `aria-label`, Textinhalt, `title`");
    expect(react.slice(6, 15).every((rule) => rule.startsWith("React-Ziel: "))).toBe(true);
    expect(react[6]).toContain("`@testing-library/react`");
    expect(react[7]).toContain("`bubbles: true`");
    expect(react[8]).toContain("`await waitFor(...)`");
    expect(react[9]).toContain("`container.textContent`");
    expect(react[10]).toContain("`fireEvent.input(el, { target: { value: x } })`");
    expect(react[10]).toContain("`trigger('change')`");
    expect(react[11]).toContain("nie über `className.split(' ')`");
    expect(react[12]).toContain("`toHaveBeenCalledTimes`");
    expect(react[13]).toContain("ist `container`");
    expect(react[14]).toContain("ohne Vorbild als Knoten-`children`");
    expect(react[14]).toContain("`kein-vorbild-slot`");
  });
});

describe("Schnittstellenelemente ohne Vorbild", () => {
  const GAP_SOURCE =
    'import { mount } from "@vue/test-utils";\n' +
    'import { useCounter } from "./useCounter";\n' +
    'test("erhöht", () => expect(useCounter().step).toBe(1));\n' +
    'test("meldet", () => {\n' +
    "  const wrapper = mount(Host);\n" +
    "  expect(wrapper.emitted('update:open')).toBeTruthy();\n" +
    "});\n";
  const GAP = { title: "meldet", element: "update:open", kind: "ereignis" };

  it("nennt die Tests im Prompt, führt sie im Ergebnis und nimmt die Meldung an", async () => {
    const env = setup({}, GAP_SOURCE);
    const extras: PortExtras[] = [];
    const result = await run(env, [], {
      port: '// NICHT-PORTIERBAR: "meldet" — kein-vorbild-ereignis\n' + SYNTH_SOURCE,
      extras,
    });
    expect(result.interfaceGaps).toEqual([GAP]);
    expect(extras[0].meldevorgabe).toBe(
      "Für diese Tests gibt es kein Vorbild der Zielschnittstelle; melde sie als nicht portierbar:\n" +
        '- "meldet" — kein-vorbild-ereignis (Ereignis `update:open` ohne Vorbild)',
    );
    expect(result.status).toBe("ported");
    expect(result.notPortable).toEqual([{ title: "meldet", reason: "kein-vorbild-ereignis" }]);
    const stored = JSON.parse(
      fs.readFileSync(path.join(env.root, "out", SEAL_ID, SYNTH_PORT_RESULT_FILE), "utf8"),
    );
    expect(stored.interfaceGaps).toEqual([GAP]);
  });

  it("weist einen trotzdem portierten Test als testcode-rejected aus", async () => {
    const env = setup({}, GAP_SOURCE);
    const result = await run(env, [], { port: GAP_SOURCE });
    expect(result.status).toBe("testcode-rejected");
    expect(result.note).toContain("Test „meldet“ hat kein Vorbild der Zielschnittstelle");
    expect(result.note).toContain('`// NICHT-PORTIERBAR: "meldet" — kein-vorbild-ereignis`');
  });

  it("weist eine Meldung mit anderem Grund-Code zurück", async () => {
    const env = setup({}, GAP_SOURCE);
    const result = await run(env, [], {
      port: '// NICHT-PORTIERBAR: "meldet" — kein-vorbild-store\n' + SYNTH_SOURCE,
    });
    expect(result.status).toBe("testcode-rejected");
    expect(result.note).toContain("zutreffend ist `kein-vorbild-ereignis`");
  });
});

describe("Meldung „nicht portierbar“ im Synth-Port", () => {
  const TWO_TESTS =
    'import { useCounter } from "./useCounter";\n' +
    'test("erhöht", () => expect(useCounter().step).toBe(1));\n' +
    'test("rendert neu", () => expect(useCounter().count).toBe(0));\n';
  const MARKER = '// NICHT-PORTIERBAR: "rendert neu" — rerender-nicht-reaktiv\n';

  it("führt gemeldete Tests im Ergebnis und nimmt sie aus C3 und C4 heraus", async () => {
    const env = setup({}, TWO_TESTS);
    const result = await run(env, [], { port: MARKER + SYNTH_SOURCE });

    expect(result.status).toBe("ported");
    expect(result.notPortable).toEqual([
      { title: "rendert neu", reason: "rerender-nicht-reaktiv" },
    ]);
    expect(result.notPortableShareHigh).toBe(false);
    expect(result.gates.c3).toMatchObject({ ok: true, sourceNumTests: 1, portedNumTests: 1 });
    expect(result.gates.c4?.ok).toBe(true);
    const outDir = path.join(env.root, "out", SEAL_ID);
    expect(fs.readFileSync(path.join(outDir, SYNTH_TARGET), "utf8")).toBe(MARKER + SYNTH_SOURCE);
  });

  it("ohne Meldung bleibt ein weggelassener Test ein C3-Verstoß", async () => {
    const env = setup({}, TWO_TESTS);
    const result = await run(env, [], { port: SYNTH_SOURCE });
    expect(result.status).toBe("c3-failed");
    expect(result.notPortable).toEqual([]);
  });

  it("endet als nothing-portable, wenn kein Test übrig bleibt, und kennzeichnet den hohen Anteil", async () => {
    const env = setup();
    const c2Signatures: unknown[] = [];
    const result = await run(env, [], {
      port: '// NICHT-PORTIERBAR: "erhöht" — kein-vorbild-rueckgabe\n',
      c2Signatures,
    });

    expect(SYNTH_PORT_STATUSES).toContain("nothing-portable");
    expect(result.status).toBe("nothing-portable");
    expect(result.note).toBe("Alle 1 Quelltest(s) als nicht portierbar gemeldet");
    expect(result.notPortable).toEqual([{ title: "erhöht", reason: "kein-vorbild-rueckgabe" }]);
    expect(result.notPortableShareHigh).toBe(true);
    expect(result.gates.c2).toBeNull();
    expect(result.gates.scaffoldInvariance?.ok).toBe(true);
    expect(c2Signatures).toEqual([]);
  });

  it("weist eine ungültige Meldung in der Enddatei als testcode-rejected aus", async () => {
    const env = setup({}, TWO_TESTS);
    const result = await run(env, [], {
      port: '// NICHT-PORTIERBAR: "rendert neu" — zu-schwierig\n' + SYNTH_SOURCE,
    });
    expect(result.status).toBe("testcode-rejected");
    expect(result.note).toContain("Unbekannter Grund-Code „zu-schwierig“");
    expect(result.notPortable).toEqual([]);
  });

  it("mehr als die Hälfte gemeldet: Kennzeichen, keine Ablehnung", async () => {
    const three = `${TWO_TESTS}test("setzt zurück", () => expect(useCounter().count).toBe(0));\n`;
    const env = setup({}, three);
    const result = await run(env, [], {
      port: MARKER + '// NICHT-PORTIERBAR: "setzt zurück" — kein-vorbild-setter\n' + SYNTH_SOURCE,
    });
    expect(result.status).toBe("ported");
    expect(result.notPortable).toHaveLength(2);
    expect(result.notPortableShareHigh).toBe(true);
  });
});

describe("Statische Synth-Signaturen im Endergebnis", () => {
  it("weist einen Test-Utility-Import aus dem Runner-Paket als testcode-rejected aus", async () => {
    const env = setup();
    const port = `import { act } from "vitest";\n${SYNTH_SOURCE}`;
    const result = await run(env, [], { port });
    expect(result.status).toBe("testcode-rejected");
    expect(result.gates.testcodeMuster).toEqual([
      { file: SYNTH_TARGET, line: 1, signature: "test-utility-fremdimport" },
    ]);
  });

  it("deckelt die Referenzports, zeigt den ersten immer und vermerkt die ausgelassenen", () => {
    const port = (rel: string, size: number) => ({
      rel,
      target: `${rel}x`,
      source: "q".repeat(size),
      ported: "z".repeat(size),
    });
    const selection = selectReferencePorts(
      [port("a.test.ts", 400), port("b.test.ts", 400), port("c.test.ts", 40)],
      250,
    );
    expect(selection.shown.map((entry) => entry.rel)).toEqual(["a.test.ts", "c.test.ts"]);
    expect(selection.omitted).toEqual(["b.test.ts"]);
  });

  it("endet als testcode-rejected, wenn ein Test gegen den Stub am Testcode scheitert", async () => {
    const env = setup();
    const result = await run(env, [], {
      c2: () => ({
        ...c2Ok(),
        ranTests: 2,
        failedAgainstStub: 2,
        perTestSensitivity: [
          { file: SYNTH_TARGET, title: "erhöht", statusAgainstStub: "failed", sensitive: true },
          { file: SYNTH_TARGET, title: "stil", statusAgainstStub: "failed", sensitive: false },
        ],
        testcodeFailures: [
          {
            file: SYNTH_TARGET,
            title: "stil",
            signature: "matcher-fehlt",
            message: "Error: Invalid Chai property: toHaveStyle",
          },
        ],
      }),
    });
    expect(result.status).toBe("testcode-rejected");
    expect(result.note).toBe("Testcode-Fehler gegen den Stub: stil [matcher-fehlt]");
    expect(result.c2Sensitivity.map((test) => test.sensitive)).toEqual([true, false]);
  });

  it("weist jest-dom-Matcher ohne Registrierung als testcode-rejected mit Titel aus", async () => {
    const env = setup();
    const port = `${SYNTH_PORT}test("attribut", () => expect(document.body).toHaveAttribute("a"));\n`;
    const result = await run(env, [], { port });
    expect(result.status).toBe("testcode-rejected");
    expect(result.gates.testcodeMuster).toEqual([
      { file: SYNTH_TARGET, line: 4, signature: "matcher-fehlt", title: "attribut" },
    ]);
    expect(result.note).toContain(`${SYNTH_TARGET}:4 „attribut“ [matcher-fehlt]`);
  });
});

describe("Synthese-Eingabe", () => {
  it("überspringt Kandidaten ohne Status passed und fehlende Manifeste", () => {
    const env = setup();
    expect(readSynthesisInput(env.synthesis, "unbekannt")).toEqual({
      kind: "skipped",
      reason: "kein Synthese-Manifest",
    });
    const manifestPath = path.join(env.synthesis, SEAL_ID, "manifest.json");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    fs.writeFileSync(manifestPath, JSON.stringify({ ...manifest, status: "flaky-or-red" }));
    expect(readSynthesisInput(env.synthesis, SEAL_ID)).toEqual({
      kind: "skipped",
      reason: "Synthese-Status flaky-or-red",
    });
  });

  it("fällt ohne sourceTestPath auf candidate.executionPath unter der Paketwurzel zurück", () => {
    const env = setup();
    const manifestPath = path.join(env.synthesis, SEAL_ID, "manifest.json");
    const {
      sourceTestPath: _omitted,
      sealId: _sealId,
      ...manifest
    } = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    manifest.candidate.executionPath = `packages/ui/${SYNTH_REL}`;
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));

    const lookup = readSynthesisInput(env.synthesis, SEAL_ID, "packages/ui");

    expect(lookup.kind === "input" && lookup.input.sourceRel).toBe(SYNTH_REL);
  });

  it("lehnt Pfade außerhalb des Synth-Musters und abweichende Hashes ab", () => {
    const env = setup();
    const manifestPath = path.join(env.synthesis, SEAL_ID, "manifest.json");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    fs.writeFileSync(
      manifestPath,
      JSON.stringify({ ...manifest, sourceTestPath: "src/useCounter.test.ts" }),
    );
    expect(() => readSynthesisInput(env.synthesis, SEAL_ID)).toThrow(/Muster/);
    fs.writeFileSync(
      manifestPath,
      JSON.stringify({ ...manifest, candidate: { ...manifest.candidate, sha256: "0".repeat(64) } }),
    );
    expect(() => readSynthesisInput(env.synthesis, SEAL_ID)).toThrow(/Manifest-Hash/);
  });
});

describe("Baumvergleich", () => {
  it("unterscheidet geänderte, neue und entfernte Dateien und achtet die Ausnahmen", () => {
    const before = new Map([
      ["a.ts", "1"],
      ["b.ts", "1"],
      ["c.ts", "1"],
    ]);
    const after = new Map([
      ["a.ts", "2"],
      ["c.ts", "1"],
      ["d.ts", "1"],
      ["e.synth.test.ts", "1"],
    ]);
    expect(diffSnapshots(before, after, new Set(["e.synth.test.ts"]))).toEqual([
      { file: "a.ts", change: "geändert" },
      { file: "b.ts", change: "entfernt" },
      { file: "d.ts", change: "neu" },
    ]);
  });

  it("kennt den .ts/.tsx-Zwilling", () => {
    expect(twinPath("src/a.synth.test.tsx")).toBe("src/a.synth.test.ts");
    expect(twinPath("src/a.synth.test.ts")).toBe("src/a.synth.test.tsx");
    expect(twinPath("src/a.synth.test.js")).toBeNull();
  });
});
