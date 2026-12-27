import type { RemoteStore } from "../core/contracts.js";
import { SignInError } from "../auth/session.js";
import { RemoteError, toRemoteError } from "../core/remote/errors.js";
import type { Account, DeviceMemory } from "./device.js";
import type { Gateway, Platform, Session } from "./platform.js";

/**
 * The access of this device to its account.
 */
export class Access {
  /**
   * The way to sign in, opened at its first use.
   */
  private gateway: Gateway | null = null;

  /**
   * The session in use, or the one that is being opened.
   */
  private session: Promise<Session> | null = null;

  /**
   * The journal in use, with the session and the vault it was opened for.
   */
  private opened: {
    session: Session;
    uri: string;
    store: RemoteStore;
  } | null = null;

  /**
   * The number of times that the session was ended here.
   */
  private ends = 0;

  /**
   * Create a new access instance.
   *
   * @param platform What runs the plugin.
   * @param memory What this device remembers.
   */
  constructor(
    private readonly platform: Platform,
    private readonly memory: DeviceMemory,
  ) {}

  /**
   * Get the account that is signed in.
   *
   * @returns The account, or `null` when nobody is.
   */
  get account(): Account | null {
    return this.memory.get("account");
  }

  /**
   * Prepare a sign-in. Only the owner of the linked vault can sign in.
   *
   * @param account The handle, the DID, or the address of the server.
   * @returns The address of the page to open.
   */
  begin(account: string): Promise<string> {
    return this.door().begin(this.memory.get("link")?.did ?? account);
  }

  /**
   * Finish a sign-in.
   *
   * @param answer What the last page hands over.
   *
   * @throws {SignInError} When the sign-in failed, when it ended on another
   *   account than the one of the linked vault, or when the user signed out
   *   meanwhile.
   */
  async finish(answer: string | Record<string, string>): Promise<void> {
    const link = this.memory.get("link");
    const { ends } = this;
    const check = (): void => {
      if (this.ends !== ends) {
        throw new SignInError("cancelled");
      }
    };
    let session: Session;
    try {
      session = await this.door().finish(answer, link?.did ?? null);
    } catch (error) {
      if (
        link?.handle &&
        error instanceof SignInError &&
        error.kind === "other-account"
      ) {
        // The user knows a name, not an identifier.
        throw new SignInError(error.kind, {
          expected: link.handle,
          cause: error,
        });
      }
      throw error;
    }
    check();
    this.session = Promise.resolve(session);
    const handle = await session.handle();
    check();
    this.memory.set("account", { did: session.did, handle });
    // Another action may have changed the link during the requests.
    const current = this.memory.get("link");
    if (current?.did === session.did && handle !== null) {
      this.memory.set("link", { ...current, handle });
    }
  }

  /**
   * Get the current session, or open the one that this device kept.
   *
   * @returns The session.
   *
   * @throws {RemoteError} When there is none, or when it cannot be opened now.
   */
  connect(): Promise<Session> {
    const { account } = this;
    if (!account) {
      return Promise.reject(new RemoteError("session", "SignedOut"));
    }
    if (!this.session) {
      const session = this.reopen(account.did);
      this.session = session;
      session.catch(() => {
        if (this.session === session) {
          this.session = null;
        }
      });
    }
    return this.session;
  }

  /**
   * Get the journal of a vault through the current session.
   *
   * The same object is kept as long as possible: it remembers what the server
   * said of its limits.
   *
   * @param uri The address of the vault.
   * @returns The same journal until the session changes.
   */
  async journal(uri: string): Promise<RemoteStore> {
    const session = await this.connect();
    if (this.opened?.session !== session || this.opened.uri !== uri) {
      this.opened = { session, uri, store: session.openVault(uri) };
    }
    return this.opened.store;
  }

  /**
   * Read the session again at the next request, because this one is refused.
   *
   * @returns Whether there was one.
   */
  drop(): boolean {
    const had = this.session !== null;
    this.session = null;
    return had;
  }

  /**
   * End the session, and forget the account. A sign-in that is still finishing
   * fails.
   */
  async end(): Promise<void> {
    const door = this.door();
    this.ends += 1;
    this.session = null;
    this.opened = null;
    // After a disconnection, the next sign-in has another place.
    this.gateway = null;
    this.memory.set("account", null);
    await door.signOut();
  }

  /**
   * Get the way to sign in.
   *
   * @returns The gateway of this vault.
   */
  private door(): Gateway {
    this.gateway ??= this.platform.openGateway(this.memory.sessions());
    return this.gateway;
  }

  /**
   * Open the session that this device kept.
   *
   * @param did The account.
   * @returns The session.
   *
   * @throws {RemoteError} When the user has to sign in again, or when the
   *   server cannot be reached.
   */
  private async reopen(did: string): Promise<Session> {
    let session: Session | null;
    try {
      session = await this.door().restore(did);
    } catch (error) {
      throw toRemoteError(error, "other", this.platform.now());
    }
    if (!session) {
      throw new RemoteError("session", "SessionEnded");
    }
    return session;
  }
}
