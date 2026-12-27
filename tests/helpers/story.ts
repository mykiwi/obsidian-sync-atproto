import { sha256 } from "@noble/hashes/sha2.js";
import type { MirrorCommit } from "../../src/core/contracts.js";
import { hex, utf8 } from "../../src/core/crypto/bytes.js";
import type { Change } from "../../src/core/format/commit.js";
import {
  FileGraph,
  type Version,
  type VersionNode,
} from "../../src/core/history/graph.js";
import { MemoryLocalStore } from "./memory-store.js";
import { SyncState } from "../../src/core/sync/state.js";

/**
 * Get the SHA-256 of a content.
 *
 * @param content The text or the bytes.
 * @returns The fingerprint, lower-case hex.
 */
export function hashOf(content: string | Uint8Array): string {
  return hex(sha256(typeof content === "string" ? utf8(content) : content));
}

/**
 * Get the key of a commit written at a small time.
 *
 * @param at The time, which also gives the order of the commits.
 * @returns The key, 28 hex characters.
 */
export function keyAt(at: number): string {
  return at.toString(16).padStart(12, "0") + "ab".repeat(8);
}

/**
 * What a version of a story says.
 */
export interface Scene {
  /**
   * The times of the versions that this one replaces.
   */
  after?: number[];

  /**
   * The path, `note.md` when absent.
   */
  path?: string;

  /**
   * The content, or `null` for a deletion.
   */
  content: string | Uint8Array | null;

  /**
   * The fields of the change that a test sets by itself.
   */
  more?: Partial<Change> & { refused?: string };
}

/**
 * The history of one file, told version by version.
 */
export class Story {
  /**
   * The versions told so far.
   */
  readonly versions: Version[] = [];

  /**
   * The contents of the versions, by SHA-256.
   */
  readonly contents = new Map<string, Uint8Array | null>();

  /**
   * Create a new story instance.
   *
   * @param file The file identifier.
   */
  constructor(readonly file = "f1".repeat(16)) {}

  /**
   * Add a version.
   *
   * @param at The time of its commit.
   * @param scene What the version says.
   * @returns The same story.
   */
  tell(at: number, scene: Scene): this {
    const { after = [], path = "note.md", content, more } = scene;
    const change: Change = {
      file: this.file,
      parents: after.map(keyAt),
      path,
      ...more,
    };
    if (content === null) {
      change.deleted = true;
    } else {
      const bytes = typeof content === "string" ? utf8(content) : content;
      change.hash = hashOf(bytes);
      change.size = bytes.length;
      change.chunks =
        bytes.length === 0 ? [] : [[change.hash.slice(0, 32), 0, bytes.length]];
      this.contents.set(change.hash, bytes);
    }
    this.versions.push({ commit: keyAt(at), change });
    return this;
  }

  /**
   * Get the history as a graph.
   *
   * @returns The graph of the versions told so far.
   */
  graph(): FileGraph {
    return new FileGraph(this.versions);
  }

  /**
   * Get a version of the history.
   *
   * @param at The time of its commit.
   * @returns The node that holds it.
   */
  node(at: number): VersionNode {
    return this.graph().node(keyAt(at))!;
  }

  /**
   * Get the commits as the local state keeps them.
   *
   * @returns One commit by version.
   */
  commits(): MirrorCommit[] {
    return this.versions.map(({ commit, change }) => ({
      key: commit,
      cid: `cid-${commit}`,
      blobs: [],
      body: {
        v: 1,
        device: { id: "00".repeat(8), name: "Other" },
        at: parseInt(commit.slice(0, 12), 16),
        changes: [change],
      },
    }));
  }
}

/**
 * Get the local state of a device that received some stories.
 *
 * @param stories The histories of the files, each with its own commits.
 * @returns The state, loaded from a store.
 */
export async function stateWith(...stories: Story[]): Promise<SyncState> {
  const store = new MemoryLocalStore();
  await store.write(
    stories
      .flatMap((story) => story.commits())
      .map((value) => ({ table: "commits", key: value.key, value })),
  );
  return SyncState.load(store);
}
