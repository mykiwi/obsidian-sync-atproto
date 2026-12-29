import "./polyfills.js";
import { Notice, Platform, Plugin, requestUrl, TFile } from "obsidian";
import { createCommands } from "../cli/commands.js";
import { App as SyncApp } from "../core/app/app.js";
import type { Platform as SyncPlatform } from "../core/app/platform.js";
import { RETURN_ACTION } from "../core/auth/config.js";
import { watchVault } from "./events.js";
import { createFetch } from "./fetch.js";
import { createPlatform } from "./platform.js";
import { ObsidianVaultIO } from "./vault-io.js";
import { closeWindows, describeError, openOnce } from "./ui/common.js";
import { ConflictsModal } from "./ui/conflicts.js";
import { DeletedFilesModal } from "./ui/deleted-files.js";
import { FILE_HISTORY_VIEW, FileHistoryView } from "./ui/file-history.js";
import { openSignIn, openUnlock } from "./ui/keys.js";
import { AtprotoSettingTab } from "./ui/settings.js";
import { openSetup } from "./ui/setup.js";
import { addStatusIndicators, openStatus } from "./ui/status.js";
import { VAULT_HISTORY_VIEW, VaultHistoryView } from "./ui/vault-history.js";

/**
 * The entry point: only the life cycle, and what Obsidian calls.
 */
export default class AtprotoPlugin extends Plugin {
  /**
   * The synchronization, without any screen.
   */
  private sync!: SyncApp;

  /**
   * Load the settings, and register everything the user can see.
   *
   * Nothing is read from the vault nor from the network before the layout is
   * ready: Obsidian starts as fast as without the plugin.
   */
  async onload(): Promise<void> {
    const { app } = this;
    const { dir, id } = this.manifest;
    const vault = new ObsidianVaultIO(app, {
      partials: `${dir ?? `${app.vault.configDir}/plugins/${id}`}/partial`,
    });
    const platform = createPlatform({
      app,
      version: this.manifest.version,
      vault,
      fetch: createFetch(requestUrl),
      saveSettings: (settings) => this.saveData(settings),
    });
    this.sync = new SyncApp(platform, await this.loadData());
    // The system may start Obsidian with the link that ends a sign-in.
    this.registerObsidianProtocolHandler(RETURN_ACTION, (parameters) => {
      void this.finishSignIn(parameters);
    });
    this.registerView(
      FILE_HISTORY_VIEW,
      (leaf) => new FileHistoryView(leaf, this.sync),
    );
    this.registerView(
      VAULT_HISTORY_VIEW,
      (leaf) => new VaultHistoryView(leaf, this.sync),
    );
    this.addSettingTab(new AtprotoSettingTab(app, this, this.sync));
    addStatusIndicators(this, this.sync, () => {
      this.showConflicts();
    });
    this.addCommands();
    // Only a computer has a terminal.
    if (Platform.isDesktopApp) {
      this.addCliCommands(platform.later);
    }
    this.registerEvent(
      app.workspace.on("file-menu", (menu, file) => {
        if (file instanceof TFile && this.sync.vaultName() !== null) {
          menu.addItem((item) =>
            item
              .setTitle("Show history")
              .setIcon("history")
              .onClick(() => this.showFileHistory(file)),
          );
        }
      }),
    );
    watchVault(app, vault.own, this, {
      onEvent: (event) => void this.sync.note(event),
      onModify: (path) => {
        this.sync.changed(app.workspace.getActiveFile()?.path === path);
      },
    });
    this.watchApplication();
    app.workspace.onLayoutReady(() => void this.sync.start());
  }

  /**
   * Stop the synchronization, and close what belongs to the plugin.
   */
  onunload(): void {
    closeWindows(this.sync);
    void this.sync.stop();
  }

  /**
   * Follow the settings that another synchronization tool changed.
   */
  async onExternalSettingsChange(): Promise<void> {
    this.sync.adoptSettings(await this.loadData());
  }

  /**
   * Register the commands.
   */
  private addCommands(): void {
    const { app, sync } = this;
    const isLinked = (): boolean => sync.vaultName() !== null;
    const add = (
      id: string,
      name: string,
      run: () => unknown,
      isAvailable: () => boolean = isLinked,
    ): void => {
      this.addCommand({
        id,
        name,
        checkCallback: (checking) => {
          const available = isAvailable();
          if (available && !checking) {
            void run();
          }
          return available;
        },
      });
    };
    add(
      "set-up",
      "Set up sync",
      () => {
        openSetup(app, sync);
      },
      () => !isLinked(),
    );
    const isLocked = (): boolean => sync.status().activity.kind === "locked";
    add("sync-now", "Sync now", async () => {
      if (isLocked()) {
        // The system may give now the key that it did not have at the start.
        await sync.wake();
      }
      // Nothing can leave a locked device: ask for what is missing instead.
      if (isLocked()) {
        openUnlock(app, sync);
      } else {
        await sync.syncNow();
      }
    });
    add(
      "unlock",
      "Unlock this device",
      () => {
        openUnlock(app, sync);
      },
      isLocked,
    );
    add(
      "show-status",
      "Show sync status",
      () => {
        openStatus(app, sync, () => {
          this.showConflicts();
        });
      },
      () => true,
    );
    add(
      "show-file-history",
      "Show history of the current file",
      () => this.showFileHistory(app.workspace.getActiveFile()!),
      () => isLinked() && app.workspace.getActiveFile() !== null,
    );
    add("show-vault-history", "Show vault history", () =>
      this.showVaultHistory(),
    );
    add("show-conflicts", "Show conflicts", () => {
      this.showConflicts();
    });
    add("restore-deleted-files", "Restore deleted files", () => {
      openOnce("deleted-files", new DeletedFilesModal(app, sync));
    });
    add("sign-in", "Sign in again", () => {
      openSignIn(app, sync);
    });
  }

  /**
   * Register the commands of the terminal, which programs can run.
   *
   * @param later The timer that ends their wait.
   */
  private addCliCommands(later: SyncPlatform["later"]): void {
    const { id } = this.manifest;
    for (const command of createCommands(this.sync, later)) {
      const names = [`${id}:${command.name}`];
      if (command.name === "status") {
        names.unshift(id);
      }
      for (const name of names) {
        this.registerCliHandler(
          name,
          command.description,
          command.flags,
          (parameters) => command.run(parameters),
        );
      }
    }
  }

  /**
   * Synchronize when the user leaves a note, leaves Obsidian or comes back.
   */
  private watchApplication(): void {
    const { sync } = this;
    const { workspace } = this.app;
    const leave = (): void => {
      sync.flush();
    };
    this.registerEvent(workspace.on("active-leaf-change", leave));
    // Another note may open in the same tab.
    this.registerEvent(workspace.on("file-open", leave));
    const page = activeDocument;
    this.registerDomEvent(page, "visibilitychange", () => {
      if (page.visibilityState === "hidden") {
        sync.flush();
      } else {
        void sync.wake();
      }
    });
    this.registerDomEvent(window, "online", () => void sync.wake());
  }

  /**
   * Finish the sign-in that a link brings back.
   *
   * @param parameters What the return page hands over.
   */
  private async finishSignIn(
    parameters: Record<string, string>,
  ): Promise<void> {
    try {
      await this.sync.finishSignIn(parameters);
    } catch (error) {
      new Notice(describeError(error));
      return;
    }
    // It stays open when the previous session still worked.
    closeWindows(this.sync, "sign-in");
    new Notice("You are signed in.");
    if (this.sync.vaultName() === null) {
      openSetup(this.app, this.sync);
    }
  }

  /**
   * Open the screen of the conflicts.
   */
  private showConflicts(): void {
    openOnce("conflicts", new ConflictsModal(this.app, this.sync));
  }

  /**
   * Open the history of a file in the side bar.
   *
   * @param file The file to follow.
   */
  private async showFileHistory(file: TFile): Promise<void> {
    const leaf = await this.app.workspace.ensureSideLeaf(
      FILE_HISTORY_VIEW,
      "right",
      { active: true, reveal: true },
    );
    if (leaf.view instanceof FileHistoryView) {
      leaf.view.showFile(file.path);
    }
  }

  /**
   * Open the history of the vault, or go back to it when it is open.
   */
  private async showVaultHistory(): Promise<void> {
    const { workspace } = this.app;
    const leaf =
      workspace.getLeavesOfType(VAULT_HISTORY_VIEW)[0] ??
      workspace.getLeaf("tab");
    await leaf.setViewState({ type: VAULT_HISTORY_VIEW, active: true });
    await workspace.revealLeaf(leaf);
  }
}
