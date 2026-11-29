/**
 * Einzige Lesestelle der `HARNESS_*`-Bauumgebung, die die Images als ENV mitliefern. Die Gates
 * (Dirty-Sperre, 40-stelliger Commit-Hash) prüfen selbst — hier wird nur normalisiert.
 */
export interface HarnessEnvironment {
  gitSha: string | null;
  sourceSha256: string | null;
  dirty: boolean | null;
  imageDigest: string | null;
}

function text(value: string | undefined): string | null {
  return value?.trim() || null;
}

export function readHarnessEnvironment(
  env: Readonly<Record<string, string | undefined>>,
): HarnessEnvironment {
  const dirty = text(env.HARNESS_SOURCE_DIRTY);
  return {
    gitSha: text(env.HARNESS_GIT_SHA),
    sourceSha256: text(env.HARNESS_SOURCE_SHA256),
    dirty: dirty === "true" ? true : dirty === "false" ? false : null,
    imageDigest: text(env.HARNESS_IMAGE_DIGEST),
  };
}
