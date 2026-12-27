import { describe, expect, test } from "vitest";
import { stateLabel } from "../../src/ui/state.js";
import { nextStep, WIZARD_STEPS } from "../../src/ui/wizard.js";

describe("interface", () => {
  test("states have labels", () => {
    expect(stateLabel("synced")).toBe("Synced");
    expect(stateLabel("waiting")).toBe("Waiting for the server");
    expect(stateLabel("expired")).toBe("Session expired");
  });

  test("wizard walks its steps in order", () => {
    expect(WIZARD_STEPS).toEqual([
      "connect",
      "create-or-join",
      "secret",
      "first-sync",
    ]);
    expect(nextStep("connect")).toBe("create-or-join");
    expect(nextStep("first-sync")).toBeNull();
  });
});
