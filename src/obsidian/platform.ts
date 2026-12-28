import { apiVersion, type App, Notice, Platform as System } from "obsidian";
import type { Platform } from "../core/app/platform.js";
import { AUTH_CONFIG } from "../core/auth/config.js";
import { createGateway } from "../core/auth/gateway.js";
import type { VaultIO } from "../core/contracts.js";
import { randomBytes } from "../core/crypto/bytes.js";
import { IndexedDbAuthDatabase } from "./auth-database.js";
import { openIndexedDbStore } from "./indexed-db.js";

/**
 * The time that a notice about files stays on the screen, in milliseconds.
 */
const NOTICE_TIME = 10_000;

/**
 * What the platform needs from the plugin.
 */
export interface PlatformOptions {
  /**
   * The app that runs the plugin.
   */
  app: App;

  /**
   * The version of the plugin.
   */
  version: string;

  /**
   * The files of the vault.
   */
  vault: VaultIO;

  /**
   * The way to send requests.
   */
  fetch: typeof fetch;

  /**
   * Keep the settings.
   */
  saveSettings: (settings: unknown) => Promise<void>;
}

/**
 * Get the name of the system.
 *
 * @returns The name that a user would give to this kind of device.
 */
function systemName(): string {
  const names: [boolean, string][] = [
    [System.isIosApp, System.isPhone ? "iPhone" : "iPad"],
    [System.isAndroidApp, "Android"],
    [System.isMacOS, "Mac"],
    [System.isWin, "Windows"],
    [System.isLinux, "Linux"],
  ];
  return names.find(([matches]) => matches)?.[1] ?? "Device";
}

/**
 * Build what the plugin needs from Obsidian.
 *
 * @param options What the plugin gives.
 * @returns The storage, the clock and the network of this device.
 */
export function createPlatform(options: PlatformOptions): Platform {
  const { app, version, vault, saveSettings } = options;
  return {
    vault,
    configDir: app.vault.configDir,
    mobile: System.isMobile,
    version,
    system: `${systemName()}, Obsidian ${apiVersion}`,
    deviceName: systemName(),
    loadLocal: (key) => app.loadLocalStorage(key) as unknown,
    saveLocal: (key, value) => {
      app.saveLocalStorage(key, value);
    },
    loadSecret: (id) => app.secretStorage.getSecret(id),
    saveSecret: (id, value) => {
      app.secretStorage.setSecret(id, value);
    },
    saveSettings,
    openStore: openIndexedDbStore,
    openGateway: (name) =>
      createGateway(
        AUTH_CONFIG,
        new IndexedDbAuthDatabase(name),
        options.fetch,
      ),
    notify: (message) => {
      new Notice(message, NOTICE_TIME);
    },
    now: Date.now,
    random: randomBytes,
    later: (work, ms) => {
      const timer = window.setTimeout(work, ms);
      return () => {
        window.clearTimeout(timer);
      };
    },
  };
}
