/**
 * The screens that the videos show, and the hands that use them.
 */
import { execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

/**
 * The size of a whole screen. Two of them side by side are narrower.
 */
export const SCREEN = { width: 1280, height: 800 };

/**
 * How much larger than usual Obsidian is: a page often shows the videos small.
 */
const ZOOM = 1.4;

/**
 * When the film starts, for the program and for who watches it: at 13:37.
 */
const START = { real: Date.now(), shown: new Date().setUTCHours(13, 37, 0, 0) };

/**
 * How many times slower the clock of the videos is: it stays on its minute,
 * and what happens keeps its order.
 */
const SLOWNESS = 10;

/**
 * Draw the mouse in a page, with a mark at each click.
 *
 * It runs in the page: a browser without a window shows no mouse.
 */
function drawMouse() {
  addEventListener("DOMContentLoaded", () => {
    const mouse = document.createElement("div");
    mouse.innerHTML = `<div style="position:absolute;left:-14px;top:-14px;width:36px;height:36px;border-radius:50%;background:#7c3aed;opacity:0;transition:opacity .35s"></div>
<svg width="26" height="26" viewBox="0 0 24 24"><path d="M4 2l15 11-7 1-4 7z" fill="#111" stroke="#fff" stroke-width="1.6"/></svg>`;
    mouse.style.cssText =
      "position:fixed;z-index:2147483647;pointer-events:none;left:0;top:0";
    document.documentElement.append(mouse);
    const mark = mouse.querySelector("div");
    addEventListener(
      "mousemove",
      ({ clientX, clientY }) => {
        mouse.style.transform = `translate(${clientX}px,${clientY}px)`;
      },
      true,
    );
    addEventListener(
      "pointerdown",
      () => {
        mark?.style.setProperty("opacity", "0.45");
        setTimeout(() => mark?.style.setProperty("opacity", "0"), 250);
      },
      true,
    );
  });
}

/**
 * A page of a browser that keeps its images.
 */
export class Screen {
  /**
   * The images, in order.
   *
   * @type {{ time: number; path: string }[]}
   */
  images = [];

  /**
   * Where the mouse is.
   *
   * @type {[x: number, y: number]}
   */
  mouse = [640, 700];

  /**
   * Create a new screen instance.
   *
   * @param {import("playwright-core").Page} page The page to show.
   */
  constructor(page) {
    this.page = page;
  }

  /**
   * Keep every image of the page from now on.
   *
   * @param {string} folder Where to write them.
   */
  async film(folder) {
    await mkdir(folder, { recursive: true });
    const session = await this.page.context().newCDPSession(this.page);
    session.on("Page.screencastFrame", ({ data, sessionId }) => {
      const path = join(folder, `${this.images.length}.jpg`);
      this.images.push({ time: Date.now(), path });
      void writeFile(path, data, "base64").then(() =>
        session.send("Page.screencastFrameAck", { sessionId }).catch(() => {
          // The browser closed after its last image.
        }),
      );
    });
    await session.send("Page.startScreencast", { format: "jpeg", quality: 92 });
  }

  /**
   * Move the mouse as a hand does, then click.
   *
   * @param {[x: number, y: number]} target Where to click.
   * @param {"left" | "right"} [button] The button to press.
   */
  async click([x, y], button = "left") {
    await this.point([x, y]);
    await sleep(180);
    await this.page.mouse.click(x, y, { button });
    await sleep(350);
  }

  /**
   * Move the mouse as a hand does.
   *
   * @param {[x: number, y: number]} target Where to go.
   */
  async point([x, y]) {
    const [startX, startY] = this.mouse;
    const steps = 14;
    for (let step = 1; step <= steps; step++) {
      const part = step / steps;
      const eased = part * part * (3 - 2 * part);
      await this.page.mouse.move(
        startX + (x - startX) * eased,
        startY + (y - startY) * eased,
      );
      await sleep(22);
    }
    this.mouse = [x, y];
  }

  /**
   * Type a text.
   *
   * @param {string} text What to type.
   * @param {number} [delay] The time between two keys, in milliseconds.
   */
  async type(text, delay = 60) {
    await this.page.keyboard.type(text, { delay });
  }

  /**
   * Press some keys, one after the other.
   *
   * @param {...string} keys Their names, for instance `Control+a`.
   */
  async press(...keys) {
    for (const key of keys) {
      await this.page.keyboard.press(key);
      await sleep(120);
    }
  }
}

/**
 * The Obsidian of a device, in its container.
 */
export class Device extends Screen {
  /**
   * Create a new device instance.
   *
   * @param {import("playwright-core").Page} page The page to show.
   * @param {string} container The name of the container.
   */
  constructor(page, container) {
    super(page);
    this.container = container;
  }

  /**
   * Open the screen of a device.
   *
   * @param {import("playwright-core").Browser} browser The browser to use.
   * @param {{ url: string; password: string; container: string }} device How to reach it.
   * @returns {Promise<Device>} The screen, with an Obsidian ready to be used.
   */
  static async open(browser, { url, password, container }) {
    const context = await browser.newContext({
      viewport: SCREEN,
      httpCredentials: { username: "obsidian", password },
    });
    const page = await context.newPage();
    await page.addInitScript(drawMouse);
    await page.goto(url);
    await sleep(6000);
    // The handle of the panel of the container is not a part of Obsidian.
    await page.evaluate(() => {
      const handle = document.elementFromPoint(8, 400);
      if (
        handle instanceof HTMLElement &&
        handle.getBoundingClientRect().width < 60
      ) {
        handle.style.setProperty("opacity", "0");
      }
    });
    const device = new Device(page, container);
    await device.button("Trust author");
    await sleep(3500);
    // Only the clock of the plugin: the sign-in needs the real time.
    await device.ask(`app.plugins.plugins.atproto.sync.platform.now =
() => ${START.shown} + Math.floor((Date.now() - ${START.real}) / ${SLOWNESS});`);
    for (let time = 0; time < 2; time++) {
      await device.ask(`app.setting.close();
for(const id of ["sync","backlink","word-count","editor-status"])app.internalPlugins.getPluginById(id)?.disable();
app.vault.setConfig("showInlineTitle", false);
app.vault.setConfig("spellcheck", false);
require("electron").webFrame.setZoomFactor(${ZOOM});
app.workspace.leftSplit.setSize(200);`);
      await sleep(1500);
    }
    return device;
  }

  /**
   * Run a command of the command line interface of Obsidian.
   *
   * @param {...string} parameters The command, then what it needs.
   * @returns {Promise<string>} What it answers.
   */
  run(...parameters) {
    const command = [
      ...["exec", "--user", "abc", "--env", "HOME=/config"],
      ...["--env", "XDG_RUNTIME_DIR=/config/.XDG", this.container],
      ...["/opt/obsidian/obsidian-cli", ...parameters],
    ];
    return new Promise((resolve) => {
      execFile("docker", command, { timeout: 40_000 }, (_, answer) =>
        resolve(answer),
      );
    });
  }

  /**
   * Run some code in Obsidian. The window at the top is `top_`: the settings
   * have a window of their own, with its own document.
   *
   * @param {string} code The code, which can return a value.
   * @returns {Promise<string>} The value, as a text.
   */
  async ask(code) {
    const answer = await this.run(
      "eval",
      `code=(()=>{const top_=[...activeDocument.querySelectorAll(".modal")].pop()??activeDocument.body;${code}})()`,
    );
    return answer.replace(/^=> /, "").trim();
  }

  /**
   * Read the window at the top.
   *
   * @returns {Promise<string>} Its text.
   */
  read() {
    return this.ask("return top_.innerText");
  }

  /**
   * Wait for a text in the window at the top.
   *
   * @param {string} text The text to wait for.
   *
   * @throws {Error} When it does not come.
   */
  async waitFor(text) {
    for (let time = 0; time < 60; time++) {
      if ((await this.read()).includes(text)) {
        return;
      }
      await sleep(400);
    }
    throw new Error(`“${text}” did not come. There is:\n${await this.read()}`);
  }

  /**
   * Find an element of the window at the top.
   *
   * @param {string} selector The CSS selector of the element.
   * @param {string} [text] How its text starts.
   * @returns {Promise<[x: number, y: number]>} Its center.
   *
   * @throws {Error} When there is none.
   */
  async find(selector, text = "") {
    for (let time = 0; time < 25; time++) {
      const answer = await this.ask(`
const found=[...activeDocument.querySelectorAll(".menu"),top_].flatMap(e=>[...e.querySelectorAll(${JSON.stringify(selector)})]).find(e=>!e.disabled&&e.getBoundingClientRect().width&&(e.innerText??"").trim().startsWith(${JSON.stringify(text)}));
if(!found)return "";
found.scrollIntoView({block:"nearest"});
const box=found.getBoundingClientRect(),zoom=require("electron").webFrame.getZoomFactor();
return (box.x+box.width/2)*zoom+" "+(box.y+box.height/2)*zoom`);
      const [x, y] = answer.split(" ").map(Number);
      if (x && y) {
        return [x, y];
      }
      await sleep(300);
    }
    throw new Error(
      `No ${selector} “${text}”. There is:\n${await this.read()}`,
    );
  }

  /**
   * Click on a button of the window at the top.
   *
   * @param {string} text How its text starts.
   */
  async button(text) {
    await this.click(await this.find("button", text));
  }

  /**
   * Replace the text of the field of the window at the top.
   *
   * @param {string} text What to type.
   * @param {number} [delay] The time between two keys, in milliseconds.
   */
  async fill(text, delay) {
    await this.click(await this.find("input"));
    await this.press("Control+a");
    await this.type(text, delay);
  }

  /**
   * Open a note from the list of the files.
   *
   * @param {string} name The name that the list shows.
   */
  async openNote(name) {
    await this.click(await this.find(".nav-file-title", name));
    // Away from the list, which would show a tooltip.
    await this.point([620, 560]);
  }

  /**
   * Run a command of the plugin from the palette.
   *
   * @param {string} name How its name starts.
   */
  async command(name) {
    await this.press("Control+p");
    await sleep(500);
    await this.type(`Sync AT Protocol: ${name}`, 45);
    await sleep(700);
    await this.press("Enter");
    await sleep(1500);
  }

  /**
   * Sync now. The videos do not wait for the next automatic sync.
   */
  async sync() {
    await this.run("atproto:sync");
  }

  /**
   * Wait until everything is synced.
   *
   * @throws {Error} When the sync does not end.
   */
  async waitForSync() {
    for (let time = 0; time < 60; time++) {
      if ((await this.run("atproto")).includes('"synced"')) {
        return;
      }
      await sleep(400);
    }
    throw new Error("The first sync did not end.");
  }

  /**
   * Go to the end of the note.
   */
  async goToEnd() {
    await this.click([560, 600]);
    await this.press("Control+End");
  }

  /**
   * Put the cursor on the empty line under the title of the note. Obsidian
   * shows the characters of a box, instead of the box, next to the cursor.
   */
  async leaveList() {
    await this.ask("app.workspace.activeEditor.editor.setCursor(1,0)");
  }

  /**
   * Add a text to the line before the last one.
   *
   * @param {string} text What to type.
   */
  async changeLine(text) {
    await this.goToEnd();
    await this.press("ArrowUp", "End");
    await this.type(text, 90);
  }

  /**
   * Make the screen wide, or narrow to be next to another one.
   *
   * @param {boolean} wide Whether it is alone.
   */
  async resize(wide) {
    const width = wide ? SCREEN.width : 800;
    await this.page.setViewportSize({ width, height: SCREEN.height });
    await sleep(2500);
  }
}

/**
 * A terminal in a folder of the server. The commands really run.
 */
export class Terminal extends Screen {
  /**
   * Create a new terminal instance.
   *
   * @param {import("playwright-core").Page} page The page to show.
   * @param {string} folder The folder of the commands.
   */
  constructor(page, folder) {
    super(page);
    this.folder = folder;
  }

  /**
   * Open a terminal.
   *
   * @param {import("playwright-core").Browser} browser The browser to use.
   * @param {string} folder The folder of the commands.
   * @returns {Promise<Terminal>} The terminal, still empty.
   */
  static async open(browser, folder) {
    const context = await browser.newContext({ viewport: SCREEN });
    const page = await context.newPage();
    await page.setContent(`<style>
body { margin: 0; padding: 26px 32px; background: #111020; }
pre { margin: 0; color: #9ca3af; font: 24px/1.42 "Noto Sans Mono", monospace; white-space: pre-wrap; word-break: break-all; }
i { color: #a78bfa; font-style: normal; } b { color: #fff; }
</style><pre></pre>`);
    return new Terminal(page, folder);
  }

  /**
   * Type a command, run it, and show what it answers.
   *
   * @param {string} command The command, for bash.
   */
  async run(command) {
    const text = this.page.locator("pre");
    await text.evaluate((element) => {
      element.innerHTML += "<i>server:~/accounts/alice$ </i><b></b>";
    });
    for (const letter of command) {
      await text.evaluate((element, more) => {
        element.lastElementChild?.append(more);
      }, letter);
      await sleep(26);
    }
    await sleep(400);
    const options = { cwd: this.folder };
    const answer = await new Promise((resolve) => {
      execFile("bash", ["-c", command], options, (_, output, errors) =>
        resolve(output + errors),
      );
    });
    await text.evaluate((element, more) => {
      element.append(`\n${more}\n`);
    }, answer);
    return String(answer);
  }

  /**
   * Remove everything from the terminal.
   */
  async clear() {
    await this.page.locator("pre").evaluate((element) => {
      element.textContent = "";
    });
  }
}
