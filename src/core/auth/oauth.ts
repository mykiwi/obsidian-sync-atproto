import { OAuthClient } from "@atproto/oauth-client";
 
import { BrowserRuntimeImplementation } from "@atproto/oauth-client-browser/dist/browser-runtime-implementation.js";
import type { InternalStateData, Session } from "@atproto/oauth-client";
import type { LocalStore } from "../store/local.js";

/**
 * The OAuth scope of the vault.
 */
export const OAUTH_SCOPE =
  "atproto space:dev.mykiwi.vault.space?authority=*&manage=create&manage=update blob:*/*";

/**
 * A simple store backed by a LocalStore, namespaced by vault.
 */
export class NamespacedStore<K extends string, V> {
  /**
   * The local store.
   */
  readonly local: LocalStore;

  /**
   * The namespace.
   */
  readonly namespace: string;

  /**
   * Create a namespaced store instance.
   *
   * @param local The local store.
   * @param namespace The namespace.
   */
  constructor(local: LocalStore, namespace: string) {
    this.local = local;
    this.namespace = namespace;
  }

  /**
   * Load a value.
   *
   * @param key The key.
   * @returns The value, or `undefined`.
   */
  async get(key: K): Promise<V | undefined> {
    const raw = await this.local.get(`${this.namespace}:${key}`);
    return raw ? (JSON.parse(raw) as V) : undefined;
  }

  /**
   * Save a value.
   *
   * @param key The key.
   * @param value The value.
   */
  async set(key: K, value: V): Promise<void> {
    await this.local.set(`${this.namespace}:${key}`, JSON.stringify(value));
  }

  /**
   * Delete a value.
   *
   * @param key The key.
   */
  async del(key: K): Promise<void> {
    await this.local.remove(`${this.namespace}:${key}`);
  }
}

/**
 * Build the base OAuth client for a vault.
 *
 * @param local The local store.
 * @param vaultId The vault identifier.
 * @param clientId The client identifier URL.
 * @returns The client.
 */
export function buildOAuthClient(
  local: LocalStore,
  vaultId: string,
  clientId: string,
): OAuthClient {
  return new OAuthClient({
    responseMode: "query",
    clientMetadata: {
      client_id: clientId,
      client_name: "AT Protocol vault",
      redirect_uris: ["https://mykiwi.dev/atproto/callback"],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      scope: OAUTH_SCOPE,
      token_endpoint_auth_method: "none",
    },
    stateStore: new NamespacedStore<string, InternalStateData>(
      local,
      `oauth:${vaultId}:state`,
    ),
    sessionStore: new NamespacedStore<string, Session>(
      local,
      `oauth:${vaultId}:session`,
    ),
    runtimeImplementation: new BrowserRuntimeImplementation(),
    fetch: globalThis.fetch,
    safeFetch: globalThis.fetch,
    allowHttp: true,
  });
}

/**
 * The session state.
 */
export type SessionState = "connected" | "expired" | "disconnected";
