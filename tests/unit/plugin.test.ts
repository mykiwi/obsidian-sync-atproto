import { describe, expect, test } from "vitest";
import { DEFAULT_SETTINGS } from "../../src/main.js";
import { CADENCE } from "../../src/core/vault/vault-io.js";
import { OAUTH_SCOPE } from "../../src/core/auth/oauth.js";
import { NamespacedStore } from "../../src/core/auth/oauth.js";
import { MemoryLocalStore } from "../../src/core/store/local.js";

describe("plugin shell", () => {
  test("defaults to the hosted client metadata", () => {
    expect(DEFAULT_SETTINGS.clientId).toContain("client-metadata.json");
    expect(DEFAULT_SETTINGS.handle).toBe("");
  });

  test("cadence matches the plan", () => {
    expect(CADENCE.afterEdit).toBe(10);
    expect(CADENCE.activeNote).toBe(30);
    expect(CADENCE.poll).toBe(30);
  });

  test("OAuth scope lists every collection", () => {
    expect(OAUTH_SCOPE).toContain("space:dev.mykiwi.vault.space");
    expect(OAUTH_SCOPE).toContain("blob:*/*");
  });

  test("namespaced stores do not collide", async () => {
    const local = new MemoryLocalStore();
    const state = new NamespacedStore<string, string>(local, "oauth:v1:state");
    const session = new NamespacedStore<string, string>(
      local,
      "oauth:v1:session",
    );
    await state.set("k", "state");
    await session.set("k", "session");
    expect(await state.get("k")).toBe("state");
    expect(await session.get("k")).toBe("session");
  });
});
