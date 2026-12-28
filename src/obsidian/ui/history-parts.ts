import { setIcon } from "obsidian";
import type { VersionInfo, VersionKind } from "../../core/contracts.js";
import { addButton, formatSize } from "./common.js";
import type { AppModel } from "../../core/app/model.js";

/**
 * The name and the icon of each nature of version.
 */
const KINDS: Record<VersionKind, { label: string; icon: string }> = {
  created: { label: "Created", icon: "file-plus" },
  modified: { label: "Modified", icon: "pencil" },
  renamed: { label: "Renamed", icon: "arrow-right" },
  deleted: { label: "Deleted", icon: "trash-2" },
  restored: { label: "Restored", icon: "undo-2" },
  merged: { label: "Merged", icon: "git-merge" },
  conflict: { label: "Conflict copy", icon: "git-compare" },
};

/**
 * Say what a version did to its file.
 *
 * @param version The version to describe.
 * @returns Its nature, with the previous path when it changed.
 */
export function describeKind(version: VersionInfo): string {
  const { label } = KINDS[version.kind];
  if (version.oldPath === undefined) {
    return label;
  }
  return version.kind === "renamed"
    ? `${label} from ${version.oldPath}`
    : `${label}, renamed from ${version.oldPath}`;
}

/**
 * Get the last part of a path.
 *
 * @param path The path in the vault.
 * @returns The name of the file, with its extension.
 */
export function fileName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

/**
 * Write a difference of size for a person.
 *
 * @param delta The number of bytes gained, negative when some were lost.
 * @returns The signed size, or "same size".
 */
export function formatDelta(delta: number): string {
  if (delta === 0) {
    return "same size";
  }
  return `${delta > 0 ? "+" : "\u2212"}${formatSize(Math.abs(delta))}`;
}

/**
 * Add a version to a list, as a button that opens it.
 *
 * @param parentEl The element to add to.
 * @param version The version to show.
 * @param title What tells it from its neighbours.
 * @param details The other facts, in order.
 * @param open The function that opens it.
 */
export function paintVersion(
  parentEl: HTMLElement,
  version: VersionInfo,
  title: string,
  details: string[],
  open: () => void,
): void {
  const button = addButton(parentEl, {
    text: "",
    onClick: open,
    key: `${version.commit} ${version.file}`,
  });
  button.addClass("atproto-history-item");
  setIcon(
    button.createSpan({
      cls: "atproto-history-icon",
      attr: { "aria-hidden": "true" },
    }),
    KINDS[version.kind].icon,
  );
  const textEl = button.createSpan({ cls: "atproto-history-text" });
  textEl.createSpan({ cls: "atproto-history-title", text: title });
  textEl.createSpan({
    cls: "atproto-history-details",
    text: [
      describeKind(version),
      ...details,
      ...(version.hash === null ? [] : [formatDelta(version.sizeDelta)]),
    ].join(" \u00B7 "),
  });
}

/**
 * Explain why this device has no history to show.
 *
 * @param model The model of the plugin.
 * @returns The reason, or `null` when the history can be read.
 */
export function historyUnavailable(model: AppModel): string | null {
  switch (model.status().activity.kind) {
    case "not-set-up":
      return "Sync is not set up on this device.";
    case "starting":
      return "The history is not ready yet.";
    case "locked":
      return "Unlock this device to see the history.";
    default:
      return null;
  }
}
