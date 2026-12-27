import { hex, randomBytes } from "../crypto/bytes.js";
import { sha256 } from "../crypto/envelope.js";
import type { Change } from "../format/commit.js";
import {
  commitKey,
  nextCommitTime,
  openCommit,
  sealCommit,
} from "../format/commit.js";
import { buildPack, openBlobPack, openRecordPack } from "../format/pack.js";
import { isCompressible } from "../format/paths.js";
import type { Version } from "../history/history.js";
import type { RemoteStore, RemoteWrite } from "../remote/store.js";
import type { LocalStore } from "../store/local.js";
import { planFile, type DiskEntry, type FilePlan } from "./plan.js";
import { frozenFiles, Intents } from "./intents.js";

/**
 * The vault files, as seen by the engine.
 */
export interface EngineVault {
  /**
   * List the tracked files.
   *
   * @returns The vault-relative paths.
   */
  list(): Promise<string[]>;

  /**
   * Read the raw bytes of a file.
   *
   * @param path The vault-relative path.
   * @returns The bytes.
   */
  read(path: string): Promise<Uint8Array>;

  /**
   * Write a file.
   *
   * @param path The vault-relative path.
   * @param bytes The bytes to write.
   */
  write(path: string, bytes: Uint8Array): Promise<void>;

  /**
   * Delete a file.
   *
   * @param path The vault-relative path.
   */
  remove(path: string): Promise<void>;

  /**
   * Determine if a path exists.
   *
   * @param path The vault-relative path.
   * @returns Whether the path exists.
   */
  exists(path: string): Promise<boolean>;
}

/**
 * The state held by the engine.
 */
export interface EngineState {
  /**
   * The index, keyed by file identifier.
   */
  index: Map<string, DiskEntry>;

  /**
   * The mirror, keyed by commit key.
   */
  mirror: Map<string, Uint8Array>;

  /**
   * The cursor of the last reception.
   */
  cursor: string;

  /**
   * The last emitted commit time.
   */
  lastEmitted: number;
}

/**
 * The sync engine.
 */
export class Engine {
  /**
   * The remote store.
   */
  readonly remote: RemoteStore;

  /**
   * The local store.
   */
  readonly local: LocalStore;

  /**
   * The vault files.
   */
  readonly vault: EngineVault;

  /**
   * The `K_meta` bits.
   */
  readonly metaBits: Uint8Array;

  /**
   * The `K_content` bits.
   */
  readonly contentBits: Uint8Array;

  /**
   * The device identifier.
   */
  readonly deviceId: string;

  /**
   * The device name shown in commits.
   */
  readonly deviceName: string;

  /**
   * The intents of the current cycle.
   */
  intents = new Intents();

  /**
   * The frozen files.
   */
  frozen: { file: string; reason: string }[] = [];

  /**
   * The engine state, held in memory during the cycle.
   */
  state: EngineState = {
    index: new Map(),
    mirror: new Map(),
    cursor: "0",
    lastEmitted: 0,
  };

  /**
   * Create a new engine instance.
   *
   * @param remote The remote store.
   * @param local The local store.
   * @param vault The vault files.
   * @param metaBits The `K_meta` bits.
   * @param contentBits The `K_content` bits.
   * @param deviceId The device identifier to use.
   * @param deviceName The device name to show.
   */
  constructor(
    remote: RemoteStore,
    local: LocalStore,
    vault: EngineVault,
    metaBits: Uint8Array,
    contentBits: Uint8Array,
    deviceId: string,
    deviceName: string,
  ) {
    this.remote = remote;
    this.local = local;
    this.vault = vault;
    this.metaBits = metaBits;
    this.contentBits = contentBits;
    this.deviceId = deviceId;
    this.deviceName = deviceName;
  }

  /**
   * Receive remote operations and refresh the mirror.
   *
   * @returns The number of new commits.
   */
  async receive(): Promise<number> {
    const head = await this.remote.getHead();
    if (head.rev === this.state.cursor) {
      return 0;
    }
    const ops = await this.remote.listOps(this.state.cursor);
    let count = 0;
    for (const op of ops) {
      if (op.collection !== "dev.mykiwi.vault.commit") {
        continue;
      }
      if (this.state.mirror.has(op.key)) {
        continue;
      }
      this.state.mirror.set(op.key, await this.remote.getCommit(op.key));
      count += 1;
    }
    this.state.cursor = head.rev;
    await this.local.saveMirror(this.state.mirror);
    return count;
  }

  /**
   * Scan the disk and build the disk entries.
   *
   * @returns The entries, keyed by path.
   */
  async scan(): Promise<Map<string, DiskEntry>> {
    const entries = new Map<string, DiskEntry>();
    for (const path of await this.vault.list()) {
      const bytes = await this.vault.read(path);
      const hash = hex(await sha256(bytes));
      const indexed = [...this.state.index.values()].find(
        (entry) => entry.path === path,
      );
      entries.set(path, {
        file: indexed?.file ?? hex(randomBytes(16)),
        base: indexed?.base ?? null,
        path,
        hash,
        size: bytes.length,
      });
    }
    return entries;
  }

  /**
   * Adopt a downloaded head into the index.
   *
   * @param version The version downloaded.
   */
  adopt(version: Version): void {
    this.state.index.set(version.file, {
      file: version.file,
      base: version.commit,
      path: version.change.path,
      hash: version.change.hash ?? "",
      size: version.change.size ?? 0,
    });
  }

  /**
   * Send one batch of changes as a single commit.
   *
   * @param changes The changes to send.
   * @returns The commit key.
   */
  async send(changes: Change[]): Promise<string> {
    const packs = new Map<string, Uint8Array>();
    const enriched: Change[] = [];
    for (const change of changes) {
      if (change.deleted || !change.hash) {
        enriched.push(change);
        continue;
      }
      const bytes = await this.vault.read(change.path);
      const pack = await buildPack(
        this.contentBits,
        bytes,
        isCompressible(change.path),
      );
      packs.set(pack.id, pack.bytes);
      enriched.push({
        ...change,
        hash: hex(await sha256(bytes)),
        size: bytes.length,
        chunks: [[pack.id, 0, bytes.length]],
      });
    }
    const at = nextCommitTime(Date.now(), [], this.state.lastEmitted);
    this.state.lastEmitted = at;
    const key = commitKey(at);
    const body = {
      v: 1 as const,
      device: { id: this.deviceId, name: this.deviceName },
      at,
      changes: enriched,
    };
    const writes: RemoteWrite[] = [];
    for (const [packId, bytes] of packs) {
      if (bytes.length <= 512 * 1024) {
        writes.push({
          collection: "dev.mykiwi.vault.pack",
          key: packId,
          bytes,
          create: true,
        });
      }
    }
    writes.push({
      collection: "dev.mykiwi.vault.commit",
      key,
      bytes: await sealCommit(this.metaBits, key, body),
      create: true,
    });
    await this.remote.applyWrites(writes);
    return key;
  }

  /**
   * Run one cycle: receive, scan, plan, send, apply.
   *
   * @returns The number of changes sent in the cycle.
   */
  async cycle(): Promise<number> {
    await this.receive();
    const versions = new Map<string, Version>();
    const all: Version[] = [];
    for (const [key, bytes] of this.state.mirror) {
      const body = await openCommit(this.metaBits, key, bytes);
      for (const change of body.changes) {
        const version: Version = { commit: key, file: change.file, change };
        versions.set(key, version);
        all.push(version);
      }
    }
    // Download heads absent locally.
    for (const version of all) {
      if (version.change.deleted || !version.change.chunks?.length) {
        continue;
      }
      if (await this.vault.exists(version.change.path)) {
        continue;
      }
      const [chunk] = version.change.chunks;
      if (!chunk) {
        continue;
      }
      const packId = chunk[0];
      let bytes: Uint8Array;
      try {
        bytes = await openRecordPack(
          this.contentBits,
          packId,
          await this.remote.getRecordPack(packId),
        );
      } catch {
        bytes = await openBlobPack(
          this.contentBits,
          packId,
          await this.remote.getBlobPack(packId),
        );
      }
      await this.vault.write(
        version.change.path,
        bytes.slice(chunk[1], chunk[1] + chunk[2]),
      );
      this.adopt(version);
    }
    this.frozen = frozenFiles(
      all.map((version) => ({
        file: version.file,
        parents: version.change.parents,
      })),
      new Set(this.state.mirror.keys()),
    );
    const scanned = await this.scan();
    const plans: FilePlan[] = [];
    for (const entry of scanned.values()) {
      const fileVersions = all.filter((version) => version.file === entry.file);
      plans.push(planFile(entry, versions, fileVersions));
    }
    const changes = plans.flatMap((plan) =>
      [plan.local, plan.merge].filter(
        (change): change is Change => change !== undefined,
      ),
    );
    if (changes.length > 0) {
      await this.local.savePending(JSON.stringify(changes));
      const key = await this.send(changes);
      await this.local.savePending(null);
      await this.local.saveCursor(this.state.cursor);
      for (const plan of plans) {
        const change = plan.local ?? plan.merge;
        if (change) {
          this.state.index.set(change.file, {
            file: change.file,
            base: key,
            path: change.path,
            hash: change.hash ?? "",
            size: change.size ?? 0,
          });
        }
      }
    }
    for (const plan of plans) {
      if (plan.write) {
        const head = all
          .filter((version) => version.change.path === plan.write!.path)
          .sort((a, b) => b.commit.localeCompare(a.commit))[0];
        if (head?.change.chunks?.length) {
          const [packId] = head.change.chunks[0]!;
          const bytes = await this.remote.getRecordPack(packId);
          this.intents.mark(plan.write.path, plan.write.hash, plan.write.hash);
          await this.vault.write(plan.write.path, bytes);
          await this.intents.check(plan.write.path, bytes);
        }
      }
    }
    return changes.length;
  }
}
