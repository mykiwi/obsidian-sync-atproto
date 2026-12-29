/**
 * Prepare what the videos show: a test server, and two new devices.
 */
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { createServer, connect } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import sharp from "sharp";
import { watchPlugin } from "../build.mjs";
import { startServer } from "../dev-local.mjs";
import { containerName, startDevice, stopDevice } from "../obsidian.mjs";
import { SITE_URL } from "../site.mjs";

/**
 * The numbers of the devices, which `mise run obsidian:start` never uses.
 */
const NUMBERS = [11, 12];

/**
 * The ports of the test server that a device must reach.
 */
const PORTS = [2582, 2583, 43117];

/**
 * How the devices write a time: in English, from 0 to 24 h. The names of the
 * conflicts are in UTC, so the devices are too: both show the same hour.
 */
const FORMAT = { LC_ALL: "en_GB.UTF-8", TZ: "UTC" };

/**
 * The notes of the first device. The second one starts empty.
 */
const NOTES = {
  "To buy.md": "# To buy\n\n- [ ] bread\n- [ ] coffee\n",
  "Recipes/Pancakes.md": "# Pancakes\n\n- [ ] flour\n- [ ] eggs\n- [ ] milk\n",
  "Recipes/Soup.md": "# Soup\n\n- [ ] tomatoes\n- [ ] potatoes\n",
  "Travel/Portugal.md":
    "# Portugal\n\n- [ ] Lisbon\n- [ ] Porto\n- [ ] Sintra\n",
};

/**
 * The pictures of the first device, which make ten files with the notes.
 */
const PICTURES = ["Coimbra", "Évora", "Lagos", "Lisbon", "Porto", "Sintra"];

/**
 * The end of the bridge that runs in a container: it gives the ports of the
 * test server, and sends what they receive to the sockets of the device.
 */
const BRIDGE = `
import asyncio

async def copy(reader, writer):
    try:
        while data := await reader.read(65536):
            writer.write(data)
            await writer.drain()
    except OSError:
        pass
    writer.close()

def serve(port):
    async def answer(reader, writer):
        far, back = await asyncio.open_unix_connection(f"/config/{port}.sock")
        await asyncio.gather(copy(reader, back), copy(far, writer))
    return asyncio.start_server(answer, "127.0.0.1", port)

async def main():
    await asyncio.gather(*map(serve, ${JSON.stringify(PORTS)}))
    await asyncio.Event().wait()

asyncio.run(main())
`;

/**
 * Give a device a way to the test server, which only listens to this machine.
 *
 * It goes through sockets in the folder of the device: a firewall often stops
 * the network between a container and its machine.
 *
 * @param {number} device The number of the device.
 * @param {string} home The folder of the device.
 * @param {AsyncDisposableStack} running What stops the bridge.
 */
async function bridge(device, home, running) {
  for (const port of PORTS) {
    const server = createServer((near) => {
      const far = connect(port, "127.0.0.1");
      near.pipe(far).pipe(near);
      near.on("error", () => far.destroy());
      far.on("error", () => near.destroy());
    });
    const path = join(home, `${port}.sock`);
    await rm(path, { force: true });
    await new Promise((resolve) => {
      server.listen(path, () => resolve(null));
    });
    running.defer(() => {
      server.close();
    });
  }
  execFileSync("docker", [
    ...["exec", "--detach", "--user", "abc", containerName(device)],
    ...["python3", "-c", BRIDGE],
  ]);
}

/**
 * Write a picture in the vault of a device, larger than any note.
 *
 * It shows only noise, which no format makes smaller, as a photo.
 *
 * @param {string} home The folder of the device.
 * @param {string} path The place of the picture in the vault.
 * @param {number} width Its width, which decides its size.
 */
export async function writePicture(home, path, width) {
  /**
   * What the picture shows.
   *
   * @type {import("sharp").Noise}
   */
  const noise = { type: "gaussian", mean: 128, sigma: 30 };
  const height = Math.round(width * 0.75);
  // The plugin would send a half of a picture that is still being written.
  const whole = join(home, basename(path));
  await sharp({
    create: { width, height, channels: 3, background: "#000", noise },
  }).toFile(whole);
  await rename(whole, join(home, "vault", path));
}

/**
 * Start everything.
 *
 * @param {AsyncDisposableStack} running What stops it, in the reverse order.
 *
 * @throws {Error} When something is missing.
 */
export async function prepareSet(running) {
  const { network, accounts, build } = await startServer(running);
  // The hosted pages, as a user sees them: the server is the only local part.
  const building = await watchPlugin({
    ...build,
    BUILD_OAUTH_SITE_URL: SITE_URL,
  });
  await building.rebuild();
  await building.dispose();

  const folder = await mkdtemp(join(tmpdir(), "demo-"));
  running.defer(() => rm(folder, { recursive: true, force: true }));
  const devices = [];
  for (const number of NUMBERS) {
    running.defer(() => {
      stopDevice(number);
    });
    const device = await startDevice(number, folder, "dist-dev", FORMAT);
    await rm(join(device.home, "vault/Welcome.md"));
    devices.push({ ...device, container: containerName(number) });
    // The container gives its user another number while it starts.
    await sleep(9000);
    await bridge(number, device.home, running);
  }
  const [desktop, laptop] = devices;
  const [account] = accounts;
  if (!desktop || !laptop || !account) {
    throw new Error("The set needs two devices and an account.");
  }
  for (const [path, text] of Object.entries(NOTES)) {
    const whole = join(desktop.home, "vault", path);
    await mkdir(dirname(whole), { recursive: true });
    await writeFile(whole, text);
  }
  for (const name of PICTURES) {
    // Each one weighs about 9 MB, as from a phone: two of them are too large
    // for one batch of the sync, so the videos show the count go up.
    await writePicture(desktop.home, `Travel/${name}.jpg`, 5700);
  }
  const { directory } = await network.pds.ctx.actorStore.getLocation(
    account.did,
  );
  return { account, desktop, laptop, accountFolder: directory };
}
