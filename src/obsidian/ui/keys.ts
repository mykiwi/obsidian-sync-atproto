import { Notice, type App } from "obsidian";
import {
  ConfirmModal,
  FORGOTTEN,
  TaskModal,
  addButton,
  addButtonRow,
  addForm,
  addNewPassphrase,
  addSecretField,
  addSignIn,
  addTechnicalDetail,
  describeError,
  openOnce,
  plural,
  showRecoveryKey,
} from "./common.js";
import type { AppModel, WorkOptions } from "../../core/app/model.js";

/**
 * The reminder that a new secret does not repair a leak.
 */
const LEAK_REMINDER =
  "If someone knows the old one, this is not enough: they may already have what it opens. Disconnect, then create a new vault from these notes.";

/**
 * What is lost when nobody has a way to open the vault anymore.
 */
const LAST_WARNING =
  "Without your passphrase, your recovery key or another unlocked device, nobody can ever read the vault on the server again, not even its history.";

/**
 * A window with a button that closes it on every page.
 */
abstract class KeyModal extends TaskModal {
  /**
   * Add the button that closes the window, even while something runs.
   *
   * @param row The row that receives it.
   */
  protected addCancel(row: HTMLElement): void {
    addButton(row, {
      text: "Cancel",
      always: true,
      onClick: () => this.close(),
    });
  }

  /**
   * Say that an action succeeded, and close the window.
   *
   * @param message The sentence to show.
   */
  protected finish(message: string): void {
    new Notice(message);
    this.close();
  }

  /**
   * Say what is being done, and what it waits for.
   *
   * @param text The action.
   * @returns The text to show while it runs.
   */
  protected waiting(text: string): string {
    return this.model.status().activity.kind === "syncing"
      ? `${text}, once the current sync has stopped`
      : text;
  }

  /**
   * Add a form that asks for a passphrase or a recovery key.
   *
   * @param el The element that receives it.
   * @param submit The label of the button.
   * @param destructive Whether the action is hard to undo.
   * @param onSubmit The function to call with what the user typed.
   */
  protected addSecretForm(
    el: HTMLElement,
    submit: string,
    destructive: boolean,
    onSubmit: (secret: string) => Promise<void>,
  ): void {
    const form = addForm(el, () => {
      if (field.value.trim() === "") {
        this.showError("Type your passphrase or recovery key.");
        field.focus();
        return;
      }
      return onSubmit(field.value);
    });
    const field = addSecretField(form, "Passphrase or recovery key");
    const row = addButtonRow(form);
    addButton(row, { text: submit, cta: true, destructive });
    this.addCancel(row);
  }
}

/**
 * A window that checks that the user can open the vault again, before it
 * removes the key from this device.
 */
abstract class ProofModal extends KeyModal {
  /**
   * Ask for the proof, and offer to go on when it cannot be checked.
   *
   * @param el The element that receives the form.
   * @param action The label of the button.
   * @param destructive Whether the action is hard to undo.
   * @param work The function to call with the proof, or `null` without any.
   * @param onWrong The function to call when the proof is wrong.
   */
  protected askProof(
    el: HTMLElement,
    action: string,
    destructive: boolean,
    work: (secret: string | null) => Promise<unknown>,
    onWrong: () => void = () => {},
  ): void {
    el.createEl("p", {
      text: "Type your passphrase or recovery key, to check that you can open the vault again.",
    });
    this.addSecretForm(el, action, destructive, async (secret) => {
      skip.hidden = true;
      await work(secret);
      if (this.failure === "wrong-secret") {
        onWrong();
      } else {
        skip.hidden = this.failure === null;
      }
    });
    const skip = el.createDiv({ cls: "atproto-aside" });
    skip.hidden = true;
    skip.createEl("p", {
      text: "If this check is not possible now, you can go on without it.",
    });
    const label = `${action} without checking`;
    addButton(skip, {
      text: label,
      onClick: () => this.warn(label, () => work(null)),
    });
  }

  /**
   * Check a proof, then remove the key.
   *
   * @param secret What the user typed.
   * @param text What is being done once the check succeeded.
   * @param options The progress and the cancellation of the window.
   * @param say The function that changes the text of the window.
   */
  protected prove(
    secret: string,
    text: string,
    options: Required<WorkOptions>,
    say: (text: string) => void,
  ): Promise<void> {
    return this.model.lock(secret, {
      ...options,
      onFinal: () => {
        options.onFinal();
        say(this.waiting(text));
      },
    });
  }

  /**
   * Explain what is lost without a proof, and ask again.
   *
   * @param action The label of the button that goes on.
   * @param work The function that this button calls.
   */
  protected warn(action: string, work: () => unknown): void {
    this.showPage((el) => {
      el.createEl("p", { cls: "atproto-warning", text: LAST_WARNING });
      const row = addButtonRow(el);
      addButton(row, {
        text: action,
        cta: true,
        destructive: true,
        onClick: work,
      });
      addButton(row, { text: "Back", onClick: () => this.draw() });
      this.addCancel(row);
    });
  }
}

/**
 * The window that asks for the secret of a locked vault.
 */
class UnlockModal extends KeyModal {
  /**
   * Ask for the secret.
   */
  protected draw(): void {
    this.setTitle("Unlock this device");
    let wasLocked = false;
    const check = () => {
      const isLocked = this.model.status().activity.kind === "locked";
      if (wasLocked && !isLocked && !this.isBusy()) {
        // The key came back by itself, for instance from the system keychain.
        this.close();
      }
      wasLocked = isLocked;
    };
    check();
    this.follow(check);
    this.showPage((el) => {
      el.createEl("p", {
        text: "The key of your vault is not on this device. Your notes can be used, but they are not synchronized.",
      });
      const box = el.createDiv({ cls: "atproto-aside" });
      const askSignIn = (isNeeded: boolean) => {
        if (isNeeded === box.hasChildNodes()) {
          return;
        }
        box.empty();
        if (isNeeded) {
          box.createEl("p", {
            cls: "atproto-warning",
            text: "Your server asks you to sign in again. Do it first, then unlock this device.",
          });
          addButton(box, {
            text: "Sign in",
            // This window waits under the other one, with what was typed.
            onClick: () => openSignIn(this.app, this.model),
          });
        }
      };
      const update = () => askSignIn(this.model.status().signInNeeded);
      update();
      this.follow(update);
      this.addSecretForm(el, "Unlock", false, async (secret) => {
        if (
          await this.run(
            "Unlocking",
            (options) => this.model.unlock(secret, options),
            true,
          )
        ) {
          this.finish("This device is unlocked.");
        } else if (this.failure === "sign-in") {
          askSignIn(true);
        }
      });
      el.createEl("p", { cls: "setting-item-description", text: FORGOTTEN });
    });
  }
}

/**
 * The window that replaces the passphrase.
 */
class PassphraseModal extends KeyModal {
  /**
   * Create a new passphrase window instance.
   *
   * @param app The Obsidian application.
   * @param model The state and the actions of the plugin.
   * @param isFirst Whether the vault is known to have no passphrase yet.
   */
  constructor(
    app: App,
    model: AppModel,
    private readonly isFirst: boolean,
  ) {
    super(app, model);
  }

  /**
   * Ask for the new passphrase twice.
   */
  protected draw(): void {
    const { isFirst } = this;
    const action = isFirst ? "Add a passphrase" : "Change passphrase";
    this.setTitle(action);
    this.showPage((el) => {
      if (isFirst) {
        el.createEl("p", {
          text: "It will open the vault on your devices, like your recovery key, which does not change.",
        });
      } else {
        el.createEl("p", {
          text: "The new passphrase replaces the one of this vault, if there is one, on every device. Unlocked devices stay unlocked, and your recovery key does not change.",
        });
        el.createEl("p", { text: LEAK_REMINDER });
      }
      const form = addForm(el, async () => {
        const passphrase = read();
        if (
          passphrase !== null &&
          (await this.run(
            "Saving the passphrase",
            (options) => this.model.changePassphrase(passphrase, options),
            true,
          ))
        ) {
          this.finish(`The passphrase was ${isFirst ? "added" : "changed"}.`);
        }
      });
      const read = addNewPassphrase(this, form, this.model.vaultName() ?? "");
      const row = addButtonRow(form);
      addButton(row, { text: action, cta: true });
      this.addCancel(row);
    });
  }
}

/**
 * The window that replaces the recovery key.
 */
class RecoveryKeyModal extends KeyModal {
  /**
   * Create a new recovery key window instance.
   *
   * @param app The Obsidian application.
   * @param model The state and the actions of the plugin.
   * @param isFirst Whether the vault is known to have no recovery key yet.
   */
  constructor(
    app: App,
    model: AppModel,
    private readonly isFirst: boolean,
  ) {
    super(app, model);
  }

  /**
   * Explain, then show the key and check that the user has it.
   */
  protected draw(): void {
    const { isFirst } = this;
    this.setTitle(isFirst ? "Add a recovery key" : "Create a new recovery key");
    this.showPage((el) => {
      if (isFirst) {
        el.createEl("p", {
          text: "It will open the vault on your devices, like your passphrase, which does not change.",
        });
      } else {
        el.createEl("p", {
          text: "The new key replaces the one of this vault, if there is one, which stops working. Your passphrase does not change.",
        });
        el.createEl("p", { text: LEAK_REMINDER });
      }
      const row = addButtonRow(el);
      addButton(row, {
        text: "Show the new key",
        cta: true,
        onClick: () => this.showKey(),
      });
      this.addCancel(row);
    });
  }

  /**
   * Show the new key, and record it once the user proved to have it.
   */
  private showKey(): void {
    const key = this.model.generateRecoveryKey();
    showRecoveryKey(
      this,
      key,
      "Use this key",
      (row) => this.addCancel(row),
      async () => {
        if (
          await this.runFinal("Saving the key", () =>
            this.model.changeRecoveryKey(key),
          )
        ) {
          this.finish(
            `The recovery key was ${this.isFirst ? "added" : "changed"}.`,
          );
        }
      },
    );
  }
}

/**
 * The window that removes the key from this device.
 */
class LockModal extends ProofModal {
  /**
   * Ask for a proof, and lead to the ways to set a new one.
   */
  protected draw(): void {
    this.setTitle("Lock this device");
    this.showPage((el) => {
      el.createEl("p", {
        text: "This removes the key from this device, and stops sync until you unlock it. Your notes stay readable in this vault.",
      });
      const showHelp = () => {
        help.hidden = false;
        lost.remove();
      };
      this.askProof(el, "Lock", false, (secret) => this.lock(secret), showHelp);
      const lost = addButton(el, {
        text: "I do not have it",
        onClick: showHelp,
      });
      const help = el.createDiv();
      help.hidden = true;
      help.createEl("p", {
        text: "If you lost them, set a new one before you lock this device.",
      });
      const row = addButtonRow(help);
      addButton(row, {
        text: "Change passphrase",
        onClick: () => {
          this.close();
          openChangePassphrase(this.app, this.model);
        },
      });
      addButton(row, {
        text: "Create a new recovery key",
        onClick: () => {
          this.close();
          openNewRecoveryKey(this.app, this.model);
        },
      });
      addButton(row, {
        text: "Lock anyway",
        destructive: true,
        onClick: () => this.warn("Lock anyway", () => this.lock(null)),
      });
    });
  }

  /**
   * Remove the key, and close the window.
   *
   * @param secret The proof, or `null` without any.
   */
  private async lock(secret: string | null): Promise<void> {
    const isLocked = await (secret === null
      ? this.runFinal(this.waiting("Locking"), () => this.model.lock(null))
      : this.run(
          "Checking",
          (options, say) => this.prove(secret, "Locking", options, say),
          true,
        ));
    if (isLocked) {
      this.finish("This device is locked.");
    }
  }
}

/**
 * The window that removes everything but the notes from this device.
 */
class DisconnectModal extends ProofModal {
  /**
   * Show what would be lost, and ask for a proof when one is possible.
   */
  protected draw(): void {
    this.setTitle("Disconnect this device");
    this.showPage((el) => {
      el.createEl("p", {
        text: "Your notes stay in this vault, and the vault on the server does not change. The key, the sign-in and the sync state of this device are removed.",
      });
      this.addUnsent(el);
      if (!this.needsProof()) {
        this.addDisconnect(el);
        return;
      }
      this.askProof(el, "Disconnect", true, (secret) =>
        this.disconnect(secret),
      );
      addButton(el, {
        text: "I do not have it",
        onClick: () =>
          this.warn("Disconnect anyway", () => this.disconnect(null)),
      });
    });
  }

  /**
   * Determine if there is a key to lose.
   *
   * @returns Whether this device has a key that still opens the vault.
   */
  private needsProof(): boolean {
    const { activity } = this.model.status();
    return !(
      activity.kind === "locked" ||
      (activity.kind === "stopped" &&
        (activity.reason === "vault-missing" ||
          activity.reason === "other-key"))
    );
  }

  /**
   * Add the count of the files that were not sent.
   *
   * @param el The element that receives it.
   */
  private addUnsent(el: HTMLElement): void {
    const box = el.createDiv({ attr: { role: "status" } });
    const count = async () => {
      box.empty();
      const line = box.createEl("p", {
        text: "Looking for changes that were not sent",
      });
      try {
        const files = await this.model.unsent();
        line.classList.toggle("atproto-warning", files !== 0);
        if (files === 0) {
          line.textContent = "Every change of this device is on the server.";
        } else if (files !== null) {
          line.textContent = `${plural(files, "file")} with changes that are not on the server. Your other devices will not get them.`;
          addSync();
        } else if (this.model.status().activity.kind === "locked") {
          line.textContent =
            "This device is locked, so changes made since then cannot be checked. Unlock it first to send them.";
          addButton(box, {
            text: "Unlock",
            onClick: () => {
              this.close();
              openUnlock(this.app, this.model);
            },
          });
        } else {
          line.textContent =
            "Changes that were not sent cannot be checked now. Your other devices would not get them.";
          addSync();
        }
      } catch (error) {
        line.textContent = `Could not look for changes that were not sent. ${describeError(error)}`;
        line.classList.add("atproto-warning");
      }
    };
    const addSync = () =>
      addButton(box, {
        text: "Sync now",
        onClick: async () => {
          await this.run("Synchronizing", () => this.model.syncNow());
          if (!this.isClosed) {
            await count();
          }
        },
      });
    void count();
  }

  /**
   * Add the buttons that disconnect without asking for a proof.
   *
   * @param el The element that receives them.
   */
  private addDisconnect(el: HTMLElement): void {
    const row = addButtonRow(el);
    addButton(row, {
      text: "Disconnect",
      cta: true,
      destructive: true,
      onClick: () => this.disconnect(null),
    });
    this.addCancel(row);
  }

  /**
   * Remove everything, and close the window.
   *
   * @param secret The proof, or `null` without any.
   */
  private async disconnect(secret: string | null): Promise<void> {
    let isChecked = false;
    const isDone = await (secret === null
      ? this.runFinal(this.waiting("Disconnecting"), () =>
          this.model.disconnect(),
        )
      : this.run(
          "Checking",
          async (options, say) => {
            // Locking is what checks a secret, and disconnecting removes the
            // key anyway.
            await this.prove(secret, "Disconnecting", options, say);
            isChecked = true;
            options.onFinal();
            say("Disconnecting");
            await this.model.disconnect();
          },
          true,
        ));
    if (isDone) {
      this.finish("This device is disconnected. Your notes are still here.");
    } else if (isChecked && !this.isClosed) {
      this.showPage((el) => {
        el.createEl("p", {
          text: "The key was removed from this device, but the rest was not. Try again.",
        });
        this.addDisconnect(el);
      });
    }
  }
}

/**
 * The window that signs in again to the account of the linked vault.
 */
class SignInModal extends KeyModal {
  /**
   * Prepare the link, and wait for the end of the sign-in.
   */
  protected draw(): void {
    this.setTitle("Sign in again");
    const isSignedIn = () =>
      this.model.account() !== null && !this.model.status().signInNeeded;
    const wasSignedIn = isSignedIn();
    const check = (isDone: boolean) => {
      if (this.isBusy() || this.isClosed) {
        return;
      }
      if (isDone) {
        this.finish("You are signed in.");
      } else if (!wasSignedIn && isSignedIn()) {
        // The link opened by the browser went elsewhere, with its own notice.
        this.close();
      }
    };
    this.follow(() => check(false));
    this.showPage((el) => {
      const account = this.model.linkedAccount() ?? "";
      // The identifier of an account means nothing to a person.
      const isNamed = account !== "" && !account.startsWith("did:");
      el.createEl("p", {
        text: `${wasSignedIn ? "You are still signed in, but you can sign in again." : "Your server asks you to sign in again."} Use the account of this vault${isNamed ? `: ${account}` : ""}.`,
      });
      if (account !== "" && !isNamed) {
        addTechnicalDetail(el, account);
      }
      addSignIn(this, el, null, check);
      this.addCancel(addButtonRow(el));
    });
  }
}

/**
 * Open the window that unlocks the vault.
 *
 * @param app The Obsidian application.
 * @param model The state and the actions of the plugin.
 */
export function openUnlock(app: App, model: AppModel): void {
  openOnce("unlock", new UnlockModal(app, model));
}

/**
 * Open the window that changes the passphrase.
 *
 * @param app The Obsidian application.
 * @param model The state and the actions of the plugin.
 * @param isFirst Whether the vault is known to have no passphrase yet.
 */
export function openChangePassphrase(
  app: App,
  model: AppModel,
  isFirst = false,
): void {
  openOnce("passphrase", new PassphraseModal(app, model, isFirst));
}

/**
 * Open the window that creates a new recovery key.
 *
 * @param app The Obsidian application.
 * @param model The state and the actions of the plugin.
 * @param isFirst Whether the vault is known to have no recovery key yet.
 */
export function openNewRecoveryKey(
  app: App,
  model: AppModel,
  isFirst = false,
): void {
  openOnce("recovery-key", new RecoveryKeyModal(app, model, isFirst));
}

/**
 * Open the window that locks this device.
 *
 * @param app The Obsidian application.
 * @param model The state and the actions of the plugin.
 */
export function openLock(app: App, model: AppModel): void {
  openOnce("lock", new LockModal(app, model));
}

/**
 * Open the window that disconnects this device.
 *
 * @param app The Obsidian application.
 * @param model The state and the actions of the plugin.
 */
export function openDisconnect(app: App, model: AppModel): void {
  openOnce("disconnect", new DisconnectModal(app, model));
}

/**
 * Open the window that signs in to the account of the linked vault.
 *
 * @param app The Obsidian application.
 * @param model The state and the actions of the plugin.
 */
export function openSignIn(app: App, model: AppModel): void {
  openOnce("sign-in", new SignInModal(app, model));
}

/**
 * Open the window that repairs what opens the vault.
 *
 * @param app The Obsidian application.
 * @param model The state and the actions of the plugin.
 */
export function openRepair(app: App, model: AppModel): void {
  openOnce(
    "repair",
    new ConfirmModal(app, model, {
      title: "Repair the vault",
      texts: [
        "What lets a new device open your vault is missing or damaged on the server. Your notes are safe, and this device still has a good copy.",
        "Repairing writes this copy again. The passphrase and the recovery key that it holds work again. If you changed one of them lately on another device, check it afterwards.",
      ],
      action: "Repair",
      running: "Repairing the vault",
      work: () => model.repairKeyring(),
      done: "The vault was repaired.",
    }),
  );
}

/**
 * Open the window that starts the synchronization from scratch.
 *
 * @param app The Obsidian application.
 * @param model The state and the actions of the plugin.
 */
export function openResync(app: App, model: AppModel): void {
  openOnce(
    "resync",
    new ConfirmModal(app, model, {
      title: "Resync from scratch",
      texts: [
        "This forgets the sync state of this device, reads the whole history again and compares every file with the server.",
        "No note is lost. When a file differs from the server and nobody can tell which one is newer, both are kept, one of them as a conflict copy. A file that you deleted here while it was not yet synchronized comes back.",
      ],
      action: "Resync from scratch",
      running: "Preparing",
      work: () => model.resync(),
      done: "The resync has started.",
    }),
  );
}
