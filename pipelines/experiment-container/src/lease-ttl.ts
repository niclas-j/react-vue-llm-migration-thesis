/** vLLM-Lease-Vertrag: ganzzahlige TTL zwischen 60 und 86400 Sekunden. */
export function assertLeaseTtlSeconds(value: unknown, quelle: string): number {
  if (!Number.isInteger(value) || Number(value) < 60 || Number(value) > 86_400) {
    throw new Error(`${quelle} muss ganzzahlig zwischen 60 und 86400 liegen`);
  }
  return Number(value);
}
