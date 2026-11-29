// Preflight läuft vor Installation und Build und kann daher keine unversionierten Buildoutputs
// enthalten. Nur die Voll-Extraktion nach der Validierung benötigt die angehobene Policy.
export const PREFLIGHT_SYMBOL_POLICY_VERSION = 9;
export const SYMBOL_POLICY_VERSION = 12;
export const SYMBOL_DOCUMENT_SCHEMA = "version-symbols-v4";
export const SYMBOL_POOL_SCHEMA = "version-symbol-pool-v7";

/**
 * Preflight-Policy, die zusammen mit der jeweiligen Symbolpolicy galt. Jede Anhebung von
 * SYMBOL_POLICY_VERSION braucht hier einen Eintrag. Ein Übertrag über eine Symbolpolicy-Anhebung
 * ist nur zulässig, wenn jeder Schritt auch die Preflight-Policy angehoben hat: Nur dann kann
 * der installationsfreie Preflight die Änderung überhaupt sichtbar machen (v11 änderte z. B.
 * ausschließlich die Closure über installierte node_modules).
 */
export const PREFLIGHT_POLICY_BY_SYMBOL_POLICY: Readonly<Record<number, number>> = {
  7: 6,
  8: 6,
  9: 7,
  10: 8,
  11: 8,
  12: 9,
};
