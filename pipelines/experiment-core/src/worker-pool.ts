export interface PoolResult<T, R> {
  index: number;
  job: T;
  result: R;
  failed: boolean;
  /** Durch den Fehlschlag eines anderen Jobs aktiv beendet. */
  aborted: boolean;
}

export interface PoolSummary<T, R> {
  results: Array<PoolResult<T, R>>;
  stoppedEarly: boolean;
  notStarted: number;
}

export async function runWorkerPool<T, R>(options: {
  jobs: T[];
  concurrency: number;
  execute(job: T, index: number, signal: AbortSignal, workerIndex: number): Promise<R>;
  failed(result: R): boolean;
  resourceKey?: (job: T, index: number) => string;
  stopOnFailure?: boolean;
  /** Vor jedem Jobstart geprüft; true beendet die Vergabe, laufende Jobs bleiben unberührt. */
  halt?: () => boolean;
}): Promise<PoolSummary<T, R>> {
  if (!Number.isInteger(options.concurrency) || options.concurrency < 1) {
    throw new Error("concurrency muss ganzzahlig >=1 sein");
  }
  const pending = options.jobs.map((_, index) => index);
  const activeResources = new Set<string>();
  const results: Array<PoolResult<T, R>> = [];
  let stopStarting = false;
  const controller = new AbortController();
  const resourceKey = options.resourceKey ?? ((_: T, index: number) => String(index));

  const take = (): { index: number; job: T; resource: string } | null => {
    if (!stopStarting && options.halt?.()) stopStarting = true;
    if (stopStarting) return null;
    const position = pending.findIndex(
      (index) => !activeResources.has(resourceKey(options.jobs[index], index)),
    );
    if (position < 0) return null;
    const [index] = pending.splice(position, 1);
    const resource = resourceKey(options.jobs[index], index);
    activeResources.add(resource);
    return { index, job: options.jobs[index], resource };
  };

  const worker = async (workerIndex: number): Promise<void> => {
    while (!stopStarting) {
      const selected = take();
      if (!selected) return;
      try {
        const result = await options.execute(
          selected.job,
          selected.index,
          controller.signal,
          workerIndex,
        );
        const failed = options.failed(result);
        const aborted = controller.signal.aborted;
        results.push({ index: selected.index, job: selected.job, result, failed, aborted });
        if (failed && !aborted && options.stopOnFailure !== false) {
          stopStarting = true;
          controller.abort();
        }
      } finally {
        activeResources.delete(selected.resource);
      }
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(options.concurrency, options.jobs.length) }, (_, workerIndex) =>
      worker(workerIndex),
    ),
  );
  results.sort((a, b) => a.index - b.index);
  return { results, stoppedEarly: stopStarting, notStarted: pending.length };
}
