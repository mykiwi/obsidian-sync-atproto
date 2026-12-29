/**
 * What the videos tell, played for real on two devices and a test server.
 */
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { chromium } from "playwright-core";
import { Device, Terminal } from "./screen.mjs";
import { writePicture } from "./set.mjs";

/**
 * A part of the film, under one caption.
 *
 * @typedef {object} Scene
 * @property {string} video The video that shows it, or nothing for a pause.
 * @property {string[]} screens The names of the screens to show.
 * @property {string} caption What to read above them.
 * @property {number} start The time of its first image, in milliseconds.
 * @property {number} end When it ends.
 * @property {number} speed How many times faster than what happened.
 * @property {{ caption: string; speed: number }} [intro] How the video of the README shows it.
 */

/**
 * Sign in to the test account, in the browser of the device.
 *
 * The places to click are the ones of the page of the server.
 *
 * @param {Device} device Its assistant must be open, on the first step.
 * @param {{ handle: string; password: string }} account Who signs in, on the test server.
 */
async function signIn(device, { handle, password }) {
  await device.type(handle);
  await sleep(300);
  await device.button("Continue");
  await sleep(5500);
  await device.click([640, 461]);
  await device.type(password, 35);
  await device.press("Enter");
  await sleep(4000);
  // Authorize, then Open Obsidian on the page, and in the question of Chromium.
  await device.click([794, 579]);
  await sleep(1600);
  await device.click([640, 265]);
  await sleep(1600);
  await device.click([883, 295]);
  await device.waitFor("Step 2");
  await sleep(900);
}

/**
 * Play the whole story, and film it.
 *
 * @param {Awaited<ReturnType<typeof import("./set.mjs").prepareSet>>} set Where it takes place.
 * @param {string} folder Where to write the images.
 *
 * @throws {Error} When something does not happen as told.
 */
export async function playStory(set, folder) {
  await using running = new AsyncDisposableStack();
  const browser = await chromium.launch({ channel: "chrome" });
  running.defer(() => browser.close());
  const { account } = set;
  const [desktop, laptop, server] = await Promise.all([
    Device.open(browser, set.desktop),
    Device.open(browser, set.laptop),
    Terminal.open(browser, set.accountFolder),
  ]);
  const screens = { desktop, laptop, server };
  for (const [name, screen] of Object.entries(screens)) {
    await screen.film(join(folder, name));
  }

  /**
   * The film, in order.
   *
   * @type {Scene[]}
   */
  const scenes = [];
  let video = "";

  /**
   * End the current scene, and start another one.
   *
   * @param {string} caption What to read above it, or nothing for a pause.
   * @param {string[]} [names] The screens to show.
   * @param {Partial<Pick<Scene, "speed" | "intro">>} [more] How to show it.
   */
  const scene = (caption, names = [], more = {}) => {
    const now = Date.now();
    const last = scenes.at(-1);
    if (last) {
      last.end = now;
    }
    const values = { video, caption, screens: names, start: now, end: now };
    scenes.push({ speed: 1, ...values, ...more });
    console.log(`${video}: ${caption || "…"}`);
  };
  const both = ["desktop", "laptop"];
  const syncBoth = async () => {
    await desktop.sync();
    await laptop.sync();
    await desktop.sync();
  };

  /**
   * Resize both devices, out of the film.
   *
   * @param {boolean} wide Whether each one is shown alone.
   */
  const resizeBoth = async (wide) => {
    scene("");
    await Promise.all([desktop.resize(wide), laptop.resize(wide)]);
  };

  video = "setup";
  scene("A vault, with the plugin Sync AT Protocol", ["desktop"], {
    intro: { caption: "Your notes, in Obsidian", speed: 1 },
  });
  await desktop.openNote("To buy");
  await sleep(1500);
  scene("Run the command “Set up sync”", ["desktop"], {
    intro: { caption: "Set up sync", speed: 1.6 },
  });
  await desktop.command("Set");
  scene("Sign in to your account, in your browser", ["desktop"], {
    intro: { caption: "Sign in to your AT Protocol account", speed: 3 },
  });
  await signIn(desktop, account);
  scene("Create an encrypted vault", ["desktop"]);
  await desktop.button("Create a new vault");
  await sleep(1200);
  await desktop.button("Continue");
  await sleep(1600);
  await desktop.button("Create a recovery key");
  await sleep(300);
  scene(
    "Save the recovery key: nobody can read the notes without it",
    ["desktop"],
    {
      intro: { caption: "Only your key opens your notes", speed: 1.3 },
    },
  );
  await sleep(3800);
  const key = /(?:\w{4}-){7}\w{4}/.exec(await desktop.read())?.[0] ?? "";
  await desktop.button("I saved it");
  await sleep(700);
  scene("The plugin checks that you saved it", ["desktop"]);
  const group = Number(/group (\d)/.exec(await desktop.read())?.[1]);
  await desktop.fill(key.split("-")[group - 1] ?? "", 90);
  await desktop.button("Continue");
  await desktop.waitFor("Step 3");
  scene("Name this device", ["desktop"]);
  await desktop.fill("Desktop");
  await desktop.button("Continue");
  await desktop.waitFor("Step 4");
  scene("Look at what will be sent, then start", ["desktop"]);
  await sleep(2600);
  await desktop.button("Start");
  const count = "The status bar counts the files that leave";
  const sending = { caption: "Your files leave, encrypted", speed: 1 };
  const started = Date.now();
  scene(count, ["desktop"], { intro: sending });
  // Next to the status bar, to show where to look.
  await desktop.point([1040, 730]);
  await desktop.waitForSync();
  // Eight seconds, to read each number, however fast the computer is.
  sending.speed = (Date.now() - started) / 8000;
  scene(count, ["desktop"]);
  await sleep(2500);

  video = "second-device";
  scene("Another device, with an empty vault", ["laptop"]);
  await sleep(1500);
  await laptop.command("Set");
  scene("Sign in to the same account", ["laptop"], { speed: 2 });
  await signIn(laptop, account);
  scene("Open the vault with your recovery key", ["laptop"]);
  await laptop.button("Open");
  await sleep(900);
  await laptop.fill(key, 30);
  await sleep(500);
  await laptop.button("Open");
  await laptop.waitFor("Step 3");
  scene("Name this device", ["laptop"]);
  await laptop.fill("Laptop");
  await laptop.button("Continue");
  await laptop.waitFor("Step 4");
  scene("Look at what will arrive, then start", ["laptop"]);
  await sleep(2200);
  await laptop.button("Start");
  await laptop.waitForSync();
  await sleep(1000);
  scene("The notes are here", ["laptop"]);
  await laptop.openNote("To buy");
  await sleep(2800);

  video = "";
  await resizeBoth(false);
  await laptop.leaveList();
  scene("", both, { intro: { caption: "Write on one device…", speed: 1 } });
  await desktop.goToEnd();
  await desktop.type("- [ ] chocolate\napples", 75);
  await sleep(900);
  await desktop.sync();
  scene("", both, {
    intro: { caption: "… and find it on the others", speed: 1 },
  });
  await laptop.sync();
  await sleep(2000);
  const tick = { caption: "Tick a box on one, it is ticked on all", speed: 1 };
  scene("", both, { intro: tick });
  await laptop.click(await laptop.find(".task-list-item-checkbox"));
  await sleep(900);
  // Obsidian writes a change on the disk after about two seconds.
  scene("");
  await sleep(2000);
  scene("", both, { intro: tick });
  await laptop.sync();
  await desktop.sync();
  await sleep(2000);

  video = "conflicts";
  scene("Two devices change the same line at the same time", both, {
    intro: { caption: "Two devices change the same line?", speed: 1.6 },
  });
  await sleep(700);
  await desktop.changeLine(" (dark)");
  await laptop.changeLine(" (white)");
  await sleep(1500);
  await syncBoth();
  scene("Nothing is lost: both versions are kept, on both devices", both, {
    intro: { caption: "Nothing is lost: both versions are kept", speed: 1.4 },
  });
  await sleep(4000);
  scene("Run “Show conflicts”, and compare them", both);
  await desktop.command("Show conf");
  await desktop.button("Compare");
  await sleep(3500);
  scene("Choose the version to keep", both);
  await desktop.button("Take other version");
  await sleep(2200);
  await syncBoth();
  scene("The answer reaches every device", both);
  await sleep(3800);

  video = "history";
  await resizeBoth(true);
  scene("Run “Show history of the current file”", ["desktop"]);
  await desktop.openNote("To buy");
  await desktop.command("Show hist");
  const history = { caption: "Every version stays in the history", speed: 1.4 };
  scene("Every version is there, with its device", ["desktop"], {
    intro: history,
  });
  await sleep(1800);
  const versions = ".atproto-history-item .atproto-history-details";
  await desktop.click(await desktop.find(versions, "Created"));
  await sleep(2400);
  scene("See what changed since", ["desktop"], { intro: history });
  await desktop.button("Changes to the current file");
  await desktop.waitFor("Current file (3 lines)");
  await sleep(3500);
  scene("Bring an old version back", ["desktop"]);
  await desktop.button("Restore this version");
  await sleep(2500);
  scene("The versions in between stay in the history too", ["desktop"]);
  await sleep(3500);

  video = "deleted-files";
  scene("");
  await desktop.ask("app.workspace.rightSplit.collapse()");
  await syncBoth();
  await resizeBoth(false);
  await Promise.all([desktop.leaveList(), laptop.leaveList()]);
  scene("A folder is deleted on one device", both);
  await sleep(900);
  const recipes = await laptop.find(".nav-folder-title", "Recipes");
  await laptop.click(recipes, "right");
  await sleep(900);
  await laptop.click(await laptop.find(".menu-item", "Delete"));
  await sleep(1300);
  await laptop.button("Delete");
  await sleep(1200);
  await syncBoth();
  scene("It leaves the other one too, for its trash", both);
  await sleep(3000);
  scene("Run “Restore deleted files”", both);
  await desktop.command("Restore del");
  await sleep(1500);
  scene("Choose what to bring back", both);
  await desktop.type("recipes", 80);
  await sleep(800);
  await desktop.click(await desktop.find("label", "Select all"));
  await sleep(700);
  await desktop.button("Restore");
  await sleep(1800);
  await syncBoth();
  scene("It is back, everywhere", both);
  await sleep(3800);

  video = "server";

  /**
   * Prepare what the terminal shows, out of the film, so that each scene is a
   * single image that stays the time to read it.
   *
   * @param {string[]} commands The commands to run, for bash.
   * @returns {Promise<string>} What the last one answers.
   */
  const show = async (...commands) => {
    scene("");
    await server.clear();
    let answer = "";
    for (const command of commands) {
      answer = await server.run(command);
    }
    await sleep(500);
    return answer;
  };
  await show(
    `sqlite3 store.sqlite "select collection, rkey, length(value) from space_record limit 18"`,
  );
  scene("On the server: the database of the account", ["server"], {
    intro: { caption: "And on the server?", speed: 2 },
  });
  await sleep(3000);
  await show(
    `sqlite3 store.sqlite "select writefile('record', value) from space_record where collection like '%pack' limit 1"`,
    "xxd record",
  );
  scene(
    "One of these records holds notes. This is all the server has",
    ["server"],
    {
      intro: { caption: "These are notes, as the server has them", speed: 1.6 },
    },
  );
  await sleep(3000);
  const found = await show(
    "grep -aicE 'chocolate|bread|to buy|recipes|portugal' store.sqlite",
  );
  if (found.trim() !== "0") {
    throw new Error(`The server can read the notes: ${found}`);
  }
  scene(
    "Search for the words and the names of the notes: 0 lines",
    ["server"],
    {
      intro: {
        caption: "Search for the words and the names: 0 lines",
        speed: 1.6,
      },
    },
  );
  await sleep(3000);
  scene("It sees how many records there are, their size, and when they came", [
    "server",
  ]);
  await sleep(2000);

  video = "storage";
  await resizeBoth(true);
  const { home } = set.desktop;
  // As heavy as the pictures that the vault already has, to be seen next to them.
  await writePicture(home, "Travel/Blurry.jpg", 5700);
  await writePicture(home, "Recipes/Soup.jpg", 4000);
  for (const width of [1800, 1900, 2000]) {
    await writePicture(home, "Travel/Map.png", width);
    // Obsidian needs some time to see a file that another program wrote.
    await sleep(2500);
    // It leaves in several batches, and must be there before it changes again.
    await desktop.sync();
    await desktop.waitForSync();
  }
  await rm(join(home, "vault/Travel/Blurry.jpg"));
  await sleep(2500);
  await desktop.sync();
  await desktop.waitForSync();
  scene("Open “Storage” in the settings of the plugin", ["desktop"]);
  await sleep(700);
  await desktop.click(
    await desktop.find(
      ".workspace-sidedock-vault-profile .clickable-icon:last-child",
    ),
  );
  await sleep(1600);
  await desktop.click(
    await desktop.find(".vertical-tab-nav-item", "Sync AT Protocol"),
  );
  await sleep(1200);
  await desktop.click(await desktop.find(".setting-item", "Storage"));
  scene("This is what takes the space on the server", ["desktop"]);
  await sleep(3800);
  const names = ".atproto-storage-row .atproto-storage-name";
  scene("Open a folder, then a file: each version has its size", ["desktop"]);
  await desktop.click(await desktop.find(names, "/Travel"));
  await sleep(1800);
  await desktop.click(await desktop.find(names, "Map.png"));
  await sleep(3500);
  scene("The arrow keys do the same", ["desktop"]);
  for (const key of ["Left", "Left", "Down", "Down", "Right"]) {
    await desktop.press(`Arrow${key}`);
    await sleep(700);
  }
  await sleep(1200);
  scene("See the largest files of every folder", ["desktop"]);
  await desktop.button("Largest files");
  await sleep(3200);
  scene("Or count only the old versions", ["desktop"]);
  await desktop.button("Old versions");
  await sleep(3500);
  scene("");
  return { scenes, screens };
}
