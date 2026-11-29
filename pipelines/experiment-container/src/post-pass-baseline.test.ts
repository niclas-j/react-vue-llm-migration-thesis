import { beforeEach, describe, expect, it } from "vitest";
import type { PostPassValidationResult } from "../../version-harness/src/post-pass-validation.js";
import {
  postPassBaseline,
  postPassBaselineKey,
  postPassConcurrencyFrom,
  resetPostPassBaselines,
  shouldWaivePostPass,
  type PostPassBaseline,
  type PostPassBaselineRequest,
} from "./post-pass-baseline.js";

function request(overrides: Partial<PostPassBaselineRequest> = {}): PostPassBaselineRequest {
  return {
    workRoot: "/work",
    workspaceLayer: "/bundle/layers/after",
    layerPath: "layers/after",
    dependencyRoot: "/deps",
    dependencyKey: "rancher-unit",
    packageRoot: "shell",
    timeout: 1_000,
    ...overrides,
  };
}

function failure(stage: "typecheck" | "build"): PostPassValidationResult {
  return {
    ok: false,
    checks: [],
    failure: {
      stage,
      errorKind: stage === "typecheck" ? "typecheck-failed" : "build-failed",
      message: "kaputt",
      infrastructureKind: null,
    },
  };
}

beforeEach(() => {
  resetPostPassBaselines();
});

describe("postPassBaseline", () => {
  it("führt den Check je Schlüssel genau einmal aus und teilt die Promise", async () => {
    let calls = 0;
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const measure = async (input: PostPassBaselineRequest): Promise<PostPassBaseline> => {
      calls += 1;
      await gate;
      return {
        key: postPassBaselineKey(input),
        logDir: "/work/logs",
        result: { ok: true, checks: [] },
      };
    };

    const pending = [
      postPassBaseline(request(), measure),
      postPassBaseline(request(), measure),
      postPassBaseline(request(), measure),
    ];
    release!();
    const resolved = await Promise.all(pending);

    expect(calls).toBe(1);
    expect(new Set(resolved).size).toBe(1);
    expect(resolved[0].key).toBe("layers/after|rancher-unit|shell");
  });

  it("trennt Schlüssel nach Layer, Dependency und Paketroot", async () => {
    let calls = 0;
    const measure = async (input: PostPassBaselineRequest): Promise<PostPassBaseline> => {
      calls += 1;
      return {
        key: postPassBaselineKey(input),
        logDir: "/work/logs",
        result: { ok: true, checks: [] },
      };
    };

    await postPassBaseline(request(), measure);
    await postPassBaseline(request({ packageRoot: "pkg/app" }), measure);
    await postPassBaseline(request({ dependencyKey: "other" }), measure);
    await postPassBaseline(request(), measure);

    expect(calls).toBe(3);
  });

  it("memoisiert einen Fehlschlag nicht", async () => {
    let calls = 0;
    const measure = async (): Promise<PostPassBaseline> => {
      calls += 1;
      throw new Error("Materialisierung fehlgeschlagen");
    };

    await expect(postPassBaseline(request(), measure)).rejects.toThrow("Materialisierung");
    await expect(postPassBaseline(request(), measure)).rejects.toThrow("Materialisierung");

    expect(calls).toBe(2);
  });
});

describe("shouldWaivePostPass", () => {
  it("erlässt den Check bei gleicher Stage im Gold-Baum", () => {
    expect(shouldWaivePostPass(failure("build").failure, failure("build"))).toBe(true);
  });

  it("erlässt nichts bei abweichender Stage oder heilem Gold-Baum", () => {
    expect(shouldWaivePostPass(failure("build").failure, failure("typecheck"))).toBe(false);
    expect(shouldWaivePostPass(failure("build").failure, { ok: true, checks: [] })).toBe(false);
    expect(shouldWaivePostPass(undefined, failure("build"))).toBe(false);
  });
});

describe("postPassConcurrencyFrom", () => {
  it("defaults to one build slot without the env var", () => {
    expect(postPassConcurrencyFrom({})).toBe(1);
  });

  it("accepts integers from 1 to 8", () => {
    expect(postPassConcurrencyFrom({ MIGRATION_POST_PASS_CONCURRENCY: "1" })).toBe(1);
    expect(postPassConcurrencyFrom({ MIGRATION_POST_PASS_CONCURRENCY: "3" })).toBe(3);
    expect(postPassConcurrencyFrom({ MIGRATION_POST_PASS_CONCURRENCY: "8" })).toBe(8);
  });

  it("rejects anything else", () => {
    for (const raw of ["", "0", "9", "2.5", "-1", "abc"]) {
      expect(() => postPassConcurrencyFrom({ MIGRATION_POST_PASS_CONCURRENCY: raw })).toThrow(
        "MIGRATION_POST_PASS_CONCURRENCY must be an integer from 1 to 8",
      );
    }
  });
});
