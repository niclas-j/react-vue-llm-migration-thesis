import * as fs from "node:fs";
import * as path from "node:path";
import { killProcessesUnder, sha256 } from "../../experiment-core/src/index.js";
import {
  runPostPassValidationAsync,
  type PostPassOptions,
  type PostPassValidationResult,
} from "../../version-harness/src/post-pass-validation.js";
import { AsyncSemaphore } from "./async-semaphore.js";
import { MAX_POST_PASS_CONCURRENCY, POST_PASS_CONCURRENCY_ENV } from "./container-contract.js";
import { reflinkDirectory } from "./copy-tree.js";
import { attachDependencyLayer } from "./dependency-layer.js";

/**
 * Post-PASS means a production build. The default of 1 is for the queue runner, where 16 jobs share
 * an 8-CPU cap: concurrent builds there hit the test timeout, which aborts the whole run as an
 * infrastructure error. Local starts on a larger host may raise it via the environment.
 */
export function postPassConcurrencyFrom(env: NodeJS.ProcessEnv): number {
  const raw = env[POST_PASS_CONCURRENCY_ENV];
  if (raw === undefined) return 1;
  const value = Number(raw);
  if (!/^\d+$/.test(raw.trim()) || value < 1 || value > MAX_POST_PASS_CONCURRENCY) {
    throw new Error(
      `${POST_PASS_CONCURRENCY_ENV} must be an integer from 1 to ${MAX_POST_PASS_CONCURRENCY}: ${JSON.stringify(raw)}`,
    );
  }
  return value;
}

export const POST_PASS_CONCURRENCY = postPassConcurrencyFrom(process.env);

export const POST_PASS_SEMAPHORE = new AsyncSemaphore(POST_PASS_CONCURRENCY);

export interface PostPassBaselineRequest {
  workRoot: string;
  workspaceLayer: string;
  layerPath: string;
  dependencyRoot: string;
  dependencyKey: string;
  packageRoot: string;
  timeout: number;
  /** Same stage selection as the job's post-pass; absent = every planned stage. */
  stages?: PostPassOptions["stages"];
}

export interface PostPassBaseline {
  key: string;
  logDir: string;
  result: PostPassValidationResult;
}

export function postPassBaselineKey(request: PostPassBaselineRequest): string {
  return `${request.layerPath}|${request.dependencyKey}|${request.packageRoot}${
    request.stages === undefined ? "" : `|${request.stages.join(",")}`
  }`;
}

const baselines = new Map<string, Promise<PostPassBaseline>>();

/** Nur für Tests: die Memoisierung überlebt sonst den gesamten Experimentlauf. */
export function resetPostPassBaselines(): void {
  baselines.clear();
}

/**
 * Prüft im pristinen Gold-After-Baum (ohne Before-Overlay), ob die nativen Post-PASS-Skripte dort
 * überhaupt laufen. Die Qualifikation des Datensatzes deckt diese Skripte nicht ab.
 */
async function measureBaseline(request: PostPassBaselineRequest): Promise<PostPassBaseline> {
  const key = postPassBaselineKey(request);
  const root = path.join(request.workRoot, "post-pass-baseline", sha256(key).slice(0, 16));
  const workspace = path.join(root, "workspace");
  const logDir = path.join(root, "logs");
  fs.rmSync(workspace, { recursive: true, force: true });
  fs.mkdirSync(logDir, { recursive: true });
  try {
    reflinkDirectory(request.workspaceLayer, workspace, { writable: true });
    await attachDependencyLayer(workspace, request.dependencyRoot, request.dependencyKey);
    const result = await POST_PASS_SEMAPHORE.run(() =>
      runPostPassValidationAsync({
        tree: workspace,
        packageRoot: request.packageRoot,
        round: 0,
        logDir,
        timeout: request.timeout,
        ...(request.stages === undefined ? {} : { stages: request.stages }),
      }),
    );
    return { key, logDir, result };
  } finally {
    killProcessesUnder(root);
    fs.rmSync(workspace, { recursive: true, force: true });
  }
}

/**
 * Genau ein Baseline-Lauf je Layer/Dependency/Paketroot: alle nebenläufigen Jobs teilen sich die
 * Promise. Ein Fehlschlag wird nicht memoisiert, damit ein späterer Job es erneut versuchen kann.
 */
export function postPassBaseline(
  request: PostPassBaselineRequest,
  measure: (request: PostPassBaselineRequest) => Promise<PostPassBaseline> = measureBaseline,
): Promise<PostPassBaseline> {
  const key = postPassBaselineKey(request);
  const pending = baselines.get(key);
  if (pending) return pending;
  const started = measure(request).catch((error: unknown) => {
    baselines.delete(key);
    throw error;
  });
  baselines.set(key, started);
  return started;
}

/**
 * Der Check gilt als nicht anwendbar, wenn der Gold-Baum in derselben Stage scheitert — dann misst
 * er eine Vorbelastung des Repositories, nicht die Modellausgabe.
 */
export function shouldWaivePostPass(
  jobFailure: PostPassValidationResult["failure"],
  baseline: PostPassValidationResult,
): boolean {
  if (!jobFailure || baseline.ok) return false;
  return baseline.failure?.stage === jobFailure.stage;
}
