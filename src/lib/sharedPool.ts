// Runs tasks through one shared resource, a few at a time: the resource opens with the first task and closes when the
// last one finishes. Identity look-ups use it (src/components/IdentityBadge.tsx), so that a wall of cards, each looked up
// on its own, shares one connection to each relay instead of opening a relay pool per card.

/** `run(task)`: at most `max` tasks at once, the rest in the order they asked. */
export function sharedRunner<R extends { close(): void }>(open: () => R, max: number) {
  let resource: R | null = null;
  // Slots held: tasks running, plus a slot handed to a waiting task that hasn't resumed yet.
  let held = 0;
  const waiting: Array<() => void> = [];
  return async function run<T>(task: (resource: R) => Promise<T>): Promise<T> {
    if (held < max) held++;
    else await new Promise<void>((go) => waiting.push(go)); // resumes with the slot of a task that finished
    try {
      resource ??= open();
      return await task(resource);
    } finally {
      const next = waiting.shift();
      if (next) next(); // the slot passes on, and the next task reuses the open resource
      else if (--held === 0 && resource) {
        const done = resource;
        resource = null;
        done.close();
      }
    }
  };
}
