import { sha256Bytes } from "./fs.js";

export function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
      a.localeCompare(b),
    );
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function stableJsonSha256(value: unknown): string {
  return sha256Bytes(stableJson(value));
}

export const matrixConfigurationSha256 = stableJsonSha256;

export function deterministicMatrixOrder<T>(
  values: T[],
  seed: string,
  key: (value: T) => string,
): T[] {
  return [...values].sort((first, second) => {
    const firstKey = key(first);
    const secondKey = key(second);
    const firstHash = sha256Bytes(`${seed}\0${firstKey}`);
    const secondHash = sha256Bytes(`${seed}\0${secondKey}`);
    return firstHash.localeCompare(secondHash) || firstKey.localeCompare(secondKey);
  });
}
