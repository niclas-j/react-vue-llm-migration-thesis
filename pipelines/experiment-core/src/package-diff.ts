/** Ausschnitt einer package.json, den der Dependency-Diff braucht. */
export interface PackageJsonLike {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

/** Geänderte Dependencies before->after (dependencies + devDependencies), inklusive neu/entfernt. */
export function dependencyDiff(before: PackageJsonLike, after: PackageJsonLike): string[] {
  const beforeDependencies = { ...(before.dependencies ?? {}), ...(before.devDependencies ?? {}) };
  const afterDependencies = { ...(after.dependencies ?? {}), ...(after.devDependencies ?? {}) };
  const names = [
    ...new Set([...Object.keys(beforeDependencies), ...Object.keys(afterDependencies)]),
  ];
  return names
    .sort()
    .flatMap((name) => {
      const previous = beforeDependencies[name];
      const next = afterDependencies[name];
      return previous === next ? [] : [`${name}: ${previous ?? "neu"} -> ${next ?? "entfernt"}`];
    })
    .slice(0, 40);
}
