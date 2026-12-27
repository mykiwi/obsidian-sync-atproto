import { TFile, type App, type Component, type TAbstractFile } from "obsidian";
import type { DiskEvent } from "../core/contracts.js";

/**
 * An event that an operation of the plugin causes.
 */
export type OwnEvent = DiskEvent | { kind: "write"; path: string };

/**
 * What to do with the events that the user causes.
 */
export interface VaultListener {
  /**
   * Handle the rename or the deletion of a file.
   */
  onEvent: (event: DiskEvent) => void;

  /**
   * Handle the creation or the modification of a file.
   */
  onModify: (path: string) => void;
}

/**
 * The events that the running operations of the plugin are about to cause.
 *
 * Obsidian delivers the events of an operation before the promise of that
 * operation resolves, so an event is ours when it was announced and when the
 * operation still runs.
 */
export class OwnEvents {
  /**
   * The announced events that did not come yet.
   */
  private readonly expected = new Set<string>();

  /**
   * Run an operation, and announce the event that it causes.
   *
   * @template T The result of the operation.
   *
   * @param event The event to ignore, once.
   * @param work The operation to run.
   * @returns The result of the operation.
   */
  async during<T>(event: OwnEvent, work: () => Promise<T>): Promise<T> {
    const key = keyOf(event);
    this.expected.add(key);
    try {
      return await work();
    } finally {
      // Some operations cause no event: a write that changes neither the size
      // nor the date, for example. The next event would be one of the user.
      this.expected.delete(key);
    }
  }

  /**
   * Determine if an event is the one that a running operation announced.
   *
   * @param event The event that Obsidian delivers.
   * @returns Whether the plugin caused it. The answer is given once.
   */
  take(event: OwnEvent): boolean {
    return this.expected.delete(keyOf(event));
  }
}

/**
 * Get the text that identifies an event.
 */
function keyOf(event: OwnEvent): string {
  return JSON.stringify(
    event.kind === "rename"
      ? [event.kind, event.from, event.to]
      : [event.kind, event.path],
  );
}

/**
 * Report what the user does to the files of the vault.
 *
 * Nothing is reported before the layout is ready: until then, Obsidian
 * announces every existing file as a new one. Folders are not reported,
 * because Obsidian also gives an event for each file that they hold.
 *
 * @param app The app whose vault to follow.
 * @param own The events that the plugin causes.
 * @param component The owner of the subscriptions, which end with it.
 * @param listener What to do with the events.
 */
export function watchVault(
  app: App,
  own: OwnEvents,
  component: Component,
  listener: VaultListener,
): void {
  const { vault, workspace } = app;
  let ended = false;
  component.register(() => {
    ended = true;
  });
  const report = (event: OwnEvent): void => {
    if (own.take(event)) {
      return;
    }
    if (event.kind === "write") {
      listener.onModify(event.path);
    } else {
      listener.onEvent(event);
    }
  };
  const onWrite = (file: TAbstractFile): void => {
    if (file instanceof TFile) {
      report({ kind: "write", path: file.path });
    }
  };
  workspace.onLayoutReady(() => {
    if (ended) {
      // A component that is already unloaded never releases a subscription.
      return;
    }
    component.registerEvent(vault.on("create", onWrite));
    component.registerEvent(vault.on("modify", onWrite));
    component.registerEvent(
      vault.on("delete", (file) => {
        if (file instanceof TFile) {
          report({ kind: "delete", path: file.path });
        }
      }),
    );
    component.registerEvent(
      vault.on("rename", (file, from) => {
        if (file instanceof TFile) {
          report({ kind: "rename", from, to: file.path });
        }
      }),
    );
  });
}
