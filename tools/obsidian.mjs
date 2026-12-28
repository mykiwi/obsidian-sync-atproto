/**
 * Run a real Obsidian in a container, with the plugin and a test vault.
 *
 * Usage: node tools/obsidian.mjs start|stop [device]
 *
 * Each device has its own vault and its own settings, in devices/, so that two
 * of them can sync with each other. The user sees Obsidian in a browser.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

/**
 * The image, at a precise version: a newer Obsidian is a choice, not a surprise.
 */
const IMAGE = "lscr.io/linuxserver/obsidian:v1.16.2-ls159";

/**
 * The port of the device 0. Each device adds its number.
 */
const FIRST_PORT = 43130;

/**
 * The folder that holds the devices, which git ignores.
 */
const DEVICES = "devices";

/**
 * The identifier of the plugin, which names its folder.
 */
const PLUGIN = "atproto";

/**
 * The home of the user in the image.
 */
const HOME = "/config";

/**
 * What a new device starts with, by path in its folder.
 *
 * A link to `obsidian://` must open Obsidian: the image does not do it, and the
 * sign-in ends with one.
 */
const NEW_DEVICE = {
  "vault/Welcome.md": "# Welcome\n\nThis is a test vault.\n",
  "vault/.obsidian/community-plugins.json": JSON.stringify([PLUGIN]),
  ".config/obsidian/obsidian.json": JSON.stringify({
    vaults: { a7b0701e57ab1e00: { path: `${HOME}/vault`, ts: 0, open: true } },
    updateDisabled: true,
    cli: true,
  }),
  ".local/share/applications/obsidian.desktop": `[Desktop Entry]
Type=Application
Name=Obsidian
Exec=/usr/bin/obsidian %u
MimeType=x-scheme-handler/obsidian;
`,
  // The password of an account must not stay in a test device.
  ".config/chromium/Default/Preferences": JSON.stringify({
    credentials_enable_service: false,
  }),
  ".config/mimeapps.list": `[Default Applications]
x-scheme-handler/obsidian=obsidian.desktop
x-scheme-handler/http=chromium.desktop
x-scheme-handler/https=chromium.desktop
`,
};

/**
 * Call Docker, and show its errors.
 *
 * @param {string[]} parameters What follows `docker`.
 * @param {Record<string, string>} [env] More variables for it.
 * @returns {string} What it answers.
 */
function docker(parameters, env = {}) {
  return execFileSync("docker", parameters, {
    encoding: "utf8",
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "inherit"],
  });
}

/**
 * Write a file, unless it is already there.
 *
 * @param {string} path The place of the file.
 * @param {string} content The text of a new file.
 */
async function writeNew(path, content) {
  await mkdir(dirname(path), { recursive: true });
  if (!existsSync(path)) {
    await writeFile(path, content, { mode: 0o600 });
  }
}

/**
 * Read the password of the devices, chosen at the first start.
 *
 * Whoever sees the screen of a device can use the account that it signed in to.
 *
 * @param {string} folder The folder that holds the devices.
 * @returns {Promise<string>} The same password for all of them.
 */
async function readPassword(folder) {
  const path = join(folder, "password");
  await writeNew(path, randomBytes(12).toString("base64url"));
  return readFile(path, "utf8");
}

/**
 * Name the container of a device.
 *
 * @param {number} device The number of the device.
 * @returns {string} The name that Docker knows.
 */
export function containerName(device) {
  return `obsidian-sync-atproto-${device}`;
}

/**
 * Stop the container of a device, and remove it. Its folder stays.
 *
 * @param {number} device The number of the device.
 * @returns {boolean} Whether it was there.
 */
export function stopDevice(device) {
  const name = containerName(device);
  const found = docker(["ps", "-aq", "--filter", `name=^${name}$`]) !== "";
  if (found) {
    // Obsidian has the time to write what it holds.
    docker(["stop", name]);
    docker(["rm", name]);
  }
  return found;
}

/**
 * Start a device with the last build, or start it again.
 *
 * @param {number} device The number of the device.
 * @param {string} [folder] The folder that holds the devices.
 * @param {string} [build] The folder that holds the plugin.
 * @param {Record<string, string>} [more] The variables of the container to add or to replace.
 * @returns {Promise<{ url: string; password: string; home: string }>} How to see it, and where its files are.
 */
export async function startDevice(
  device,
  folder = DEVICES,
  build = "dist",
  more = {},
) {
  const home = resolve(folder, String(device));
  const password = await readPassword(folder);
  for (const [path, content] of Object.entries(NEW_DEVICE)) {
    await writeNew(join(home, path), content);
  }
  stopDevice(device);
  // The browser stays locked by the previous container, and would not open the
  // page of the sign-in.
  for (const lock of ["SingletonLock", "SingletonCookie", "SingletonSocket"]) {
    await rm(join(home, ".config/chromium", lock), { force: true });
  }
  const plugin = join(home, "vault/.obsidian/plugins", PLUGIN);
  await mkdir(plugin, { recursive: true });
  for (const file of ["main.js", "manifest.json", "styles.css"]) {
    await copyFile(join(build, file), join(plugin, file));
  }

  const port = FIRST_PORT + device;
  const variables = {
    // The files stay the ones of the user who runs this.
    PUID: String(process.getuid?.() ?? 1000),
    PGID: String(process.getgid?.() ?? 1000),
    TZ: Intl.DateTimeFormat().resolvedOptions().timeZone,
    TITLE: `Obsidian ${device}`,
    CUSTOM_USER: "obsidian",
    PASSWORD: password,
    DISABLE_SUDO: "true",
    DISABLE_TERMINALS: "true",
    ...more,
  };
  docker(
    [
      ...["run", "--detach", "--name", containerName(device)],
      ...["--publish", `127.0.0.1:${port}:3000`],
      ...["--volume", `${home}:${HOME}`],
      // Obsidian needs more shared memory than what Docker gives.
      "--shm-size=1g",
      // Only the names: the list of programs shows the values.
      ...Object.keys(variables).flatMap((key) => ["--env", key]),
      IMAGE,
    ],
    variables,
  );
  return { url: `http://localhost:${port}`, password, home };
}

if (import.meta.main) {
  const [action, number = "1"] = process.argv.slice(2);
  const device = Number(number);
  if (!["start", "stop"].includes(action ?? "") || !/^[1-9]$/.test(number)) {
    console.error("Usage: node tools/obsidian.mjs start|stop [1-9]");
    process.exit(1);
  }
  if (action === "start") {
    const { url, password, home } = await startDevice(device);
    console.log(`Device ${device}: ${url}
User: obsidian, password: ${password}
Vault: ${join(home, "vault")}`);
  } else {
    const wasThere = stopDevice(device);
    console.log(
      `Device ${device} ${wasThere ? "is stopped" : "was not there"}.`,
    );
  }
}
