import type { SpaceClient } from "@atproto/lex-space";
import { dev } from "../../lexicons/index.js";
import type { Main as VaultCommit } from "../../lexicons/dev/mykiwi/vault/commit.defs.js";
import type { Main as VaultPack } from "../../lexicons/dev/mykiwi/vault/pack.defs.js";
import type { Main as VaultKeyring } from "../../lexicons/dev/mykiwi/vault/keyring.defs.js";
import { Client } from "@atproto/lex";
import type { KeyringRecord } from "../format/keyring.js";
import { COMMIT_NSID, KEYRING_NSID, PACK_NSID } from "../format/nsid.js";
import type { RemoteHead, RemoteStore, RemoteWrite } from "./store.js";

/**
 * The type of the vault Space.
 */
export type VaultSpace = typeof dev.mykiwi.vault.space.main;

/**
 * The remote store backed by a real Space.
 *
 * Reads go through `getLatestCommit`, `listRepoOps` with `excludeValues`
 * and `getRecord`, never `pullRepo`.
 */
export class SpaceRemoteStore implements RemoteStore {
  /**
   * The opened Space.
   */
  readonly space: SpaceClient<VaultSpace>;

  /**
   * The client, for blob uploads.
   */
  readonly client: Client;

  /**
   * Create a new Space remote store instance.
   *
   * @param space The opened Space.
   * @param client The client, for blob uploads.
   */
  constructor(space: SpaceClient<VaultSpace>, client: Client) {
    this.space = space;
    this.client = client;
  }

  /**
   * Get the current head.
   *
   * @returns The current head.
   *
   * @throws {Error} When the request fails.
   */
  async getHead(): Promise<RemoteHead> {
    let data;
    try {
      const response = await this.space.getLatestCommit({
        repo: this.space.ref.spaceDid,
      });
      data = response.body;
    } catch (error) {
      if (
        (error as { name?: string }).name === "RepoNotFound" ||
        (error as { error?: string }).error === "RepoNotFound"
      ) {
        return { rev: "" };
      }
      throw error;
    }
    return {
      rev: data.commit.rev,
      data: data.commit.data as unknown as string,
    };
  }

  /**
   * List the operations since a revision.
   *
   * @param since The revision to start from.
   * @returns The operations recorded after `since`.
   */
  async listOps(
    since: string,
  ): Promise<{ collection: string; key: string; cid: string }[]> {
    const out: { collection: string; key: string; cid: string }[] = [];
    let cursor: string | undefined;
    do {
      const { body: data } = await this.space.listRepoOps({
        repo: this.space.ref.spaceDid,
        ...(since ? { since } : {}),
        excludeValues: true,
        limit: 1000,
        cursor,
      });
      for (const op of data.ops) {
        out.push({
          collection: op.collection,
          key: op.rkey,
          cid: op.cid as string,
        });
      }
      cursor = data.cursor ?? undefined;
    } while (cursor);
    return out;
  }

  /**
   * Read a commit record.
   *
   * @param key The commit key to read.
   * @returns The sealed record bytes read.
   */
  async getCommit(key: string): Promise<Uint8Array> {
    const { body: data } = await this.space.getRecord(COMMIT_NSID, key, {
      repo: this.space.ref.spaceDid,
    });
    return data.value.body as Uint8Array;
  }

  /**
   * Read a record pack.
   *
   * @param packId The pack identifier.
   * @returns The sealed pack bytes read.
   */
  async getRecordPack(packId: string): Promise<Uint8Array> {
    const { body: data } = await this.space.getRecord(PACK_NSID, packId, {
      repo: this.space.ref.spaceDid,
    });
    return data.value.data as Uint8Array;
  }

  /**
   * Read a blob pack.
   *
   * @param packId The pack identifier.
   * @returns The blob bytes read.
   */
  async getBlobPack(packId: string): Promise<Uint8Array> {
    const { body: data } = await this.space.getBlob({
      repo: this.space.ref.spaceDid,
      cid: packId,
    });
    return data;
  }

  /**
   * Upload a blob.
   *
   * @param bytes The blob bytes to upload.
   * @returns The blob reference assigned.
   */
  async uploadBlob(bytes: Uint8Array): Promise<string> {
    const { body: data } = await this.client.uploadBlob(bytes);
    return (data.blob as unknown as { toString: () => string }).toString();
  }

  /**
   * Apply a batch of writes atomically.
   *
   * @param writes The writes to apply.
   */
  async applyWrites(writes: RemoteWrite[]): Promise<void> {
    await this.space.applyWrites((op) =>
      writes.map((write) => {
        const record =
          write.collection === COMMIT_NSID
            ? ({ $type: COMMIT_NSID, v: 1, body: write.bytes } as VaultCommit)
            : write.collection === PACK_NSID
              ? ({ $type: PACK_NSID, v: 1, data: write.bytes } as VaultPack)
              : ({
                  $type: KEYRING_NSID,
                  v: 1,
                  keyId: write.bytes,
                  slots: [],
                  info: write.bytes,
                } as VaultKeyring);
        return write.create
          ? op.create(record as never, { rkey: write.key as never })
          : op.update(record as never, { rkey: write.key as never });
      }),
    );
  }

  /**
   * Read the keyring.
   *
   * @returns The keyring record found, or `null`.
   */
  async getKeyring(): Promise<KeyringRecord | null> {
    try {
      const { body: data } = await this.space.getRecord(KEYRING_NSID, "self", {
        repo: this.space.ref.spaceDid,
      });
      return data.value as unknown as KeyringRecord;
    } catch {
      return null;
    }
  }

  /**
   * Write the keyring, with an optional generation marker.
   *
   * @param record The keyring record to write.
   * @param marker The generation marker key, when changing.
   */
  async putKeyring(record: KeyringRecord, marker?: string): Promise<void> {
    const exists = (await this.getKeyring()) !== null;
    await this.space.applyWrites((op) => {
      const writes = [];
      if (marker) {
        writes.push(op.create(record as never, { rkey: marker as never }));
      }
      writes.push(
        exists
          ? op.update(record as never, { rkey: "self" as never })
          : op.create(record as never, { rkey: "self" as never }),
      );
      return writes;
    });
  }
}
