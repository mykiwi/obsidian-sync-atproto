import { Client, type DidString } from "@atproto/lex";
import { personalspace, type Spaces } from "@atproto/lex-space";
import type { OAuthSession } from "@atproto/oauth-client-browser";
import type { Gateway, Session } from "../app/platform.js";
import { SpaceRemoteStore, type VaultSpace } from "../remote/space.js";
import { software } from "../lexicons/index.js";
import { createSpaces, listVaults } from "./client.js";
import type { AuthConfig } from "./config.js";
import type { AuthDatabase } from "./database.js";
import { Authenticator } from "./session.js";

/**
 * The address of a vault, as the Space library names it.
 */
type VaultAddress = Parameters<typeof openSpace>[2];

/**
 * Open the Space of a vault.
 *
 * @param spaces The access to the Spaces.
 * @param client The client of the session.
 * @param uri The address of the vault.
 * @returns What reads and writes its records.
 */
function openSpace(
  spaces: Spaces,
  client: Client,
  uri: Awaited<ReturnType<typeof listVaults>>[number],
) {
  return spaces.openSpace(software.mk.obsidian.space.main, uri, {
    agent: client.agent,
  });
}

/**
 * Create the way in and out of an account, with OAuth.
 *
 * @param config The settings of the sign-in.
 * @param database The place of the sessions of this vault.
 * @param send The way to send requests, which never throws a `TypeError`.
 * @returns What signs in, and finds the session again later.
 */
export function createGateway(
  config: AuthConfig,
  database: AuthDatabase,
  send: typeof fetch,
): Gateway {
  const authenticator = new Authenticator({
    config,
    database,
    fetch: send,
  });
  const spaces = createSpaces(config, send);

  const toSession = (session: OAuthSession): Session => {
    const client = new Client(session);
    const did: DidString = session.did;
    return {
      did,
      handle: () => authenticator.handleOf(did),
      listVaults: () => listVaults(client, did),
      createVault: async (key) => {
        const space = await spaces.createSpace<VaultSpace>(
          client.agent,
          software.mk.obsidian.space.main,
          // Nobody else can read the vault nor write in it.
          { skey: key, policy: personalspace.policy.$build({}) },
        );
        return space.uri;
      },
      openVault: (uri) =>
        new SpaceRemoteStore({
          space: openSpace(spaces, client, uri as VaultAddress),
          client,
          did,
        }),
    };
  };

  return {
    begin: async (account) => (await authenticator.begin(account)).href,
    finish: async (answer, linked) =>
      toSession(await authenticator.finish(answer, linked)),
    restore: async (did) => {
      const session = await authenticator.restore(did);
      return session && toSession(session);
    },
    signOut: () => authenticator.signOut(),
  };
}
