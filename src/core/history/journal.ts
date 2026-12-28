import type { MirrorCommit, StoredBlob } from "../contracts.js";
import type { Chunk } from "../format/commit.js";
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
   * @returns The chunks, or `null` when no usable version has the content.
   */
  chunksOf(hash: string, usable: (packId: string) => boolean): Chunk[] | null {
    for (const { change } of this.contents.get(hash) ?? []) {
      if (change.chunks?.every(([packId]) => usable(packId))) {
        return change.chunks;
      }
    }
    return null;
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
