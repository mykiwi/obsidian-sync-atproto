/**
 * Develop the plugin with a test server that runs on this machine.
 *
 * Usage: node tools/dev-local.mjs, then stop everything with Ctrl+C.
 *
 * It starts the server with two new accounts, serves the page that ends the
 * sign-in, and writes dist-dev/ again at each change. The server keeps nothing
 * from one run to the next.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TestNetworkNoAppView } from "@atproto/dev-env";
import { watchPlugin } from "./build.mjs";
import { serveCallback } from "./oauth-serve.mjs";

/**
 * The port of the directory of accounts.
 */
const PLC_PORT = 2582;

/**
 * The port of the server that holds the accounts and their data.
 */
const PDS_PORT = 2583;

/**
 * The names of the accounts to create.
 */
const NAMES = ["alice", "bob"];

/**
 * Wait until the developer or the system asks to stop.
 *
 * Only the first request is caught: a second Ctrl+C kills the program.
 *
 * @returns {Promise<void>} Resolves at the first request.
 */
function untilStopped() {
  return new Promise((resolve) => {
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
      process.once(signal, () => resolve());
    }
  });
}

/**
 * Start the server with its accounts, and the page that ends the sign-in.
 *
 * @param {AsyncDisposableStack} running What stops them, in the reverse order.
 */
export async function startServer(running) {
  // The server leaves its folders behind, so they are all created in this one.
  const folder = await mkdtemp(join(tmpdir(), "atproto-dev-local-"));
  running.defer(() => rm(folder, { recursive: true, force: true }));
  process.env.TMPDIR = folder;

  const network = running.use(
    await TestNetworkNoAppView.create({
      plc: { port: PLC_PORT },
      pds: { port: PDS_PORT },
    }),
  );
  const accounts = [];
  for (const name of NAMES) {
    const account = { handle: `${name}.test`, password: `${name}-password` };
    const email = `${name}@example.com`;
    const { data } = await network.pds
      .getAgent()
      .createAccount({ ...account, email });
    accounts.push({ ...account, did: data.did });
  }
  running.use(await serveCallback());
  return {
    network,
    accounts,
    // What the plugin needs to know to use this server.
    build: {
      BUILD_ALLOW_HTTP: true,
      BUILD_HANDLE_RESOLVER: network.pds.url,
      BUILD_PLC_DIRECTORY_URL: network.plc.url,
    },
  };
}

/**
 * Run everything until the developer stops it.
 *
 * What was started stops in the reverse order, even when a later step fails.
 */
async function run() {
  const stopped = untilStopped();
  await using running = new AsyncDisposableStack();
  const { network, accounts, build } = await startServer(running);
  const watching = await watchPlugin(build);
  running.defer(() => watching.dispose());

  console.log(`
The test server is at ${network.pds.url}, with these accounts:
${accounts.map(({ handle, password }) => `  ${handle}  ${password}`).join("\n")}

Open the folder vault/ in Obsidian, and reload the plugin after a change.
Nothing of the server is kept after Ctrl+C. If the vault is still linked to an
earlier run, use "Disconnect this device" in the settings of the plugin first.
`);
  await stopped;
  console.log("\nStopping.");
}

if (import.meta.main) {
  await run();
}
