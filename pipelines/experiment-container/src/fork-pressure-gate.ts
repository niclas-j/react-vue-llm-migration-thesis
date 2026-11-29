import { sleep as defaultSleep } from "../../experiment-core/src/io.js";

/** Je Job; danach bleibt der Lauf als not-evaluable stehen. */
export const FORK_PRESSURE_MAX_RETRIES = 4;
export const FORK_PRESSURE_BASE_PAUSE_MS = 30_000;
export const FORK_PRESSURE_MAX_PAUSE_MS = 300_000;

/**
 * Prozessweite Bremse gegen PID-Erschöpfung: Meldet ein Job Fork-Druck, pausieren alle Worker
 * gemeinsam. Ohne das zieht der Pool die Restqueue in Sekunden als Fehlläufe durch.
 */
export class ForkPressureGate {
  private tripCount = 0;
  private pausedUntil = 0;

  constructor(
    private readonly now: () => number = Date.now,
    private readonly sleep: (ms: number) => Promise<void> = defaultSleep,
  ) {}

  get trips(): number {
    return this.tripCount;
  }

  /** Pausiert alle Starts; Pause = min(base · 2^(trips-1), max), gerechnet ab jetzt. */
  trip(): number {
    this.tripCount += 1;
    const pauseMs = Math.min(
      FORK_PRESSURE_BASE_PAUSE_MS * 2 ** (this.tripCount - 1),
      FORK_PRESSURE_MAX_PAUSE_MS,
    );
    this.pausedUntil = Math.max(this.pausedUntil, this.now() + pauseMs);
    return pauseMs;
  }

  /** Läuft gerade eine Pause? Verhindert, dass ein zweiter Auslöser sie unnötig verlängert. */
  isPaused(): boolean {
    return this.pausedUntil > this.now();
  }

  /** Wartet, bis eine laufende Pause abgelaufen ist; gibt die tatsächlich gewartete Zeit zurück. */
  async wait(): Promise<number> {
    let waited = 0;
    for (;;) {
      // Schleife statt einmaligem sleep: ein anderer Job kann während des Wartens erneut auslösen.
      const remaining = this.pausedUntil - this.now();
      if (remaining <= 0) return waited;
      await this.sleep(remaining);
      waited += remaining;
    }
  }
}

export const FORK_PRESSURE_GATE = new ForkPressureGate();
