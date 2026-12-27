/**
 * The place where a test may act, around a method of a fake.
 */
export interface HookPoint {
  /**
   * The method that is running.
   */
  method: string;

  /**
   * The moment: before the effect, in the middle of it, or once it happened.
   */
  when: "before" | "during" | "after";
}

/**
 * What a test does at every point where a fake waits.
 *
 * It may act on the fakes, wait, or throw. A throw at `after` loses the answer
 * of an operation that took effect.
 */
export type Hook = (point: HookPoint) => Promise<void> | void;

/**
 * Run an effect between two calls of a hook.
 *
 * @template T The result of the effect.
 *
 * @param hook The hook to call, when there is one.
 * @param method The method to announce to the hook.
 * @param effect The effect to run between the two calls.
 * @returns The result of the effect.
 *
 * @throws {Error} When the hook or the effect throws.
 */
export async function around<T>(
  hook: Hook | undefined,
  method: string,
  effect: () => T | Promise<T>,
): Promise<T> {
  await hook?.({ method, when: "before" });
  const result = await effect();
  await hook?.({ method, when: "after" });
  return result;
}
