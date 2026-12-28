import { Notice, type App } from "obsidian";
import {
  FORGOTTEN,
  TaskModal,
  addButton,
  addButtonRow,
  addField,
  addForm,
  addNewPassphrase,
  addSecretField,
  addSignIn,
  describeError,
  describeProgress,
  formatDate,
  formatSize,
  openOnce,
  plural,
  showRecoveryKey,
} from "./common.js";
import type { AppModel, RemoteVault } from "../../core/app/model.js";

/**
 * The content that fits in one upload.
 */
const UPLOAD_SIZE = 2 * 1024 * 1024;

/**
 * The uploads that a server accepts in one day, unless it was configured
 * otherwise.
 */
const UPLOADS_PER_DAY = 1000;

/**
 * The names of the steps, in order.
 */
const STEPS = ["Account", "Vault", "Device", "Preview"] as const;

/**
 * Estimate how long it takes to send files.
 *
 * @param bytes What the files weigh together.
 * @returns The sentence to show before starting, or an empty text when only
 *   the connection matters.
 */
export function describeDuration(bytes: number): string {
  const uploads = Math.ceil(bytes / UPLOAD_SIZE);
  if (uploads <= UPLOADS_PER_DAY) {
    return "";
  }
  const days = Math.ceil(uploads / UPLOADS_PER_DAY);
  return `At most ${plural(uploads, "upload")}. This takes about ${plural(days, "day")}, because servers accept ${UPLOADS_PER_DAY.toLocaleString("en")} uploads a day.`;
}

/**
 * The assistant that links this vault to one on the server.
 *
 * Nothing is written on the server before its last button.
 */
class SetupModal extends TaskModal {
  /**
   * Indicates if the assistant waits for a sign-in.
   */
  private needsAccount = false;

  /**
   * The last action, once it was asked for, and whether it succeeded.
   */
  private starting: Promise<boolean> | null = null;

  /**
   * The recovery key of a new vault. It stays the same when the user goes back,
   * because it may already be on paper.
   */
  private recoveryKey: string | null = null;

  /**
   * Open the first step that is not done yet.
   */
  protected draw(): void {
    this.setTitle("Set up sync");
    this.follow(() => this.leaveAccount());
    if (this.model.account() === null) {
      this.showAccount();
    } else {
      void this.showVaults();
    }
  }

  /**
   * Forget the choices, unless the vault is already linked.
   */
  onClose(): void {
    super.onClose();
    void this.abandon();
  }

  /**
   * Wait for what is running, then forget the choices.
   */
  private async abandon(): Promise<void> {
    if (await this.starting) {
      return;
    }
    try {
      await this.model.setup.cancel();
    } catch (error) {
      new Notice(describeError(error));
    }
  }

  /**
   * Replace the page of a step.
   *
   * @param step The position of the step, from 1.
   * @param draw The function that fills the page.
   */
  private showStep(step: number, draw: (el: HTMLElement) => void): void {
    this.needsAccount = false;
    this.showPage((el) => {
      el.createEl("h3", {
        cls: "atproto-step",
        text: `Step ${step} of ${STEPS.length}: ${STEPS[step - 1]!}`,
        attr: { tabindex: -1 },
      });
      draw(el);
    });
  }

  /**
   * Add the buttons that leave a page.
   *
   * @param row The row that receives them.
   * @param back The function that shows the previous page, if there is one.
   */
  private addNavigation(row: HTMLElement, back?: () => unknown): void {
    if (back) {
      addButton(row, { text: "Back", onClick: back });
    }
    addButton(row, {
      text: "Cancel",
      always: true,
      onClick: () => this.close(),
    });
  }

  /**
   * Go on once somebody is signed in, here or from the browser.
   */
  private leaveAccount(): void {
    if (
      this.needsAccount &&
      this.model.account() !== null &&
      !this.isBusy() &&
      !this.isClosed
    ) {
      void this.showVaults();
    }
  }

  /**
   * Ask for the account.
   *
   * @param known The account to propose.
   */
  private showAccount(known = ""): void {
    this.showStep(1, (el) => {
      el.createEl("p", {
        text: "Your notes are encrypted on this device, then kept on the server of your account. The server cannot read them.",
      });
      addSignIn(this, el, known, () => this.leaveAccount());
      this.addNavigation(addButtonRow(el));
    });
    this.needsAccount = true;
  }

  /**
   * Look for the vaults of the account, and show them.
   */
  private async showVaults(): Promise<void> {
    let vaults: RemoteVault[] = [];
    this.showStep(2, (el) => {
      this.addNavigation(addButtonRow(el));
    });
    const isDone = await this.run("Looking for your vaults", async () => {
      vaults = await this.model.setup.listVaults();
    });
    if (this.isClosed) {
      return;
    }
    if (isDone) {
      this.showVaultList(vaults);
      return;
    }
    if (this.failure === "sign-in") {
      // The account still shows, but its server refuses it: only a new sign-in
      // helps, and it starts from the first step.
      await this.leaveSession(this.model.account() ?? "");
      if (this.model.account() === null) {
        this.showError("Sign in again to continue.");
        return;
      }
    }
    this.addRetry(() => this.showVaults());
    this.addOtherAccount(this.bodyEl);
  }

  /**
   * Offer to do again what failed on this page.
   *
   * @param onClick The function to call.
   */
  private addRetry(onClick: () => unknown): void {
    const row = this.bodyEl.querySelector<HTMLElement>(".atproto-buttons")!;
    row.prepend(addButton(row, { text: "Try again", cta: true, onClick }));
  }

  /**
   * End the session, and go back to the first step.
   *
   * @param known The account to propose there.
   */
  private async leaveSession(known = ""): Promise<void> {
    await this.run("Signing out", () => this.model.signOut());
    if (this.model.account() === null && !this.isClosed) {
      this.showAccount(known);
    }
  }

  /**
   * Show the vaults, and offer to create one.
   *
   * @param vaults The vaults of the account.
   */
  private showVaultList(vaults: RemoteVault[]): void {
    this.showStep(2, (el) => {
      if (vaults.length === 0) {
        el.createEl("p", {
          text: "This account has no vault yet. Create one from the notes of this device.",
        });
      } else {
        el.createEl("p", {
          text: "Choose the vault that your other devices use, or create a new one.",
        });
        const list = el.createEl("ul", { cls: "atproto-list" });
        for (const vault of vaults) {
          this.addVault(list.createEl("li"), vault);
        }
      }
      const row = addButtonRow(el);
      addButton(row, {
        text: "Create a new vault",
        cta: vaults.length === 0,
        onClick: () => this.showName(),
      });
      this.addNavigation(row);
      this.addOtherAccount(el);
    });
  }

  /**
   * Add a vault of the account.
   *
   * @param row The element that receives it.
   * @param vault The vault to describe.
   */
  private addVault(row: HTMLElement, vault: RemoteVault): void {
    const date =
      vault.createdAt === null
        ? "with an unknown date"
        : `created on ${formatDate(vault.createdAt)}`;
    const text = row.createDiv({ cls: "atproto-row-text" });
    const add = (title: string, desc: string) => {
      text.createDiv({ text: `${title} ${date}` });
      text.createDiv({ cls: "setting-item-description", text: desc });
    };
    if (vault.state === "ready") {
      add("Vault", "Its name appears once you open it.");
      addButton(row, {
        text: "Open",
        label: `Open the vault ${date}`,
        onClick: () => this.showSecret(vault.uri),
      });
    } else if (vault.state === "unfinished") {
      add(
        "Unfinished vault",
        "Its creation was interrupted. It is empty, and you can finish it.",
      );
      addButton(row, {
        text: "Finish",
        label: `Finish the vault ${date}`,
        onClick: () => this.showName(vault.uri),
      });
    } else {
      add(
        "Damaged vault",
        "It cannot be opened. Repair it from a device that still has its key: open the sync status there.",
      );
    }
  }

  /**
   * Add the way to leave the current account.
   *
   * @param el The element that receives it.
   */
  private addOtherAccount(el: HTMLElement): void {
    const line = el.createEl("p", {
      cls: "atproto-account",
      text: `Signed in as ${this.model.account() ?? "nobody"}. `,
    });
    addButton(line, {
      text: "Use another account",
      onClick: () => this.leaveSession(),
    });
  }

  /**
   * Ask for what opens an existing vault.
   *
   * @param uri The address of the vault.
   */
  private showSecret(uri: string): void {
    this.showStep(2, (el) => {
      const form = addForm(el, async () => {
        if (field.value.trim() === "") {
          this.showError("Type your passphrase or recovery key.");
          field.focus();
          return;
        }
        let name = "";
        if (
          await this.run(
            "Opening the vault",
            async (options) => {
              name = await this.model.setup.chooseVault(
                uri,
                field.value,
                options,
              );
            },
            true,
          )
        ) {
          this.showDevice(name, () => this.showSecret(uri));
        }
      });
      const field = addSecretField(form, "Passphrase or recovery key");
      const row = addButtonRow(form);
      addButton(row, { text: "Open", cta: true });
      this.addNavigation(row, () => this.showVaults());
      el.createEl("p", { cls: "setting-item-description", text: FORGOTTEN });
    });
  }

  /**
   * Ask for the name of a new vault.
   *
   * @param unfinished The address of an unfinished vault to use.
   * @param known The name to start from.
   */
  private showName(
    unfinished?: string,
    known: string = this.app.vault.getName(),
  ): void {
    this.showStep(2, (el) => {
      const form = addForm(el, () => {
        const name = field.value.trim();
        if (name === "") {
          this.showError("Type a name.");
          field.focus();
          return;
        }
        this.showProtection(name, unfinished);
      });
      const field = addField(
        form,
        "Name of the vault",
        "Only your devices can read it.",
      );
      field.value = known;
      const row = addButtonRow(form);
      addButton(row, { text: "Continue", cta: true });
      this.addNavigation(row, () => this.showVaults());
    });
  }

  /**
   * Ask how to protect a new vault, the safest way first.
   *
   * @param name The name of the vault.
   * @param unfinished The address of an unfinished vault to use.
   */
  private showProtection(name: string, unfinished?: string): void {
    const back = () => this.showProtection(name, unfinished);
    this.showStep(2, (el) => {
      el.createEl("p", {
        text: "Your other devices need a recovery key or a passphrase to read the notes. Nobody can give it back to you.",
      });
      el.createEl("h4", { text: "Recovery key" });
      el.createEl("p", {
        text: "Recommended. The plugin creates a key that cannot be guessed. You save it, and type it once on each device.",
      });
      const row = addButtonRow(el);
      addButton(row, {
        text: "Create a recovery key",
        cta: true,
        onClick: () => this.showNewKey({ name, unfinished, back }),
      });
      el.createEl("h4", { text: "Passphrase" });
      el.createEl("p", {
        text: "You choose it. It is easier to remember, and easier to guess.",
      });
      const last = addButtonRow(el);
      addButton(last, {
        text: "Choose a passphrase",
        onClick: () => this.showPassphrase(name, unfinished),
      });
      this.addNavigation(last, () => this.showName(unfinished, name));
    });
  }

  /**
   * Show the recovery key of a new vault, then go on.
   *
   * @param options The vault to create, its passphrase if it has one, and
   *   the function that shows the previous page.
   */
  private showNewKey(options: {
    name: string;
    unfinished?: string;
    passphrase?: string;
    back: () => void;
  }): void {
    const { name, unfinished, passphrase, back } = options;
    this.recoveryKey ??= this.model.generateRecoveryKey();
    const { recoveryKey } = this;
    showRecoveryKey(
      this,
      recoveryKey,
      "Continue",
      (row) => this.addNavigation(row, back),
      () => {
        this.model.setup.chooseNew(
          name,
          { recoveryKey, ...(passphrase === undefined ? {} : { passphrase }) },
          unfinished,
        );
        this.showDevice(name, () => this.showNewKey(options));
      },
    );
  }

  /**
   * Ask for the passphrase of a new vault.
   *
   * @param name The name of the vault.
   * @param unfinished The address of an unfinished vault to use.
   */
  private showPassphrase(name: string, unfinished?: string): void {
    this.showStep(2, (el) => {
      const form = addForm(el, () => {
        const passphrase = read();
        if (passphrase === null) {
          return;
        }
        if (withKey.checked) {
          this.showNewKey({
            name,
            unfinished,
            passphrase,
            back: () => this.showPassphrase(name, unfinished),
          });
        } else {
          this.model.setup.chooseNew(name, { passphrase }, unfinished);
          this.showDevice(name, () => this.showPassphrase(name, unfinished));
        }
      });
      const read = addNewPassphrase(this, form, name);
      const label = form.createEl("label", { cls: "atproto-check" });
      const withKey = label.createEl("input", { attr: { type: "checkbox" } });
      withKey.checked = true;
      label.createSpan({
        text: "Also create a recovery key, in case I forget the passphrase",
      });
      const row = addButtonRow(form);
      addButton(row, { text: "Continue", cta: true });
      this.addNavigation(row, () => this.showProtection(name, unfinished));
    });
  }

  /**
   * Ask for the name of this device.
   *
   * @param vaultName The name of the chosen vault.
   * @param back The function that shows the previous page.
   * @param known The name to start from.
   */
  private showDevice(
    vaultName: string,
    back: () => void,
    known: string = this.model.deviceName(),
  ): void {
    this.showStep(3, (el) => {
      el.createEl("p", { text: `Vault: ${vaultName}` });
      const form = addForm(el, () => {
        const name = field.value.trim();
        if (name === "") {
          this.showError("Type a name.");
          field.focus();
          return;
        }
        return this.showPreview(name, () =>
          this.showDevice(vaultName, back, name),
        );
      });
      const field = addField(
        form,
        "Name of this device",
        "It appears in the history, and only your devices can read it.",
      );
      field.value = known;
      const row = addButtonRow(form);
      addButton(row, { text: "Continue", cta: true });
      this.addNavigation(row, back);
    });
  }

  /**
   * Compare this vault with the chosen one, and offer to start.
   *
   * @param deviceName The name of this device.
   * @param back The function that shows the previous page.
   */
  private async showPreview(
    deviceName: string,
    back: () => void,
  ): Promise<void> {
    let lines: string[] = [];
    this.showStep(4, (el) => {
      el.createEl("p", { text: "Nothing changes before you start." });
      this.addNavigation(addButtonRow(el), back);
    });
    const isDone = await this.run("Comparing the files", async (_, say) => {
      const { setup } = this.model;
      const preview = await setup.preview((progress) =>
        say(`Comparing the files: ${describeProgress(progress)}`),
      );
      lines = [
        preview.send > 0 &&
          `Send ${plural(preview.send, "file")} (${formatSize(preview.sendBytes)}). ${describeDuration(preview.sendBytes)}`.trim(),
        preview.receive > 0 &&
          `Receive ${plural(preview.receive, "file")} (${formatSize(preview.receiveBytes)}).`,
        preview.same > 0 &&
          `${plural(preview.same, "file")} already the same on both sides.`,
        preview.update > 0 &&
          `${plural(preview.update, "file")} modified, renamed or deleted here, as on your other devices.`,
        preview.both > 0 &&
          `${plural(preview.both, "file")} different on both sides. Both versions are kept, one of them as a conflict copy.`,
        preview.tooLarge > 0 &&
          `${plural(preview.tooLarge, "file")} larger than the maximum size of your settings. ${preview.tooLarge === 1 ? "It stays where it is." : "They stay where they are."}`,
      ].filter((line): line is string => line !== false);
    });
    if (this.isClosed) {
      return;
    }
    if (!isDone) {
      this.addRetry(() => this.showPreview(deviceName, back));
      return;
    }
    this.showStep(4, (el) => {
      el.createEl("h4", { text: "Ready to start" });
      if (lines.length === 0) {
        el.createEl("p", { text: "There is no file to send or to receive." });
      } else {
        const list = el.createEl("ul");
        for (const text of lines) {
          list.createEl("li", { text });
        }
      }
      el.createEl("p", {
        text: "You can keep writing while it runs. It goes on by itself when you open Obsidian again.",
      });
      const row = addButtonRow(el);
      addButton(row, {
        text: "Start",
        cta: true,
        onClick: () => this.start(deviceName),
      });
      this.addNavigation(row, back);
    });
  }

  /**
   * Create or join the vault, and close the assistant.
   *
   * @param deviceName The name of this device.
   */
  private async start(deviceName: string): Promise<void> {
    // Creating the vault cannot be undone halfway.
    this.starting = this.runFinal("Preparing the vault", (options) =>
      this.model.setup.start(deviceName, options),
    );
    if (await this.starting) {
      new Notice("Sync is set up. The first synchronization is running.");
      if (!this.isClosed) {
        this.close();
      }
    }
  }
}

/**
 * Open the setup assistant, at the first step that is not done.
 *
 * It does nothing when the assistant is already open: it goes on by itself
 * after a sign-in.
 *
 * @param app The Obsidian application.
 * @param model The state and the actions of the plugin.
 */
export function openSetup(app: App, model: AppModel): void {
  if (model.vaultName() !== null) {
    new Notice("Sync is already set up. Disconnect this device first.");
    return;
  }
  openOnce("setup", new SetupModal(app, model));
}
