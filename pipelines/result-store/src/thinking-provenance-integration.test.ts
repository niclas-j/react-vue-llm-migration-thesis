import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";

const here = path.dirname(fileURLToPath(import.meta.url));
const cli = path.join(here, "cli.ts");
const temporaryRoots: string[] = [];

/** Ersatz für den uv-Helfer: ein Token je vier Zeichen, Prompt-Tokens passen zu xhigh. */
const FAKE_HELPER = `
const fs = require("node:fs");
const [mode, file] = process.argv.slice(2);
if (mode === "fetch") process.exit(0);
const lines = fs.readFileSync(file, "utf8").split("\\n").slice(1).filter(Boolean);
for (const line of lines) {
  const job = JSON.parse(line);
  const dump = JSON.parse(fs.readFileSync(job.dump, "utf8"));
  const count = (text) => (typeof text === "string" ? Math.ceil(text.length / 4) : null);
  const prompt = dump.usage?.prompt_tokens ?? 0;
  console.log(JSON.stringify({
    id: job.id,
    reasoningTokens: count(dump.reasoning),
    responseTokens: count(dump.response),
    promptTokensByEffort: job.templateEfforts
      ? Object.fromEntries(job.templateEfforts.map((e) => [e, e === "xhigh" ? prompt : prompt - 10]))
      : null,
    error: null,
  }));
}
`;

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function run(root: string, ...arguments_: string[]): string {
  const {
    RESULTS_DB: _resultsDb,
    RESULT_ARTIFACTS_ROOT: _artifactRoot,
    RESULT_OUTBOX_ROOT: _outboxRoot,
    ...environment
  } = process.env;
  const helper = path.join(root, "fake-helper.cjs");
  return execFileSync("bun", [cli, ...arguments_], {
    encoding: "utf8",
    env: {
      ...environment,
      MA_DATA_ROOT: root,
      THINKING_TOKENIZE_COMMAND: JSON.stringify(["bun", helper]),
    },
    maxBuffer: 16 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function query(database: string, statement: string): Array<Record<string, unknown>> {
  const output = execFileSync("sqlite3", ["-readonly", "-json", database, statement], {
    encoding: "utf8",
  });
  return output.trim() ? JSON.parse(output) : [];
}

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function dump(index: number, model: string, extra: Record<string, unknown>) {
  return {
    label: `task:treatment:r1#${index + 1}`,
    status: "success",
    requestId: `req-${index}`,
    request: { model, messages: [{ role: "user", content: "x" }], ...extra },
    response: "a".repeat(400),
    reasoning: "b".repeat(4000),
    usage: { prompt_tokens: 500, completion_tokens: 1102, total_tokens: 1602 },
  };
}

describe("annotate-thinking", () => {
  test("schreibt idempotent eine Annotation je Run, Dry-Run und --help schreiben nichts", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "result-store-thinking-"));
    temporaryRoots.push(root);
    fs.writeFileSync(path.join(root, "fake-helper.cjs"), FAKE_HELPER);
    const runDir = path.join(root, "runs", "thinking-test", "task-1");
    const model = "Qwen/Qwen3.8-27B:256k";
    const calls = [0, 1].map((index) => ({
      label: `task:treatment:r1#${index + 1}`,
      requestId: `req-${index}`,
      inputTokens: 500,
      outputTokens: 1102,
      reasoningTokens: null,
      visibleOutputTokens: 1102,
      finishReason: index === 1 ? "length" : "stop",
      reasoningEffortEffective: null,
    }));
    writeJson(path.join(runDir, "run-result.json"), {
      schemaVersion: "version-run-result-v5",
      experiment: { id: "thinking-test" },
      repo: "example/repository",
      symbol: { id: "S2:src/Example.vue#Example", stufe: "S2" },
      framework: "vue",
      versions: { from: "2", to: "3" },
      config: {
        model,
        provider: "openai-compatible",
        thinking: "enabled",
        reasoningEffort: "low",
        reasoningEffortEffective: null,
      },
      runtime: {
        startedAt: "2026-10-04T10:00:00.000Z",
        finishedAt: "2026-10-04T10:00:05.000Z",
      },
      eligibility: { eligible: true },
      terminal: { outcome: "fail" },
      outcome: { pass: false },
      llm: { calls, usage: { calls: 2, outputTokens: 2204, reasoningTokens: 0 } },
    });
    for (const index of [0, 1]) {
      writeJson(
        path.join(runDir, "raw", "llm", `0${index + 1}__task_treatment_r1#${index + 1}.json`),
        dump(index, model, { chat_template_kwargs: { enable_thinking: true } }),
      );
    }
    run(root, "ingest-run", `--file=${path.join(runDir, "run-result.json")}`);
    const database = path.join(root, "db", "results.sqlite");
    const kind = "thinking-provenance/thinking-provenance-v1";
    const count = () =>
      query(database, `SELECT COUNT(*) AS n FROM annotations WHERE kind='${kind}'`)[0]!.n;

    expect(run(root, "annotate-thinking", "--help")).toContain("--dry-run");
    expect(count()).toBe(0);

    const work = path.join(root, "work");
    const dry = JSON.parse(run(root, "annotate-thinking", "--dry-run", `--work=${work}`));
    expect(dry).toMatchObject({ selectedRuns: 1, persisted: 0, calls: 2, callsWithoutDump: 0 });
    expect(count()).toBe(0);
    const preview = JSON.parse(
      fs.readFileSync(path.join(work, "dry-run-annotations.jsonl"), "utf8").trim(),
    );
    expect(preview.run).toMatchObject({
      calls: 2,
      complete: true,
      reasoningTokens: 2000,
      visibleTokens: 200,
      effortEffective: "xhigh",
      methods: { "tokenizer-recount": 2 },
      lengthCalls: 1,
    });
    expect(preview.calls[0]).toMatchObject({
      effortEvidence: "template-prompt-tokens",
      residualTokens: 2,
      tokenizer: { key: "qwen3.8" },
    });

    const first = JSON.parse(
      run(root, "annotate-thinking", "--experiment=thinking-test", `--work=${work}`),
    );
    expect(first).toMatchObject({ selectedRuns: 1, persisted: 1 });
    expect(count()).toBe(1);
    expect(
      query(
        database,
        `SELECT json_extract(value_json, '$.engine.version') AS version,
                json_extract(value_json, '$.run.effortEffective') AS effort,
                created_by
         FROM annotations WHERE kind='${kind}'`,
      ),
    ).toEqual([{ version: "1.0.0", effort: "xhigh", created_by: "thinking-provenance@1.0.0" }]);
    expect(query(database, "SELECT reasoning_effort_effective AS effort FROM runs")).toEqual([
      { effort: null },
    ]);

    const second = JSON.parse(run(root, "annotate-thinking", `--work=${work}`));
    expect(second).toMatchObject({ selectedRuns: 0, persisted: 0 });
    const forced = JSON.parse(
      run(root, "annotate-thinking", "--include-current", `--work=${work}`),
    );
    expect(forced).toMatchObject({ selectedRuns: 1, persisted: 0, reused: 1 });
    expect(count()).toBe(1);
  });
});
