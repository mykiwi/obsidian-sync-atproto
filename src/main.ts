import { Plugin, SettingTab } from "obsidian";
import { buildOAuthClient } from "./core/auth/oauth.js";
import { MemoryLocalStore } from "./core/store/local.js";
import { ObsidianVaultIO, CADENCE } from "./core/vault/vault-io.js";

/**
 * The plugin settings stored.
 */
export interface AtprotoSettings {
  /**
   * The account handle.
   */
  handle: string;

  /**
   * The client identifier URL.
   */
  clientId: string;
}

/**
 * The default settings.
 */
export const DEFAULT_SETTINGS: AtprotoSettings = {
  handle: "",
  clientId: "https://mykiwi.dev/atproto/client-metadata.json",
};

/**
 * The settings tab.
 */
export class AtprotoSettingTab extends SettingTab {
  /**
   * The plugin instance.
   */
  plugin: AtprotoPlugin;

  /**
   * Create a new settings tab instance.
   *
   * @param plugin The plugin to bind.
   */
  constructor(plugin: AtprotoPlugin) {
    super();
    this.plugin = plugin;
  }

  /**
   * Display the settings.
   */
  display(): void {
    this.containerEl.createEl("h2", { text: "AT Protocol" });
    this.containerEl.createEl("p", {
      text: "Connect your vault to the AT Protocol.",
    });
  }
}

/**
 * The entry point: only the life cycle.
 *
 * The logic goes in other modules.
 */
export default class AtprotoPlugin extends Plugin {
  /**
   * The plugin settings stored.
   */
  settings: AtprotoSettings = DEFAULT_SETTINGS;

  /**
   * The local store instance.
   */
  local = new MemoryLocalStore();

  /**
   * The vault adapter instance.
   */
  vaultIO: ObsidianVaultIO | null = null;

  /**
   * Load the settings.
   */
  async onload(): Promise<void> {
    this.settings = {
      ...DEFAULT_SETTINGS,
      ...((await this.loadData()) as Partial<AtprotoSettings>),
    };
    this.vaultIO = new ObsidianVaultIO(this.app);
    this.addSettingTab(new AtprotoSettingTab(this));
    this.addCommand({
      id: "connect",
      name: "Connect",
      callback: () => {
        void this.connect();
      },
    });
  }

  /**
   * Connect to the account.
   */
  async connect(): Promise<void> {
    const client = buildOAuthClient(
      this.local,
      "default",
      this.settings.clientId,
    );
    const url = await client.authorize(this.settings.handle || "alice.test");
    window.open(url.toString(), "_blank");
  }

  /**
   * The polling interval.
   */
  pollInterval(): number {
    return CADENCE.poll * 1000;
  }
}
