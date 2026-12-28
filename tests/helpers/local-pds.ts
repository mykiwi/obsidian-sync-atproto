import { TestNetworkNoAppView } from "@atproto/dev-env";
import { Client, type DidString } from "@atproto/lex";
import { PasswordSession } from "@atproto/lex-password-session";
import { personalspace, type SpaceClient, Spaces } from "@atproto/lex-space";
import {
  SpaceRemoteStore,
  type VaultSpace,
} from "../../src/core/remote/space.js";
import { software } from "../../src/core/lexicons/index.js";

/**
 * An account of the local server.
 */
export interface Account {
  /**
   * The handle to sign in with.
   */
  handle: string;

  /**
   * The secret that `createAccount` derived from the name.
   */
  password: string;
}

/**
 * A device: its own session of an account, and nothing shared with another.
 */
export interface Device {
  /**
   * The client of the session.
   */
  client: Client;

  /**
   * The account of the session.
   */
  did: DidString;

  /**
   * The access to the Spaces.
   */
  spaces: Spaces;
}

/**
 * Start a server on this machine, with the settings of the reference one.
 *
 * @param options The settings to change.
 * @param options.rateLimits Whether the server counts the requests.
 * @returns The network, which the caller has to close.
 */
export function startPds(
  options: { rateLimits?: boolean } = {},
): Promise<TestNetworkNoAppView> {
  return TestNetworkNoAppView.create({
    pds: { rateLimitsEnabled: options.rateLimits ?? false },
  });
}

/**
 * Register someone on the local server.
 *
 * @param network The local network.
 * @param name The name of the account, unique on this network.
 * @returns What a device needs to sign in.
 *
 * @throws {Error} When the server refuses the account.
 */
export async function createAccount(
  network: TestNetworkNoAppView,
  name: string,
): Promise<Account> {
  const account = { handle: `${name}.test`, password: `${name}-password` };
  const response = await fetch(
    `${network.pds.url}/xrpc/com.atproto.server.createAccount`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...account, email: `${name}@example.com` }),
    },
  );
  if (!response.ok) {
    throw new Error(
      `createAccount: ${response.status} ${await response.text()}`,
    );
  }
  return account;
}

/**
 * Sign a new device in.
 *
 * @param network The local network.
 * @param account The account to use.
 * @param send The way to send requests, so that a test can break it.
 * @returns The device.
 */
export async function signIn(
  network: TestNetworkNoAppView,
  account: Account,
  send: typeof fetch = fetch,
): Promise<Device> {
  const session = await PasswordSession.login({
    service: network.pds.url,
    identifier: account.handle,
    password: account.password,
    fetch: send,
  });
  const client = new Client(session);
  const spaces = new Spaces({
    fetch: send,
    safeFetch: send,
    plcDirectoryUrl: network.plc.url,
  });
  return { client, did: client.assertDid, spaces };
}

/**
 * Create the Space of a new vault.
 *
 * @param device The device that creates it.
 * @param key The key of the Space, unique for this account.
 * @returns The Space, whose address another device can open.
 */
export function createVault(
  device: Device,
  key: string,
): Promise<SpaceClient<VaultSpace>> {
  return device.spaces.createSpace(
    device.client.agent,
    software.mk.obsidian.space.main,
    { skey: key, policy: personalspace.policy.$build({}) },
  );
}

/**
 * Delete the Space of a vault.
 *
 * @param device The device of the owner.
 * @param uri The address of the Space.
 *
 * @throws {Error} When the server refuses.
 */
export async function deleteVault(
  device: Device,
  uri: SpaceClient<VaultSpace>["uri"],
): Promise<void> {
  const response = await device.client.agent.fetchHandler(
    "/xrpc/com.atproto.space.deleteSpace",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ space: uri }),
    },
  );
  if (!response.ok) {
    throw new Error(`deleteSpace: ${response.status} ${await response.text()}`);
  }
}

/**
 * Open the remote store of a vault that exists.
 *
 * @param device The device that opens it.
 * @param uri The address of its Space.
 * @returns The store.
 */
export function openVault(
  device: Device,
  uri: SpaceClient<VaultSpace>["uri"],
): SpaceRemoteStore {
  const { client, did } = device;
  const space = device.spaces.openSpace(software.mk.obsidian.space.main, uri, {
    agent: client.agent,
  });
  return new SpaceRemoteStore({ space, client, did });
}
