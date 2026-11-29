import * as path from "node:path";

/** Generische JSON-Prüfer der Manifest-Parser (Bundle-Vertrag, Migrationstask, Lifecycle). */

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };

export interface RelativePathOptions {
  /** Erlaubt den Gesamtpfad "." (Verweis auf das Wurzelverzeichnis selbst). */
  allowDot?: boolean;
  /** Erlaubt "."-Segmente innerhalb des Pfads (nicht normalisierte Schreibweise a/./b). */
  allowDotSegments?: boolean;
}

export function record(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} muss ein Objekt sein`);
  }
  return value as Record<string, unknown>;
}

export function string(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${label} muss eine nichtleere Zeichenkette sein`);
  }
  return value;
}

export function isoDate(value: unknown, label: string): string {
  const parsed = string(value, label);
  if (!Number.isFinite(Date.parse(parsed))) throw new Error(`${label} ist kein ISO-Zeitpunkt`);
  return parsed;
}

export function integer(value: unknown, label: string, minimum: number): number {
  if (!Number.isInteger(value) || Number(value) < minimum) {
    throw new Error(`${label} muss eine ganze Zahl >= ${minimum} sein`);
  }
  return Number(value);
}

export function sha256Hex(value: unknown, label: string): string {
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value)) {
    throw new Error(`${label} ist kein SHA-256`);
  }
  return value;
}

export function boolean(value: unknown, label: string): boolean {
  if (typeof value !== "boolean") throw new Error(`${label} muss boolesch sein`);
  return value;
}

export function relativePath(
  value: unknown,
  label: string,
  options: RelativePathOptions = {},
): string {
  const parsed = string(value, label).replaceAll("\\", "/");
  const segmentInvalid = (segment: string): boolean =>
    segment === "" || segment === ".." || (segment === "." && !options.allowDotSegments);
  if (
    path.posix.isAbsolute(parsed) ||
    (parsed === "." && !options.allowDot) ||
    parsed.split("/").some(segmentInvalid)
  ) {
    throw new Error(`${label} muss ein sicherer relativer Pfad sein`);
  }
  return parsed;
}

export function enumValue<T extends string>(
  value: unknown,
  allowed: readonly T[],
  label: string,
): T {
  if (!allowed.includes(value as T)) throw new Error(`${label} ist ungültig`);
  return value as T;
}

export function stringList(value: unknown, label: string, allowEmpty = true): string[] {
  if (!Array.isArray(value) || (!allowEmpty && value.length === 0)) {
    throw new Error(`${label} muss eine${allowEmpty ? "" : " nichtleere"} Liste sein`);
  }
  const parsed = value.map((entry, index) => string(entry, `${label}[${index}]`));
  if (new Set(parsed).size !== parsed.length) throw new Error(`${label} enthält Duplikate`);
  return parsed;
}

export function assertExactKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  label: string,
): void {
  const unknown = Object.keys(value).filter((key) => !allowed.includes(key));
  if (unknown.length) throw new Error(`${label} enthält unbekannte Felder: ${unknown.join(", ")}`);
}

export function jsonValue(value: unknown, label: string): asserts value is JsonValue {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  ) {
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((entry, index) => jsonValue(entry, `${label}[${index}]`));
    return;
  }
  if (value && typeof value === "object") {
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      jsonValue(entry, `${label}.${key}`);
    }
    return;
  }
  throw new Error(`${label} enthält keinen zulässigen JSON-Wert`);
}
