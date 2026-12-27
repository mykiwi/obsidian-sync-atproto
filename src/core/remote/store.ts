import type { KeyringRecord } from "../format/keyring.js";

/**
 * The current head of a remote repository.
 */
export interface RemoteHead {
  /**
   * The revision identifier.
   */
  rev: string;

  /**
   * The LtHash state, when available.
   */
  data?: string;
}

/**
 * One remote write.
 */
export interface RemoteWrite {
  /**
   * The collection of the record.
   */
  collection: string;

  /**
   * The record key.
   */
  key: string;

  /**
   * The record bytes.
   */
  bytes: Uint8Array;

  /**
   * Whether to create or update.
   */
  create: boolean;
}

/**
 * The remote store: a Space, read and written at a low level.
 */
export interface RemoteStore {
  /**
   * Get the current head.
   *
   * @returns The current head.
   */
  getHead(): Promise<RemoteHead>;

  /**
   * List the operations since a revision.
   *
   * @param since The revision to start from.
   * @returns The operations, in order.
   */
  listOps(
    since: string,
  ): Promise<{ collection: string; key: string; cid: string }[]>;

  /**
   * Read a commit record.
   *
   * @param key The commit key to read.
   * @returns The sealed record bytes read.
   */
  getCommit(key: string): Promise<Uint8Array>;

  /**
   * Read a record pack.
   *
   * @param packId The pack identifier.
   * @returns The sealed pack bytes read.
   */
  getRecordPack(packId: string): Promise<Uint8Array>;

  /**
   * Read a blob pack.
   *
   * @param packId The pack identifier.
   * @returns The blob bytes read.
   */
  getBlobPack(packId: string): Promise<Uint8Array>;

  /**
   * Upload a blob.
   *
   * @param bytes The blob bytes to upload.
   * @returns The blob reference assigned.
   */
  uploadBlob(bytes: Uint8Array): Promise<string>;

  /**
   * Apply a batch of writes atomically.
   *
   * @param writes The writes to apply.
   */
  applyWrites(writes: RemoteWrite[]): Promise<void>;

  /**
   * Read the keyring.
   *
   * @returns The keyring record found, or `null`.
   */
  getKeyring(): Promise<KeyringRecord | null>;

  /**
   * Write the keyring.
   *
   * @param record The keyring record to write.
   * @param marker The generation marker key, when changing.
   */
  putKeyring(record: KeyringRecord, marker?: string): Promise<void>;
}

/**
 * The error for a record already existing on `create`.
 */
export class RecordAlreadyExists extends Error {}

/**
 * The error for a missing record.
 */
export class RecordNotFound extends Error {}

/**
 * The in-memory remote store used by the contract suite.
 *
 * It reproduces the rules of the PDS: `create` on an existing key fails,
 * batches are atomic, and the body is capped at 1 000 000 bytes.
 */
export class FakeRemoteStore implements RemoteStore {
  /**
   * The records, keyed by `collection/key`.
   */
  records = new Map<string, Uint8Array>();

  /**
   * The blobs, keyed by reference.
   */
  blobs = new Map<string, Uint8Array>();

  /**
   * The revision counter.
   */
  rev = 0;

  /**
   * The operation log, for `listOps`.
   */
  ops: { rev: number; collection: string; key: string; cid: string }[] = [];

  /**
   * Get the current head.
   *
   * @returns The current head.
   */
  async getHead(): Promise<RemoteHead> {
    return { rev: String(this.rev), data: `data-${this.rev}` };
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
    const from = Number(since);
    return this.ops
      .filter((op) => op.rev > from)
      .map((op) => ({ collection: op.collection, key: op.key, cid: op.cid }));
  }

  /**
   * Read a commit record.
   *
   * @param key The commit key to read.
   * @returns The sealed record bytes read.
   *
   * @throws {RecordNotFound} When the commit is absent.
   */
  async getCommit(key: string): Promise<Uint8Array> {
    const bytes = this.records.get(`dev.mykiwi.vault.commit/${key}`);
    if (!bytes) {
      throw new RecordNotFound(key);
    }
    return bytes;
  }

  /**
   * Read a record pack.
   *
   * @param packId The pack identifier.
   * @returns The sealed pack bytes read.
   *
   * @throws {RecordNotFound} When the pack is absent.
   */
  async getRecordPack(packId: string): Promise<Uint8Array> {
    const bytes = this.records.get(`dev.mykiwi.vault.pack/${packId}`);
    if (!bytes) {
      throw new RecordNotFound(packId);
    }
    return bytes;
  }

  /**
   * Read a blob pack.
   *
   * @param packId The pack identifier.
   * @returns The blob bytes read.
   *
   * @throws {RecordNotFound} When the blob is absent.
   */
  async getBlobPack(packId: string): Promise<Uint8Array> {
    const bytes = this.blobs.get(packId);
    if (!bytes) {
      throw new RecordNotFound(packId);
    }
    return bytes;
  }

  /**
   * Upload a blob.
   *
   * @param bytes The blob bytes to upload.
   * @returns The blob reference assigned.
   */
  async uploadBlob(bytes: Uint8Array): Promise<string> {
    const ref = `blob-${this.blobs.size + 1}`;
    this.blobs.set(ref, bytes);
    return ref;
  }

  /**
   * Apply a batch of writes atomically.
   *
   * @param writes The writes to apply.
   *
   * @throws {RecordAlreadyExists} When a `create` hits an existing key.
   * @throws {Error} When the body exceeds 1 000 000 bytes.
   */
  async applyWrites(writes: RemoteWrite[]): Promise<void> {
    const body = writes.reduce((sum, write) => sum + write.bytes.length, 0);
    if (body > 1_000_000) {
      throw new Error("Body exceeds 1 000 000 bytes.");
    }
    for (const write of writes) {
      if (
        write.create &&
        this.records.has(`${write.collection}/${write.key}`)
      ) {
        throw new RecordAlreadyExists(`${write.collection}/${write.key}`);
      }
    }
    this.rev += 1;
    for (const write of writes) {
      this.records.set(`${write.collection}/${write.key}`, write.bytes);
      this.ops.push({
        rev: this.rev,
        collection: write.collection,
        key: write.key,
        cid: `cid-${this.ops.length + 1}`,
      });
    }
  }

  /**
   * Read the keyring.
   *
   * @returns The keyring record found, or `null`.
   */
  async getKeyring(): Promise<KeyringRecord | null> {
    const bytes = this.records.get("dev.mykiwi.vault.keyring/self");
    if (!bytes) {
      return null;
    }
    return JSON.parse(new TextDecoder().decode(bytes)) as KeyringRecord;
  }

  /**
   * Write the keyring, with an optional generation marker.
   *
   * @param record The keyring record to write.
   * @param marker The generation marker key, when changing.
   *
   * @throws {RecordAlreadyExists} When the marker already exists.
   */
  async putKeyring(record: KeyringRecord, marker?: string): Promise<void> {
    const writes: RemoteWrite[] = [];
    if (marker) {
      writes.push({
        collection: "dev.mykiwi.vault.keyring",
        key: marker,
        bytes: new TextEncoder().encode("{}"),
        create: true,
      });
    }
    writes.push({
      collection: "dev.mykiwi.vault.keyring",
      key: "self",
      bytes: new TextEncoder().encode(JSON.stringify(record)),
      create: !this.records.has("dev.mykiwi.vault.keyring/self"),
    });
    await this.applyWrites(writes);
  }
}
