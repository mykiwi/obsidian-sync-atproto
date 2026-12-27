import type { FakeServer } from "./fake-remote.js";

/**
 * Give a server the keyring that every vault starts with.
 *
 * The engine never opens it: only its presence matters.
 *
 * @param server The server to fill.
 */
export async function seedKeyring(server: FakeServer): Promise<void> {
  await server.connect().createKeyring({
    v: 1,
    keyId: new Uint8Array(16),
    slots: [
      {
        kdf: { name: "hkdf-sha256", salt: new Uint8Array(16) },
        wrapped: new Uint8Array(60),
      },
    ],
    info: new Uint8Array(41),
  });
}
