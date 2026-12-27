/**
 * A random generator that a seed fully determines.
 */
export class Random {
  /**
   * The current state, 32 bits.
   */
  private state: number;

  /**
   * Create a new Random instance.
   *
   * @param seed The number that determines the whole sequence.
   */
  constructor(seed: number) {
    this.state = seed >>> 0;
  }

  /**
   * Get an integer from 0 up to a bound.
   *
   * @param max The bound, itself excluded.
   * @returns The integer.
   */
  int(max: number): number {
    return Math.floor(this.next() * max);
  }

  /**
   * Choose an item of a list.
   *
   * @template T The items.
   *
   * @param array The list to choose from.
   * @returns The chosen item.
   *
   * @throws {RangeError} When the list is empty.
   */
  pick<T>(array: readonly T[]): T {
    if (array.length === 0) {
      throw new RangeError("Nothing to pick from an empty list.");
    }
    return array[this.int(array.length)] as T;
  }

  /**
   * Determine if an event of a given probability happens.
   *
   * @param p The probability, from 0 to 1.
   * @returns Whether it happens.
   */
  chance(p: number): boolean {
    return this.next() < p;
  }

  /**
   * Get random bytes.
   *
   * @param n The number of bytes.
   * @returns The new array.
   */
  bytes(n: number): Uint8Array<ArrayBuffer> {
    const out = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      out[i] = this.int(256);
    }
    return out;
  }

  /**
   * Get a random lower-case hexadecimal text.
   *
   * @param n The number of characters.
   * @returns The text.
   */
  hex(n: number): string {
    let out = "";
    for (let i = 0; i < n; i++) {
      out += this.int(16).toString(16);
    }
    return out;
  }

  /**
   * Advance the state, with the Mulberry32 generator.
   *
   * @returns A number from 0 to 1, 1 excluded.
   */
  private next(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let mixed = this.state;
    mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  }
}
