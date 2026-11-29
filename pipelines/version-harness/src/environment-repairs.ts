/**
 * Fehlergetriggerte Umgebungsreparaturen für historische Repositorystände. Beide greifen erst nach
 * einem Fehlschlag mit genau ihrer Signatur und ändern nur die Prozessumgebung, nie Quelltext,
 * Lockfile oder Testauswahl. Ein Lauf, der ohne sie grün ist, sieht sie nie; darum bleiben alle
 * bestehenden grünen Nachweise unberührt. Validierung (validate.ts), gescopte Testläufe (run.ts,
 * post-pass-validation.ts) und die Experiment-Seite (prepare-dependencies.ts,
 * migration-task-runner.ts) nutzen dieselben Prädikate. Der Node-Major-Retry nach einer
 * Testsignatur wechselt dagegen die Runtime des ganzen Paares; die Experimentseite übernimmt ihn
 * über `nodePlan` und die Install-Marker der Validierung.
 */

/**
 * [setup] Node ≥ 17 bündelt OpenSSL 3, das MD4 nur noch im Legacy-Provider führt. webpack ≤ 4
 * (auch in vue-cli 4 und next ≤ 11 gebündelt) hasht Module mit MD4 und bricht dort mit
 * `ERR_OSSL_EVP_UNSUPPORTED` ab. Unter Node < 17 ist das Flag in NODE_OPTIONS ein harter Fehler.
 */
export const OPENSSL_LEGACY_PROVIDER_FLAG = "--openssl-legacy-provider";
export const OPENSSL_LEGACY_PROVIDER_MIN_NODE_MAJOR = 17;
const OPENSSL_LEGACY_PROVIDER_SIGNATURE =
  /ERR_OSSL_EVP_UNSUPPORTED|digital envelope routines::unsupported/;

/**
 * [setup] Projektlokales `engine-strict=true` (.npmrc) macht aus einem engines-Hinweis des
 * Root-Pakets einen Installationsabbruch, sobald die Runtime nicht exakt dem Pin des damaligen
 * CI-Hosts entspricht (`~18.12.0`, `npm ~8.19.0`). npm ci und pnpm --frozen-lockfile installieren
 * trotzdem ausschließlich die im Lockfile aufgelösten Versionen; die Umgebungsvariable hat Vorrang
 * vor der Projekt-.npmrc. Warnungen (`npm warn EBADENGINE`) lösen die Reparatur nicht aus.
 */
const ENGINE_STRICT_SIGNATURE =
  /(?:npm ERR!|npm error) code EBADENGINE|ERR_PNPM_UNSUPPORTED_ENGINE/;

export type EnvironmentRepairKind = "openssl-legacy-provider" | "engine-strict-override";

function nodeOptions(env: NodeJS.ProcessEnv): string[] {
  return (env.NODE_OPTIONS ?? "").split(/\s+/).filter(Boolean);
}

export function hasOpensslLegacyProvider(env: NodeJS.ProcessEnv): boolean {
  return nodeOptions(env).includes(OPENSSL_LEGACY_PROVIDER_FLAG);
}

/** Node-Major aus `22`, `v22.1.0`, `node@18` oder `node@16.19.1 (npx)`. */
export function nodeMajorOf(version: string | number | undefined): number | undefined {
  if (typeof version === "number") return Number.isInteger(version) ? version : undefined;
  const major = version?.trim().match(/^(?:node@)?v?(\d+)/)?.[1];
  return major === undefined ? undefined : Number(major);
}

/**
 * Retry mit Legacy-Provider nur bei belegter OpenSSL-3-Signatur unter einer Node-Major, die das
 * Flag akzeptiert, und nur einmal (das Flag darf noch nicht gesetzt sein).
 */
export function needsOpensslLegacyProvider(
  output: string,
  nodeMajor: number | undefined,
  env: NodeJS.ProcessEnv = {},
): boolean {
  return (
    nodeMajor !== undefined &&
    nodeMajor >= OPENSSL_LEGACY_PROVIDER_MIN_NODE_MAJOR &&
    !hasOpensslLegacyProvider(env) &&
    OPENSSL_LEGACY_PROVIDER_SIGNATURE.test(output)
  );
}

export function withOpensslLegacyProvider(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (hasOpensslLegacyProvider(env)) return env;
  return { ...env, NODE_OPTIONS: [...nodeOptions(env), OPENSSL_LEGACY_PROVIDER_FLAG].join(" ") };
}

export function needsEngineStrictOverride(output: string, env: NodeJS.ProcessEnv = {}): boolean {
  return env.npm_config_engine_strict !== "false" && ENGINE_STRICT_SIGNATURE.test(output);
}

export function withEngineStrictDisabled(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...env, npm_config_engine_strict: "false" };
}

export function applyEnvironmentRepairs(
  env: NodeJS.ProcessEnv,
  repairs: Iterable<EnvironmentRepairKind>,
): NodeJS.ProcessEnv {
  let repaired = env;
  for (const repair of repairs) {
    repaired =
      repair === "openssl-legacy-provider"
        ? withOpensslLegacyProvider(repaired)
        : withEngineStrictDisabled(repaired);
  }
  return repaired;
}

export interface RepairableRun {
  status: number | null;
  stdout?: string | null;
  stderr?: string | null;
}

/**
 * Führt `run` aus und wiederholt nach einem Fehlschlag mit belegter Signatur, jede erlaubte
 * Reparatur höchstens einmal. Ein grüner erster Lauf bleibt unverändert und ohne Reparatur.
 */
export function runWithEnvironmentRepairs<T extends RepairableRun>(
  run: (env: NodeJS.ProcessEnv) => T,
  env: NodeJS.ProcessEnv,
  nodeMajor: number | undefined,
  allowed: readonly EnvironmentRepairKind[],
): { result: T; env: NodeJS.ProcessEnv; repairs: EnvironmentRepairKind[] } {
  let current = env;
  let result = run(current);
  const repairs: EnvironmentRepairKind[] = [];
  for (;;) {
    if (result.status === 0) break;
    const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
    const next = allowed.find((repair) =>
      repair === "engine-strict-override"
        ? needsEngineStrictOverride(output, current)
        : needsOpensslLegacyProvider(output, nodeMajor, current),
    );
    if (!next) break;
    repairs.push(next);
    current = applyEnvironmentRepairs(current, [next]);
    result = run(current);
  }
  return { result, env: current, repairs };
}

/**
 * [setup] Testabbrüche, die an der Node-Major selbst hängen und sich nur durch eine andere Major
 * beheben lassen. Neuere Node-Majors führen `globalThis.performance` als nur lesbare Eigenschaft,
 * die ältere Fake-Timer-Implementierungen überschreiben wollen (→ nächstniedrigere Major). Globales
 * `fetch` samt `Response`/`Headers`/`Request` gibt es erst ab Node 18 (→ nächsthöhere Major ≥ 18).
 */
export type NodeMajorRetrySignature = "read-only-performance" | "missing-fetch-global";

const NODE_MAJOR_RETRY_SIGNATURES: ReadonlyArray<[NodeMajorRetrySignature, RegExp]> = [
  ["read-only-performance", /Cannot assign to read only property 'performance'/],
  ["missing-fetch-global", /ReferenceError: (?:Response|fetch|Headers|Request) is not defined/],
];

export function nodeMajorRetrySignature(output: string): NodeMajorRetrySignature | undefined {
  return NODE_MAJOR_RETRY_SIGNATURES.find(([, signature]) => signature.test(output))?.[0];
}

/** Aktive Reparaturen einer Umgebung, in fester Reihenfolge für die Provenienz. */
export function activeEnvironmentRepairs(env: NodeJS.ProcessEnv): EnvironmentRepairKind[] {
  const repairs: EnvironmentRepairKind[] = [];
  if (env.npm_config_engine_strict === "false") repairs.push("engine-strict-override");
  if (hasOpensslLegacyProvider(env)) repairs.push("openssl-legacy-provider");
  return repairs;
}
