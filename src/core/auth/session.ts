import {
  isExpectedSessionError,
  OAuthCallbackError,
  type OAuthClient,
  OAuthResolverError,
  OAuthResponseError,
  type OAuthSession,
} from "@atproto/oauth-client-browser";
import { RequestError } from "../../obsidian/fetch.js";
import { createOAuthClient } from "./client.js";
import { type AuthConfig, RETURN_PARAMETERS } from "./config.js";
import { grantsSpaces } from "./scope.js";
import { AuthDatabase } from "../../obsidian/auth-database.js";

/**
 * The number of nested causes to look at, so that a cycle cannot trap us.
 */
const LONGEST_CHAIN = 10;

/**
 * What to tell the user, by class of failure.
 */
const MESSAGES = {
  cancelled: "Sign-in was cancelled.",
  expired: "Sign-in expired.",
  "unknown-request":
    "This sign-in did not start here. Open the vault where you started, and paste the link there.",
  "invalid-link": "This is not the link of the sign-in page.",
  "other-account":
    "You signed in with another account than the one of this vault.",
  "no-spaces": "This server does not support Spaces yet.",
  "unknown-account": "This account or its server was not found.",
  offline: "The server cannot be reached.",
  failed: "Sign-in failed.",
};

/**
 * The classes of a failed sign-in, by what to tell the user.
 */
export type SignInFailure = keyof typeof MESSAGES;

/**
 * The failure of a sign-in, which left everything as it was.
 */
export class SignInError extends Error {
  /**
   * The class of the failure.
   */
  readonly kind: SignInFailure;

  /**
   * The account that was expected, when another one signed in.
   */
  readonly expected?: string;

  /**
   * The underlying error, when there is one.
   */
  readonly cause: unknown;

  /**
   * Create a new sign-in error instance.
   *
   * @param kind The class of the failure.
   * @param details The account expected, or the underlying error.
   */
  constructor(
    kind: SignInFailure,
    details: { expected?: string; cause?: unknown } = {},
  ) {
    const { expected, cause } = details;
    super(
      expected ? `${MESSAGES[kind]} Sign in as ${expected}.` : MESSAGES[kind],
    );
    this.name = "SignInError";
    this.kind = kind;
    this.expected = expected;
    this.cause = cause;
  }
}

/**
 * What an authenticator needs.
 */
export interface AuthenticatorOptions {
  /**
   * The settings of the sign-in.
   */
  config: AuthConfig;

  /**
   * The name of the database, unique for this vault on this device.
   */
  databaseName: string;

  /**
   * The way to send requests, which never throws a `TypeError`.
   */
  fetch: typeof fetch;

  /**
   * The clock, in milliseconds.
   */
  now?: () => number;
}

/**
 * Classify the failure of a sign-in.
 *
 * @param error The failure given by the library.
 * @returns The error to show.
 */
function toSignInError(error: unknown): SignInError {
  const chain: unknown[] = [];
  let current = error;
  while (current instanceof Error && chain.length < LONGEST_CHAIN) {
    chain.push(current);
    current = (current as { cause?: unknown }).cause;
  }
  const answer = chain.find((item) => item instanceof OAuthCallbackError);
  const refusal = chain.find((item) => item instanceof OAuthResponseError);
  const code = answer?.params.get("error") ?? refusal?.error;
  const kinds: [boolean, SignInFailure][] = [
    // Servers have no code of their own for a request that lasted too long.
    [
      code === "access_denied" &&
        /expired/i.test(answer?.params.get("error_description") ?? ""),
      "expired",
    ],
    [code === "access_denied", "cancelled"],
    // The code of the return works for a few minutes, and once.
    [code === "invalid_grant", "expired"],
    [code === "invalid_scope", "no-spaces"],
    [chain.some((item) => item instanceof RequestError), "offline"],
    [
      chain.some((item) => item instanceof OAuthResolverError),
      "unknown-account",
    ],
  ];
  const kind = kinds.find(([matches]) => matches)?.[1] ?? "failed";
  return new SignInError(kind, { cause: error });
}

/**
 * Read what the return page hands over.
 *
 * @param input The parameters of the link opened in Obsidian, or a pasted text:
 * the address of the return page, the link to Obsidian, or its parameters.
 * @returns The parameters of the sign-in, and no other.
 */
export function readReturn(
  input: string | Record<string, string>,
): URLSearchParams {
  let given: URLSearchParams;
  if (typeof input === "string") {
    // Mails and chats break long lines and add quotes or brackets, none of
    // which can be a part of an address.
    const text = input.replace(/[\s<>"'`]+/g, "");
    const parts = text.split(/[?#]/);
    given = new URLSearchParams(
      (parts.length > 1 ? parts.slice(1) : parts).join("&"),
    );
  } else {
    given = new URLSearchParams(input);
  }
  const known = new URLSearchParams();
  for (const name of RETURN_PARAMETERS) {
    const value = given.get(name);
    if (value !== null) {
      known.set(name, value);
    }
  }
  return known;
}

/**
 * The sign-in of one vault, from the first page to the end of the session.
 *
 * Its whole state is in the database: another instance can finish what this one
 * started, after the system closed the application.
 */
export class Authenticator {
  /**
   * The settings of the sign-in.
   */
  readonly #config: AuthConfig;

  /**
   * The place of the sign-ins and sessions.
   */
  readonly #database: AuthDatabase;

  /**
   * The OAuth client of the vault.
   */
  readonly #client: OAuthClient;

  /**
   * The handles that the user typed, in lower case.
   */
  readonly #typed = new Set<string>();

  /**
   * The outcome of each return, by the value that names the sign-in.
   */
  readonly #returns = new Map<string, Promise<OAuthSession>>();

  /**
   * Indicates if the user signed out, which ends this instance.
   */
  #isOver = false;

  /**
   * Create a new authenticator instance.
   *
   * @param options What the sign-in needs.
   */
  constructor(options: AuthenticatorOptions) {
    this.#config = options.config;
    this.#database = new AuthDatabase(options.databaseName, options.now);
    this.#client = createOAuthClient(
      options.config,
      this.#database,
      this.#typed,
      options.fetch,
    );
  }

  /**
   * Start a sign-in.
   *
   * @param account The handle, the DID, or the address of the server.
   * @returns The page to open in a browser.
   *
   * @throws {SignInError} When the page cannot be prepared.
   */
  async begin(account: string): Promise<URL> {
    // A copied handle often comes with an `@` and invisible direction marks.
    const name = account.replace(/[\s\p{Cc}\p{Cf}]+/gu, "").replace(/^@/, "");
    this.#typed.add(name.toLowerCase());
    try {
      return await this.#client.authorize(name);
    } catch (error) {
      throw toSignInError(error);
    }
  }

  /**
   * Finish a sign-in, with what the return page hands over.
   *
   * The same return often comes twice, by the button of the page and by a
   * paste: the second one gets the outcome of the first, while its session
   * lasts.
   *
   * @param input The parameters of the link, or the text that the user pasted.
   * @param linked The account of the vault, or `null` when it has none yet.
   * @returns The session.
   *
   * @throws {SignInError} When there is no session to use.
   */
  finish(
    input: string | Record<string, string>,
    linked: string | null,
  ): Promise<OAuthSession> {
    const params = readReturn(input);
    const state = params.get("state");
    if (!state) {
      return Promise.reject(new SignInError("invalid-link"));
    }
    const known = this.#returns.get(state);
    if (known) {
      return this.#repeat(known);
    }
    const outcome = this.#complete(state, params, linked);
    this.#returns.set(state, outcome);
    return outcome;
  }

  /**
   * Open the stored session of an account.
   *
   * The session renews its token on its own: keep it until a request says that
   * it ended.
   *
   * @param did The account of the vault.
   * @returns The session, or `null` when the user has to sign in again.
   *
   * @throws {Error} When the server cannot be reached: the session is kept.
   */
  async restore(did: string): Promise<OAuthSession | null> {
    try {
      return await this.#client.restore(did);
    } catch (error) {
      if (isExpectedSessionError(error)) {
        return null;
      }
      throw error;
    }
  }

  /**
   * Look for the handle of an account, to display it.
   *
   * Its own server is asked, so that no other one learns who signs in.
   *
   * @param did The account of a session.
   * @returns The handle, or `null` when nothing confirms one.
   */
  async handleOf(did: string): Promise<string | null> {
    const query = new URLSearchParams({ repo: did }).toString();
    try {
      const session = await this.restore(did);
      const response = await session?.fetchHandler(
        `/xrpc/com.atproto.repo.describeRepo?${query}`,
      );
      const account = (await response?.json()) as
        | { handle?: unknown; handleIsCorrect?: unknown }
        | undefined;
      return account?.handleIsCorrect === true &&
        typeof account.handle === "string"
        ? account.handle
        : null;
    } catch {
      // A name to display is not worth a failed sign-in.
      return null;
    }
  }

  /**
   * End every session of this vault, and delete their database.
   *
   * A sign-in that is still finishing fails, and its session ends too. This
   * instance cannot be used afterwards.
   *
   * @throws {StoreError} When the database cannot be deleted.
   */
  async signOut(): Promise<void> {
    this.#isOver = true;
    this.#returns.clear();
    this.#database.end();
    for (const did of await this.#database.accounts()) {
      await this.#revoke(did);
    }
    await this.#database.destroy();
  }

  /**
   * Give the outcome of a return again.
   *
   * @param outcome What the first use gave.
   * @returns The same session.
   *
   * @throws {SignInError} When the first use failed, or when the session ended
   *   since: this return cannot give another one.
   */
  async #repeat(outcome: Promise<OAuthSession>): Promise<OAuthSession> {
    const session = await outcome;
    let isEnded: boolean;
    try {
      isEnded = (await this.restore(session.did)) === null;
    } catch {
      // Without network, nothing says that the session ended.
      isEnded = false;
    }
    if (isEnded) {
      throw new SignInError("expired");
    }
    return session;
  }

  /**
   * Finish a sign-in for the first time, unless the user signs out meanwhile.
   *
   * @param state The value that names the sign-in.
   * @param params What the return page handed over.
   * @param linked The account of the vault, or `null` when it has none yet.
   * @returns The session.
   *
   * @throws {SignInError} When there is no session to use.
   */
  async #complete(
    state: string,
    params: URLSearchParams,
    linked: string | null,
  ): Promise<OAuthSession> {
    try {
      const session = await this.#exchange(state, params, linked);
      if (!this.#isOver) {
        return session;
      }
    } catch (error) {
      if (!this.#isOver) {
        throw error;
      }
    }
    // The database refused the session, or the sign-out ended it.
    throw new SignInError("cancelled");
  }

  /**
   * Exchange a return for a session, and check that the session is usable.
   *
   * @param state The value that names the sign-in.
   * @param params What the return page handed over.
   * @param linked The account of the vault, or `null` when it has none yet.
   * @returns The session.
   *
   * @throws {SignInError} When there is no session to use.
   */
  async #exchange(
    state: string,
    params: URLSearchParams,
    linked: string | null,
  ): Promise<OAuthSession> {
    let session: OAuthSession;
    let granted: string;
    try {
      const status = await this.#database.statusOf(state);
      if (status !== "pending") {
        throw new SignInError(
          status === "expired" ? "expired" : "unknown-request",
        );
      }
      ({ session } = await this.#client.callback(params, {
        redirect_uri: this.#config.redirectUri as `https://${string}`,
      }));
      granted = (await session.getTokenInfo(false)).scope;
    } catch (error) {
      throw error instanceof SignInError ? error : toSignInError(error);
    }
    if (linked !== null && session.did !== linked) {
      await this.#revoke(session.did);
      throw new SignInError("other-account", { expected: linked });
    }
    if (!grantsSpaces(granted)) {
      await this.#revoke(session.did);
      throw new SignInError("no-spaces");
    }
    return session;
  }

  /**
   * End the session of an account.
   *
   * @param did The account to sign out.
   */
  async #revoke(did: string): Promise<void> {
    try {
      await this.#client.revoke(did);
    } catch {
      // The server cannot be reached, but the session was deleted from this
      // device all the same, and ends there after two weeks at most.
    }
  }
}
