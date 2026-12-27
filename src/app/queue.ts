/**
 * The works that must not run together, one after the other.
 */
export class Queue {
  /**
   * The end of the last work, whatever its result.
   */
  private last: Promise<unknown> = Promise.resolve();

  /**
   * The number of works that run or wait.
   */
  private count = 0;

  /**
   * Indicates if a work runs or waits.
   */
  get isBusy(): boolean {
    return this.count > 0;
  }

  /**
   * Run a work once the previous ones ended.
   *
   * @template T What the work gives.
   *
   * @param work The work to do.
   * @returns What the work gives.
   */
  run<T>(work: () => Promise<T>): Promise<T> {
    this.count += 1;
    const result = this.last.then(async () => {
      try {
        return await work();
      } finally {
        this.count -= 1;
      }
    });
    this.last = result.catch(() => undefined);
    return result;
  }
}
