import type { App } from "obsidian";
import type { VersionInfo } from "../../src/core/contracts.js";
import { App as FakeApp, type Modal } from "../mocks/obsidian.js";

/**
 * The time of the oldest version of the tests, a day of December 2026.
 */
export const NOON = Date.UTC(2026, 11, 20, 12);

/**
 * Create an app under its public type.
 *
 * @param files The content of the disk, by path.
 * @returns The app, for the screens, and its fake, for the test.
 */
export async function startApp(
  files: Record<string, string> = {},
): Promise<{ app: App; fake: FakeApp }> {
  const fake = await new FakeApp({ files }).start();
  return { app: fake as unknown as App, fake };
}

/**
 * Create a version.
 *
 * @param patch The fields that matter for the test.
 * @returns A version of `Note.md`, modified on the laptop.
 */
export function version(patch: Partial<VersionInfo> = {}): VersionInfo {
  const commit = patch.commit ?? "c1";
  return {
    commit,
    file: "f1",
    path: "Note.md",
    at: NOON,
    device: "Laptop",
    kind: "modified",
    size: 100,
    sizeDelta: 0,
    hash: `hash-${commit}`,
    previous: null,
    ...patch,
  };
}

/**
 * Encode a text.
 *
 * @param text The content of a file.
 * @returns Its bytes.
 */
export function bytes(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

/**
 * Get the window that is in front.
 *
 * @returns Its outer element, or `null` when no window is open.
 */
export function frontModal(): HTMLElement | null {
  const modals = document.querySelectorAll<HTMLElement>(".modal");
  return modals[modals.length - 1] ?? null;
}

/**
 * List the labels of the buttons.
 *
 * @param el The element to look in.
 * @returns The texts, in order. A disabled button is in parentheses.
 */
export function buttons(el: HTMLElement): string[] {
  return Array.from(el.querySelectorAll("button")).map((button) =>
    button.disabled ? `(${button.textContent})` : button.textContent,
  );
}

/**
 * Find a button by its label.
 *
 * @param el The element to look in.
 * @param label The start of the text.
 * @returns The first button.
 *
 * @throws {Error} When there is no such button.
 */
export function button(el: HTMLElement, label: string): HTMLButtonElement {
  const found = Array.from(el.querySelectorAll("button")).find((item) =>
    item.textContent.startsWith(label),
  );
  if (!found) {
    throw new Error(`No button "${label}" in: ${buttons(el).join(", ")}`);
  }
  return found;
}

/**
 * Get the visible texts of some elements.
 *
 * @param el The element to look in.
 * @param selector The elements to read.
 * @returns Their texts, in order.
 */
export function texts(el: HTMLElement, selector: string): string[] {
  return Array.from(el.querySelectorAll(selector)).map(
    (item) => item.textContent,
  );
}

/**
 * Close what a test left open.
 *
 * @param modals The windows to close.
 */
export function cleanUp(...modals: (Modal | { close(): void })[]): void {
  for (const modal of modals) {
    modal.close();
  }
  document.body.replaceChildren();
}
