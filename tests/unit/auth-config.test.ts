import {
  oauthClientMetadataSchema,
  parseAtprotoLoopbackClientId,
} from "@atproto/oauth-client-browser";
import { describe, expect, test } from "vitest";
import {
  AUTH_CONFIG,
  clientMetadata,
  createAuthConfig,
  needsPastedLink,
} from "../../src/core/auth/config.js";
import { AUTH_SCOPE, grantsSpaces } from "../../src/core/auth/scope.js";

/**
 * A folder that holds the two hosted files.
 */
const SITE = "https://vault.example.org/sign-in";

describe("a development build", () => {
  test("needs no hosted file, and asks for the link", () => {
    const config = createAuthConfig({ release: false });
    expect(config).toEqual(AUTH_CONFIG);
    expect(config.redirectUri).toBe("http://127.0.0.1:43117/callback");
    expect(config.handleResolver).toBe("https://bsky.social");
    expect(needsPastedLink(config)).toBe(true);
    // The server reads the client from this address alone.
    expect(parseAtprotoLoopbackClientId(config.clientId)).toEqual({
      scope: AUTH_SCOPE,
      redirect_uris: [config.redirectUri],
    });
  });

  test("can use a local server for everything", () => {
    const local = {
      handleResolver: "http://localhost:2583",
      plcDirectoryUrl: "http://localhost:2582",
      allowHttp: true,
    };
    const config = createAuthConfig({ release: false, ...local });
    expect(config).toMatchObject(local);
  });

  test("can sign in to a local server through the hosted pages", () => {
    const local = {
      plcDirectoryUrl: "http://localhost:2582",
      allowHttp: true,
    };
    const config = createAuthConfig({
      release: false,
      siteUrl: SITE,
      ...local,
    });
    expect(config).toMatchObject({
      ...local,
      clientId: `${SITE}/client-metadata.json`,
      redirectUri: `${SITE}/callback/`,
    });
  });
});

describe("a release", () => {
  test("uses the hosted files, at whatever depth", () => {
    for (const siteUrl of [SITE, `${SITE}/`]) {
      const config = createAuthConfig({ release: true, siteUrl });
      expect(config).toEqual({
        clientId: `${SITE}/client-metadata.json`,
        redirectUri: `${SITE}/callback/`,
        handleResolver: "https://bsky.social",
      });
      expect(needsPastedLink(config)).toBe(false);
    }
    const root = createAuthConfig({
      release: true,
      siteUrl: "https://vault.example.org",
    });
    expect(root.clientId).toBe(
      "https://vault.example.org/client-metadata.json",
    );
  });

  test("works as a development build does when no page is hosted", () => {
    const config = createAuthConfig({
      release: true,
      siteUrl: "",
      handleResolver: "",
      plcDirectoryUrl: "",
      allowHttp: false,
    });
    expect(needsPastedLink(config)).toBe(true);
    expect(config.clientId).toBe(AUTH_CONFIG.clientId);
    expect(config.plcDirectoryUrl).toBeUndefined();
    expect(config.allowHttp).toBeFalsy();
  });

  test.each([
    ["servers without TLS", { allowHttp: true }, /TLS/],
    [
      "a handle service without TLS",
      { handleResolver: "http://localhost:2583" },
      /TLS/,
    ],
    [
      "another account directory",
      { plcDirectoryUrl: "https://plc.example.org" },
      /directory/,
    ],
    ["pages without TLS", { siteUrl: "http://vault.example.org" }, /https/],
    ["pages with a query", { siteUrl: `${SITE}?a=b` }, /https/],
  ])("refuses %s", (_, build, message) => {
    for (const siteUrl of [undefined, SITE]) {
      expect(() =>
        createAuthConfig({ release: true, siteUrl, ...build }),
      ).toThrow(message);
    }
  });
});

describe("the description of the client", () => {
  test("is valid, and asks for the same rights in both forms", () => {
    const hosted = clientMetadata(
      createAuthConfig({ release: true, siteUrl: SITE }),
    );
    expect(oauthClientMetadataSchema.parse(hosted)).toMatchObject({
      client_id: `${SITE}/client-metadata.json`,
      // A server refuses an address that is not above the one of the client.
      client_uri: `${SITE}/`,
      redirect_uris: [`${SITE}/callback/`],
      application_type: "web",
      scope: AUTH_SCOPE,
    });
    const local = clientMetadata(AUTH_CONFIG);
    expect(oauthClientMetadataSchema.parse(local)).toMatchObject({
      application_type: "native",
      scope: AUTH_SCOPE,
    });
  });
});

describe("the rights", () => {
  test("never include a deletion, nor a change of a commit or a pack", () => {
    expect(AUTH_SCOPE).not.toMatch(/delete|\*/);
    const [, journal, keyring] = AUTH_SCOPE.split(" ");
    expect(journal).not.toContain("update");
    expect(keyring).not.toMatch(/commit|pack|manage/);
  });

  test("are missing when the server only gives an account", () => {
    expect(grantsSpaces(AUTH_SCOPE)).toBe(true);
    expect(grantsSpaces("atproto blob:application/octet-stream")).toBe(false);
    expect(grantsSpaces("atproto space:com.example.other?manage=create")).toBe(
      false,
    );
    expect(grantsSpaces("")).toBe(false);
  });
});
