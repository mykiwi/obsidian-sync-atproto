import type { TestNetworkNoAppView } from "@atproto/dev-env";
import { expect } from "vitest";
import type { Collection, RemoteStore } from "../../src/core/contracts.js";
import {
  COLLECTION_NSIDS,
  RecordSetHash,
} from "../../src/core/remote/record-set.js";
import { type Clock, Device, type DeviceOptions } from "../helpers/device.js";
import type { FakeServer } from "../helpers/fake-remote.js";
import { around, type Hook } from "../helpers/hook.js";
import {
  type Account,
  createAccount,
  createVault,
  deleteVault,
  type Device as Session,
  openVault,
  signIn,
} from "../helpers/local-pds.js";
import { seedKeyring } from "../helpers/seed.js";

/**
 * A request of a device, seen on its way to the server.
 */
export interface Sent {
  /**
   * The name of the method, such as `com.atproto.space.applyWrites`.
   */
  method: string;

  /**
   * The body, when it is a text.
   */
  body: string | null;
}

/**
 * What a test puts between a device and the server.
 *
 * It gives the answer that the device receives: the one of `forward`, which
 * really sends the request, or any other one.
 */
export type Wire = (
  sent: Sent,
  forward: () => Promise<Response>,
) => Promise<Response>;

/**
 * The line that a session belongs to for now.
 */
interface OpenSession {
  /**
   * The line that sees the requests of the session.
   */
  line: Line;
}

/**
 * The line of each session.
 */
const opened = new WeakMap<Session, OpenSession>();

/**
 * The sessions of the devices, which go from vault to vault.
 *
 * A sign-in is slow on purpose on the server: one for each device is enough.
 */
const sessions = new Map<string, Session>();

/**
 * The access of one device to a vault of the local server.
 *
 * The engine reaches it like the fake server, so that the same simulated
 * devices run on the real server code.
 */
export class Line {
  /**
   * Every request that left the device.
   */
  readonly sent: Sent[] = [];

  /**
   * What stands between the device and the server, when there is something.
   */
  wire: Wire | undefined;

  /**
   * The session, which another line of the same device may have opened.
   */
  private session!: Session;

  /**
   * Create a new line instance.
   *
   * @param vault The vault to reach.
   * @param name The name of the device.
   */
  constructor(
    private readonly vault: PdsVault,
    private readonly name: string,
  ) {}

  /**
   * Open a new session, as someone who signs in again does.
   */
  async signIn(): Promise<void> {
    const { network, account } = this.vault;
    const open: OpenSession = { line: this };
    this.session = await signIn(network, account, (input, init) =>
      open.line.send(new Request(input, init)),
    );
    opened.set(this.session, open);
    sessions.set(`${account.handle}/${this.name}`, this.session);
  }

  /**
   * Use the session that the device opened for an earlier vault, if any.
   */
  async resume(): Promise<void> {
    const { handle } = this.vault.account;
    const session = sessions.get(`${handle}/${this.name}`);
    if (session) {
      this.session = session;
      opened.get(session)!.line = this;
    } else {
      await this.signIn();
    }
  }

  /**
   * Send a request of the session, or let the test answer it.
   *
   * @param request The request of the device.
   * @returns The answer that the device receives.
   */
  private async send(request: Request): Promise<Response> {
    const type = request.headers.get("content-type") ?? "";
    const sent = {
      method: new URL(request.url).pathname.replace("/xrpc/", ""),
      body: type.startsWith("application/json")
        ? await request.clone().text()
        : null,
    };
    this.sent.push(sent);
    const forward = (): Promise<Response> => fetch(request);
    return this.wire ? this.wire(sent, forward) : forward();
  }

  /**
   * End the session on the server, as a sign-out from another place does.
   *
   * @throws {Error} When the server refuses.
   */
  async revoke(): Promise<void> {
    const agent = this.session.client.agent as unknown as {
      session: { refreshJwt: string };
    };
    const response = await fetch(
      `${this.vault.network.pds.url}/xrpc/com.atproto.server.deleteSession`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${agent.session.refreshJwt}` },
      },
    );
    if (!response.ok) {
      throw new Error(`deleteSession: ${response.status}`);
    }
  }

  /**
   * Connect a device to the vault.
   *
   * @param hook What a test does around each call of the device.
   * @returns The access that the engine uses.
   */
  connect(hook?: Hook): RemoteStore {
    const store = openVault(this.session, this.vault.uri);
    return new Proxy(store, {
      get: (target, name) => {
        const method = Reflect.get(target, name) as (
          ...args: unknown[]
        ) => Promise<unknown>;
        return (...args: unknown[]) =>
          around(hook, String(name), () => method.apply(target, args));
      },
    });
  }

  /**
   * Get the names of the requests, and forget them.
   *
   * @returns The short names, in order.
   */
  take(): string[] {
    return this.sent
      .splice(0)
      .map(({ method }) => method.slice(method.lastIndexOf(".") + 1));
  }
}

/**
 * The key of the next vault, so that no two tests share one.
 */
let nextVault = 0;

/**
 * The session of the owner of each account.
 */
const owners = new WeakMap<Account, Session>();

/**
 * A vault of the local server, and what its owner can do to it.
 */
export class PdsVault {
  /**
   * The owner, who works without the engine.
   */
  readonly owner: RemoteStore;

  /**
   * Create a new vault of the local server instance.
   *
   * @param network The running servers.
   * @param account The account that the devices share.
   * @param session The session of the owner.
   * @param space Where the records are.
   */
  private constructor(
    readonly network: TestNetworkNoAppView,
    readonly account: Account,
    private readonly session: Session,
    private readonly space: Awaited<ReturnType<typeof createVault>>,
  ) {
    this.owner = openVault(session, space.uri);
  }

  /**
   * Create a vault, with its keyring unless the test wants an empty one.
   *
   * @param network The running servers.
   * @param account The account that the devices share.
   * @param options What the vault has.
   * @param options.empty Whether the keyring is left out.
   * @returns The vault, ready for its first device.
   */
  static async create(
    network: TestNetworkNoAppView,
    account: Account,
    options: { empty?: boolean } = {},
  ): Promise<PdsVault> {
    nextVault += 1;
    const session = owners.get(account) ?? (await signIn(network, account));
    owners.set(account, session);
    const space = await createVault(session, `kit${nextVault}`);
    const vault = new PdsVault(network, account, session, space);
    if (!options.empty) {
      await seedKeyring({ connect: () => vault.owner } as FakeServer);
    }
    return vault;
  }

  /**
   * Get the address of the Space.
   *
   * @returns The address, that any device of the account can open.
   */
  get uri(): Awaited<ReturnType<typeof createVault>>["uri"] {
    return this.space.uri;
  }

  /**
   * Get the account whose repository holds the vault.
   *
   * @returns The identifier of the account.
   */
  get did(): Session["did"] {
    return this.session.did;
  }

  /**
   * Open the vault with the session of a device.
   *
   * @param name The name of the device.
   * @returns The line of the session, whose network a test can break.
   */
  async line(name: string): Promise<Line> {
    const line = new Line(this, name);
    await line.resume();
    return line;
  }

  /**
   * Start a device that has its own session and its own empty state.
   *
   * @param clock The shared clock.
   * @param options What makes this device different.
   * @returns The device, and its line to the server.
   */
  async device(
    clock: Clock,
    options: DeviceOptions,
  ): Promise<{ device: Device; line: Line }> {
    const line = await this.line(options.name);
    const device = await Device.start(
      line as unknown as FakeServer,
      clock,
      options,
    );
    line.take();
    return { device, line };
  }

  /**
   * List every key of a collection.
   *
   * @param collection The collection to list.
   * @returns The content identifiers, by key.
   */
  async records(collection: Collection): Promise<Map<string, string>> {
    const found = new Map<string, string>();
    let cursor: string | undefined;
    do {
      const page = await this.owner.listKeys(collection, cursor);
      for (const { key, cid } of page.items) {
        found.set(key, cid);
      }
      cursor = page.cursor ?? undefined;
    } while (cursor !== undefined);
    return found;
  }

  /**
   * Compute the digest of what the server lists, record by record.
   *
   * @returns The digest, in hex.
   */
  async digest(): Promise<string> {
    const hash = new RecordSetHash();
    for (const collection of ["commit", "pack", "keyring"] as const) {
      for (const [key, cid] of await this.records(collection)) {
        hash.add(collection, key, cid);
      }
    }
    return hash.digest();
  }

  /**
   * Remove a record, as the owner can with any other tool.
   *
   * @param collection The kind of record.
   * @param key The name it has in its collection.
   */
  async deleteRecord(collection: Collection, key: string): Promise<void> {
    await this.space.deleteRecord(COLLECTION_NSIDS[collection], key);
  }

  /**
   * Delete the Space with everything it holds.
   */
  async destroy(): Promise<void> {
    await deleteVault(this.session, this.uri);
  }
}

/**
 * The accounts created so far, so that each network name is new.
 */
let nextAccount = 0;

/**
 * Register a new account.
 *
 * @param network The running servers.
 * @returns What a device needs to sign in.
 */
export function newAccount(network: TestNetworkNoAppView): Promise<Account> {
  nextAccount += 1;
  return createAccount(network, `user${nextAccount}`);
}

/**
 * Get the digest that a device computed from what it received.
 *
 * @param device The device to ask.
 * @returns The digest, in hex.
 */
export function digestOf(device: Device): string {
  return new RecordSetHash(device.engine.state.get("setHash")).digest();
}

/**
 * Check that devices are at rest: the same files everywhere, the journal of
 * the server, and nothing left to write.
 *
 * @param vault The vault of the devices.
 * @param devices The devices to compare.
 */
export async function expectRest(
  vault: PdsVault,
  devices: Device[],
): Promise<void> {
  const head = await vault.owner.getHead();
  for (const device of devices) {
    expect(device.vault.snapshot()).toEqual(devices[0]!.vault.snapshot());
    expect(await device.cycle()).toMatchObject({
      outcome: { kind: "done" },
      again: false,
      sent: 0,
      applied: 0,
    });
    expect([...device.engine.state.problems.values()]).toEqual([]);
    expect(digestOf(device)).toBe(head!.data);
  }
  expect(await vault.owner.getHead()).toEqual(head);
  expect(await vault.digest()).toBe(head!.data);
}
