import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import {
  REPLAY_BUNDLE_SCHEMA,
  serializeReplayBundle,
  sha256Bytes,
  type ReplayRun,
} from "../../experiment-core/src/index.js";
import { loadExperimentConfigFile } from "../../experiment-core/src/experiment-config.js";
import { datasetBaseImageTag, datasetImageTag, experimentImageTag } from "./container-contract.js";
import {
  buildExperimentImageLocally,
  type ExperimentConfigPaths,
  localRunDockerArgs,
  providerEnvEntries,
  reExecDockerArgs,
  sourceOverlayNotice,
  resolveReplayBundle,
} from "./dataset-workflow.js";

const BUNDLE_SHA = "d51f26aeed886d9d9e60068c614dcceee0e90b0017b9fae7b7c2bdb2d1a05552";
const GIT_SHA = "82479187a1b2c3d4e5f60718293a4b5c6d7e8f90";
const CONFIG_SHA = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

describe("Image-Tags", () => {
  it("bildet das Unterbau-Tag aus Bundle-Hash und den Image-Ids von Deps und Laufzeit", () => {
    expect(
      datasetBaseImageTag(BUNDLE_SHA, `sha256:${"a".repeat(64)}`, `sha256:${"b".repeat(64)}`),
    ).toBe(
      `masterarbeit-dataset-base:${BUNDLE_SHA.slice(0, 12)}-${"a".repeat(12)}-${"b".repeat(12)}`,
    );
  });

  it("bildet das Datensatz-Tag aus Bundle-Hash und Git-SHA", () => {
    expect(datasetImageTag(BUNDLE_SHA, GIT_SHA)).toBe(
      "masterarbeit-dataset:d51f26aeed88-82479187a1b2",
    );
  });

  it("marks a dataset image built on a dependency-key subset", () => {
    expect(datasetImageTag(BUNDLE_SHA, GIT_SHA, "c".repeat(64))).toBe(
      `masterarbeit-dataset:d51f26aeed88-82479187a1b2-subset-${"c".repeat(12)}`,
    );
  });

  it("bildet das Experiment-Tag aus Name und Config-Hash", () => {
    expect(experimentImageTag("vue70-closure-repair-qwen27b", CONFIG_SHA)).toBe(
      "masterarbeit-exp:vue70-closure-repair-qwen27b-0123456789ab",
    );
  });

  it("ersetzt Zeichen, die kein gueltiger Tag-Bestandteil sind", () => {
    expect(experimentImageTag("Qwen/Qwen3.6 27B", CONFIG_SHA)).toBe(
      "masterarbeit-exp:Qwen-Qwen3.6-27B-0123456789ab",
    );
  });
});

describe("Provider-Env-Whitelist", () => {
  it("reicht genau die dokumentierten Praefixe durch", () => {
    expect(
      providerEnvEntries({
        OPENAI_API_KEY: "geheim",
        OPENAI_BASE_URL: "http://127.0.0.1:8000/v1",
        VLLM_MANAGER_URL: "http://manager",
        VLLM_LEASE_TTL_SECONDS: "3600",
        DEEPSEEK_API_KEY: "d",
        OPENCODE_GO_API_KEY: "o",
        OPENROUTER_API_KEY: "r",
        HOME: "/root",
        AWS_SECRET_ACCESS_KEY: "nein",
        PATH: "/usr/bin",
      }),
    ).toEqual([
      "DEEPSEEK_API_KEY=d",
      "OPENAI_API_KEY=geheim",
      "OPENAI_BASE_URL=http://127.0.0.1:8000/v1",
      "OPENCODE_GO_API_KEY=o",
      "OPENROUTER_API_KEY=r",
      "VLLM_LEASE_TTL_SECONDS=3600",
      "VLLM_MANAGER_URL=http://manager",
    ]);
  });

  it("reicht die Endpunkt-Schalter des OpenAI-kompatiblen Providers durch", () => {
    expect(providerEnvEntries({ OPENAI_NATIVE_REASONING_EFFORT: "1", OPENAI_STREAM: "1" })).toEqual(
      ["OPENAI_NATIVE_REASONING_EFFORT=1", "OPENAI_STREAM=1"],
    );
  });

  it("laesst leere und ungesetzte Variablen weg", () => {
    expect(providerEnvEntries({ OPENAI_API_KEY: "", OPENAI_BASE_URL: undefined })).toEqual([]);
  });
});

describe("Lokaler Experiment-Image-Build (Dry-Run)", () => {
  function experimentFixture(): { root: string; experiment: ExperimentConfigPaths } {
    const source = fs.mkdtempSync(path.join(os.tmpdir(), "masterarbeit-exp-config-"));
    fs.writeFileSync(path.join(source, "experiment.json"), '{"name":"vue70"}\n');
    fs.writeFileSync(path.join(source, "prompt.json"), '{"prompt":"x"}\n');
    return {
      root: fs.mkdtempSync(path.join(os.tmpdir(), "masterarbeit-exp-root-")),
      experiment: {
        configPath: path.join(source, "experiment.json"),
        configDir: source,
        promptPath: path.join(source, "prompt.json"),
        name: "vue70-closure-repair-qwen27b",
        configSha256: CONFIG_SHA,
        experimentId: `vue70-closure-repair-qwen27b-${CONFIG_SHA.slice(0, 12)}`,
      },
    };
  }

  it("legt den Kontext unter dem uebergebenen Root an und kopiert Dockerfile, Config und Prompt", async () => {
    const { root, experiment } = experimentFixture();
    const built = await buildExperimentImageLocally({
      datasetImage: "masterarbeit-dataset:d51f26aeed88-82479187a1b2",
      experiment,
      root,
      dryRun: true,
    });
    expect(built.context).toBe(path.join(root, "experiment-context"));
    expect(fs.readdirSync(built.context).sort()).toEqual(["Dockerfile", "experiment"]);
    expect(fs.readdirSync(path.join(built.context, "experiment")).sort()).toEqual([
      "experiment.json",
      "prompt.json",
    ]);
    expect(fs.readFileSync(path.join(built.context, "Dockerfile"), "utf8")).toContain(
      "COPY experiment/ /experiment/",
    );
  });

  it("liefert die docker-build-Argumente der Experiment-Schicht", async () => {
    const { root, experiment } = experimentFixture();
    const built = await buildExperimentImageLocally({
      datasetImage: "masterarbeit-dataset:d51f26aeed88-82479187a1b2",
      experiment,
      root,
      dryRun: true,
    });
    expect(built.experimentImage).toBe(
      experimentImageTag("vue70-closure-repair-qwen27b", CONFIG_SHA),
    );
    expect(built.buildArgs).toEqual([
      "build",
      "--file",
      path.join(root, "experiment-context", "Dockerfile"),
      "--build-arg",
      "DATASET_IMAGE=masterarbeit-dataset:d51f26aeed88-82479187a1b2",
      "--build-arg",
      `EXPERIMENT_CONFIG_SHA256=${CONFIG_SHA}`,
      "--tag",
      built.experimentImage,
      path.join(root, "experiment-context"),
    ]);
  });
});

describe("Argumente des lokalen Laufs", () => {
  const basis = {
    experimentImage: "masterarbeit-exp:vue70-0123456789ab",
    results: "/var/tmp/lauf/results",
    work: "/var/tmp/lauf/work",
    env: ["OPENAI_API_KEY=geheim"],
  };

  it("bindet die Konfiguration nicht mehr ein und startet das Experiment-Image", () => {
    const args = localRunDockerArgs({ ...basis, allowDirty: false });
    expect(args.filter((arg) => arg.startsWith("--volume="))).toEqual([
      "--volume=/var/tmp/lauf/work:/work:rw",
      "--volume=/var/tmp/lauf/results:/results:rw",
    ]);
    expect(args.join(" ")).not.toContain("/experiment");
    expect(args.at(-1)).toBe(basis.experimentImage);
    expect(args).toContain("--env=OPENAI_API_KEY=geheim");
    expect(args).toContain(
      `--tmpfs=/tmp:rw,exec,nosuid,nodev,size=2048m,uid=${process.getuid?.() ?? 10001},gid=${process.getgid?.() ?? 10001}`,
    );
  });

  it("setzt das Kommando nur fuer --allow-dirty explizit, weil es das CMD ersetzt", () => {
    const args = localRunDockerArgs({ ...basis, allowDirty: true });
    expect(args.slice(args.indexOf(basis.experimentImage) + 1)).toEqual([
      "run-experiment",
      "--experiment=/experiment",
      "--dataset=/dataset",
      "--output=/results",
      "--work=/work",
      "--allow-dirty",
    ]);
  });
});

describe("Argumente des Hintergrundlaufs", () => {
  it("startet benannt und detached statt mit --rm", () => {
    const args = localRunDockerArgs({
      experimentImage: "masterarbeit-exp:vue70-0123456789ab",
      results: "/srv/scratch/runs/x/results",
      work: "/srv/scratch/runs/x/work",
      env: ["OPENAI_API_KEY"],
      allowDirty: false,
      detach: { name: "ma-exp-x" },
    });
    expect(args.slice(0, 3)).toEqual(["run", "--detach", "--name=ma-exp-x"]);
    expect(args).not.toContain("--rm");
    expect(args).toContain("--env=OPENAI_API_KEY");
  });
});

describe("re-exec Docker-Argumente", () => {
  const base = {
    datasetImage: "masterarbeit-dataset:abc-def",
    input: "/data/probe/input",
    results: "/data/probe/results",
    work: "/data/probe/work",
  };

  it("laeuft ohne Netz, mountet die Eingabe ro und die Ergebnisse rw", () => {
    const args = reExecDockerArgs(base);
    expect(args).toContain("--network=none");
    expect(args).toContain("--volume=/data/probe/input:/reexec:ro");
    expect(args).toContain("--volume=/data/probe/results:/results:rw");
    expect(args).toContain("--volume=/data/probe/work:/work:rw");
    expect(args.slice(args.indexOf(base.datasetImage))).toEqual([
      base.datasetImage,
      "re-exec",
      "--input=/reexec",
      "--dataset=/dataset",
      "--output=/results",
      "--work=/work",
    ]);
    expect(args.some((entry) => entry.startsWith("--env="))).toBe(false);
  });

  it("reicht Nebenlaeufigkeit und --keep-work durch", () => {
    const args = reExecDockerArgs({ ...base, concurrency: 2, keepWork: true });
    expect(args).toContain("--concurrency=2");
    expect(args).toContain("--keep-work");
  });

  it("reicht --resume, og-Cache und Harness-Stand durch", () => {
    const args = reExecDockerArgs({
      ...base,
      resume: true,
      ogCache: "/data/probe/og-cache",
      imageId: "sha256:abc",
      sourceOverlay: { repoRoot: "/repo", gitSha: GIT_SHA, sha256: "f".repeat(64) },
    });
    expect(args).toContain("--volume=/data/probe/og-cache:/og-cache:rw");
    expect(args).toContain("--env=RE_EXEC_IMAGE_ID=sha256:abc");
    expect(args).toContain(`--env=RE_EXEC_OVERLAY_SHA256=${"f".repeat(64)}`);
    expect(args.slice(-2)).toEqual(["--resume", "--og-cache=/og-cache"]);
  });

  it("reicht --suites durch", () => {
    expect(reExecDockerArgs(base).some((entry) => entry.startsWith("--suites"))).toBe(false);
    expect(reExecDockerArgs({ ...base, suites: "lazy" }).at(-1)).toBe("--suites=lazy");
  });

  it("reicht --reference und --coverage durch", () => {
    const args = reExecDockerArgs({ ...base, reference: true, coverage: true });
    expect(args.slice(-2)).toEqual(["--reference", "--coverage"]);
  });

  it("reicht --allow-dataset-mismatch durch", () => {
    expect(reExecDockerArgs(base)).not.toContain("--allow-dataset-mismatch");
    expect(reExecDockerArgs({ ...base, allowDatasetMismatch: true }).at(-1)).toBe(
      "--allow-dataset-mismatch",
    );
  });

  it("schaltet Core-Dumps im Container ab", () => {
    const args = reExecDockerArgs(base);
    expect(args).toContain("--ulimit=core=0");
    expect(args.indexOf("--ulimit=core=0")).toBeLessThan(args.indexOf(base.datasetImage));
  });

  it("reicht Zeit- und Heap-Deckel nur durch, wenn sie gesetzt sind", () => {
    const plain = reExecDockerArgs(base);
    expect(plain.some((entry) => /^--(?:suite-timeout-ms|max-heap-mb)=/.test(entry))).toBe(false);
    expect(
      reExecDockerArgs({ ...base, suiteTimeoutMs: 120000, maxHeapMb: 1024 }).slice(-2),
    ).toEqual(["--suite-timeout-ms=120000", "--max-heap-mb=1024"]);
  });

  it("nennt im Overlay-Hinweis den tatsaechlichen Zustand des Arbeitsbaums", () => {
    const sha = "0123456789abcdef0123456789abcdef01234567";
    expect(sourceOverlayNotice(sha, [])).toMatch(/\(0123456789ab, Arbeitsbaum sauber\)/);
    expect(sourceOverlayNotice(sha, ["pipelines/experiment-core/src/a.ts"])).toMatch(
      /Arbeitsbaum mit 1 geaenderten Datei\(en\)/,
    );
  });

  it("legt mit --source-overlay die drei Quellverzeichnisse read-only ueber das Image", () => {
    const args = reExecDockerArgs({
      ...base,
      sourceOverlay: { repoRoot: "/repo", gitSha: "abc123" },
    });
    for (const pkg of ["experiment-container", "version-harness", "experiment-core"]) {
      expect(args).toContain(`--volume=/repo/pipelines/${pkg}/src:/app/pipelines/${pkg}/src:ro`);
    }
    expect(args).toContain("--env=HARNESS_SOURCE_DIRTY=true");
    expect(args).toContain("--env=HARNESS_GIT_SHA=abc123");
  });
});

describe("replay bundle of a continuation", () => {
  const conversationPrompt = path.resolve(
    import.meta.dirname,
    "..",
    "..",
    "harness",
    "migration",
    "prompts",
    "framework-baseline-vis-retry-repair-edits-gespraech.json",
  );
  const run = (taskId: string): ReplayRun => ({
    taskId,
    replicate: 1,
    source: { experimentId: "framework-quelle-01-0123456789ab", recordSha256: "a".repeat(64) },
    calls: 2,
    usedM: 1,
    messages: [
      { role: "system", content: "sys" },
      { role: "user", content: "init" },
      { role: "assistant", content: "a1" },
      { role: "user", content: "f1" },
      { role: "assistant", content: "a2" },
      { role: "user", content: "f2" },
    ],
    rounds: [
      { round: 1, klasse: "statisch", errorKind: "typecheck", pass: null },
      { round: 2, klasse: "assertion", errorKind: null, pass: false },
    ],
    callRecords: [{ label: "c1" }, { label: "c2" }] as ReplayRun["callRecords"],
  });

  function fixture(options: { budgetN?: number; taskSubset?: string[]; tasks?: string[] } = {}) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "masterarbeit-replay-"));
    const replayRoot = path.join(root, "replay");
    fs.mkdirSync(replayRoot);
    const text = serializeReplayBundle({
      schemaVersion: REPLAY_BUNDLE_SCHEMA,
      sourceExperiment: "framework-quelle-01",
      runs: (options.tasks ?? ["task-a"]).map(run),
    });
    const bundleSha256 = sha256Bytes(text);
    const bundlePath = path.join(replayRoot, `${bundleSha256}.json`);
    fs.writeFileSync(bundlePath, text);
    const experimentRoot = path.join(root, "experiment");
    fs.mkdirSync(experimentRoot);
    fs.copyFileSync(conversationPrompt, path.join(experimentRoot, "prompt.json"));
    const configPath = path.join(experimentRoot, "experiment.json");
    const write = (replay: Record<string, unknown>) => {
      fs.writeFileSync(
        configPath,
        `${JSON.stringify({
          schemaVersion: "experiment-config-v2",
          name: "framework-quelle-fortsetzung-01",
          description: "continuation",
          dataset: { id: "framework-fixture", bundleSha256: null },
          prompt: { path: "prompt.json", sha256: sha256Bytes(fs.readFileSync(conversationPrompt)) },
          treatment: { provider: "openai-compatible", model: "gpt-6.1-sol" },
          tuning: {
            temperature: 0.6,
            thinking: "enabled",
            reasoningEffort: "low",
            maxOutputTokens: 65536,
            budgetN: options.budgetN ?? 4,
            budgetM: options.budgetN ?? 4,
          },
          execution: {
            repetitions: 1,
            concurrency: 1,
            ordering: "task-major-rotating",
            seed: "fixture",
            requestTimeoutMs: 600_000,
            llmMaxAttempts: 3,
            llmBackoffBaseMs: 1_000,
            ...(options.taskSubset ? { taskSubset: options.taskSubset } : {}),
            replay,
          },
          harness: {
            repairResponseFormat: "search-replace",
            testVisibility: "none",
            repairContext: "conversation",
          },
        })}\n`,
      );
      return loadExperimentConfigFile(configPath);
    };
    return { root, replayRoot, bundlePath, bundleSha256, configPath, write };
  }

  it("resolves the bundle by its content hash", () => {
    const { replayRoot, bundlePath, bundleSha256, write } = fixture({ taskSubset: ["task-a"] });
    const profile = write({ bundleSha256, sourceExperiment: "framework-quelle-01" });
    expect(resolveReplayBundle(profile, replayRoot)).toBe(bundlePath);
  });

  it("fails when the bundle is missing, altered or belongs to another experiment", () => {
    const { replayRoot, bundlePath, bundleSha256, write } = fixture();
    expect(() =>
      resolveReplayBundle(
        write({ bundleSha256: "0".repeat(64), sourceExperiment: "framework-quelle-01" }),
        replayRoot,
      ),
    ).toThrow(/names bundle 0{64}, but .* does not exist/);
    expect(() =>
      resolveReplayBundle(
        write({ bundleSha256, sourceExperiment: "framework-andere-01" }),
        replayRoot,
      ),
    ).toThrow(/continues framework-quelle-01/);
    const profile = write({ bundleSha256, sourceExperiment: "framework-quelle-01" });
    fs.appendFileSync(bundlePath, "\n");
    expect(() => resolveReplayBundle(profile, replayRoot)).toThrow(
      /execution\.replay\.bundleSha256 names/,
    );
  });

  it("fails when the budget is not larger or a planned run has no recording", () => {
    const small = fixture({ budgetN: 2 });
    expect(() =>
      resolveReplayBundle(
        small.write({ bundleSha256: small.bundleSha256, sourceExperiment: "framework-quelle-01" }),
        small.replayRoot,
      ),
    ).toThrow(/task-a#1: tuning\.budgetN=2 is not larger than the 2 recorded call\(s\)/);
    const uncovered = fixture({ taskSubset: ["task-a", "task-b"] });
    expect(() =>
      resolveReplayBundle(
        uncovered.write({
          bundleSha256: uncovered.bundleSha256,
          sourceExperiment: "framework-quelle-01",
        }),
        uncovered.replayRoot,
      ),
    ).toThrow(/task-b#1: no recorded run in the replay bundle/);
  });

  it("enters the experiment image as replay.json", async () => {
    const { root, bundlePath, bundleSha256, configPath, write } = fixture();
    write({ bundleSha256, sourceExperiment: "framework-quelle-01" });
    const experiment: ExperimentConfigPaths = {
      configPath,
      configDir: path.dirname(configPath),
      promptPath: path.join(path.dirname(configPath), "prompt.json"),
      name: "framework-quelle-fortsetzung-01",
      configSha256: CONFIG_SHA,
      experimentId: `framework-quelle-fortsetzung-01-${CONFIG_SHA.slice(0, 12)}`,
      replayBundlePath: bundlePath,
    };
    const built = await buildExperimentImageLocally({
      datasetImage: "masterarbeit-dataset:d51f26aeed88-82479187a1b2",
      experiment,
      root: path.join(root, "build"),
      dryRun: true,
    });
    expect(fs.readdirSync(path.join(built.context, "experiment")).sort()).toEqual([
      "experiment.json",
      "prompt.json",
      "replay.json",
    ]);
    expect(fs.readFileSync(path.join(built.context, "experiment", "replay.json"))).toEqual(
      fs.readFileSync(bundlePath),
    );
  });
});
