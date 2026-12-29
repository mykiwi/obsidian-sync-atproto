import type { OAuthClientMetadataInput } from "@atproto/oauth-client-browser";
import { AUTH_SCOPE } from "./scope.js";

// The build replaces these names by their values. Each one can be missing, as
// in the tests, so nothing reads them without checking first.

/**
 * Indicates if the build is a release.
 */
declare const BUILD_RELEASE: boolean | undefined;

/**
 * The address of the folder that holds the two hosted files.
 */
declare const BUILD_OAUTH_SITE_URL: string | undefined;

/**
 * The service that finds the account of a handle.
 */
declare const BUILD_HANDLE_RESOLVER: string | undefined;

/**
 * The directory of accounts that replaces the public one.
 */
declare const BUILD_PLC_DIRECTORY_URL: string | undefined;

/**
 * Indicates if servers without TLS are accepted.
 */
declare const BUILD_ALLOW_HTTP: boolean | undefined;

/**
 * The action of the links that come back to Obsidian, `obsidian://<action>`.
 */
export const RETURN_ACTION = "atproto-oauth";

/**
 * The only parameters that the return page hands over.
 *
 * The page has its own copy, in `oauth/callback.js`. A test compares them.
 */
export const RETURN_PARAMETERS = [
  "state",
  "iss",
  "code",
  "error",
  "error_description",
];

/**
 * The address of the return page when none is hosted.
 */
export const LOCAL_RETURN_URL = "http://127.0.0.1:43117/callback";

/**
 * The service that finds the account of a handle, unless told otherwise.
 */
const DEFAULT_HANDLE_RESOLVER = "https://bsky.social";

/**
 * What the build says of the sign-in.
 */
export interface AuthBuild {
  /**
   * Indicates if the build is a release.
   */
  release: boolean;

  /**
   * The address of the folder that holds the two hosted files.
   */
  siteUrl?: string;

  /**
   * The service that finds the account of a handle.
   */
  handleResolver?: string;

  /**
   * The directory of accounts that replaces the public one.
   */
  plcDirectoryUrl?: string;

  /**
   * Indicates if servers without TLS are accepted.
   */
  allowHttp?: boolean;
}

/**
 * The settings of the sign-in.
 */
export interface AuthConfig {
  /**
   * The identifier of the client, which is an address.
   */
  clientId: string;

  /**
   * The page that the server sends the user back to.
   */
  redirectUri: string;

  /**
   * The service that finds the account of a handle, and so sees that handle.
   */
  handleResolver: string;

  /**
   * The directory of accounts that replaces the public one.
   */
  plcDirectoryUrl?: string;

  /**
   * Indicates if servers without TLS are accepted.
   */
  allowHttp?: boolean;
}

/**
 * Read the values that the build left in the code.
 *
 * @returns The values, those of a development build when there are none.
 */
function readBuild(): AuthBuild {
  return {
    release: typeof BUILD_RELEASE === "undefined" ? false : BUILD_RELEASE,
    siteUrl:
      typeof BUILD_OAUTH_SITE_URL === "undefined"
        ? undefined
        : BUILD_OAUTH_SITE_URL,
    handleResolver:
      typeof BUILD_HANDLE_RESOLVER === "undefined"
        ? undefined
        : BUILD_HANDLE_RESOLVER,
    plcDirectoryUrl:
      typeof BUILD_PLC_DIRECTORY_URL === "undefined"
        ? undefined
        : BUILD_PLC_DIRECTORY_URL,
    allowHttp:
      typeof BUILD_ALLOW_HTTP === "undefined" ? undefined : BUILD_ALLOW_HTTP,
  };
}

/**
 * Check the address of the hosted files.
 *
 * @param address The address given to the build.
 * @returns The address, without a slash at the end.
 *
 * @throws {Error} When a server would refuse a client at this address.
 */
function siteAddress(address: string): string {
  const url = new URL(address);
  if (url.protocol !== "https:" || url.href !== url.origin + url.pathname) {
    throw new Error(
      `The address of the sign-in pages must be a plain https address: ${address}`,
    );
  }
  return url.href.replace(/\/+$/, "");
}

/**
 * Create the settings of the sign-in for a build.
 *
 * @param build What the build says. An empty text counts as nothing.
 * @returns The settings.
 *
 * @throws {Error} When a release accepts servers without TLS, another
 * directory of accounts, or pages at an address that no server accepts.
 */
export function createAuthConfig(build: AuthBuild): AuthConfig {
  const handleResolver = build.handleResolver || DEFAULT_HANDLE_RESOLVER;
  if (build.release) {
    if (build.allowHttp || !handleResolver.startsWith("https://")) {
      throw new Error("A release only talks to servers over TLS.");
    }
    if (build.plcDirectoryUrl) {
      throw new Error("A release only trusts the public account directory.");
    }
  }
  const rest = {
    handleResolver,
    plcDirectoryUrl: build.plcDirectoryUrl || undefined,
    allowHttp: build.allowHttp,
  };
  if (build.siteUrl) {
    const site = siteAddress(build.siteUrl);
    return {
      clientId: `${site}/client-metadata.json`,
      // A folder: some hosts redirect the addresses that end with .html.
      redirectUri: `${site}/callback/`,
      ...rest,
    };
  }
  // Every server knows this client without any hosted file: its identifier
  // holds what the file would say.
  const query = new URLSearchParams({
    redirect_uri: LOCAL_RETURN_URL,
    scope: AUTH_SCOPE,
  });
  return {
    clientId: `http://localhost?${query.toString()}`,
    redirectUri: LOCAL_RETURN_URL,
    ...rest,
  };
}

/**
 * Determine if the user has to paste the link by hand.
 *
 * @param config The settings of the sign-in.
 * @returns Whether no hosted page can bring the user back to Obsidian.
 */
export function needsPastedLink(config: AuthConfig): boolean {
  return config.redirectUri === LOCAL_RETURN_URL;
}

/**
 * Describe the client to the servers.
 *
 * The hosted file, `oauth/client-metadata.json`, must say the same, because a
 * server refuses a request that differs from it. A test compares them.
 *
 * @param config The settings of the sign-in.
 * @returns The description, ready to be written as JSON.
 */
export function clientMetadata(config: AuthConfig): OAuthClientMetadataInput {
  const local = needsPastedLink(config);
  return {
    client_id: config.clientId,
    client_name: "Obsidian sync AT Protocol",
    ...(local ? {} : { client_uri: new URL(".", config.clientId).href }),
    redirect_uris: [config.redirectUri],
    scope: AUTH_SCOPE,
    application_type: local ? "native" : "web",
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
    dpop_bound_access_tokens: true,
  };
}

/**
 * The settings of this build.
 *
 * They are made when the plugin loads, so that a release with a forbidden
 * setting fails the check of the bundle.
 */
export const AUTH_CONFIG = createAuthConfig(readBuild());
