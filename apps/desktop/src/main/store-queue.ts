let storeQueue: Promise<unknown> = Promise.resolve();

let keyKept: Promise<boolean> = Promise.resolve(true);

/** Makes every write from here on wait for `kept`, and fail if it settles false: nothing goes under a key that is not on disk. */
export function holdStore(kept: Promise<boolean>): void {
  keyKept = kept;
  held = true;
  void kept.finally(() => {
    held = false;
  });
}

let held = false;

/** Whether writes are waiting for the key right now; leaving the app then would drop them. */
export function storeHeld(): boolean {
  return held;
}

/** Runs `task` after the writes ahead of it: the store has a single writer so its index stays true. */
export function inStore<T>(task: () => Promise<T>): Promise<T> {
  const held = async () => {
    if (!(await keyKept)) throw new Error("The conversation key could not be kept.");
    return task();
  };
  const run = storeQueue.then(held, held);
  storeQueue = run.catch(() => undefined);
  return run;
}
