// @vitest-environment happy-dom
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  addButton,
  addField,
  addList,
  closeWindows,
  describeError,
  describeProgress,
  describeProgressInDetail,
  describeProgressShortly,
  formatSize,
  openOnce,
  plural,
  redraw,
  TaskModal,
} from "../../src/obsidian/ui/common.js";
import type { Progress } from "../../src/core/contracts.js";
import { UserError } from "../../src/core/app/model.js";
import { notices } from "../mocks/obsidian.js";
import { FakeModel, settle } from "./fake-model.js";
import { button, buttons, cleanUp, startApp } from "./history-kit.js";
import { click, field, front, shownError } from "./screen-kit.js";

/**
 * A window with a field and two buttons, for the tests.
 */
class ProbeModal extends TaskModal {
  /**
   * The work that the main button starts.
   */
  work: Parameters<TaskModal["run"]>[1] = async () => {};

  /**
   * The results of the work.
   */
  results: boolean[] = [];

  /**
   * Show the field and the buttons.
   */
  protected draw(): void {
    this.showPage((el) => {
      addField(el, "Text");
      addButton(el, {
        text: "Go",
        onClick: async () => {
          this.results.push(await this.run("Going", this.work, true));
        },
      });
      addButton(el, {
        text: "Cancel",
        always: true,
        onClick: () => this.close(),
      });
    });
  }
}

/**
 * Open a window for the tests.
 *
 * @param work The work of its main button.
 */
async function openProbe(work: ProbeModal["work"]): Promise<ProbeModal> {
  const modal = new ProbeModal((await startApp()).app, new FakeModel());
  modal.work = work;
  modal.open();
  return modal;
}

describe("texts", () => {
  test("counts agree with their noun", () => {
    expect(plural(1, "file")).toBe("1 file");
    expect(plural(1234, "file")).toBe("1,234 files");
  });

  test("a size uses the largest readable unit", () => {
    expect(formatSize(0)).toBe("0 B");
    expect(formatSize(1536)).toBe("1.5 KB");
    expect(formatSize(20 * 1024 * 1024)).toBe("20 MB");
    expect(formatSize(76_178_164)).toBe("73 MB");
    expect(formatSize(76_178_164, 1)).toBe("72.6 MB");
    expect(formatSize(20 * 1024 * 1024, 1)).toBe("20 MB");
  });

  test("a phase shows what it knows of its counters", () => {
    expect(describeProgress({ phase: "sending", done: 3, total: 10 })).toBe(
      "sending, 3 of 10",
    );
    expect(
      describeProgress({ phase: "reading-history", done: 40, total: null }),
    ).toBe("reading the history, 40");
    expect(
      describeProgress({ phase: "checking-files", done: 0, total: null }),
    ).toBe("checking files");
  });

  test.each<[Progress | null, string]>([
    [null, "Syncing"],
    [{ phase: "reading-history", done: 4, total: 8 }, "Syncing"],
    [{ phase: "checking-files", done: 1100, total: 1183 }, "Syncing"],
    [{ phase: "sending", done: 0, total: 83 }, "Syncing ↑ 0% (0/83 files)"],
    [{ phase: "sending", done: 12, total: 83 }, "Syncing ↑ 14% (12/83 files)"],
    [
      { phase: "sending", done: 1999, total: 2000 },
      "Syncing ↑ 99% (1,999/2,000 files)",
    ],
    [
      { phase: "sending", done: 29, total: 100 },
      "Syncing ↑ 29% (29/100 files)",
    ],
    [
      { phase: "receiving", done: 10, total: 10 },
      "Syncing ↓ 100% (10/10 files)",
    ],
    [{ phase: "receiving", done: 0, total: 0 }, "Syncing"],
    [{ phase: "sending", done: 0, total: 1 }, "Syncing"],
    [{ phase: "receiving", done: 1, total: 1 }, "Syncing"],
    [{ phase: "sending", done: 1, total: 2 }, "Syncing ↑ 50% (1/2 files)"],
    [{ phase: "sending", done: 3, total: null }, "Syncing"],
  ])(
    "without a size, a percentage counts only several files on their way: %j",
    (progress, text) => {
      expect(describeProgressShortly(progress)).toBe(text);
    },
  );

  test.each([
    ["one large file among small ones", 1, 10, 30, 57, "52% (1/10 files)"],
    ["the small ones before a large one", 9, 10, 2, 57, "3% (9/10 files)"],
    ["nothing yet", 0, 10, 0, 57, "0% (0/10 files)"],
    ["contents before their files", 9, 10, 57, 57, "99% (9/10 files)"],
    [
      "a size that was larger than the files",
      10,
      10,
      50,
      57,
      "100% (10/10 files)",
    ],
    ["files without any content", 3, 10, 0, 0, "30% (3/10 files)"],
  ])(
    "the percentage follows the size, not the number of files: %s",
    (_, done, total, sent, size, text) => {
      for (const phase of ["sending", "receiving"] as const) {
        const bytes = { done: sent, total: size };
        const progress = { phase, done, total, bytes };
        const arrow = phase === "sending" ? "↑" : "↓";
        expect(describeProgressShortly(progress)).toBe(
          `Syncing ${arrow} ${text}`,
        );
      }
    },
  );

  test.each([
    [0, 0, 1024 * 1024 + 1, "0%"],
    [0, 30_000_000, 57_000_000, "52%"],
    [0, 57_000_000, 57_000_000, "99%"],
    [1, 57_000_000, 57_000_000, "100%"],
    [0, 512 * 1024, 1024 * 1024, null],
    [1, 6, 6, null],
  ])(
    "a single file has a percentage over 1 MB, and never a count: %d done, %d of %d bytes",
    (done, sent, size, text) => {
      for (const phase of ["sending", "receiving"] as const) {
        const bytes = { done: sent, total: size };
        const progress = { phase, done, total: 1, bytes };
        const arrow = phase === "sending" ? "↑" : "↓";
        expect(describeProgressShortly(progress)).toBe(
          text === null ? "Syncing" : `Syncing ${arrow} ${text}`,
        );
      }
    },
  );
});

describe("the detail of a running cycle", () => {
  const MB = 1024 * 1024;

  test.each<[Progress | null, string]>([
    [null, "Looking for changes"],
    [{ phase: "reading-history", done: 0, total: null }, "Reading the history"],
    [
      { phase: "checking-files", done: 1100, total: 1183 },
      "Checking files, 1,100 of 1,183",
    ],
    [
      {
        phase: "sending",
        done: 0,
        total: 1,
        bytes: { done: 23 * MB, total: 57 * MB },
      },
      "Sent 23 MB of 57 MB",
    ],
    [
      {
        phase: "sending",
        done: 0,
        total: 1,
        bytes: { done: 14 * MB, total: 14.4 * MB },
      },
      "Sent 14 MB of 14.4 MB",
    ],
    [
      {
        phase: "receiving",
        done: 1,
        total: 3,
        bytes: { done: 0, total: 1.5 * MB },
      },
      "Received 0 MB of 1.5 MB",
    ],
    [
      {
        phase: "sending",
        done: 900,
        total: 910,
        bytes: { done: 1998 * MB, total: 2048 * MB },
      },
      "Sent 1,998 MB of 2,048 MB",
    ],
    [
      {
        phase: "sending",
        done: 1,
        total: 3,
        bytes: { done: 512, total: 20 * 1024 },
      },
      "Sent 512 B of 20 KB",
    ],
    [
      { phase: "sending", done: 1, total: 3, bytes: { done: 0, total: 0 } },
      "Sending",
    ],
    [{ phase: "receiving", done: 1, total: 3 }, "Receiving"],
  ])(
    "a transfer is measured in bytes, anything else in files: %j",
    (progress, text) => {
      expect(describeProgressInDetail(progress)).toBe(text);
    },
  );
});

describe("errors", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("an error for the user is shown as is, without the console", () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(describeError(new UserError("Wrong passphrase."))).toBe(
      "Wrong passphrase.",
    );
    expect(log).not.toHaveBeenCalled();
  });

  test("any other error is generic, and reaches the console without secrets", () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const error = new Error(
      "Bad link obsidian://atproto-oauth?code=SECRET with 0000-1111-2222-3333-4444-5555-6666-7777",
    );
    expect(describeError(error)).toMatch(
      /^Something went wrong\. Try again\./u,
    );
    const logged = JSON.stringify(log.mock.calls);
    expect(logged).toContain("Bad link obsidian://atproto-oauth");
    expect(logged).not.toContain("SECRET");
    expect(logged).not.toContain("3333");
  });
});

describe("lists", () => {
  test("a long list is shown by pages", () => {
    const el = createDiv();
    const items = Array.from({ length: 250 }, (_, at) => `${at}`);
    addList(el, items, (row, item) => row.setText(item));
    expect(el.querySelectorAll("li")).toHaveLength(100);
    button(el, "Show more").click();
    button(el, "Show more").click();
    expect(el.querySelectorAll("li")).toHaveLength(250);
    expect(buttons(el)).toEqual([]);
  });

  test("drawing again keeps the focus on the same button", () => {
    const el = document.body.createDiv();
    const draw = () => {
      addButton(el, { text: "One", key: "1", onClick: () => {} });
      addButton(el, { text: "Two", key: "2", onClick: () => {} });
    };
    draw();
    const old = button(el, "Two");
    old.focus();
    redraw(el, draw);
    expect(document.activeElement).toBe(button(el, "Two"));
    expect(document.activeElement).not.toBe(old);
    el.remove();
  });
});

describe("a window that works", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    cleanUp();
    notices.length = 0;
  });

  test("shows that it works, and starts nothing twice", async () => {
    let end = () => {};
    const work = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          end = resolve;
        }),
    );
    const modal = await openProbe(work);
    const go = button(front(), "Go");
    go.click();
    go.click();
    void modal.run("Again", work);
    await settle();
    expect(work).toHaveBeenCalledTimes(1);
    expect(front().querySelector('[role="status"]')!.textContent).toBe("Going");
    expect(front().querySelector("progress")).not.toBeNull();
    expect(buttons(front())).toEqual(["(Go)", "Cancel", "Stop"]);
    expect(field("Text").disabled).toBe(true);
    end();
    await settle();
    expect(modal.results).toEqual([true]);
    expect(buttons(front())).toEqual(["Go", "Cancel"]);
    expect(field("Text").disabled).toBe(false);
    modal.close();
  });

  test("shows the error, and forgets it at the next attempt", async () => {
    const modal = await openProbe(() =>
      Promise.reject(new UserError("Not now.")),
    );
    await click("Go");
    expect(shownError()).toBe("Not now.");
    modal.work = async () => {};
    await click("Go");
    expect(shownError()).toBe("");
    expect(modal.results).toEqual([false, true]);
    modal.close();
  });

  test("a stop cancels the work without any error", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const modal = await openProbe(
      ({ signal }) =>
        new Promise((_, reject) => {
          signal.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    );
    await click("Go");
    await click("Stop");
    expect(modal.results).toEqual([false]);
    expect(shownError()).toBe("");
    expect(log).not.toHaveBeenCalled();
    modal.close();
  });

  test("a failure after the window closed becomes a notice", async () => {
    let fail = (_: Error) => {};
    const modal = await openProbe(
      () =>
        new Promise((_, reject) => {
          fail = reject;
        }),
    );
    await click("Go");
    modal.close();
    fail(new UserError("The server refused."));
    await settle();
    expect(notices).toEqual(["The server refused."]);
  });

  test("an unexpected failure is not lost when the window closes", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    let fail = (_: Error) => {};
    const modal = await openProbe(async () => {});
    void modal.run(
      "Going",
      () =>
        new Promise((_, reject) => {
          fail = reject;
        }),
    );
    modal.close();
    fail(new TypeError("boom"));
    await settle();
    expect(log).toHaveBeenCalledTimes(1);
    expect(notices).toEqual([
      expect.stringMatching(/^Something went wrong\./u) as string,
    ]);
  });

  test("the same window opens once, and all of them close with the plugin", async () => {
    const { app } = await startApp();
    const model = new FakeModel();
    openOnce("probe", new ProbeModal(app, model));
    openOnce("probe", new ProbeModal(app, model));
    openOnce("other", new ProbeModal(app, model));
    expect(document.querySelectorAll(".modal")).toHaveLength(2);
    closeWindows(model);
    expect(document.querySelectorAll(".modal")).toHaveLength(0);
    openOnce("probe", new ProbeModal(app, model));
    expect(document.querySelectorAll(".modal")).toHaveLength(1);
    closeWindows(model);
  });
});
