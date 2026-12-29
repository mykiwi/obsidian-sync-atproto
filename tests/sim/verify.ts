import { openVaultKeys } from "../../src/core/crypto/keys.js";
import {
  type Chunk,
  type ReadChange,
  readCommit,
} from "../../src/core/format/commit.js";
import { openPack } from "../../src/core/format/pack.js";
import type { FakeServer } from "../helpers/fake-remote.js";
import type { FakeVault } from "../helpers/fake-vault.js";
import { isTemporary } from "./users.js";
import { type Removal, tokensOf, type UserModel } from "./model.js";

/**
 * The requirements that a simulation can break.
 *
 * - `engine-threw`: a cycle ends with a report, whatever happens around it.
 * - `stopped`: nothing here is a reason to stop until the user acts.
 * - `never-rests`: the devices come to rest.
 * - `not-at-rest`: one more cycle writes nothing.
 * - `history`: the journal is complete, and each file has one last state.
 * - `convergence`: the same paths and the same contents everywhere.
 * - `unreadable`: every content that the engine replaced or sent is there.
 * - `deletion`: a file only goes when a user deleted it, and then it does.
 * - `lost-mark`: a modification stays, unless a later one removed it.
 * - `double-mark`: a modification is there once.
 * - `returned-mark`: what a user removed does not come back.
 */
export type Rule =
  | "engine-threw"
  | "stopped"
  | "never-rests"
  | "not-at-rest"
  | "history"
  | "convergence"
  | "unreadable"
  | "deletion"
  | "lost-mark"
  | "double-mark"
  | "returned-mark";

/**
 * The error for a requirement that is not met.
 */
export class Violation extends Error {
  /**
   * Create a new violation instance.
   *
   * @param rule The requirement.
   * @param message What was found.
   */
  constructor(
    readonly rule: Rule,
    message: string,
  ) {
    super(message);
  }
}

/**
 * A version of a file, twins included.
 */
interface Version {
  /**
   * The smallest commit key of the twins.
   */
  id: string;

  /**
   * The commit keys of the twins.
   */
  commits: string[];

  /**
   * The change, as the first twin wrote it.
   */
  change: ReadChange;

  /**
   * The names of the devices that wrote it.
   */
  devices: string[];

  /**
   * The SHA-256 of the content, or `null` for a deletion.
   */
  hash: string | null;

  /**
   * The versions that it replaces.
   */
  parents: Version[];

  /**
   * The versions that it comes from, itself excluded.
   */
  ancestors: Set<Version>;
}

/**
 * The history of every file, read without the engine.
 */
export type History = Map<string, Version[]>;

/**
 * A disk to compare with the other ones.
 */
interface Disk {
  /**
   * The name of the device.
   */
  name: string;

  /**
   * The files of the device.
   */
  vault: FakeVault;
}

/**
 * Check a requirement.
 *
 * @param rule The requirement.
 * @param met Whether it is met.
 * @param message What was found otherwise.
 *
 * @throws {Violation} When it is not met.
 */
function demand(rule: Rule, met: boolean, message: () => string): void {
  if (!met) {
    throw new Violation(rule, message());
  }
}

/**
 * Read the whole journal of a server, and every content that it cites.
 *
 * @param server Where the vault is.
 * @param model What the users did, to remember the contents.
 * @returns The versions of each file, the first one first.
 *
 * @throws {Violation} When a commit or a content cannot be read back.
 */
export async function readJournal(
  server: FakeServer,
  model: UserModel,
): Promise<History> {
  const keys = await openVaultKeys(new Uint8Array(32).fill(7));
  const remote = server.connect();
  const records = [];
  let cursor: string | undefined;
  do {
    const page = await remote.listCommits(cursor);
    records.push(...page.items);
    cursor = page.cursor ?? undefined;
  } while (cursor !== undefined);
  records.sort((a, b) => (a.key < b.key ? -1 : 1));

  const packs = new Map<string, Uint8Array>();
  const starts = new Map<string, Chunk[]>();
  const read = new Set<string>();
  const history: History = new Map();
  const byCommit = new Map<string, Version>();
  const twins = new Map<string, Version>();
  for (const { key, body: sealed, blobs } of records) {
    const reading = await readCommit(keys.metaBits, key, sealed);
    if (reading.kind !== "commit") {
      throw new Violation("history", `Commit ${key} is ${reading.kind}.`);
    }
    const { changes, blobPacks = {}, device, part } = reading.body;
    const startOf = (after: string | undefined): Chunk[] => {
      const start = after === undefined ? [] : starts.get(after);
      demand(
        "unreadable",
        start !== undefined,
        () => `${key} names the part ${after}, which is not there.`,
      );
      return start!;
    };
    if (part) {
      starts.set(key, [...startOf(part.after), ...part.chunks]);
    }
    for (const [packId, at] of Object.entries(blobPacks)) {
      const bytes = await remote.getBlob(blobs[at]!);
      if (bytes && !packs.has(packId)) {
        packs.set(
          packId,
          await openPack(keys.contentBits, packId, bytes, "blob"),
        );
      }
    }
    for (const change of changes) {
      demand(
        "history",
        change.refused === undefined && !isTemporary(change.path),
        () => `${key} has a change of ${change.path}: ${change.refused}`,
      );
      const parts: Uint8Array[] = [];
      for (const [packId, offset, length] of [
        ...startOf(change.after),
        ...(change.chunks ?? []),
      ]) {
        if (!packs.has(packId)) {
          const bytes = await remote.getPack(packId);
          demand(
            "unreadable",
            bytes !== null,
            () => `${key} cites the pack ${packId}, which is not there.`,
          );
          packs.set(
            packId,
            await openPack(keys.contentBits, packId, bytes!, "record"),
          );
        }
        parts.push(packs.get(packId)!.subarray(offset, offset + length));
      }
      const hash = change.deleted ? null : change.hash!;
      if (hash !== null && !read.has(hash)) {
        const content = new Uint8Array(
          await new Blob(parts as BlobPart[]).arrayBuffer(),
        );
        demand(
          "unreadable",
          model.know(content) === hash,
          () => `${change.path} of ${key} does not read back.`,
        );
        read.add(hash);
      }
      const parents = [
        ...new Set(
          change.parents.map((parent) => {
            const known = byCommit.get(`${change.file} ${parent}`);
            demand(
              "history",
              known !== undefined,
              () => `${key} replaces ${parent}, which is not there.`,
            );
            return known!;
          }),
        ),
      ];
      const identity = JSON.stringify([
        change.file,
        change.path,
        hash,
        parents.map(({ id }) => id).sort(),
      ]);
      let version = twins.get(identity);
      if (version) {
        version.devices.push(device.name);
        version.commits.push(key);
      } else {
        version = {
          id: key,
          commits: [key],
          change,
          devices: [device.name],
          hash,
          parents,
          ancestors: new Set(
            parents.flatMap((parent) => [parent, ...parent.ancestors]),
          ),
        };
        twins.set(identity, version);
        history.set(change.file, [
          ...(history.get(change.file) ?? []),
          version,
        ]);
      }
      byCommit.set(`${change.file} ${key}`, version);
    }
  }
  for (const hash of model.replaced) {
    demand(
      "unreadable",
      read.has(hash),
      () =>
        `The engine replaced a content (${model.marks(hash).join(" ")}) that the journal never had.`,
    );
  }
  return history;
}

/**
 * Get the last state of a file.
 *
 * @param versions The versions of the file.
 * @returns The version that every device must have.
 *
 * @throws {Violation} When several states remain.
 */
function lastOf(versions: Version[]): Version {
  const replaced = new Set(versions.flatMap(({ parents }) => parents));
  const heads = versions.filter((version) => !replaced.has(version));
  const states = new Set(
    heads.map(({ hash, change }) =>
      JSON.stringify([hash, hash === null ? "" : change.path]),
    ),
  );
  demand(
    "history",
    states.size === 1,
    () => `${heads[0]!.change.path} still has ${states.size} last versions.`,
  );
  return heads[heads.length - 1]!;
}

/**
 * Verify everything that a scenario must respect once the devices are at rest.
 *
 * @param history The journal.
 * @param model What the users did.
 * @param disks The disks of the devices.
 *
 * @throws {Violation} When a requirement is not met.
 */
export function verify(
  history: History,
  model: UserModel,
  disks: Disk[],
): void {
  const live = [...history].flatMap(([file, versions]) => {
    const last = lastOf(versions);
    return last.hash === null ? [] : [{ file, versions, last }];
  });
  compareDisks(live, disks, model);
  const chosen = checkDeletions(history, model);
  checkMarks(live, model, chosen);
}

/**
 * A file that is not deleted.
 */
interface LiveFile {
  /**
   * The file identifier.
   */
  file: string;

  /**
   * Every version of the file.
   */
  versions: Version[];

  /**
   * The last one.
   */
  last: Version;
}

/**
 * Verify that every disk has what the journal says.
 *
 * @param live The live files of the journal.
 * @param disks The disks of the devices.
 * @param model What the users did.
 *
 * @throws {Violation} When a requirement is not met.
 */
function compareDisks(live: LiveFile[], disks: Disk[], model: UserModel): void {
  const describe = (files: Iterable<[string, string]>): string[] =>
    [...files]
      .map(([path, hash]) => {
        const cut = path.lastIndexOf("/") + 1;
        const folder = path.slice(0, cut);
        const place = model.looseCase ? folder.toLowerCase() : folder;
        const marks = model.marks(hash).join(" ");
        return `${place}${path.slice(cut)} ${hash.slice(0, 8)} (${marks})`;
      })
      .sort();
  const expected = describe(
    live.map(({ last }): [string, string] => [last.change.path, last.hash!]),
  ).join("\n");
  for (const { name, vault } of disks) {
    const snapshot = vault.snapshot();
    for (const path of snapshot.keys()) {
      model.know(vault.bytes(path)!);
    }
    const found = describe(
      // A device that lost its state in the middle of a swap keeps this one.
      [...snapshot].filter(([path]) => !isTemporary(path)),
    ).join("\n");
    demand(
      "convergence",
      found === expected,
      () => `The journal has:\n${expected}\n${name} has:\n${found}`,
    );
  }
}

/**
 * Verify that a file only goes when a user deleted it, and that it does then.
 *
 * @param history The journal.
 * @param model What the users did.
 * @returns The versions that a user asked for.
 *
 * @throws {Violation} When a requirement is not met.
 */
function checkDeletions(history: History, model: UserModel): Set<Version> {
  const chosen = new Set<Version>();
  for (const [file, versions] of history) {
    for (const version of versions) {
      const { devices, hash } = version;
      const { origin, path } = version.change;
      const asked = model.asked.filter(({ device }) =>
        devices.includes(device),
      );
      if (origin === "restore") {
        demand(
          "deletion",
          asked.some(
            (request) => request.file === file && request.hash === hash,
          ) || devices.some((name) => model.untrashed.has(`${name} ${hash}`)),
          () => `Nobody asked to restore ${path}.`,
        );
        chosen.add(version);
        continue;
      }
      if (origin !== "edit") {
        continue;
      }
      if (hash !== null) {
        const before = version.parents.flatMap((old) => model.marks(old.hash));
        // What could be merged stays next to the lines of the other version,
        // without the ones that a user already replaced in the file.
        const marks = new Set([
          ...model.marks(hash),
          ...model.removals
            .filter(({ whole, undone }) => !whole && !undone)
            .map(({ token }) => token)
            .filter((token) => !before.includes(token)),
        ]);
        const hasMarksOf = (old: string | null): boolean =>
          old === hash ||
          (model.marks(old).length > 0 &&
            model.marks(old).every((token) => marks.has(token)));
        // The other version of a conflict arrives with the end of its copy.
        const taken = asked.some(
          (request) =>
            request.kind === "resolve" &&
            history
              .get(request.file)!
              .some(
                (copy) =>
                  copy.hash === null &&
                  copy.commits.some((key) => version.commits.includes(key)) &&
                  [...copy.ancestors].some((old) => hasMarksOf(old.hash)),
              ),
        );
        if (taken) {
          chosen.add(version);
        }
        continue;
      }
      const resolved = asked.find(
        (request) => request.kind === "resolve" && request.file === file,
      );
      if (resolved) {
        chosen.add(version);
        continue;
      }
      // The disk may have been ahead of the version that the deletion names.
      const known = versions.filter(
        (other) =>
          version.parents.includes(other) ||
          version.parents.some((parent) => other.ancestors.has(parent)),
      );
      const left = devices.some((name) =>
        known.some((other) => {
          const marks = model.marks(other.hash);
          return (
            model.gone.has(`${name} ${other.hash}`) ||
            (marks.length > 0 &&
              marks.every((token) => model.gone.has(`${name} ${token}`)))
          );
        }),
      );
      // A file moved to where another one arrives with the same content becomes
      // that other one, and only its old path is left to delete.
      const joined = model.moves.some(
        (move) =>
          devices.includes(move.device) &&
          known.some((other) => other.hash === move.hash) &&
          [...history].some(
            ([id, others]) =>
              id !== file &&
              others.some(
                (other) =>
                  other.change.path === move.to && other.hash === move.hash,
              ),
          ),
      );
      demand(
        "deletion",
        left || joined,
        () =>
          `${devices.join(" and ")} deleted ${path} (${version.id}), and no user did.`,
      );
    }
  }
  for (const { device, path, file, base, excused: undone } of model.deletions) {
    const versions = history.get(file)!;
    const from = versions.find(({ commits }) => commits.includes(base))!;
    const contested = versions.some(
      (version) => version !== from && !from.ancestors.has(version),
    );
    demand(
      "deletion",
      undone || contested,
      () => `The deletion of ${path} on ${device} was forgotten.`,
    );
  }
  return chosen;
}

/**
 * Verify that every modification of the users is still there, once.
 *
 * @param live The live files.
 * @param model What the users did.
 * @param chosen The versions that a user asked for.
 *
 * @throws {Violation} When a requirement is not met.
 */
function checkMarks(
  live: LiveFile[],
  model: UserModel,
  chosen: Set<Version>,
): void {
  // Who asks for a version gives up what the file had besides.
  const excused = new Set<string>();
  for (const version of chosen) {
    const kept = model.marks(version.hash);
    for (const { hash } of version.ancestors) {
      for (const token of model.marks(hash)) {
        if (!kept.includes(token)) {
          excused.add(token);
        }
      }
    }
  }
  const present = new Set<string>();
  for (const { last } of live) {
    const tokens = tokensOf(model.contents.get(last.hash!)!);
    const twice = tokens.filter(
      (token, at) => tokens.indexOf(token) !== at && !model.halved.has(token),
    );
    demand(
      "double-mark",
      twice.length === 0,
      () => `${last.change.path} has ${twice.join(" ")} twice.`,
    );
    for (const token of tokens) {
      present.add(token);
    }
  }
  const removed = new Set(
    model.removals.filter(({ undone }) => !undone).map(({ token }) => token),
  );
  for (const token of model.inserted) {
    demand(
      "lost-mark",
      present.has(token) ||
        removed.has(token) ||
        model.loose.has(token) ||
        excused.has(token),
      () => `${token} is nowhere, and no user removed it.`,
    );
  }
  for (const file of live) {
    checkReturns(file, model, chosen);
  }
}

/**
 * Verify that the lines that a user removed from a file did not come back.
 *
 * A restoration, or a conflict that kept the side which had the line, are the
 * only reasons for which they may.
 *
 * @param file The live file.
 * @param model What the users did.
 * @param chosen The versions that a user asked for.
 *
 * @throws {Violation} When a requirement is not met.
 */
function checkReturns(
  { versions, last }: LiveFile,
  model: UserModel,
  chosen: Set<Version>,
): void {
  if (versions.some(({ change }) => change.counterpart !== undefined)) {
    return;
  }
  const marks = new Set(model.marks(last.hash));
  const has = (version: Version, token: string): boolean =>
    model.marks(version.hash).includes(token);
  const suspects = model.removals.filter(
    (removal): removal is Removal & { inserted: string } =>
      !removal.whole &&
      removal.inserted !== undefined &&
      marks.has(removal.token) &&
      !model.loose.has(removal.token),
  );
  for (const { token, inserted, device } of suspects) {
    const without = versions.filter(
      (version) => has(version, inserted) && !has(version, token),
    );
    const knew = (version: Version): boolean =>
      without.some(
        (other) => other === version || version.ancestors.has(other),
      );
    // The versions that brought the line back, although they came after.
    const guilty = versions.filter(
      (version) =>
        has(version, token) &&
        knew(version) &&
        !version.parents.some((parent) => has(parent, token) && knew(parent)),
    );
    for (const version of guilty) {
      const { id, change, parents } = version;
      const beaten = parents.some(({ hash }) => hash === null);
      // A merge keeps what a user asked for on one of its sides.
      const isRestored = parents.some(
        (parent) => chosen.has(parent) && has(parent, token),
      );
      demand(
        "returned-mark",
        chosen.has(version) ||
          (change.origin === "merge" && isRestored) ||
          (change.origin === "merge" &&
            (change.conflicts !== undefined || beaten)),
        () =>
          `${token} is back in ${change.path} by ${change.origin} ${id}, although ${device} removed it with ${inserted}.`,
      );
    }
  }
}
