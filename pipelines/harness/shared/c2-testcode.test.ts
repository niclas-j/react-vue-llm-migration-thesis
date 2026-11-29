import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { RunResult } from "./runner.js";

const runVitest = vi.fn();
const typecheckAsync = vi.fn();
vi.mock("./runner.js", () => ({ runVitest, typecheckAsync }));
vi.mock("./scaffold.js", () => ({
  JEST_DOM_SETUP_REL: "src/__harness__/jest-dom-setup.ts",
  writeProjectConfig: vi.fn(),
  writeStubTree: vi.fn(),
  writeModelFiles: (
    ctx: { scaffold: string },
    _logger: unknown,
    files: Map<string, string>,
    allow: Set<string>,
  ) => {
    for (const [rel, content] of files) {
      if (!allow.has(rel)) continue;
      const file = path.join(ctx.scaffold, rel);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content);
    }
    return [...files.keys()];
  },
}));
vi.mock("../portierung/contract-gates.js", () => ({
  c4ContractPreserved: vi.fn(),
  describeEntryInterface: () => "",
}));
vi.mock("../portierung/helper-cache.js", () => ({ unresolvedHelperImports: () => [] }));

const { evaluateC2, portTests } = await import("../portierung/port.js");
const { c4ContractPreserved } = await import("../portierung/contract-gates.js");
const { sha256Bytes } = await import("../../experiment-core/src/fs.js");
const { Logger } = await import("./io.js");

const GOOGLE_SPEC =
  "import { Marker } from '../Marker';\nit('a', () => { new google.maps.Map(); });\n";

let scaffold: string;
beforeEach(() => {
  scaffold = fs.mkdtempSync(path.join(os.tmpdir(), "c2-testcode-"));
  fs.mkdirSync(path.join(scaffold, "src"), { recursive: true });
});
afterEach(() => {
  fs.rmSync(scaffold, { recursive: true, force: true });
  runVitest.mockReset();
  typecheckAsync.mockReset();
});

function run(cases: Array<{ title: string; status: string; failureMessage?: string }>): RunResult {
  const numFailed = cases.filter((c) => c.status === "failed").length;
  return {
    ok: numFailed === 0,
    numTests: cases.length,
    numPassed: cases.length - numFailed,
    numFailed,
    assertionFailures: cases
      .filter((c) => c.status === "failed")
      .map((c) => `${c.title}: ${c.failureMessage}`),
    testCases: cases.map((c) => ({ file: path.join(scaffold, "src/Marker.spec.tsx"), ...c })),
    execError: false,
    collectionErrors: [],
    stderr: "",
    telemetry: {} as RunResult["telemetry"],
  };
}

describe("evaluateC2", () => {
  test("Muster A: alle Fehlschläge aus dem Testcode -> C2 verletzt mit Signaturen", () => {
    fs.writeFileSync(path.join(scaffold, "src/Marker.spec.tsx"), GOOGLE_SPEC);
    const result = evaluateC2(
      run([
        { title: "a", status: "failed", failureMessage: "ReferenceError: google is not defined" },
        { title: "b", status: "failed", failureMessage: "ReferenceError: google is not defined" },
        { title: "c", status: "passed" },
      ]),
      scaffold,
      new Logger(),
    );
    expect(result.ok).toBe(false);
    expect(result.testcodeOnly).toBe(true);
    expect(result.defect).toBeUndefined();
    expect(result.sensitiveFailures).toBe(0);
    expect(result.failureReason).toContain("2x global-fehlt (google)");
    expect(result.testcodeFailures.map((f) => f.title)).toEqual(["a", "b"]);
    expect(result.perTestSensitivity.every((t) => !t.sensitive)).toBe(true);
  });

  test("Muster B: gemischt -> C2 besteht, Testcode-Tests nur als Diagnose", () => {
    fs.writeFileSync(path.join(scaffold, "src/Marker.spec.tsx"), GOOGLE_SPEC);
    const result = evaluateC2(
      run([
        {
          title: "a",
          status: "failed",
          failureMessage: "Error: Invalid Chai property: toHaveClass",
        },
        {
          title: "b",
          status: "failed",
          failureMessage: "AssertionError: expected false to be true // Object.is equality",
        },
        { title: "c", status: "passed" },
      ]),
      scaffold,
      new Logger(),
    );
    expect(result.ok).toBe(true);
    expect(result.sensitiveFailures).toBe(1);
    expect(result.failedAgainstStub).toBe(2);
    expect(result.testcodeFailures).toEqual([
      {
        file: "src/Marker.spec.tsx",
        title: "a",
        signature: "matcher-nicht-registriert",
        message: "Error: Invalid Chai property: toHaveClass",
      },
    ]);
    expect(result.perTestSensitivity.map((t) => t.sensitive)).toEqual([false, true, false]);
  });

  test("ohne Testcode-Signatur unverändertes Verhalten (vacuous bleibt vacuous)", () => {
    const result = evaluateC2(run([{ title: "a", status: "passed" }]), scaffold, new Logger());
    expect(result.ok).toBe(false);
    expect(result.testcodeOnly).toBeUndefined();
    expect(result.testcodeFailures).toEqual([]);
  });
});

describe("Budget A: Laufzeit-Throw mit harter Testcode-Signatur", () => {
  test("gilt als nicht ausführbar und die Meldung geht in den Re-Prompt", async () => {
    const target = "src/Marker.spec.tsx";
    const ctx = {
      sourceFw: "vue",
      targetFw: "react",
      scaffold,
      coupledFiles: [],
      agnosticFiles: [],
      srcToTarget: (rel: string) => rel,
      isTestRel: () => true,
    } as any;
    typecheckAsync.mockResolvedValue({ ok: true, stderr: "" });
    runVitest.mockReturnValue(
      run([
        { title: "a", status: "failed", failureMessage: "ReferenceError: google is not defined" },
      ]),
    );
    const prompts: string[] = [];
    const llm = vi.fn(async (_sys: string, prompt: string) => {
      prompts.push(prompt);
      return `// === FILE: ${target} ===\n\`\`\`tsx\n${GOOGLE_SPEC}\`\`\`\n`;
    });
    const result = await portTests(ctx, llm as any, new Logger(), 2, 2, [
      { rel: "src/Marker.spec.ts", target, content: "it('a', () => {})" },
    ]);
    expect(result.ported).toBe(false);
    expect(result.rounds[0]).toMatchObject({ klasse: "statisch", errorKind: "testcode-signatur" });
    expect(result.usedM).toBe(0);
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("Laufzeitfehler im Testcode");
    expect(prompts[1]).toContain(
      "src/Marker.spec.tsx › a: [global-fehlt (google)] ReferenceError: google is not defined",
    );
  });
});

describe("Zusätze des Synth-Ports (opt-in)", () => {
  const target = "src/Marker.spec.tsx";
  const ctx = () =>
    ({
      sourceFw: "vue",
      targetFw: "react",
      scaffold,
      coupledFiles: [],
      agnosticFiles: [],
      srcToTarget: (rel: string) => rel,
      isTestRel: () => true,
    }) as any;
  const answer = (code: string) => `// === FILE: ${target} ===\n\`\`\`tsx\n${code}\`\`\`\n`;

  async function prompts(
    code: string,
    failureMessage: string,
    rest: [] | [Parameters<typeof portTests>[9]] = [],
    sourceContent = "it('a', () => {})",
  ) {
    typecheckAsync.mockResolvedValue({ ok: true, stderr: "" });
    runVitest.mockReturnValue(run([{ title: "a", status: "failed", failureMessage }]));
    vi.mocked(c4ContractPreserved).mockReturnValue({ ok: true, violations: [] } as any);
    const seen: string[] = [];
    const llm = vi.fn(async (system: string, prompt: string) => {
      seen.push(system, prompt);
      return answer(code);
    });
    const result = await portTests(
      ctx(),
      llm as any,
      new Logger(),
      2,
      2,
      [{ rel: "src/Marker.spec.ts", target, content: sourceContent }],
      "portierung",
      [],
      [],
      ...rest,
    );
    return { seen, result };
  }

  test("festes Gerüst: die Konfiguration wird in den Runden nicht neu geschrieben", async () => {
    const { writeProjectConfig } = await import("./scaffold.js");
    const google = "ReferenceError: google is not defined";
    vi.mocked(writeProjectConfig).mockClear();
    await prompts(GOOGLE_SPEC, google);
    expect(vi.mocked(writeProjectConfig).mock.calls.length).toBeGreaterThan(0);
    vi.mocked(writeProjectConfig).mockClear();
    await prompts(GOOGLE_SPEC, google, [{ geruestFest: true }]);
    expect(writeProjectConfig).not.toHaveBeenCalled();
  });

  test("ohne Zusätze bleibt der Prompt des Original-Ports byte-identisch", async () => {
    const google = "ReferenceError: google is not defined";
    const base = await prompts(GOOGLE_SPEC, google);
    const empty = await prompts(GOOGLE_SPEC, google, [{}]);
    expect(base.seen).toHaveLength(4);
    expect(empty.seen).toEqual(base.seen);
    // Festgeschrieben gegen den Stand vor Einführung der Zusätze (framework-port-prompt-v3.2).
    expect(base.seen.map((text) => sha256Bytes(text))).toEqual(PROMPT_V32_SHA256);
  });

  test("Referenzports und Zusatzregeln stehen im ersten Prompt und im Retry-Prompt", async () => {
    const google = "ReferenceError: google is not defined";
    const base = await prompts(GOOGLE_SPEC, google);
    const extended = await prompts(GOOGLE_SPEC, google, [
      {
        referencePorts: [
          { rel: "src/Alt.spec.ts", target: "src/Alt.spec.tsx", source: "QUELLE", ported: "ZIEL" },
        ],
        extraRules: ["Regel A", "Regel B"],
      },
    ]);
    const block =
      "Bereits portierte Tests dieses Seals (Referenz, UNVERÄNDERLICH, nicht erneut ausgeben): " +
      "Quelltest → Zieltest\n### src/Alt.spec.ts  ->  src/Alt.spec.tsx\n" +
      "Quelltest:\n\`\`\`tsx\nQUELLE\n\`\`\`\nZieltest:\n\`\`\`tsx\nZIEL\n\`\`\`\n\n" +
      "Zusätzliche Regeln für diese Portierung:\n1. Regel A\n2. Regel B\n\n";
    expect(extended.seen[0]).toBe(base.seen[0]);
    for (const index of [1, 3]) {
      expect(extended.seen[index]).toContain(block);
      expect(extended.seen[index].replace(block, "")).toBe(base.seen[index]);
    }
    expect(extended.seen[1].indexOf(block)).toBeLessThan(
      extended.seen[1].indexOf("Portiere diese Dateien"),
    );
  });

  test("matcher-fehlt zur Laufzeit löst nur mit Anforderung eine Reparaturrunde aus", async () => {
    const message = "TypeError: expect(...).toHaveFoo is not a function";
    const plain = await prompts(GOOGLE_SPEC, message);
    expect(plain.result.ported).toBe(true);

    const synth = await prompts(GOOGLE_SPEC, message, [{ testcodeSignatures: ["matcher-fehlt"] }]);
    expect(synth.result.ported).toBe(false);
    expect(synth.result.rounds[0]).toMatchObject({ errorKind: "testcode-signatur" });
    expect(synth.seen[3]).toContain(`src/Marker.spec.tsx › a: [matcher-fehlt] ${message}`);
  });

  test("matcher-fehlt statisch: jest-dom-Matcher ohne Registrierung geht in die Reparaturrunde", async () => {
    const code = "it('a', () => { expect(document.body).toHaveAttribute('x', 'y') })\n";
    const stubFailure = "TestingLibraryElementError: Unable to find an accessible element";
    const quelle = "it('a', () => { expect(1).toBe(1) })";
    const synthPort = [{ testcodeSignatures: ["matcher-fehlt"] as const }] as [any];
    const plain = await prompts(code, stubFailure, [], quelle);
    expect(plain.result.ported).toBe(true);

    const synth = await prompts(code, stubFailure, synthPort, quelle);
    expect(synth.result.ported).toBe(false);
    expect(synth.result.rounds[0]).toMatchObject({ errorKind: "testcode-muster" });
    expect(synth.seen[3]).toContain(
      "src/Marker.spec.tsx:1 [matcher-fehlt] Test „a“: Matcher `toHaveAttribute`",
    );

    fs.mkdirSync(path.join(scaffold, "src/__harness__"), { recursive: true });
    fs.writeFileSync(path.join(scaffold, "src/__harness__/jest-dom-setup.ts"), "");
    const registered = await prompts(code, stubFailure, synthPort, quelle);
    expect(registered.result.ported).toBe(true);
  });

  describe("Meldung „nicht portierbar“", () => {
    const stubFailure = "AssertionError: expected 1 to be 2";
    const quelle = "it('a', () => { expect(1).toBe(1) })\nit('b', () => { expect(2).toBe(2) })\n";
    const marker = '// NICHT-PORTIERBAR: "b" — kein-vorbild-ereignis\n';
    const portA = "it('a', () => { expect(1).toBe(1) })\n";
    const optIn = [{ nichtPortierbar: true }] as [any];

    test("gemeldete Tests zählen nur mit Anforderung nicht zum Quelltest (C3, C4)", async () => {
      const plain = await prompts(marker + portA, stubFailure, [], quelle);
      expect(plain.result.ported).toBe(false);
      expect(plain.result.rounds[0]).toMatchObject({ errorKind: "c3-structure" });
      expect(plain.seen[3]).not.toContain("NICHT-PORTIERBAR: …");

      vi.mocked(c4ContractPreserved).mockClear();
      const synth = await prompts(marker + portA, stubFailure, optIn, quelle);
      expect(synth.result.ported).toBe(true);
      expect(synth.result.nothingPortable).toBeUndefined();
      expect(synth.seen).toHaveLength(2);
      const call = vi.mocked(c4ContractPreserved).mock.lastCall!;
      expect(call).toHaveLength(3);
      expect(call[2]).toEqual([{ rel: "src/Marker.spec.ts", target, content: portA }]);
    });

    test("C4-Optionen gehen nur mit Anforderung an das Gate", async () => {
      vi.mocked(c4ContractPreserved).mockClear();
      await prompts(portA + portA.replace("'a'", "'b'"), stubFailure, [], quelle);
      expect(vi.mocked(c4ContractPreserved).mock.lastCall).toHaveLength(3);
      await prompts(
        portA + portA.replace("'a'", "'b'"),
        stubFailure,
        [{ c4: { propsData: true } }],
        quelle,
      );
      expect(vi.mocked(c4ContractPreserved).mock.lastCall![3]).toEqual({ propsData: true });
    });

    test("ungültige Meldung geht als Testcode-Fehler in die Reparaturrunde", async () => {
      const code = '// NICHT-PORTIERBAR: "b" — zu-schwierig\n' + portA;
      const synth = await prompts(code, stubFailure, optIn, quelle);
      expect(synth.result.ported).toBe(false);
      expect(synth.result.rounds[0]).toMatchObject({
        klasse: "statisch",
        errorKind: "nicht-portierbar-meldung",
      });
      expect(synth.result.usedM).toBe(0);
      expect(synth.seen[3]).toContain("Unbekannter Grund-Code „zu-schwierig“ für „b“");
      expect(synth.seen[3]).toContain("ist kein Ausweg für Tests, die nicht kompilieren");
    });

    test("zugleich gemeldet und portiert ist ein Fehler", async () => {
      const code = marker + portA + portA.replace("'a'", "'b'");
      const synth = await prompts(code, stubFailure, optIn, quelle);
      expect(synth.result.ported).toBe(false);
      expect(synth.seen[3]).toContain("als nicht portierbar gemeldet und zugleich portiert");
    });

    test("alle Tests gemeldet: Ende ohne Testlauf", async () => {
      runVitest.mockClear();
      const code =
        '// NICHT-PORTIERBAR: "a" — kein-vorbild-rueckgabe\n' +
        '// NICHT-PORTIERBAR: "b" — rerender-nicht-reaktiv\n';
      const synth = await prompts(code, stubFailure, optIn, quelle);
      expect(synth.result).toMatchObject({ ported: true, nothingPortable: true, usedN: 1 });
      expect(synth.result.rounds).toEqual([
        { round: 1, klasse: "statisch", errorKind: "nichts-portierbar", diagnostics: null },
      ]);
      expect(runVitest).not.toHaveBeenCalled();
    });

    test("der Hinweis steht in den Retry-Prompts, nicht im ersten Prompt", async () => {
      const google = "ReferenceError: google is not defined";
      const base = await prompts(GOOGLE_SPEC, google);
      const synth = await prompts(GOOGLE_SPEC, google, optIn);
      expect(synth.seen[0]).toBe(base.seen[0]);
      expect(synth.seen[1]).toBe(base.seen[1]);
      expect(synth.seen[3]).not.toBe(base.seen[3]);
      expect(synth.seen[3].replace(/Bereits mit `\/\/ NICHT-PORTIERBAR[^\n]*\n\n/, "")).toBe(
        base.seen[3],
      );
    });
  });

  test("kein-spy zur Laufzeit löst nur mit Anforderung eine Reparaturrunde aus", async () => {
    for (const message of [
      "TypeError: [Function useDroppable] is not a spy or a call to a spy!",
      "Error: expect(received).toHaveBeenCalled()\n\nMatcher error: received value must be a mock or spy function",
    ]) {
      const plain = await prompts(GOOGLE_SPEC, message);
      expect(plain.result.ported, message).toBe(true);
      const synth = await prompts(GOOGLE_SPEC, message, [{ testcodeSignatures: ["kein-spy"] }]);
      expect(synth.result.ported, message).toBe(false);
      expect(synth.result.rounds[0]).toMatchObject({ errorKind: "testcode-signatur" });
      expect(synth.seen[3]).toContain("src/Marker.spec.tsx › a: [kein-spy] ");
    }
    const other = await prompts(GOOGLE_SPEC, "AssertionError: expected spy to be called once", [
      { testcodeSignatures: ["kein-spy"] },
    ]);
    expect(other.result.ported).toBe(true);
  });

  test("setvalue-als-change: der Quelltest der Zieldatei erreicht die statische Prüfung", async () => {
    const quelle =
      "it('a', async () => { await wrapper.find('input').setValue('x'); expect(1).toBe(1) })";
    const code =
      "it('a', () => { fireEvent.change(input, { target: { value: 'x' } }); expect(1).toBe(1) })\n";
    const stubFailure = "AssertionError: expected 1 to be 2";
    const plain = await prompts(code, stubFailure, [], quelle);
    expect(plain.result.ported).toBe(true);
    const synth = await prompts(
      code,
      stubFailure,
      [{ testcodeSignatures: ["setvalue-als-change"] }],
      quelle,
    );
    expect(synth.result.ported).toBe(false);
    expect(synth.result.rounds[0]).toMatchObject({ errorKind: "testcode-muster" });
    expect(synth.seen[3]).toContain("src/Marker.spec.tsx:1 [setvalue-als-change] Test „a“");
    const ohneSetValue = await prompts(
      code,
      stubFailure,
      [{ testcodeSignatures: ["setvalue-als-change"] }],
      "it('a', () => { expect(1).toBe(1) })",
    );
    expect(ohneSetValue.result.ported).toBe(true);
  });

  describe("Pflichtmeldungen und Meldevorgabe", () => {
    const stubFailure = "AssertionError: expected 1 to be 2";
    const quelle = "it('a', () => { expect(1).toBe(1) })\nit('b', () => { expect(2).toBe(2) })\n";
    const beide = quelle;
    const vorgabe = "Für diese Tests gibt es kein Vorbild der Zielschnittstelle: b";
    const pflicht = {
      nichtPortierbar: true,
      meldevorgabe: vorgabe,
      pflichtmeldungen: () => [
        {
          title: "b",
          reason: "kein-vorbild-ereignis" as const,
          anlass: "Ereignis `x` ohne Vorbild",
        },
      ],
    };

    test("trotz Vorgabe portiert: Testcode-Fehler mit Reparaturrunde", async () => {
      const ohne = await prompts(beide, stubFailure, [{ nichtPortierbar: true }], quelle);
      expect(ohne.result.ported).toBe(true);
      const synth = await prompts(beide, stubFailure, [pflicht], quelle);
      expect(synth.result.ported).toBe(false);
      expect(synth.result.rounds[0]).toMatchObject({
        klasse: "statisch",
        errorKind: "nicht-portierbar-meldung",
      });
      expect(synth.seen[3]).toContain("Test „b“ hat kein Vorbild der Zielschnittstelle");
    });

    test("gemeldet: Port gilt, Vorgabe steht im ersten Prompt und in den Retries", async () => {
      const gemeldet =
        '// NICHT-PORTIERBAR: "b" — kein-vorbild-ereignis\n' +
        "it('a', () => { expect(1).toBe(1) })\n";
      const ok = await prompts(gemeldet, stubFailure, [pflicht], quelle);
      expect(ok.result.ported).toBe(true);
      expect(ok.seen[1]).toContain(`${vorgabe}\n\nPortiere diese Dateien`);
      const retry = await prompts(beide, stubFailure, [pflicht], quelle);
      expect(retry.seen[3]).toContain(`${vorgabe}\n\nQuelltests (Referenz, unverändert`);
    });

    test("ohne nichtPortierbar bleiben Pflichtmeldungen wirkungslos", async () => {
      const { nichtPortierbar: _aus, meldevorgabe: _vorgabe, ...nurPflicht } = pflicht;
      const plain = await prompts(beide, stubFailure, [nurPflicht], quelle);
      expect(plain.result.ported).toBe(true);
    });
  });

  test("statische Synth-Signaturen: Treffer gehen nur mit Anforderung in die Reparaturrunde", async () => {
    const code =
      "import { act } from 'vitest'\nit('a', () => { act(() => {}); expect(1).toBe(1) })\n";
    const stubFailure = "AssertionError: expected 1 to be 2";
    const quelle = "it('a', () => { expect(1).toBe(1) })";
    const plain = await prompts(code, stubFailure, [], quelle);
    expect(plain.result.ported).toBe(true);

    const synth = await prompts(
      code,
      stubFailure,
      [{ testcodeSignatures: ["test-utility-fremdimport"] }],
      quelle,
    );
    expect(synth.result.ported).toBe(false);
    expect(synth.result.rounds[0]).toMatchObject({ errorKind: "testcode-muster" });
    expect(synth.seen[3]).toContain(
      "src/Marker.spec.tsx:1 [test-utility-fremdimport] `act` aus 'vitest' importiert",
    );
  });

  test("C2: matcher-fehlt zählt mit Anforderung nicht als sensitiv", () => {
    const cases = run([
      { title: "a", status: "failed", failureMessage: "Invalid Chai property: toHaveValue" },
      { title: "b", status: "failed", failureMessage: "AssertionError: expected 1 to be 2" },
    ]);
    const plain = evaluateC2(cases, scaffold, new Logger());
    expect(plain.perTestSensitivity.map((t) => t.sensitive)).toEqual([true, true]);
    expect(plain.testcodeFailures).toEqual([]);

    const synth = evaluateC2(cases, scaffold, new Logger(), undefined, ["matcher-fehlt"]);
    expect(synth.ok).toBe(true);
    expect(synth.perTestSensitivity.map((t) => t.sensitive)).toEqual([false, true]);
    expect(synth.testcodeFailures).toEqual([
      {
        file: "src/Marker.spec.tsx",
        title: "a",
        signature: "matcher-fehlt",
        message: "Invalid Chai property: toHaveValue",
      },
    ]);
  });
});

const PROMPT_V32_SHA256 = [
  "a56331455ecc36261049009a72eedf854035dceb82bb89acb9144e3cc19d9313",
  "6cda28ee4af2716bdb81ff2a570c9d2f2295f02e24e21c0cffa39883348f1a96",
  "a56331455ecc36261049009a72eedf854035dceb82bb89acb9144e3cc19d9313",
  "2152e062e6e0c9a197de9d33dbe3c5a3aa17ed4ae3c5a7f10900326559d5ceda",
];
