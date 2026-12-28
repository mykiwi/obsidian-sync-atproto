import type { Client, DidString } from "@atproto/lex";
import { listSpaces, Spaces } from "@atproto/lex-space";
import {
  type HandleResolver,
  OAuthClient,
  type RuntimeImplementation,
  WebcryptoKey,
  XrpcHandleResolver,
} from "@atproto/oauth-client-browser";
import { hex } from "../crypto/bytes.js";
import { SPACE_NSID } from "../format/nsid.js";
import { type AuthConfig, clientMetadata } from "./config.js";
import type { AuthDatabase } from "../../obsidian/auth-database.js";

/**
 * The cryptography that the sign-in needs.
 *
 * The one of the library is not exported, and does not work before WebKit 15.4.
 * Without a lock across windows, the library uses one of its own in memory:
 * Obsidian opens a vault only once.
 */
const RUNTIME: RuntimeImplementation = {
  createKey: async () => {
    // Not extractable: a program that reads the database cannot copy the key.
    const pair = await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["sign", "verify"],
    );
    const name = hex(crypto.getRandomValues(new Uint8Array(16)));
    return WebcryptoKey.fromKeypair(pair, name);
  },
  getRandomValues: (length) => crypto.getRandomValues(new Uint8Array(length)),
  digest: async (data, { name }) =>
    new Uint8Array(
      await crypto.subtle.digest(name.replace("sha", "SHA-"), data),
    ),
};

/**
 * Create a resolver that only tells its service what the user typed.
 *
 * The library also resolves the handle of an account that signs in by its DID
 * or by its server, only to display it. Someone who avoids the handle does not
 * want that service to know who signs in.
 *
 * @param config The settings of the sign-in.
 * @param typed The handles that the user typed, in lower case.
 * @param send The way to send requests.
 * @returns What finds the account of a typed handle, and of no other.
 */
function createHandleResolver(
  config: AuthConfig,
  typed: ReadonlySet<string>,
  send: typeof fetch,
): HandleResolver {
  const service = new XrpcHandleResolver(config.handleResolver, {
    fetch: send,
  });
  return {
    resolve: async (handle, options) => {
      if (!typed.has(handle)) {
        // An error, and not an absence: the library would remember the absence
        // and give it to someone who types the handle later.
        throw new Error("Nobody typed this handle.");
      }
      return service.resolve(handle, options);
    },
  };
}

/**
 * Create the OAuth client of a vault.
 *
 * @param config The settings of the sign-in.
 * @param database The place of the sign-ins and sessions.
 * @param typed The handles that the user typed, in lower case.
 * @param send The way to send requests, which never throws a `TypeError`.
 * @returns The client, whose sessions belong to this vault only.
 */
export function createOAuthClient(
  config: AuthConfig,
  database: AuthDatabase,
  typed: ReadonlySet<string>,
  send: typeof fetch,
): OAuthClient {
  return new OAuthClient({
    clientMetadata: clientMetadata(config),
    // The part of an address after `#` never reaches the host of the page.
    responseMode: "fragment",
    handleResolver: createHandleResolver(config, typed, send),
    plcDirectoryUrl: config.plcDirectoryUrl,
    allowHttp: config.allowHttp,
    fetch: send,
    // The library wants its own check of the addresses where Node is present,
    // which is the case of the desktop application.
    safeFetch: send,
    stateStore: database.states,
    sessionStore: database.sessions,
    runtimeImplementation: RUNTIME,
  });
}

/**
 * Create the access to the Spaces, which finds accounts on its own.
 *
 * @param config The settings of the sign-in.
 * @param send The way to send requests.
 * @returns What opens and creates Spaces, for any session.
 */
export function createSpaces(config: AuthConfig, send: typeof fetch): Spaces {
  return new Spaces({
    fetch: send,
    safeFetch: send,
    plcDirectoryUrl: config.plcDirectoryUrl,
  });
}

/**
 * List the vaults that an account owns.
 *
 * The rights of the session only cover this kind of Space and this account: the
 * server refuses a wider question.
 *
 * @param client The client of the session.
 * @param did The account of the session.
 * @returns The addresses of the vaults.
 *
 * @throws {Error} When a request fails.
 */
export async function listVaults(client: Client, did: DidString) {
  const vaults: Awaited<
    ReturnType<typeof listSpaces>
  >["spaces"][number]["space"][] = [];
  let cursor: string | undefined;
  do {
    const page = await listSpaces(client, {
      spaceType: SPACE_NSID,
      spaceDid: did,
      cursor,
    });
    vaults.push(...page.spaces.map(({ space }) => space));
    cursor = page.cursor;
  } while (cursor !== undefined);
  return vaults;
}
