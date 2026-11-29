export interface YarnMirrorRecovery {
  originalUrl: string;
  mirrorUrl: string;
  sha512: string;
}

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Plant nur einen byte-verifizierbaren Retry für ein konkret verschwundenes Yarn-v1-Tarball. */
export function yarnMirrorRecovery(
  lockfile: string,
  failureOutput: string,
): YarnMirrorRecovery | null {
  const failedUrl = failureOutput.match(
    /https:\/\/registry\.yarnpkg\.com\/[^\s"']+\.tgz(?=:\s+Request failed\s+["']404 Not Found)/i,
  )?.[0];
  if (!failedUrl) return null;

  const block = lockfile
    .split(/\n\s*\n/)
    .find((candidate) =>
      new RegExp(`resolved\\s+"${escapeRegExp(failedUrl)}(?:#[^"]*)?"`).test(candidate),
    );
  const entry = block?.match(/(?:^|\n)\s*integrity\s+sha512-([A-Za-z0-9+/=]+)\s*(?:\n|$)/);
  if (!entry) return null;
  return {
    originalUrl: failedUrl,
    mirrorUrl: failedUrl.replace(
      "https://registry.yarnpkg.com/",
      "https://registry.npmmirror.com/",
    ),
    sha512: entry[1],
  };
}
