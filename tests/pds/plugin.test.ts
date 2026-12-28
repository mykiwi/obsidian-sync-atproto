import "fake-indexeddb/auto";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
  vi,
} from "vitest";
import type { App as SyncApp } from "../../src/core/app/app.js";
import { listVaults } from "../../src/core/auth/client.js";
import AtprotoPlugin from "../../src/obsidian/main.js";
import { closeWindows } from "../../src/obsidian/ui/common.js";
import {
  type Account,
  createAccount,
  openVault,
  signIn,
} from "../helpers/local-pds.js";
import { nodeModule } from "../helpers/node.js";
import { answerSignIn, requestLikeObsidian } from "../helpers/oauth.js";
import {
  breathe,
  enable,
  link,
  reopen,
  setUp,
  statusOf,
  sync,
  until,
  untilSynced,
} from "../helpers/plugin.js";
import {
  App,
  network as web,
  notices,
  type Plugin,
  type RequestUrlParam,
} from "../mocks/obsidian.js";
import { click, said, title, type } from "../ui/screen-kit.js";

/**
 * The local network, started before the plugin reads the settings of its build.
 *
 * The page of the plugin is a simulated one, but the network stays the one of
 * Node: a simulated browser would refuse the requests between two origins.
 */
const network = await vi.hoisted(async () => {
  const { startPds } = await import("../helpers/local-pds.js");
  const started = await startPds();
  const { Window } = await import("happy-dom");
  const page = new Window();
  const events = new EventTarget();
  Object.assign(globalThis, {
    document: page.document,
    Node: page.Node,
    Element: page.Element,
    HTMLElement: page.HTMLElement,
    MouseEvent: page.MouseEvent,
    window: globalThis,
    open: () => null,
    addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events),
    BUILD_HANDLE_RESOLVER: started.pds.url,
    BUILD_PLC_DIRECTORY_URL: started.plc.url,
    BUILD_ALLOW_HTTP: true,
  });
  return started;
});

/**
 * A device: an Obsidian with the plugin.
 */
interface Seat {
  /**
   * The application of the device.
   */
  app: App;

  /**
   * The plugin that runs in it.
   */
  plugin: Plugin;
}

/**
 * The passphrase of the vault.
 */
const PASSPHRASE = "la girafe mange 7 nuages bleus";

/**
 * The name of the vault, which only the devices may know.
 */
const VAULT_NAME = "Journal intime";

/**
 * The names of the two devices.
 */
const DEVICES = ["Portable du salon", "Téléphone de poche"] as const;

/**
 * An attachment that is too large for a record, and that does not compress.
 */
const PHOTO = crypto.getRandomValues(new Uint8Array(65_536));

/**
 * The size of the attachment, above what a record can hold.
 */
const PHOTO_SIZE = 700 * 1024;

/**
 * The notes of the first device, before the plugin is there.
 */
const NOTES: Record<string, string | Uint8Array> = {
  "Été à Paris.md": "# Été\n\nLa tour penche-t-elle ? secret-ete\n",
  "Carnets/Idées/Rêve d’août.md":
    "Une baleine volait. secret-reve\n\nmilieu\n\nfin\n",
  "Carnets/liste de courses.md": "pain\nlait\nsecret-liste\n",
  "Carnets/page vide.md": "",
  "Images/photo énorme.bin": new Uint8Array(PHOTO_SIZE).map(
    (_, index) => PHOTO[index % PHOTO.length]! ^ (index >> 16),
  ),
};

/**
 * The owner of the vault.
 */
let alice: Account;

/**
 * Someone else on the same server.
 */
let bob: Account;

/**
 * The first device, which creates the vault.
 */
let first: Seat;

/**
 * The second device, which joins the vault.
 */
let second: Seat;

/**
 * The recovery key shown when the vault was created.
 */
let recoveryKey: string;

beforeAll(async () => {
  alice = await createAccount(network, "alice");
  bob = await createAccount(network, "bob");
  web.answer = (request) => {
    if (!["localhost", "127.0.0.1"].includes(new URL(request.url).hostname)) {
      throw new Error(`The test may not reach ${request.url}`);
    }
    return requestLikeObsidian(request);
  };
});

afterEach(() => {
  notices.length = 0;
});

afterAll(async () => {
  for (const { plugin } of [first, second]) {
    plugin.unload();
  }
  await breathe();
  await network.close();
});

/**
 * Start Obsidian with the plugin.
 *
 * @param app The application, not started.
 * @returns The running device.
 */
async function open(app: App): Promise<Seat> {
  const plugin = await enable(app, AtprotoPlugin);
  await app.start();
  return { app, plugin };
}

/**
 * Go through the page of the server.
 *
 * @param account Who signs in, or `null` to refuse.
 * @returns The function that gives the link of the last page.
 */
function visitAs(account: Account | null): (page: string) => Promise<string> {
  return (page) => answerSignIn(new URL(page), account);
}

/**
 * Read the notes of a device.
 *
 * @param app The device to read.
 * @returns The content by path, in hex. A folder ends with a slash.
 */
function notesOf(app: App): Record<string, string> {
  return Object.fromEntries(
    app.disk
      .paths()
      .filter((path) => !path.startsWith("."))
      .map((path) => [path, hexOf(app.disk.bytes(path) ?? new Uint8Array())]),
  );
}

/**
 * Write bytes as text, to compare and to search them quickly.
 *
 * @param bytes What a file holds.
 * @returns Two digits for each byte.
 */
function hexOf(bytes: Uint8Array): string {
  return (
    globalThis as unknown as {
      Buffer: { from(bytes: Uint8Array): { toString(as: string): string } };
    }
  ).Buffer.from(bytes).toString("hex");
}

/**
 * Bring both devices to the same state.
 */
async function meet(): Promise<void> {
  await sync(first.app, 2);
  await sync(second.app, 2);
  await sync(first.app, 2);
}

/**
 * Replace a text in a note, as an editor does.
 *
 * @param app The device.
 * @param path The note.
 * @param from The text to find.
 * @param to The text to write.
 */
async function edit(
  app: App,
  path: string,
  from: string,
  to: string,
): Promise<void> {
  expect(app.disk.text(path)).toContain(from);
  await app.vault.process(app.vault.getFileByPath(path)!, (text) =>
    text.replace(from, to),
  );
}

describe("the journey of two devices", () => {
  test("a device signs in, creates the vault and sends its notes", async () => {
    const seat = await open(new App({ files: NOTES }));
    first = seat;
    const done = await setUp(seat.app, {
      account: alice.handle,
      visit: visitAs(alice),
      device: DEVICES[0],
      create: { name: VAULT_NAME, passphrase: PASSPHRASE },
    });
    ({ recoveryKey } = done);
    expect(done.preview).toContain("Send 5 files");
    await untilSynced(seat.app);
    expect(statusOf(seat.app)).toMatch(/^Synced at [^,]+$/u);
  });

  test("another device joins with the passphrase, and gets every file", async () => {
    const seat = await open(new App());
    second = seat;
    const { preview } = await setUp(seat.app, {
      account: alice.handle,
      visit: visitAs(alice),
      device: DEVICES[1],
      secret: PASSPHRASE,
    });
    expect(preview).toContain("Receive 5 files");
    await sync(seat.app);
    expect(notesOf(seat.app)).toEqual(notesOf(first.app));
    expect(Object.keys(notesOf(seat.app))).toEqual([
      "Carnets/",
      "Carnets/Idées/",
      "Carnets/Idées/Rêve d’août.md",
      "Carnets/liste de courses.md",
      "Carnets/page vide.md",
      "Images/",
      "Images/photo énorme.bin",
      "Été à Paris.md",
    ]);
  });

  test("the modifications go both ways, and merge in one note", async () => {
    const note = "Carnets/Idées/Rêve d’août.md";
    await edit(first.app, note, "Une baleine", "Une grande baleine");
    await edit(second.app, note, "fin", "fin heureuse");
    await edit(
      second.app,
      "Carnets/liste de courses.md",
      "lait",
      "lait et miel",
    );
    await second.app.vault.create("Nouveau.md", "né sur le téléphone\n");
    await meet();
    expect(notesOf(second.app)).toEqual(notesOf(first.app));
    expect(first.app.disk.text(note)).toBe(
      "Une grande baleine volait. secret-reve\n\nmilieu\n\nfin heureuse\n",
    );
    expect(first.app.disk.text("Carnets/liste de courses.md")).toContain(
      "lait et miel",
    );
    expect(first.app.disk.text("Nouveau.md")).toBe("né sur le téléphone\n");
    expect(notices).toEqual([]);
  });

  test("a conflict on the same line keeps both texts on both devices", async () => {
    const note = "Été à Paris.md";
    const texts = ["Elle penche à gauche.", "Elle penche à droite."];
    await edit(first.app, note, "La tour penche-t-elle ?", texts[0]!);
    await edit(second.app, note, "La tour penche-t-elle ?", texts[1]!);
    await meet();
    expect(notesOf(second.app)).toEqual(notesOf(first.app));
    const files = first.app.disk
      .paths()
      .filter((path) => path.startsWith("Été à Paris"));
    expect(files).toHaveLength(2);
    const kept = files.map((path) => first.app.disk.text(path)!).join("\n");
    for (const text of texts) {
      expect(kept).toContain(text);
    }
    expect(notices.join("\n")).toMatch(/^Sync conflict: both versions/u);
    for (const { app } of [first, second]) {
      expect(statusOf(app)).toContain("1 conflict");
      expect(app.runCommand("atproto:show-conflicts")).toBe(true);
      expect(title()).toBe("Conflicts");
      expect(said()).toContain(note);
      closeAll();
    }
    first.app.runCommand("atproto:show-conflicts");
    await click("Keep both");
    await until(
      "the end of the conflict",
      () => !statusOf(first.app).includes("conflict"),
    );
    closeAll();
    await meet();
    expect(statusOf(second.app)).not.toContain("conflict");
    expect(notesOf(second.app)).toEqual(notesOf(first.app));
  });

  test("a rename, a moved folder and a deletion arrive on the other device", async () => {
    const { app } = first;
    const { fileManager, vault } = app;
    await vault.createFolder("Ancien");
    await fileManager.renameFile(
      vault.getFileByPath("Nouveau.md")!,
      "Ancien/Très vieux.md",
    );
    await fileManager.renameFile(vault.getFolderByPath("Carnets")!, "Cahiers");
    await fileManager.trashFile(
      vault.getFileByPath("Images/photo énorme.bin")!,
    );
    await vault.delete(vault.getFolderByPath("Images")!, true);
    await meet();
    const paths = Object.keys(notesOf(second.app));
    expect(paths).toContain("Ancien/Très vieux.md");
    expect(paths).toContain("Cahiers/Idées/Rêve d’août.md");
    expect(paths.filter((path) => /^(?:Carnets|Images)/u.test(path))).toEqual(
      [],
    );
    expect(paths).not.toContain("Nouveau.md");
    expect(notesOf(second.app)).toEqual(notesOf(first.app));

    // The history follows the file, whatever its name was.
    await second.app.workspace
      .getLeaf()
      .openFile(second.app.vault.getFileByPath("Ancien/Très vieux.md")!);
    second.app.runCommand("atproto:show-file-history");
    await breathe();
    const [leaf] = second.app.workspace.getLeavesOfType("atproto-file-history");
    const text = leaf!.view.containerEl.textContent;
    expect(text).toContain("Nouveau.md");
    expect(text).toContain(DEVICES[0]);
    expect(text).toContain(DEVICES[1]);
  });

  test("a deleted attachment comes back from the history", async () => {
    second.app.runCommand("atproto:restore-deleted-files");
    expect(title()).toBe("Deleted files");
    expect(said()).toContain("Images/photo énorme.bin");
    document
      .querySelector<HTMLInputElement>('.modal input[type="checkbox"]')!
      .click();
    await click("Restore");
    await until(
      "the attachment",
      () => second.app.disk.bytes("Images/photo énorme.bin") !== null,
    );
    closeAll();
    await meet();
    for (const { app } of [first, second]) {
      expect(hexOf(app.disk.bytes("Images/photo énorme.bin")!)).toBe(
        hexOf(NOTES["Images/photo énorme.bin"] as Uint8Array),
      );
    }
  });

  test("a restarted device goes on without asking anything", async () => {
    second.plugin.unload();
    await breathe();
    const next = reopen(second.app);
    next.disk.put("Écrit pendant la fermeture.md", "secret-ferme\n");
    await edit(
      first.app,
      "Cahiers/liste de courses.md",
      "pain",
      "pain complet",
    );
    await sync(first.app);
    const before = web.requests.length;
    const plugin = await enable(next, AtprotoPlugin);
    await breathe();
    expect(web.requests).toHaveLength(before);
    second = { app: next, plugin };
    await next.start();
    await untilSynced(next);
    await sync(first.app);
    expect(title()).toBeNull();
    expect(notices).toEqual([]);
    expect(next.disk.text("Cahiers/liste de courses.md")).toContain(
      "pain complet",
    );
    expect(first.app.disk.text("Écrit pendant la fermeture.md")).toBe(
      "secret-ferme\n",
    );
    expect(notesOf(second.app)).toEqual(notesOf(first.app));
    const pages = web.requests
      .slice(before)
      .filter(({ url }) => /\/oauth\/par|resolveHandle/u.test(url));
    expect(pages).toEqual([]);
  });

  test("a device without network keeps the changes, and sends them later", async () => {
    const { app } = second;
    const { answer } = web;
    web.answer = () => {
      throw new Error("net::ERR_INTERNET_DISCONNECTED");
    };
    try {
      await app.vault.create("Dans le train.md", "secret-train\n");
      app.runCommand("atproto:sync-now");
      await until("the outage", () => statusOf(app) === "Offline");
    } finally {
      web.answer = answer;
    }
    await meet();
    expect(first.app.disk.text("Dans le train.md")).toBe("secret-train\n");
    expect(notices).toEqual([]);
  });

  test("devices at rest write nothing", async () => {
    await meet();
    const before = web.requests.length;
    await meet();
    expect(
      web.requests
        .slice(before)
        .filter(
          ({ method, url }) => method === "POST" && /space|blob/iu.test(url),
        )
        .map(({ url }) => new URL(url).pathname),
    ).toEqual([]);
  });
});

/**
 * Get the controller of a device.
 *
 * @param seat The device to look into.
 * @returns What the screens use.
 */
function controllerOf(seat: Seat): SyncApp {
  return seat.plugin["sync" as never];
}

/**
 * Close every window of both devices.
 */
function closeAll(): void {
  for (const seat of [first, second]) {
    closeWindows(controllerOf(seat));
  }
}

describe("the way back from the sign-in page", () => {
  test("a refusal and the account of somebody else change nothing", async () => {
    const { app } = second;
    const attempts: [Account | null, string][] = [
      [null, "Sign-in was cancelled."],
      [bob, "another account"],
    ];
    for (const [account, message] of attempts) {
      app.runCommand("atproto:sign-in");
      await until("the link of the sign-in page", () => link() !== null);
      const back = await visitAs(account)(link()!.href);
      type("Link of the last page", back);
      await click("Finish sign-in");
      await until("the reason", () => said().includes(message));
      closeAll();
    }
    await edit(first.app, "Cahiers/liste de courses.md", "pain", "bon pain");
    await sync(first.app);
    await sync(app);
    expect(app.disk.text("Cahiers/liste de courses.md")).toContain("bon pain");
  });

  test("the link of the system reaches an Obsidian started meanwhile, which joins with the recovery key", async () => {
    const { app, plugin } = await open(new App());
    app.runCommand("atproto:set-up");
    type("Account", alice.handle);
    await click("Continue");
    await until("the link of the sign-in page", () => link() !== null);
    const page = link()!.href;
    plugin.unload();
    await breathe();
    expect(title()).toBeNull();

    const back = new URL(await visitAs(alice)(page));
    const next = await open(reopen(app));
    try {
      await next.app.openLink(
        "atproto-oauth",
        Object.fromEntries(new URLSearchParams(back.hash.slice(1))),
      );
      await until("the second step", () => said().includes("Step 2 of 4"));
      expect(notices).toEqual(["You are signed in."]);
      await until("the vaults", () => said().includes("Its name appears"));
      await click("Open");
      type("Passphrase or recovery key", `${PASSPHRASE}!`);
      await click("Open");
      await until("a refusal", () => said().includes("does not open"));
      type("Passphrase or recovery key", recoveryKey.toLowerCase());
      await click("Open");
      await until("the third step", () => said().includes("Step 3"));
      expect(said()).toContain(`Vault: ${VAULT_NAME}`);
      await click("Continue");
      await until("the preview", () => said().includes("Ready to start"));
      await click("Start");
      await until("the end of the assistant", () => title() === null);
      await sync(next.app);
      expect(notesOf(next.app)).toEqual(notesOf(first.app));
    } finally {
      next.plugin.unload();
      await breathe();
    }
  });
});

/**
 * What the module `node:fs` reads for the test.
 */
interface NodeFiles {
  /**
   * List the files of a folder and of the folders under it.
   */
  readdirSync(
    path: string,
    options: { recursive: true; withFileTypes: true },
  ): { name: string; parentPath: string; isFile(): boolean }[];

  /**
   * Read the bytes of a file.
   */
  readFileSync(path: string): Uint8Array;
}

/**
 * Read everything that the server keeps, below its own interface.
 *
 * @returns The content of its databases and of its blobs, by path.
 */
function readServer(): Map<string, Uint8Array> {
  const fs = nodeModule<NodeFiles>("node:fs");
  const { actorStore, blobstore, db } = network.pds.ctx.cfg;
  const folders = [
    db.accountDbLoc.replace(/\/[^/]*$/u, ""),
    actorStore.directory,
    (blobstore as { location: string }).location,
  ];
  const files = new Map<string, Uint8Array>();
  for (const folder of folders) {
    for (const entry of fs.readdirSync(folder, {
      recursive: true,
      withFileTypes: true,
    })) {
      if (entry.isFile()) {
        const path = `${entry.parentPath}/${entry.name}`;
        files.set(path, fs.readFileSync(path));
      }
    }
  }
  return files;
}

/**
 * Write a secret in all the ways that a leak could take.
 *
 * @param secret What must never leave the devices.
 * @returns The hex of each way: plain, in 16 bits, in JSON, in hex and in the
 *   three alignments of base64.
 */
function formsOf(secret: string | Uint8Array): string[] {
  const encoder = new TextEncoder();
  const bytes =
    typeof secret === "string" ? encoder.encode(secret) : secret.slice(0, 48);
  const forms = [bytes, encoder.encode(hexOf(bytes))];
  if (typeof secret === "string") {
    forms.push(
      new Uint8Array(Uint16Array.from(secret, (c) => c.charCodeAt(0)).buffer),
      encoder.encode(
        secret.replace(
          /[^ -~]/gu,
          (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
        ),
      ),
      encoder.encode(encodeURIComponent(secret)),
    );
  }
  for (const shift of [0, 1, 2]) {
    const shifted = new Uint8Array(shift + bytes.length);
    shifted.set(bytes, shift);
    // The first and the last groups also depend on the neighbours.
    const text = btoa(String.fromCharCode(...shifted))
      .replace(/=+$/u, "")
      .slice(shift === 0 ? 0 : 4, -2);
    forms.push(
      encoder.encode(text),
      encoder.encode(text.replace(/\+/gu, "-").replace(/\//gu, "_")),
    );
  }
  // A form of a few characters would be found in any long random text.
  return forms
    .filter((form, index) => index === 0 || form.length >= 8)
    .map((form) => hexOf(form));
}

/**
 * Search secrets in some places.
 *
 * @param secrets What to search.
 * @param places The bytes to search in, by name.
 * @returns Each secret that was found, with its place.
 */
function leaks(
  secrets: (string | Uint8Array)[],
  places: Map<string, Uint8Array>,
): string[] {
  const found: string[] = [];
  for (const [place, bytes] of places) {
    const text = hexOf(bytes);
    for (const secret of secrets) {
      if (formsOf(secret).some((form) => text.includes(form))) {
        found.push(`${String(secret).slice(0, 40)} in ${place}`);
      }
    }
  }
  return found;
}

/**
 * Write a request down as bytes.
 *
 * @param request What a device sent.
 * @returns Its address, its headers and its body.
 */
function bytesOf(request: RequestUrlParam): Uint8Array {
  const { body, ...rest } = request;
  const head = new TextEncoder().encode(JSON.stringify(rest));
  const tail =
    typeof body === "string"
      ? new TextEncoder().encode(body)
      : new Uint8Array(body ?? new ArrayBuffer());
  const all = new Uint8Array(head.length + tail.length);
  all.set(head);
  all.set(tail, head.length);
  return all;
}

describe("the server", () => {
  /**
   * Everything that only the devices may know.
   */
  const secrets = (): (string | Uint8Array)[] => [
    ...[first, second].flatMap(({ app }) =>
      app.disk
        .paths()
        .filter((path) => !path.startsWith("."))
        .flatMap((path) => path.split("/"))
        .map((name) => name.replace(/\.md$|\.bin$/u, ""))
        .filter((name) => name.length > 3),
    ),
    ...["Carnets", "Nouveau", "conflict", "secret-", "baleine", "penche"],
    ...["né sur le téléphone", "pain complet", "lait et miel"],
    ...DEVICES,
    VAULT_NAME,
    PASSPHRASE,
    recoveryKey,
    recoveryKey.replace(/-/gu, ""),
    ...first.app.secretStorage
      .listSecrets()
      .map((id) => first.app.secretStorage.getSecret(id)!),
    NOTES["Images/photo énorme.bin"] as Uint8Array,
    (NOTES["Images/photo énorme.bin"] as Uint8Array).slice(300_000),
  ];

  test("keeps nothing in clear, in no record and no blob", async () => {
    const files = readServer();
    // The search works: what the server has to know is found.
    expect(leaks(["software.mk.obsidian.commit"], files)).not.toEqual([]);
    expect(leaks([alice.handle], files)).not.toEqual([]);
    expect(
      [...files.values()].some(
        (bytes) =>
          bytes.length > PHOTO_SIZE && bytes.length < PHOTO_SIZE + 100_000,
      ),
    ).toBe(true);
    expect(leaks(secrets(), files)).toEqual([]);

    // The same through the interface, record by record.
    const device = await signIn(network, alice);
    const [vault, ...others] = await listVaults(device.client, device.did);
    expect(others).toEqual([]);
    const store = openVault(device, vault!);
    const records = new Map<string, Uint8Array>();
    for (const { key } of (await store.listKeys("commit")).items) {
      records.set(`commit ${key}`, (await store.getCommit(key))!.body);
    }
    for (const { key } of (await store.listKeys("pack")).items) {
      records.set(`pack ${key}`, (await store.getPack(key))!);
    }
    const keyring = (await store.getKeyring())!.record;
    records.set("keyring", new TextEncoder().encode(JSON.stringify(keyring)));
    records.set("keyring info", keyring.info);
    expect(records.size).toBeGreaterThan(8);
    expect(leaks(secrets(), records)).toEqual([]);
  });

  test("never received anything in clear", () => {
    const sent = new Map(
      web.requests.map((request, index) => [
        `${index} ${new URL(request.url).pathname}`,
        bytesOf(request),
      ]),
    );
    expect(sent.size).toBeGreaterThan(50);
    expect(leaks([alice.handle], sent)).not.toEqual([]);
    expect(leaks(secrets(), sent)).toEqual([]);
  });
});

describe("the end of a device", () => {
  test("the text for a bug report says nothing personal", () => {
    const report = controllerOf(second).debugInfo();
    expect(report).toContain("State: synced");
    for (const secret of [
      ...[alice.handle, "did:", "at:", VAULT_NAME, ...DEVICES, recoveryKey],
      ...["Cahiers", "Écrit", "localhost"],
    ]) {
      expect(report).not.toContain(secret);
    }
  });

  test("a disconnection ends the session, and only leaves the notes", async () => {
    const { app } = second;
    const before = notesOf(app);
    const sessions = String(app.loadLocalStorage("atproto-sessions"));
    const { store } = app.loadLocalStorage("atproto-link") as { store: string };
    const names = async () =>
      (await indexedDB.databases()).map(({ name }) => name);
    expect(await names()).toEqual(expect.arrayContaining([sessions, store]));
    web.requests.length = 0;
    await controllerOf(second).disconnect();
    expect(notesOf(app)).toEqual(before);
    expect(await names()).not.toContain(sessions);
    expect(await names()).not.toContain(store);
    expect(web.requests.map(({ url }) => new URL(url).pathname)).toContain(
      "/oauth/revoke",
    );
    expect(statusOf(app)).toBe("Sync is not set up");
    expect(app.runCommand("atproto:sync-now")).toBe(false);

    // The other device goes on.
    await edit(first.app, "Dans le train.md", "secret", "toujours secret");
    await sync(first.app);
  });
});
