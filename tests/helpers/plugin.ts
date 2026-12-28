import type { Gateway, Session } from "../../src/core/app/platform.js";
import type { RemoteStore } from "../../src/core/contracts.js";
import {
  App,
  type Plugin,
  type PluginManifest,
  TEST_MANIFEST,
} from "../mocks/obsidian.js";
import { frontModal } from "../ui/history-kit.js";
import { click, front, said, title, type } from "../ui/screen-kit.js";
import { FakeAccount, FakeGateway } from "./fake-platform.js";

/**
 * How long something may take before a test gives up, in milliseconds.
 */
const PATIENCE = 20_000;

/**
 * The clock of the tests, that fake timers never stop.
 */
const realTime = performance.now.bind(performance);

/**
 * The wait of the tests, that fake timers never stop.
 */
const realImmediate = (
  globalThis as unknown as { setImmediate: (work: () => void) => void }
).setImmediate;

/**
 * Let everything that is ready run, without moving any timer.
 *
 * @param turns The number of times to give way.
 */
export async function breathe(turns = 20): Promise<void> {
  for (let turn = 0; turn < turns; turn += 1) {
    await new Promise<void>((resolve) => realImmediate(resolve));
  }
}

/**
 * Leave enough time for a cycle that should not come.
 *
 * @param ms How long to wait, whatever the fake timers do.
 */
export async function quiet(ms = 250): Promise<void> {
  const end = realTime() + ms;
  while (realTime() < end) {
    await breathe(1);
  }
}

/**
 * Wait for something that the plugin does by itself.
 *
 * @param what What is expected, for the message of a failure.
 * @param check The condition to wait for.
 *
 * @throws {Error} When it does not come.
 */
export async function until(what: string, check: () => boolean): Promise<void> {
  const end = realTime() + PATIENCE;
  while (!check()) {
    if (realTime() > end) {
      throw new Error(`Never came: ${what}. The front window says: ${said()}`);
    }
    await breathe(1);
  }
}

// --- Obsidian ---------------------------------------------------------------

/**
 * The class of the plugin, as Obsidian creates it.
 */
type PluginClass = new (app: never, manifest: never) => unknown;

/**
 * Load the plugin in an app, as the user does when enabling it.
 *
 * @param app The app, started or not.
 * @param main The default export of the entry point.
 * @param manifest The description of the plugin.
 * @returns The loaded plugin.
 */
export async function enable(
  app: App,
  main: PluginClass,
  manifest: PluginManifest = TEST_MANIFEST,
): Promise<Plugin> {
  const plugin = new main(app as never, manifest as never) as Plugin;
  await plugin.load();
  return plugin;
}

/**
 * Start Obsidian with the plugin, and create a vault with the assistant.
 *
 * @param main The default export of the entry point.
 * @param files The content of the disk, by path.
 * @returns The app, the plugin and the recovery key, once all is synchronized.
 */
export async function startLinked(
  main: PluginClass,
  files: Record<string, string> = { "Note.md": "first line\n" },
): Promise<{ app: App; plugin: Plugin; recoveryKey: string }> {
  const app = new App({ files });
  const plugin = await enable(app, main);
  await app.start();
  const { recoveryKey } = await setUp(app, CREATION);
  await untilSynced(app);
  return { app, plugin, recoveryKey };
}

/**
 * Close Obsidian, then open the same vault again on the same device.
 *
 * The new app is not started, so that a test sees what the plugin does before.
 *
 * @param app The app that ends, whose plugins were unloaded.
 * @returns A new app with the same disk, secrets and local values.
 */
export function reopen(app: App): App {
  const next = new App({ appId: app.appId, ignoreCase: app.disk.ignoresCase });
  for (const path of app.disk.paths()) {
    if (path.endsWith("/")) {
      next.disk.makeFolder(path.slice(0, -1));
    } else {
      next.disk.put(path, app.disk.bytes(path)!, app.disk.find(path)!.mtime);
    }
  }
  for (const [key, value] of app["local"]) {
    next["local"].set(key, value);
  }
  for (const id of app.secretStorage.listSecrets()) {
    next.secretStorage.setSecret(id, app.secretStorage.getSecret(id)!);
  }
  return next;
}

/**
 * Read the whole state that the status bar tells to a screen reader.
 *
 * @param app The app that shows it.
 * @returns The text, or an empty one when the plugin shows nothing.
 */
export function statusOf(app: App): string {
  return (
    app.statusBar[0]?.getAttribute("aria-label")?.replace(/^[^:]+: /u, "") ?? ""
  );
}

/**
 * Wait until the device says that everything is synchronized.
 *
 * @param app The app to look at.
 */
export function untilSynced(app: App): Promise<void> {
  return until(`a synced state instead of “${statusOf(app)}”`, () =>
    statusOf(app).startsWith("Synced at"),
  );
}

/**
 * Synchronize with the command, and wait for the end.
 *
 * @param app The device.
 * @param times The number of cycles to ask for.
 */
export async function sync(app: App, times = 1): Promise<void> {
  for (let turn = 0; turn < times; turn += 1) {
    app.runCommand("atproto:sync-now");
    await breathe();
    await untilSynced(app);
  }
}

// --- Setup ------------------------------------------------------------------

/**
 * What the user answers to the setup assistant.
 */
export interface SetupAnswers {
  /**
   * What the user types to find their account.
   */
  account: string;

  /**
   * Go through the page of the server, and give the link of the last page.
   */
  visit: (page: string) => Promise<string>;

  /**
   * The name of this device.
   */
  device: string;

  /**
   * The name and the passphrase of a new vault, or nothing to join one.
   */
  create?: { name: string; passphrase?: string };

  /**
   * The secret of the vault to join.
   */
  secret?: string;

  /**
   * Leave the assistant at its last step, before anything is written.
   */
  stopsAtPreview?: boolean;
}

/**
 * Sign in from the window that is in front.
 *
 * @param answers What the user types and does.
 */
async function goThroughSignIn(answers: SetupAnswers): Promise<void> {
  type("Account", answers.account);
  await click("Continue");
  await until("the link of the sign-in page", () => link() !== null);
  const back = await answers.visit(link()!.href);
  await until("the end of the search", () => !said().includes("Looking for"));
  type("Link of the last page", back);
  await click("Finish sign-in");
}

/**
 * Find the link that opens the page of the server.
 *
 * @returns The link of the front window, once it is there.
 */
export function link(): HTMLAnchorElement | null {
  return (
    frontModal()?.querySelector<HTMLAnchorElement>("a.atproto-link") ?? null
  );
}

/**
 * Set up a device with the assistant, as a user does.
 *
 * @param app The app where the plugin is loaded.
 * @param answers What the user types and does.
 * @returns The recovery key that was shown, and the lines of the preview.
 *
 * @throws {Error} When the assistant does not open.
 */
export async function setUp(
  app: App,
  answers: SetupAnswers,
): Promise<{ recoveryKey: string; preview: string }> {
  if (!app.runCommand("atproto:set-up")) {
    throw new Error("The command that sets up the sync is not available.");
  }
  let recoveryKey = "";
  if (said().includes("Step 1")) {
    await goThroughSignIn(answers);
  }
  await until("the list of the vaults", () =>
    said().includes("Create a new vault"),
  );
  if (answers.create) {
    const { name, passphrase } = answers.create;
    await click("Create a new vault");
    type("Name of the vault", name);
    await click("Continue");
    if (passphrase === undefined) {
      await click("Create a recovery key");
    } else {
      await click("Choose a passphrase");
      type("New passphrase", passphrase);
      type("Type it again", passphrase);
      await click("Continue");
    }
    recoveryKey = front().querySelector("code")!.textContent;
    await click("I saved it");
    const asked = /group (\d)/u.exec(said())![1];
    type("Type group", recoveryKey.split("-")[Number(asked) - 1]!);
    await click("Continue");
  } else {
    await click("Open");
    type("Passphrase or recovery key", answers.secret!);
    await click("Open");
  }
  await until("the name of the device", () => said().includes("Step 3"));
  type("Name of this device", answers.device);
  await click("Continue");
  await until("the preview", () => said().includes("Ready to start"));
  const preview = said();
  if (answers.stopsAtPreview) {
    return { recoveryKey, preview };
  }
  await click("Start");
  await until("the end of the assistant", () => title() !== "Set up sync");
  return { recoveryKey, preview };
}

// --- Account in memory ------------------------------------------------------

/**
 * The server of the tests that do not need a real one.
 */
export const server = {
  /**
   * The only account.
   */
  account: new FakeAccount(),

  /**
   * What the plugin asked for, by name of method.
   */
  calls: [] as string[],

  /**
   * What the user typed to sign in, or what the plugin gave for them.
   */
  begun: [] as string[],

  /**
   * What the plugin gave to finish each sign-in.
   */
  answers: [] as (string | Record<string, string>)[],

  /**
   * Hold or refuse a request, when there is something.
   */
  before: null as ((method: string) => Promise<void>) | null,

  /**
   * Hold or lose the answer of a request that took effect.
   */
  after: null as ((method: string) => Promise<void>) | null,

  /**
   * The sessions of each device, by name of database.
   */
  gateways: new Map<string, FakeGateway>(),

  /**
   * Forget everything, before another test.
   */
  reset(): void {
    this.account = new FakeAccount();
    this.calls = [];
    this.begun = [];
    this.answers = [];
    this.before = null;
    this.after = null;
    this.gateways.clear();
  },
};

/**
 * Follow the requests of a journal.
 *
 * @param store The journal of a vault.
 * @returns The same journal, whose requests a test can count and hold.
 */
function watched(store: RemoteStore): RemoteStore {
  return new Proxy(store, {
    get(target, name) {
      const value = Reflect.get(target, name, target) as unknown;
      if (typeof value !== "function") {
        return value;
      }
      return async (...args: unknown[]) => {
        server.calls.push(String(name));
        await server.before?.(String(name));
        const answer = await (
          value as (...args: unknown[]) => Promise<unknown>
        ).apply(target, args);
        await server.after?.(String(name));
        return answer;
      };
    },
  });
}

/**
 * Open the way in and out of the account in memory.
 *
 * It replaces the one of the plugin: a test gives it to `vi.mock`.
 *
 * @param _config The settings of the sign-in, which nothing needs here.
 * @param database The place of the sessions, whose name survives a restart.
 * @param database.name The name of this place.
 * @returns What signs in without any page.
 */
export function createGateway(
  _config: unknown,
  { name }: { name: string },
): Gateway {
  const { account, gateways } = server;
  const gateway = gateways.get(name) ?? new FakeGateway(account);
  gateways.set(name, gateway);
  const follow = (session: Session): Session => ({
    ...session,
    openVault: (uri) => watched(session.openVault(uri)),
  });
  return {
    begin: async (typed) => {
      server.calls.push("begin");
      server.begun.push(typed);
      return gateway.begin(typed);
    },
    finish: async (answer) => {
      server.calls.push("finish");
      server.answers.push(answer);
      return follow(await gateway.finish());
    },
    restore: async () => {
      server.calls.push("restore");
      const session = await gateway.restore();
      return session && follow(session);
    },
    signOut: () => {
      server.calls.push("signOut");
      return gateway.signOut();
    },
  };
}

/**
 * The answers that create a vault on the account in memory.
 */
export const CREATION: SetupAnswers = {
  account: "someone.test",
  visit: async () => "https://return.test/#state=1&code=2",
  device: "Laptop",
  create: { name: "Notes" },
};
