import { type NsidString, parseCid } from "@atproto/lex";
import { RepoCommit } from "@atproto/space";
import type { Collection } from "../contracts.js";
import { hex } from "../crypto/bytes.js";
import { COMMIT_NSID, KEYRING_NSID, PACK_NSID } from "../format/nsid.js";

/**
 * The full name of each collection, as the server knows it.
 */
export const COLLECTION_NSIDS = {
  commit: COMMIT_NSID,
  pack: PACK_NSID,
  keyring: KEYRING_NSID,
} as Record<Collection, NsidString>;

/**
 * The hash of a set of records, that the server also publishes in its head.
 *
 * It depends on the current records only, and not on their order nor on the
 * ones that were removed. When it equals the digest of a head, the local keys
 * and content identifiers are the ones of the server.
 */
export class RecordSetHash {
  /**
   * The running hash.
   */
  readonly #commit: RepoCommit;

  /**
   * Create a new record set hash instance.
   *
   * @param state The saved state, or nothing for an empty set.
   */
  constructor(state?: Uint8Array) {
    this.#commit = RepoCommit.fromState(state);
  }

  /**
   * Add a record.
   *
   * @param collection The collection it belongs to.
   * @param key The name it has in the collection.
   * @param cid The content identifier of the record.
   */
  add(collection: Collection, key: string, cid: string): void {
    this.#commit.add(COLLECTION_NSIDS[collection], key, parseCid(cid));
  }

  /**
   * Remove a record that was added before.
   *
   * @param collection The collection it belongs to.
   * @param key The name it has in the collection.
   * @param cid The content identifier that the record had.
   */
  remove(collection: Collection, key: string, cid: string): void {
    this.#commit.remove(COLLECTION_NSIDS[collection], key, parseCid(cid));
  }

  /**
   * Get the digest to compare with the one of a head.
   *
   * @returns The digest in lower-case hex.
   */
  digest(): string {
    return hex(this.#commit.setHash.digest());
  }

  /**
   * Get the state to save, from which the hash can go on.
   *
   * @returns A copy of the state.
   */
  state(): Uint8Array {
    return this.#commit.setHash.state();
  }
}
