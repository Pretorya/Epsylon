/** Time source and sleep. Tests pass a fake one, so they never wait. */
export interface Clock {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

export const realClock: Clock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
};

/** Limit how long the caller waits, including provider reads and DNS. */
export async function within<T>(ms: number, read: () => Promise<T>): Promise<T> {
  if (ms <= 0) throw new Error("Deadline reached");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Deadline reached")), Math.min(ms, 2_147_483_647));
    });
    return await Promise.race([read(), timeout]);
  } finally {
    clearTimeout(timer);
  }
}
