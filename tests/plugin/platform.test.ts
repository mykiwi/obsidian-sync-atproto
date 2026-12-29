// @vitest-environment happy-dom
import { afterEach, describe, expect, test, vi } from "vitest";
import type { Platform } from "../../src/core/app/platform.js";
import { createPlatform } from "../../src/obsidian/platform.js";
import { ObsidianVaultIO } from "../../src/obsidian/vault-io.js";
import {
  App,
  notices,
  pretendSystem,
  type SystemName,
} from "../mocks/obsidian.js";

afterEach(() => {
  pretendSystem("linux");
  vi.useRealTimers();
});

/**
 * Create the platform of a new app.
 *
 * @param app The app to use.
 * @returns What the controller gets.
 */
function platformOf(app: App): Platform {
  return createPlatform({
    app: app as never,
    version: "1.2.3",
    vault: new ObsidianVaultIO(app as never, { partials: ".obsidian/partial" }),
    fetch: vi.fn(),
    saveSettings: vi.fn(),
  });
}

describe("what the plugin gets from Obsidian", () => {
  test.each([
    ["linux", "Linux", false],
    ["macos", "Mac", false],
    ["windows", "Windows", false],
    ["ios", "iPhone", true],
    ["android", "Android", true],
  ] as [SystemName, string, boolean][])(
    "on %s, a device is called %s",
    (system, name, mobile) => {
      pretendSystem(system);
      const platform = platformOf(new App());
      expect(platform.deviceName).toBe(name);
      expect(platform.mobile).toBe(mobile);
      expect(platform.system.startsWith(`${name}, Obsidian `)).toBe(true);
      expect(platform.configDir).toBe(".obsidian");
      expect(platform.version).toBe("1.2.3");
    },
  );

  test("the local values stay on the device, and null forgets them", () => {
    const app = new App();
    const platform = platformOf(app);
    platform.saveLocal("atproto-link", { did: "did:plc:a" });
    expect(platform.loadLocal("atproto-link")).toEqual({ did: "did:plc:a" });
    expect(app.disk.paths()).toEqual([".obsidian/"]);
    platform.saveLocal("atproto-link", null);
    expect(platform.loadLocal("atproto-link")).toBeNull();
  });

  test("a secret goes to the storage of the secrets", () => {
    const app = new App();
    const platform = platformOf(app);
    expect(platform.loadSecret("atproto-mk-00")).toBeNull();
    platform.saveSecret("atproto-mk-00", "key");
    expect(app.secretStorage.getSecret("atproto-mk-00")).toBe("key");
    expect(platform.loadSecret("atproto-mk-00")).toBe("key");
  });

  test("a delayed work can be cancelled", () => {
    vi.useFakeTimers();
    const platform = platformOf(new App());
    const work = vi.fn();
    const cancel = platform.later(work, 1_000);
    platform.later(work, 2_000);
    cancel();
    vi.advanceTimersByTime(1_999);
    expect(work).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(work).toHaveBeenCalledTimes(1);
  });

  test("a message is shown, and the random bytes differ", () => {
    notices.length = 0;
    const platform = platformOf(new App());
    platform.notify("Hello");
    expect(notices).toEqual(["Hello"]);
    expect(platform.random(16)).toHaveLength(16);
    expect(platform.random(16)).not.toEqual(platform.random(16));
  });
});
