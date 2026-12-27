import { button, frontModal } from "./history-kit.js";
import { settle } from "./fake-model.js";

/**
 * Get the window that is in front, which must exist.
 *
 * @returns Its outer element.
 *
 * @throws {Error} When no window is open.
 */
export function front(): HTMLElement {
  const modal = frontModal();
  if (!modal) {
    throw new Error("No window is open.");
  }
  return modal;
}

/**
 * Read everything that the front window says.
 *
 * @returns The visible text, or an empty text when no window is open.
 */
export function said(): string {
  return frontModal()?.textContent ?? "";
}

/**
 * Click on a button of the front window, and wait for what it does.
 *
 * @param label The start of the text of the button.
 */
export async function click(label: string): Promise<void> {
  button(front(), label).click();
  await settle();
}

/**
 * Find a field of the front window by its label, as a screen reader does.
 *
 * @param label The start of the label.
 * @returns The input element.
 *
 * @throws {Error} When no label leads to a field.
 */
export function field(label: string): HTMLInputElement {
  const found = Array.from(front().querySelectorAll("label")).find((item) =>
    item.textContent.startsWith(label),
  );
  const input =
    found &&
    (found.querySelector("input") ??
      front().querySelector<HTMLInputElement>(`#${found.htmlFor}`));
  if (!input) {
    throw new Error(`No field "${label}" in: ${said()}`);
  }
  return input;
}

/**
 * Type a text in a field of the front window.
 *
 * @param label The start of the label.
 * @param value The new content.
 *
 * @throws {Error} When there is no such field.
 */
export function type(label: string, value: string): void {
  field(label).value = value;
}

/**
 * Get the error that the front window shows.
 *
 * @returns The sentence, or an empty text.
 *
 * @throws {Error} When no window is open.
 */
export function shownError(): string {
  return front().querySelector('[role="alert"]')?.textContent ?? "";
}

/**
 * Get the title of the front window.
 *
 * @returns The text, or `null` when no window is open.
 */
export function title(): string | null {
  return frontModal()?.querySelector(".modal-title")?.textContent ?? null;
}
