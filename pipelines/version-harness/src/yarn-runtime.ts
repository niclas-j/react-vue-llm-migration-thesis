import * as fs from "node:fs";
import * as path from "node:path";

export function declaredPackageManager(tree: string): string | undefined {
  try {
    const value = JSON.parse(
      fs.readFileSync(path.join(tree, "package.json"), "utf8"),
    )?.packageManager;
    return typeof value === "string" ? value.split("+")[0] : undefined;
  } catch {
    return undefined;
  }
}

export function localYarnPath(tree: string): string | undefined {
  try {
    const configured = fs
      .readFileSync(path.join(tree, ".yarnrc.yml"), "utf8")
      .match(/^\s*yarnPath:\s*['"]?([^'"\s]+)['"]?\s*$/m)?.[1];
    if (!configured) return undefined;
    const resolved = path.resolve(tree, configured);
    if (resolved !== tree && !resolved.startsWith(tree + path.sep)) return undefined;
    return fs.existsSync(resolved) ? resolved : undefined;
  } catch {
    return undefined;
  }
}

export function isYarnBerry(tree: string): boolean {
  const declaredMajor = declaredPackageManager(tree)?.match(/^yarn@(\d+)/)?.[1];
  if (localYarnPath(tree) || (declaredMajor && Number(declaredMajor) >= 2)) return true;
  if (fs.existsSync(path.join(tree, ".yarnrc.yml"))) return true;
  try {
    return /^__metadata:\s*$/m.test(fs.readFileSync(path.join(tree, "yarn.lock"), "utf8"));
  } catch {
    return false;
  }
}
