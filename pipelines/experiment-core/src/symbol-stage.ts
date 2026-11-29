/** Kanonische Symbolstufen der Extraktion; einzige Quelle für alle Pakete. */
export const SYMBOL_STAGES = ["S1", "S2", "S3", "S4"] as const;

export type SymbolStage = (typeof SYMBOL_STAGES)[number];
