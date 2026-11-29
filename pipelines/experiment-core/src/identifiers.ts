/** Gemeinsames Muster für Experiment- und Datensatz-IDs aller ma-Kommandos. */
export const SAFE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/;

/** Dasselbe Muster mit engerer Längengrenze für Namen aus Registries und Manifesten. */
export function safeName(value: unknown, label: string, maximum: number): string {
  if (
    typeof value !== "string" ||
    !new RegExp(`^[A-Za-z0-9][A-Za-z0-9._-]{0,${maximum - 1}}$`).test(value)
  ) {
    throw new Error(`${label} ist ungültig`);
  }
  return value;
}
