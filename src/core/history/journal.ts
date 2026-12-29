import type { MirrorCommit, StoredBlob } from "../contracts.js";
import {
  type Change,
  type Chunk,
  lengthOf,
  type Part,
} from "../format/commit.js";
import { compare, FileGraph, type Version } from "./graph.js";

/**
 * A version together with the file it belongs to.
 */
export interface FileVersion extends Version {
  /**
   * The file identifier.
   */
  file: string;
}

/**
 * Where a content is: after some parts if there are any, then in some chunks.
 */
export interface Place {
  /**
   * The commit key of the last part.
   */
  after?: string;

  /**
   * The chunks that follow the parts.
   */
  chunks: Chunk[];
}

/**
 * The test that says if a pack can be read.
 */
type Usable = (packId: string) => boolean;

/**
 * Get the name of a part, for the writer that looks for it.
 *
 * @param after The commit key of the part before it, if any.
 * @param hash The SHA-256 of its bytes.
 * @returns The key of the part in `partNames`.
 */
function partName(after: string | undefined, hash: string): string {
  return `${after ?? ""} ${hash}`;
}

/**
 * Everything the received commits say, ready to be searched.
 */
export class Journal {
  /**
   * The commits, by key.
   */
  readonly commits = new Map<string, MirrorCommit>();

  /**
   * The versions of each file.
   */
  private readonly files = new Map<string, Version[]>();

  /**
   * The graphs already built, by file.
   */
  private readonly graphs = new Map<string, FileGraph>();

  /**
   * The versions that hold each content.
   */
  private readonly contents = new Map<string, FileVersion[]>();

  /**
   * The files that had each path.
   */
  private readonly paths = new Map<string, Set<string>>();

  /**
   * The paths of the files, by their form in lower case.
   */
  private readonly likePaths = new Map<string, string[]>();

  /**
   * The blob that holds each pack stored as a blob.
   */
  private readonly blobs = new Map<string, StoredBlob>();

  /**
   * The parts of the large contents, by commit key.
   */
  private readonly parts = new Map<string, Part>();

  /**
   * The commit keys of the parts that have each name.
   */
  private readonly partNames = new Map<string, string[]>();

  /**
   * The chunks of the contents that start with parts, once put together. A
   * file of 100 GB has 50,000 of them, and every cycle asks for them.
   */
  private readonly wholes = new WeakMap<Change, Chunk[]>();

  /**
   * Add a commit.
   *
   * @param commit The commit, opened and validated.
   */
  add(commit: MirrorCommit): void {
    if (this.commits.has(commit.key)) {
      return;
    }
    this.commits.set(commit.key, commit);
    for (const [packId, position] of Object.entries(
      commit.body.blobPacks ?? {},
    )) {
      const blob = commit.blobs[position];
      if (blob) {
        this.blobs.set(packId, blob);
      }
    }
    const { part } = commit.body;
    if (part) {
      this.parts.set(commit.key, part);
      const name = partName(part.after, part.hash);
      const same = this.partNames.get(name);
      if (same) {
        same.push(commit.key);
      } else {
        this.partNames.set(name, [commit.key]);
      }
    }
    for (const change of commit.body.changes) {
      const version = { commit: commit.key, change, file: change.file };
      const versions = this.files.get(change.file);
      if (versions) {
        versions.push(version);
      } else {
        this.files.set(change.file, [version]);
      }
      this.graphs.delete(change.file);
      if (change.refused !== undefined) {
        continue;
      }
      const had = this.paths.get(change.path);
      if (had) {
        had.add(change.file);
      } else {
        this.paths.set(change.path, new Set([change.file]));
        const folded = change.path.toLowerCase();
        const like = this.likePaths.get(folded);
        if (like) {
          like.push(change.path);
        } else {
          this.likePaths.set(folded, [change.path]);
        }
      }
      if (change.hash !== undefined && change.deleted !== true) {
        const same = this.contents.get(change.hash);
        if (same) {
          same.push(version);
        } else {
          this.contents.set(change.hash, [version]);
        }
      }
    }
  }

  /**
   * Get the identifiers of every file, deleted ones included.
   *
   * @returns The file identifiers.
   */
  fileIds(): IterableIterator<string> {
    return this.files.keys();
  }

  /**
   * Get the history of a file.
   *
   * @param file The file identifier.
   * @returns The graph, or `undefined` for an unknown file.
   */
  graph(file: string): FileGraph | undefined {
    const known = this.graphs.get(file);
    if (known) {
      return known;
    }
    const versions = this.files.get(file);
    if (!versions) {
      return undefined;
    }
    const graph = new FileGraph(versions);
    this.graphs.set(file, graph);
    return graph;
  }

  /**
   * Get the files that have or had a path.
   *
   * @param path The path to look for.
   * @returns The file identifiers.
   */
  filesAt(path: string): string[] {
    return [...(this.paths.get(path) ?? [])];
  }

  /**
   * Get the paths that a file had, and that differ from another one only by
   * case.
   *
   * @param path The path to compare.
   * @returns The paths, this one included when a file had it.
   */
  pathsLike(path: string): readonly string[] {
    return this.likePaths.get(path.toLowerCase()) ?? [];
  }

  /**
   * Get the versions that hold a content, the most recent first.
   *
   * @param hash The SHA-256 of the content.
   * @returns The matching versions, each one with its file.
   */
  versionsWith(hash: string): FileVersion[] {
    return [...(this.contents.get(hash) ?? [])].sort((a, b) =>
      compare(b.commit, a.commit),
    );
  }

  /**
   * Find the chunks of a content that can still be read.
   *
   * @param hash The SHA-256 of the content.
   * @param usable The test that says if a pack can be read.
   * @returns All the chunks, or `null` when no usable version has the content.
   */
  chunksOf(hash: string, usable: Usable): Chunk[] | null {
    const change = this.usableChange(hash, usable);
    return change && this.chunksIn(change);
  }

  /**
   * Find the place of a content that can still be read, to cite it again.
   *
   * @param hash The SHA-256 of the content.
   * @param usable The test that says if a pack can be read.
   * @returns The place, or `null` when no usable version has the content.
   */
  placeOf(hash: string, usable: Usable): Place | null {
    const change = this.usableChange(hash, usable);
    return (
      change && {
        ...(change.after === undefined ? {} : { after: change.after }),
        chunks: change.chunks!,
      }
    );
  }

  /**
   * Find a version whose content can be read.
   *
   * @param hash The SHA-256 of the content.
   * @param usable The test that says if a pack can be read.
   * @returns The change, or `null` when no usable version has the content.
   */
  private usableChange(hash: string, usable: Usable): Change | null {
    for (const { change } of this.contents.get(hash) ?? []) {
      if (this.chunksIn(change)?.every(([packId]) => usable(packId))) {
        return change;
      }
    }
    return null;
  }

  /**
   * Put together the chunks that make the content of a version.
   *
   * @param change The version, which is not a deletion.
   * @returns All the chunks, or `null` when a part is missing or wrong.
   */
  chunksIn(change: Change): Chunk[] | null {
    const { after, chunks = [], size } = change;
    if (after === undefined) {
      return chunks;
    }
    const known = this.wholes.get(change);
    if (known) {
      return known;
    }
    const chain = this.chainOf(after);
    if (!chain) {
      return null;
    }
    const whole = [...chain.map(([, part]) => part.chunks), chunks].flat();
    if (lengthOf(whole) !== size) {
      return null;
    }
    // A commit never changes: what is whole stays whole.
    this.wholes.set(change, whole);
    return whole;
  }

  /**
   * List the parts that lead to one of them.
   *
   * @param last The commit key of the last part.
   * @returns The parts with their commit keys, in the order of the content, or
   *   `null` when one of them is missing.
   */
  chainOf(last: string): [key: string, part: Part][] | null {
    const chain: [string, Part][] = [];
    // Each part names an earlier commit, so this ends.
    for (let key: string | undefined = last; key !== undefined;) {
      const part: Part | undefined = this.parts.get(key);
      if (!part) {
        return null;
      }
      chain.push([key, part]);
      key = part.after;
    }
    return chain.reverse();
  }

  /**
   * Find a part that a new version can cite.
   *
   * @param after The commit key of the part before it, if any.
   * @param hash The SHA-256 of its bytes.
   * @param usable The test that says if a pack can be read.
   * @returns The commit key of the part, or `null` when the bytes have to be
   *   sent.
   */
  partAfter(
    after: string | undefined,
    hash: string,
    usable: Usable,
  ): string | null {
    const keys = this.partNames.get(partName(after, hash)) ?? [];
    return keys.find((key) => this.isWhole(key, usable)) ?? null;
  }

  /**
   * Determine if a part and the ones before it can be read.
   *
   * @param last The commit key of the last part.
   * @param usable The test that says if a pack can be read.
   * @returns Whether a version can cite it.
   */
  isWhole(last: string, usable: Usable): boolean {
    return (
      this.chainOf(last)?.every(([, { chunks }]) =>
        chunks.every(([packId]) => usable(packId)),
      ) === true
    );
  }

  /**
   * List the parts that a commit names, and that no reception brought.
   *
   * @returns The commit keys, without duplicates.
   */
  missingParts(): string[] {
    const missing = new Set<string>();
    for (const { body } of this.commits.values()) {
      for (const { after } of [...body.changes, body.part ?? {}]) {
        if (after !== undefined && !this.commits.has(after)) {
          missing.add(after);
        }
      }
    }
    return [...missing];
  }

  /**
   * Get the blob that holds a pack.
   *
   * @param packId The pack identifier.
   * @returns The reference, or `undefined` for a pack stored as a record.
   */
  blobOf(packId: string): StoredBlob | undefined {
    return this.blobs.get(packId);
  }
}
