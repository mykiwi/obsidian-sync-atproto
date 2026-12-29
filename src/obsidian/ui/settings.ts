import {
  Notice,
  PluginSettingTab,
  type App,
  type ButtonComponent,
  type Plugin,
  type Setting,
  type SettingDefinitionItem,
  type SettingDefinitionRender,
} from "obsidian";
import {
  MEGABYTE,
  copyText,
  describeError,
  formatDate,
  formatSize,
} from "./common.js";
import {
  openChangePassphrase,
  openDisconnect,
  openLock,
  openNewRecoveryKey,
  openResync,
  openSignIn,
  openUnlock,
} from "./keys.js";
import type { AppModel, KeyInfo } from "../../core/app/model.js";
import type { Progress } from "../../core/contracts.js";
import { openSetup } from "./setup.js";
import { describeStatus } from "./status.js";
import { StoragePage, totalOf } from "./storage.js";

/**
 * The names of what opens the vault.
 */
const KEY_KINDS: Record<KeyInfo["kind"], string> = {
  passphrase: "Passphrase",
  "recovery-key": "Recovery key",
  unknown: "Key of a newer version of the plugin",
};

/**
 * The reminder that a new secret does not repair a leak.
 */
const LEAK_REMINDER =
  "If someone knows the old one, create a new vault instead.";

/**
 * The rows bound to a control, by the name of their value.
 */
type ControlKey = "autoSync" | "delay" | "maxSize" | "confirmMassDeletions";

/**
 * The settings of the plugin.
 *
 * The rows are made once, and follow the model by themselves: drawing them
 * again would take the keyboard away from a field.
 */
export class AtprotoSettingTab extends PluginSettingTab {
  /**
   * Create a new settings tab instance.
   *
   * @param app The Obsidian application.
   * @param plugin The plugin that adds the tab.
   * @param model The state and the actions of the plugin.
   */
  constructor(
    app: App,
    plugin: Plugin,
    private readonly model: AppModel,
  ) {
    super(app, plugin);
    this.icon = "refresh-cw";
  }

  /**
   * Get the value that a control shows.
   *
   * @param key The control to fill.
   * @returns The value in the unit of the control.
   */
  getControlValue(key: string): unknown {
    const settings = this.model.settings();
    switch (key as ControlKey) {
      case "autoSync":
        return settings.autoSync;
      case "delay":
        return settings.delayMs / 1000;
      case "maxSize":
        // Rounded to zero, a small limit would read like no limit.
        return settings.maxSize === 0
          ? 0
          : Math.max(0.1, Math.round((settings.maxSize / MEGABYTE) * 10) / 10);
      case "confirmMassDeletions":
        return settings.confirmMassDeletions;
    }
  }

  /**
   * Record the value that the user gave to a control.
   *
   * @param key The control that changed.
   * @param value The value in the unit of the control.
   */
  async setControlValue(key: string, value: unknown): Promise<void> {
    const patch = {
      autoSync: () => ({ autoSync: value === true }),
      delay: () => ({ delayMs: Number(value) * 1000 }),
      maxSize: () => ({ maxSize: Math.round(Number(value) * MEGABYTE) }),
      confirmMassDeletions: () => ({ confirmMassDeletions: value === true }),
    }[key as ControlKey]();
    await this.attempt(() => this.model.updateSettings(patch));
  }

  /**
   * Describe every row.
   *
   * @returns The groups, some of them hidden until a vault is linked.
   */
  getSettingDefinitions(): SettingDefinitionItem<ControlKey>[] {
    const { app, model } = this;
    const isLinked = () => model.vaultName() !== null;
    const activity = () => model.status().activity.kind;
    const isSignedIn = () =>
      model.account() !== null && !model.status().signInNeeded;
    const isLocked = () => activity() === "locked";
    const isUnlocked = () => !isLocked() && activity() !== "starting";
    return [
      {
        type: "group",
        heading: "Account",
        items: [
          this.liveRow("Sync status", () => {
            const rows = describeStatus(model.status());
            return `${rows.map((row) => row.text).join(". ")}.`;
          }),
          this.buttonRow(
            "Sign in",
            () =>
              isLinked()
                ? "Your server asks for it before sync can go on."
                : "Use the account whose server keeps your notes, encrypted.",
            () => !isSignedIn(),
            (button) =>
              button.setCta().onClick(() => {
                if (isLinked()) {
                  openSignIn(app, model);
                } else {
                  openSetup(app, model);
                }
              }),
          ),
          this.buttonRow(
            "Sign out",
            () =>
              `Signed in as ${model.account() ?? ""}. ${
                isLinked()
                  ? "Signing out stops sync, but the key of the vault stays on this device."
                  : ""
              }`.trim(),
            isSignedIn,
            (button) =>
              button.onClick(() =>
                this.runButton(button, async () => {
                  await model.signOut();
                  new Notice(
                    isLinked()
                      ? "You are signed out. The key of the vault is still on this device."
                      : "You are signed out.",
                  );
                }),
              ),
          ),
        ],
      },
      {
        type: "group",
        heading: "Vault",
        items: [
          this.buttonRow(
            "Set up sync",
            () => "Create an encrypted vault on your server, or join one.",
            () => !isLinked(),
            (button) => button.setCta().onClick(() => openSetup(app, model)),
          ),
          this.liveRow(
            "Name",
            () => model.vaultName() || "Unlock this device to see the name.",
            isLinked,
          ),
          this.buttonRow(
            "Disconnect this device",
            () =>
              "Remove the key, the sign-in and the sync state. Your notes stay here and on the server.",
            isLinked,
            (button) =>
              button.setDestructive().onClick(() => openDisconnect(app, model)),
          ),
        ],
      },
      {
        type: "group",
        heading: "Encryption",
        visible: isLinked,
        items: [
          this.liveRow("Key", () => {
            if (isLocked()) {
              return "This device is locked: it does not have the key of the vault.";
            }
            return isUnlocked()
              ? "This device has the key of the vault. The server never sees it."
              : "Sync is starting.";
          }),
          this.buttonRow(
            "Unlock",
            () => "Type your passphrase or recovery key.",
            isLocked,
            (button) => button.setCta().onClick(() => openUnlock(app, model)),
          ),
          this.secretRow(
            "passphrase",
            ["Change passphrase", LEAK_REMINDER],
            ["Add a passphrase", "It opens the vault like your recovery key."],
            isUnlocked,
            (isFirst) => openChangePassphrase(app, model, isFirst),
          ),
          this.secretRow(
            "recovery-key",
            [
              "Create a new recovery key",
              `It replaces the old one. ${LEAK_REMINDER}`,
            ],
            ["Add a recovery key", "It opens the vault like your passphrase."],
            isUnlocked,
            (isFirst) => openNewRecoveryKey(app, model, isFirst),
          ),
          this.keysRow(isUnlocked),
          this.buttonRow(
            "Lock this device",
            () =>
              "Remove the key from this device. Sync stops until you unlock it.",
            isUnlocked,
            (button) => button.onClick(() => openLock(app, model)),
          ),
        ],
      },
      {
        type: "group",
        heading: "Sync",
        items: [
          {
            name: "Sync automatically",
            desc: "When this is off, sync runs only when you ask for it.",
            control: { type: "toggle", key: "autoSync" },
          },
          {
            name: "Delay after a change",
            desc: "In seconds. The note you are writing waits a little longer.",
            control: {
              type: "number",
              key: "delay",
              min: 1,
              max: 3600,
              step: 1,
            },
          },
          this.exclusionsRow(),
          {
            name: "Maximum file size",
            desc: "In megabytes, 0 for no limit. Larger files stay where they are, on every device.",
            control: {
              type: "number",
              key: "maxSize",
              min: 0,
              step: "any",
            },
          },
          {
            name: "Confirm mass deletions",
            desc: "Ask before many files are deleted at once, here or on the server.",
            control: { type: "toggle", key: "confirmMassDeletions" },
          },
        ],
      },
      {
        type: "group",
        heading: "History",
        visible: isLinked,
        items: [
          {
            type: "page",
            name: "Storage",
            desc: "See what takes the space on your server, old versions included.",
            displayValue: () => {
              const root = model.storage()?.root;
              return root?.files ? formatSize(totalOf(root.size)) : "";
            },
            page: () => new StoragePage(app, model),
          },
        ],
      },
      {
        type: "group",
        heading: "Advanced",
        items: [
          this.deviceRow(),
          this.buttonRow(
            "Resync from scratch",
            () =>
              "Forget the sync state of this device, and compare every file with the server again.",
            () => isLinked() && isUnlocked(),
            (button) => button.onClick(() => openResync(app, model)),
          ),
          this.buttonRow(
            "Copy debug info",
            () => "For a bug report. It holds no name, path, account or key.",
            () => true,
            (button) =>
              button
                .setButtonText("Copy")
                .onClick(() =>
                  this.runButton(button, () =>
                    copyText(model.debugInfo(), "Debug info copied."),
                  ),
                ),
          ),
        ],
      },
    ];
  }

  /**
   * Describe a row whose text follows the model.
   *
   * @param name The title of the row.
   * @param describe The function that gives the current text.
   * @param visible The function that tells whether to show the row.
   * @param setUp The function that adds the controls.
   * @returns The definition.
   */
  private liveRow(
    name: string,
    describe: () => string,
    visible: () => boolean = () => true,
    setUp: (setting: Setting) => void = () => {},
  ): SettingDefinitionRender {
    return {
      name,
      visible,
      render: (setting) => {
        setUp(setting);
        let shown = describe();
        setting.setDesc(shown);
        let wasVisible = visible();
        const update = () => {
          const text = describe();
          if (text !== shown) {
            shown = text;
            setting.setDesc(text);
          }
          const isVisible = visible();
          if (isVisible !== wasVisible) {
            wasVisible = isVisible;
            this.refreshDomState();
          }
        };
        return this.model.subscribe(update);
      },
    };
  }

  /**
   * Describe a row with one button, labelled like the row.
   *
   * @param name The title of the row.
   * @param describe The function that gives the current text.
   * @param visible The function that tells whether to show the row.
   * @param setUp The function that gives its action to the button.
   * @returns The definition.
   */
  private buttonRow(
    name: string,
    describe: () => string,
    visible: () => boolean,
    setUp: (button: ButtonComponent) => unknown,
  ): SettingDefinitionRender {
    return this.liveRow(name, describe, visible, (setting) => {
      setting.addButton((button) => {
        button.setButtonText(name);
        setUp(button);
      });
    });
  }

  /**
   * Describe the row that sets a passphrase or a recovery key.
   *
   * @param kind What the row sets.
   * @param change The title and the text when the vault has one.
   * @param add The title and the text when it has none.
   * @param visible The function that tells whether to show the row.
   * @param open The function that opens the window, with whether the vault has
   *   none.
   * @returns The definition.
   */
  private secretRow(
    kind: KeyInfo["kind"],
    change: [string, string],
    add: [string, string],
    visible: () => boolean,
    open: (isFirst: boolean) => void,
  ): SettingDefinitionRender {
    return {
      name: change[0],
      visible,
      render: (setting) => {
        let isFirst = false;
        let button!: ButtonComponent;
        setting.addButton((added) => {
          button = added.onClick(() => {
            open(isFirst);
          });
        });
        const show = () => {
          const [name, desc] = isFirst ? add : change;
          setting.setName(name).setDesc(desc);
          button.setButtonText(name);
        };
        show();
        return this.followKeys((keys) => {
          // An unknown key may be one of them.
          isFirst =
            Array.isArray(keys) &&
            keys.length > 0 &&
            keys.every((key) => key.kind !== kind && key.kind !== "unknown");
          show();
        });
      },
    };
  }

  /**
   * Describe the row that lists what opens the vault.
   *
   * @param visible The function that tells whether to show the row.
   * @returns The definition.
   */
  private keysRow(visible: () => boolean): SettingDefinitionRender {
    return {
      name: "Passphrases and recovery keys",
      visible,
      render: (setting) => {
        let shown: string | null = null;
        return this.followKeys((keys) => {
          const lines =
            typeof keys === "string"
              ? [keys]
              : keys.sort((a, b) => b.createdAt - a.createdAt).map(describeKey);
          if (lines.join("\n") === shown) {
            return;
          }
          shown = lines.join("\n");
          setting.descEl.empty();
          for (const text of lines) {
            setting.descEl.createDiv({ text });
          }
        });
      },
    };
  }

  /**
   * Read what opens the vault, now and each time it may have changed.
   *
   * @param show The function to call with the list, or with the reason why it
   *   cannot be read.
   * @returns The function that stops it.
   */
  private followKeys(show: (keys: KeyInfo[] | string) => void): () => void {
    let turn = 0;
    let last: Progress | null | undefined;
    const read = async () => {
      turn += 1;
      const mine = turn;
      const keys = await this.model.keys().catch(describeError);
      // An older answer may arrive last.
      if (mine === turn) {
        show(keys);
      }
    };
    const update = () => {
      const { activity } = this.model.status();
      const progress =
        activity.kind === "syncing" ? activity.progress : undefined;
      // The progress of a cycle changes many times in a second. When it stands
      // still, the model tells something else, which can be a new key: a sync
      // of many batches is too long to wait for its end.
      if (last === undefined || progress === undefined || progress === last) {
        void read();
      }
      last = progress;
    };
    update();
    return this.model.subscribe(update);
  }

  /**
   * Describe the row of the paths to leave alone.
   *
   * @returns The definition.
   */
  private exclusionsRow(): SettingDefinitionRender {
    return this.fieldRow(
      "Excluded paths",
      "One pattern on each line, from the top of the vault. Archive excludes this folder, and **.mp4 excludes every MP4 file. A single star stands for any characters but a slash. Capital letters make no difference. Excluded files stay where they are, on every device.",
      () => this.model.settings().exclusions.join("\n"),
      (setting, setUp) => {
        setting.addTextArea((area) => {
          area.setPlaceholder("Archive\n**.mp4");
          area.inputEl.rows = 4;
          setUp(area.inputEl);
        });
      },
      async (text) => {
        const exclusions = text
          .split("\n")
          .map((line) => line.trim())
          .filter((line) => line !== "");
        await this.model.updateSettings({ exclusions });
      },
    );
  }

  /**
   * Describe the row that names this device.
   *
   * @returns The definition.
   */
  private deviceRow(): SettingDefinitionRender {
    return this.fieldRow(
      "Device name",
      "It appears in the history of your other devices.",
      () => this.model.deviceName(),
      (setting, setUp) => {
        setting.addText((field) => setUp(field.inputEl));
      },
      async (text) => {
        if (text.trim() !== "") {
          await this.model.renameDevice(text.trim());
        }
      },
    );
  }

  /**
   * Describe a row with a text that is recorded when the user leaves it.
   *
   * A control of the tab would record each key: half of a name, or a pattern
   * that excludes much more once it is cut.
   *
   * What the user typed is what differs from the text drawn last, not from the
   * recorded one: that one may change elsewhere while the tab is open.
   *
   * @param name The title of the row.
   * @param desc The help of the row.
   * @param read The function that gives the recorded text.
   * @param addInput The function that adds the field, and passes it on.
   * @param save The function that records the text.
   * @returns The definition.
   */
  private fieldRow(
    name: string,
    desc: string,
    read: () => string,
    addInput: (
      setting: Setting,
      setUp: (input: HTMLInputElement | HTMLTextAreaElement) => void,
    ) => void,
    save: (text: string) => Promise<void>,
  ): SettingDefinitionRender {
    return {
      name,
      desc,
      render: (setting) => {
        let leave = () => {};
        let follow = () => {};
        addInput(setting, (input) => {
          let drawn = "";
          const draw = () => {
            input.value = read();
            drawn = input.value;
          };
          draw();
          input.setAttribute("aria-label", name);
          leave = () => {
            const text = input.value;
            if (text === drawn) {
              return;
            }
            void this.attempt(async () => {
              await save(text);
              // The user may have typed more meanwhile.
              if (input.value === text) {
                draw();
              }
            });
          };
          follow = () => {
            if (input.value === drawn && read() !== drawn) {
              draw();
            }
          };
          input.addEventListener("change", leave);
        });
        const unsubscribe = this.model.subscribe(() => follow());
        return () => {
          unsubscribe();
          // The tab may close while the field still has the focus.
          leave();
        };
      },
    };
  }

  /**
   * Run the action of a button once at a time.
   *
   * @param button The button to disable meanwhile.
   * @param work The action.
   */
  private async runButton(
    button: ButtonComponent,
    work: () => Promise<void>,
  ): Promise<void> {
    button.setDisabled(true);
    button.buttonEl.setAttribute("aria-busy", "true");
    await this.attempt(work);
    button.buttonEl.removeAttribute("aria-busy");
    button.setDisabled(false);
  }

  /**
   * Do something, and show the message of a failure.
   *
   * @param work The action.
   */
  private async attempt(work: () => Promise<void>): Promise<void> {
    try {
      await work();
    } catch (error) {
      new Notice(describeError(error));
    }
  }
}

/**
 * Write a line about what opens the vault.
 *
 * @param key The passphrase or recovery key, without its value.
 * @returns The text to show.
 */
function describeKey(key: KeyInfo): string {
  const name =
    key.kind === "unknown"
      ? `${KEY_KINDS.unknown} (${key.label})`
      : KEY_KINDS[key.kind];
  return `${name}, created on ${formatDate(key.createdAt)}`;
}
