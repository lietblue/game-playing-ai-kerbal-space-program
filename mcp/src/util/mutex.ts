/**
 * Tiny FIFO mutex. We do NOT want concurrent telnet writes - the kOS PTY does
 * not multiplex, and a half-typed command followed by another command would
 * desync the screen and the prompt detector.
 */
export class Mutex {
  private chain: Promise<void> = Promise.resolve();

  /**
   * Run `task` while holding the lock. The returned promise resolves with
   * the task's result and rejects with whatever the task threw, but the next
   * waiter in the chain is still released either way.
   */
  run<T>(task: () => Promise<T> | T): Promise<T> {
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const previous = this.chain;
    this.chain = previous.then(() => next);
    return previous.then(async () => {
      try {
        return await task();
      } finally {
        release();
      }
    });
  }
}
