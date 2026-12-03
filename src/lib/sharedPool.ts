// Runs tasks through one shared resource, a few at a time: the resource opens with the first task and closes when the
// last one finishes. Identity look-ups use it (src/lib/identityLookups.ts), so that a wall of cards, each looked up on its
// own, shares one relay pool instead of opening a pool per card.

const unwanted = () => new DOMException('No longer wanted', 'AbortError');

/**
 * `run(task, signal)`: at most `max` tasks at once, the rest in the order they asked. A task still waiting when its
 * `signal` aborts leaves the queue and rejects with an AbortError; a task that has started runs to the end.
 */
export function sharedRunner<R extends { close(): void }>(open: () => R, max: number) {
  let resource: R | null = null;
  // Slots held: tasks running, plus a slot handed to a waiting task that hasn't resumed yet.
  let held = 0;
  const waiting: Array<() => void> = [];
  return async function run<T>(task: (resource: R) => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) throw unwanted();
    if (held < max) held++;
    else
      // Resumes with the slot of a task that finished.
      await new Promise<void>((go, stop) => {
        const turn = () => {
          signal?.removeEventListener('abort', leave);
          go();
        };
        const leave = () => {
          const i = waiting.indexOf(turn);
          if (i >= 0) waiting.splice(i, 1);
          stop(unwanted());
        };
        waiting.push(turn);
        signal?.addEventListener('abort', leave, { once: true });
      });
    try {
      resource ??= open();
      return await task(resource);
    } finally {
      const next = waiting.shift();
      if (next) next(); // the slot passes on, and the next task reuses the open resource
      else if (--held === 0 && resource) {
        const done = resource;
        resource = null;
        try {
          done.close();
        } catch {
          // The task's own result stands; a resource that fails to close has nothing left to give.
        }
      }
    }
  };
}
