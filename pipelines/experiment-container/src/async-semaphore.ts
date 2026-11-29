/**
 * Begrenzt die Zahl gleichzeitig laufender Tasks. Wartende werden in Eingangsreihenfolge (FIFO)
 * geweckt; ein freiwerdender Slot bleibt für den nächsten Wartenden reserviert, damit ein späterer
 * Aufrufer sich nicht vordrängt.
 */
export class AsyncSemaphore {
  private readonly limit: number;
  private readonly waiting: Array<() => void> = [];
  private running = 0;

  constructor(limit: number) {
    if (!Number.isInteger(limit) || limit < 1) {
      throw new RangeError(`AsyncSemaphore: limit muss eine positive Ganzzahl sein, war ${limit}`);
    }
    this.limit = limit;
  }

  /** Belegte Slots inklusive der bereits für Wartende reservierten. */
  active(): number {
    return this.running;
  }

  /** Aufrufer, die noch auf einen Slot warten. */
  pending(): number {
    return this.waiting.length;
  }

  async run<T>(task: () => Promise<T>): Promise<T> {
    await this.acquire();
    try {
      return await task();
    } finally {
      this.release();
    }
  }

  private acquire(): Promise<void> {
    if (this.running < this.limit && !this.waiting.length) {
      this.running += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.waiting.push(resolve);
    });
  }

  private release(): void {
    const next = this.waiting.shift();
    if (next) next();
    else this.running -= 1;
  }
}
