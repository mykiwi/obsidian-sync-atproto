import { describe, expect, test } from "vitest";
import { MemoryLocalStore } from "../../src/core/store/local.js";
import { retryDelay, lthashMatches } from "../../src/core/remote/rate.js";
import { sha256 } from "../../src/core/crypto/envelope.js";

describe("LocalStore state", () => {
  test("index, pending batch and cursor round-trip", async () => {
    const store = new MemoryLocalStore();
    await store.saveIndex(new Map([["f1", "a.md"]]));
    expect([...(await store.loadIndex())]).toEqual([["f1", "a.md"]]);
    await store.savePending('{"changes":[]}');
    expect(await store.loadPending()).toBe('{"changes":[]}');
    await store.savePending(null);
    expect(await store.loadPending()).toBeNull();
    await store.saveCursor("abc");
    expect(await store.loadCursor()).toBe("abc");
  });
});

describe("rate limits", () => {
  test("retry-after wins over ratelimit-reset", () => {
    const headers = new Headers({
      "retry-after": "30",
      "ratelimit-reset": "9999999999",
    });
    expect(retryDelay(headers)).toBe(30_000);
    expect(retryDelay(new Headers())).toBe(60_000);
  });

  test("lthash state matches its digest", async () => {
    const state = new Uint8Array([1, 2, 3]);
    expect(await lthashMatches(state, await sha256(state))).toBe(true);
    expect(await lthashMatches(state, new Uint8Array([9]))).toBe(false);
  });
});
