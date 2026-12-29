import type { MirrorCommit, VersionInfo } from "../contracts.js";
import { utf8 } from "../crypto/bytes.js";
import { isCompressible } from "../format/paths.js";
import { compare, type FileGraph, type VersionNode } from "./graph.js";
import type { Journal } from "./journal.js";
import { fileHistory } from "./view.js";

/**
 * The bytes that the server stores around an envelope: the fields of the
 * record, and their names.
 */
const RECORD_FIELDS = 54;

/**
 * The bytes that a commit record takes to name one blob.
 */
const BLOB_REFERENCE = 101;

/**
 * The bytes that an envelope adds to what it seals.
 */
const ENVELOPE = 41;

/**
 * The size of each commit, which never changes.
 *
 * To write a commit again only to know its length is most of the work.
 */
const COMMIT_SIZES = new WeakMap<MirrorCommit, number>();

/**
 * The reasons to store a content, from the one that matters most.
 *
 * A content that several versions share is stored once, and counts for the
 * first of these reasons only.
 */
const PARTS = ["current", "old", "deleted"] as const;

/**
 * Why the server stores something: for a file as it is now, for one of its old
 * versions, or for a file that was deleted.
 */
export type StoragePart = (typeof PARTS)[number];

/**
 * The bytes that something takes on the server, by reason.
 */
export type StorageSize = Record<StoragePart, number>;

/**
 * A file or a folder, with what it takes on the server.
 */
export interface StorageNode {
  /**
   * What tells it from every other one: the identifier of a file, or the path
   * of a folder with a slash at its end.
   */
  key: string;

  /**
   * What it is. The deleted files are together in a folder of their own, since
   * their old folders may not exist anymore.
   *
   * So are the duplicates: two devices sent the same file at the same time, and
   * the sync removed one of the two. The user never deleted anything.
   */
  kind: "vault" | "folder" | "deleted" | "duplicates" | "file";

  /**
   * The last part of its path, empty for what has no path of its own.
   */
  name: string;

  /**
   * The path of the folder that holds it, or that held it before its deletion.
   */
  folder: string;

  /**
   * The bytes that it takes, with everything that it contains.
   */
  size: StorageSize;

  /**
   * The number of files, `1` for a file.
   */
  files: number;

  /**
   * The number of versions of these files.
   */
  versions: number;

  /**
   * What it directly contains, in no particular order.
   */
  children: StorageNode[];
}

/**
 * A version of a file, with what it takes on the server.
 */
export interface StoredVersion extends VersionInfo {
  /**
   * The bytes that count for it: its part of a commit, and its content unless
   * another version already counts for it.
   */
  stored: number;

  /**
   * Why the server stores it.
   */
  part: StoragePart;
}

/**
 * What the vault takes on the server, at the time of the measure.
 */
export interface StorageReport {
  /**
   * The whole vault.
   */
  root: StorageNode;

  /**
   * Get the versions of a file, the most recent first.
   *
   * @param file The file identifier.
   * @returns The versions that existed at the time of the measure.
   */
  versionsOf: (file: string) => StoredVersion[];
}

/**
 * A file while its size is measured.
 */
interface MeasuredFile {
  /**
   * The path that it has, or had before its deletion.
   */
  path: string;

  /**
   * The folder that gathers the files like this one, unless it is in its own.
   */
  group: "deleted" | "duplicates" | null;

  /**
   * Its versions, parents before children.
   */
  versions: Holder[];
}

/**
 * A version while its size is measured.
 */
interface Holder {
  /**
   * The smallest commit key of the version and its twins.
   */
  id: string;

  /**
   * The file identifier.
   */
  file: string;

  /**
   * Why the server stores it.
   */
  part: StoragePart;

  /**
   * The bytes counted so far.
   */
  stored: number;
}

/**
 * A pack while its size is shared.
 */
interface Pack {
  /**
   * The smallest key of the commits that use it.
   */
  first: string;

  /**
   * Indicates if its content is compressed. The commit that wrote it is the
   * first one, and a pack never mixes the two kinds.
   */
  isText: boolean;

  /**
   * The size of its content, as far as the versions tell.
   */
  length: number;

  /**
   * The contents that it holds, each one with the version that it counts for.
   */
  places: Map<string, { length: number; holder: Holder }>;
}

/**
 * What the versions share, while its size is measured.
 */
interface Shared {
  /**
   * What one change takes in each commit.
   */
  shares: Map<string, number>;

  /**
   * The packs, by identifier.
   */
  packs: Map<string, Pack>;

  /**
   * The parts of large files that have a commit of their own, by commit key,
   * each one with the version that it counts for.
   */
  parts: Map<string, Holder>;
}

/**
 * Measure what each file and each version takes on the server.
 *
 * The device knows the exact size of the blobs, and the one of a commit to a
 * few bytes. It never keeps the size of a compressed record: this one is an
 * estimate. Every byte counts once, so that the parts add up to the whole.
 *
 * A commit or a version that this device cannot read is left out: nothing says
 * what it takes, nor for which file. So is a part of a large file that no
 * version cites yet.
 *
 * @param journal The received commits.
 * @param isGone The test that says if the server does not have a pack anymore.
 * @returns The files in their folders, with the detail of each file.
 */
export function measureStorage(
  journal: Journal,
  isGone: (packId: string) => boolean = () => false,
): StorageReport {
  const shared: Shared = {
    shares: new Map(),
    packs: new Map(),
    parts: new Map(),
  };
  const { shares, packs, parts } = shared;
  for (const [key, commit] of journal.commits) {
    const readable = commit.body.changes.filter(
      (change) => change.refused === undefined,
    ).length;
    shares.set(key, commitSize(commit) / Math.max(readable, 1));
  }
  const files = new Map<string, MeasuredFile>();
  for (const file of journal.fileIds()) {
    const graph = journal.graph(file)!;
    const heads = headsThatCount(graph);
    const last = heads[heads.length - 1];
    if (last) {
      const isDuplicate = last.versions[0]!.change.origin === "dedupe";
      const group =
        last.state.hash !== null
          ? null
          : isDuplicate
            ? "duplicates"
            : "deleted";
      const part = group === "deleted" ? "deleted" : "old";
      const current = group === null ? heads : [];
      files.set(file, {
        path: last.state.path,
        group,
        versions: holdersOf(journal, graph, current, part, file, shared),
      });
    }
  }
  for (const [packId, pack] of packs) {
    if (!isGone(packId)) {
      sharePack(pack, journal.blobOf(packId)?.size ?? packSize(pack));
    }
  }
  for (const [key, holder] of parts) {
    if (journal.commits.get(key)!.body.changes.length === 0) {
      holder.stored += shares.get(key)!;
    }
  }
  const root = createNode("", "vault", "", "");
  const folders = new Map<string, StorageNode>();
  for (const [file, measured] of files) {
    place(root, folders, measured, fileNode(file, measured));
  }
  return {
    root,
    versionsOf: (file) => {
      const known = new Map(
        files.get(file)?.versions.map((holder) => [holder.id, holder]),
      );
      return fileHistory(journal, file).flatMap((version) => {
        const holder = known.get(version.commit);
        return holder
          ? [{ ...version, stored: holder.stored, part: holder.part }]
          : [];
      });
    },
  };
}

/**
 * Determine if this device can read a version.
 *
 * @param node The version.
 * @returns Whether the history of the file shows it.
 */
function isReadable(node: VersionNode): boolean {
  return node.versions[0]!.change.refused === undefined;
}

/**
 * Get the versions that say what a file is now.
 *
 * @param graph The history of the file.
 * @returns The versions where it exists, or else its deletions. It is empty
 *   when nothing can be read.
 */
function headsThatCount(graph: FileGraph): VersionNode[] {
  const heads = graph
    .groups()
    .flatMap(({ nodes }) => nodes)
    .filter(isReadable);
  const living = heads.filter(({ state }) => state.hash !== null);
  if (living.length > 0) {
    return living;
  }
  // The file still has its last good version when a later one is unreadable.
  return heads.length > 0
    ? heads
    : [...graph.nodes.values()].filter(isReadable).slice(-1);
}

/**
 * List the versions of a file, and note the contents that they need.
 *
 * @param journal The received commits.
 * @param graph The history of the file.
 * @param current The versions that the file has now, none when it is deleted.
 * @param part Why the server stores the others.
 * @param file The file identifier.
 * @param shared What the versions share, to complete.
 * @returns The versions, each one with its part of the commits.
 */
function holdersOf(
  journal: Journal,
  graph: FileGraph,
  current: VersionNode[],
  part: StoragePart,
  file: string,
  { shares, packs, parts }: Shared,
): Holder[] {
  const holders: Holder[] = [];
  for (const node of [...graph.nodes.values()].filter(isReadable)) {
    const holder: Holder = {
      id: node.id,
      file,
      part: current.includes(node) ? "current" : part,
      stored: 0,
    };
    holders.push(holder);
    // Two devices that made the same version both sent it.
    for (const { commit, change } of node.versions) {
      holder.stored += shares.get(commit)!;
      const { after } = change;
      for (const [key] of (after && journal.chainOf(after)) || []) {
        const known = parts.get(key);
        if (!known || comesBefore(holder, known)) {
          parts.set(key, holder);
        }
      }
      for (const [packId, offset, length] of journal.chunksIn(change) ??
        change.chunks ??
        []) {
        let pack = packs.get(packId);
        if (!pack) {
          pack = { first: "", isText: false, length: 0, places: new Map() };
          packs.set(packId, pack);
        }
        if (pack.first === "" || commit < pack.first) {
          pack.first = commit;
          pack.isText = isCompressible(change.path);
        }
        pack.length = Math.max(pack.length, offset + length);
        const key = `${offset} ${length}`;
        const known = pack.places.get(key);
        if (!known) {
          pack.places.set(key, { length, holder });
        } else if (comesBefore(holder, known.holder)) {
          known.holder = holder;
        }
      }
    }
  }
  return holders;
}

/**
 * Determine which of two versions a shared content counts for.
 *
 * @param a The first version.
 * @param b The second version.
 * @returns Whether it counts for the first one.
 */
function comesBefore(a: Holder, b: Holder): boolean {
  const order =
    PARTS.indexOf(a.part) - PARTS.indexOf(b.part) ||
    compare(a.id, b.id) ||
    compare(a.file, b.file);
  return order < 0;
}

/**
 * Compute the size of a commit on the server.
 *
 * @param commit The commit, opened.
 * @returns The bytes of its record.
 */
function commitSize(commit: MirrorCommit): number {
  const known = COMMIT_SIZES.get(commit);
  if (known !== undefined) {
    return known;
  }
  const { length } = utf8(JSON.stringify(commit.body));
  const padded = (Math.floor(length / 256) + 1) * 256;
  const size =
    RECORD_FIELDS + ENVELOPE + padded + BLOB_REFERENCE * commit.blobs.length;
  COMMIT_SIZES.set(commit, size);
  return size;
}

/**
 * Estimate the size of a pack that is stored as a record.
 *
 * Deflate does better on a long text than on a short one. The two factors were
 * measured on notes in Markdown and on books, from 100 bytes to 128 KB. A text
 * that holds something else can be far from them: an image in base64 takes
 * twice the estimate, and a canvas half of it.
 *
 * @param pack The pack, once every version was seen.
 * @returns The bytes of its record.
 */
function packSize({ length, isText }: Pack): number {
  const stored = isText
    ? Math.min(length, 0.34 * length + 5.5 * Math.sqrt(length))
    : length;
  return RECORD_FIELDS + ENVELOPE + stored;
}

/**
 * Share the size of a pack between the versions that need it.
 *
 * @param pack The pack, once every version was seen.
 * @param size The bytes that it takes on the server.
 */
function sharePack({ places }: Pack, size: number): void {
  let known = 0;
  for (const { length } of places.values()) {
    known += length;
  }
  for (const { length, holder } of places.values()) {
    holder.stored += (size * length) / known;
  }
}

/**
 * Create a file or a folder that takes nothing yet.
 *
 * @param key What tells it from the others.
 * @param kind What it is.
 * @param name The last part of its path.
 * @param folder The path of the folder that holds it.
 * @returns The new entry of the tree.
 */
function createNode(
  key: string,
  kind: StorageNode["kind"],
  name: string,
  folder: string,
): StorageNode {
  return {
    key,
    kind,
    name,
    folder,
    size: { current: 0, old: 0, deleted: 0 },
    files: 0,
    versions: 0,
    children: [],
  };
}

/**
 * Create the node of a file.
 *
 * @param file The file identifier.
 * @param measured Its path and its versions.
 * @returns The new entry of the tree.
 */
function fileNode(file: string, { path, versions }: MeasuredFile): StorageNode {
  const cut = path.lastIndexOf("/");
  const node = createNode(
    file,
    "file",
    path.slice(cut + 1),
    path.slice(0, Math.max(cut, 0)),
  );
  node.files = 1;
  node.versions = versions.length;
  for (const version of versions) {
    // The sums stay exact with whole numbers.
    version.stored = Math.round(version.stored);
    node.size[version.part] += version.stored;
  }
  return node;
}

/**
 * Put a file in its folder, which is created when needed.
 *
 * @param root The whole vault.
 * @param folders The folders created so far, by key.
 * @param measured The path and the group of the file.
 * @param file The node of the file.
 */
function place(
  root: StorageNode,
  folders: Map<string, StorageNode>,
  { path, group }: MeasuredFile,
  file: StorageNode,
): void {
  let parent = root;
  addSize(root, file);
  const enter = (
    key: string,
    kind: StorageNode["kind"],
    name: string,
    folder: string,
  ): void => {
    let node = folders.get(key);
    if (!node) {
      node = createNode(key, kind, name, folder);
      folders.set(key, node);
      parent.children.push(node);
    }
    addSize(node, file);
    parent = node;
  };
  if (group) {
    // The path of a folder never starts with a slash.
    enter(`/${group}/`, group, "", "");
  } else {
    const names = path.split("/").slice(0, -1);
    names.forEach((name, depth) => {
      const folder = names.slice(0, depth).join("/");
      enter(`${names.slice(0, depth + 1).join("/")}/`, "folder", name, folder);
    });
  }
  parent.children.push(file);
}

/**
 * Add what a file takes to a folder.
 *
 * @param node The folder.
 * @param file The file that it contains.
 */
function addSize(node: StorageNode, file: StorageNode): void {
  for (const part of PARTS) {
    node.size[part] += file.size[part];
  }
  node.files += file.files;
  node.versions += file.versions;
}
