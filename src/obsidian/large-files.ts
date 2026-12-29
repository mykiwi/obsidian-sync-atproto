import { type DataAdapter, Platform } from "obsidian";
import type { OpenFile, PartialFiles } from "../core/contracts.js";
import { hex, randomBytes } from "../core/crypto/bytes.js";

/**
 * The largest file that is read as a whole, on a device that does not give a
 * part of it.
 */
const MEMORY_LIMIT = 256 * 1024 * 1024;

/**
 * The number of bytes that each piece has in common with the previous one.
 *
 * They tell a piece from the wrong place, which nothing else would.
 */
const OVERLAP = 32;

/**
 * The extension of the hidden files.
 *
 * On an iPhone, the web view gives a part of a file only when it looks like a
 * sound or a video.
 */
const EXTENSION = ".m4a";

/**
 * The extensions of the files that an iPhone gives in parts.
 */
const MEDIA = /\.(?:aac|ac3|aiff|au|flac|m4a|m4v|mov|mp3|mp4|wav)$/iu;

/**
 * The start of the names of the copies that are made to be read.
 */
const COPY_PREFIX = "copy-";

/**
 * The function that asks the web view for the content of an address.
 */
export type FetchLocal = (
  url: string,
  options: { headers: Record<string, string>; cache: "no-store" },
) => Promise<Response>;

/**
 * A file that is in memory.
 */
export class HeldFile implements OpenFile {
  /**
   * The size in bytes.
   */
  readonly size: number;

  /**
   * Create a new held file instance.
   *
   * @param bytes The content.
   */
  constructor(private readonly bytes: Uint8Array) {
    this.size = bytes.length;
  }

  /**
   * Get a piece.
   *
   * @param at Where the piece starts.
   * @param length The number of bytes.
   * @returns Exactly these bytes.
   *
   * @throws {Error} When the file ends before.
   */
  async read(at: number, length: number): Promise<Uint8Array> {
    if (at + length > this.size) {
      throw new Error("The file ends too early.");
    }
    return this.bytes.subarray(at, at + length);
  }

  /**
   * Do nothing: the memory is released with the object.
   */
  async close(): Promise<void> {}
}

/**
 * A file whose pieces are asked to the web view, as a video player does.
 */
class RangedFile implements OpenFile {
  /**
   * The end of the last piece, and where it stopped.
   */
  private last = { end: 0, bytes: new Uint8Array() };

  /**
   * Create a new ranged file instance.
   *
   * @param size The size in bytes.
   * @param address The address of the file for the web view.
   * @param fetchLocal The function that asks the web view.
   * @param release What to do once the file is read.
   */
  constructor(
    readonly size: number,
    private readonly address: string,
    private readonly fetchLocal: FetchLocal,
    private readonly release: () => Promise<void>,
  ) {}

  /**
   * Read a piece.
   *
   * @param at Where the piece starts.
   * @param length The number of bytes.
   * @returns Exactly these bytes.
   *
   * @throws {Error} When the web view gives something else.
   */
  async read(at: number, length: number): Promise<Uint8Array> {
    if (length === 0) {
      return new Uint8Array();
    }
    const known = this.last.end === at ? this.last.bytes : new Uint8Array();
    const from = at - known.length;
    const response = await this.fetchLocal(this.address, {
      headers: { Range: `bytes=${from}-${at + length - 1}` },
      cache: "no-store",
    });
    const wanted = known.length + length;
    const found = await this.receive(response, wanted);
    if (
      found.length !== wanted ||
      !known.every((byte, index) => found[index] === byte)
    ) {
      throw new Error("This device gives another part of the file.");
    }
    const bytes = found.subarray(known.length);
    this.last = { end: at + length, bytes: bytes.slice(-OVERLAP) };
    return bytes;
  }

  /**
   * Receive an answer, which may be the whole file: it must not fill the
   * memory.
   *
   * @param response The answer of the web view.
   * @param most The largest number of bytes to accept.
   * @returns The bytes.
   *
   * @throws {Error} When the answer is an error, or is longer.
   */
  private async receive(response: Response, most: number): Promise<Uint8Array> {
    const reader = response.body?.getReader();
    const bytes = new Uint8Array(most);
    let size = 0;
    while (reader && response.ok) {
      const { done, value } = await reader.read();
      if (done) {
        return bytes.subarray(0, size);
      }
      if (size + value.length > most) {
        break;
      }
      bytes.set(value, size);
      size += value.length;
    }
    await reader?.cancel();
    throw new Error("This device does not give a part of the file.");
  }

  /**
   * Release what the reading needed.
   */
  async close(): Promise<void> {
    await this.release();
  }
}

/**
 * The large files of a vault: they are read in pieces, and received in a hidden
 * folder.
 */
export class LargeFiles implements PartialFiles {
  /**
   * Create a new large files instance.
   *
   * @param adapter The access of Obsidian to the disk.
   * @param folder The hidden folder of the files that are being received.
   * @param fetchLocal The function that asks the web view for a file.
   */
  constructor(
    private readonly adapter: DataAdapter,
    private readonly folder: string,
    private readonly fetchLocal: FetchLocal,
  ) {}

  /**
   * Open a file of the vault, or a hidden one.
   *
   * @param path The path in the vault.
   * @param size The size that the disk gives.
   * @returns The file, to read in pieces.
   *
   * @throws {Error} When this device can only read it as a whole, and it is too
   *   large for that.
   */
  async openAt(path: string, size: number): Promise<OpenFile> {
    const isServed = !Platform.isIosApp || MEDIA.test(path);
    const twin = isServed
      ? null
      : this.pathOf(COPY_PREFIX + hex(randomBytes(8)));
    const release = async (): Promise<void> => {
      if (twin !== null && (await this.adapter.exists(twin))) {
        await this.adapter.remove(twin);
      }
    };
    try {
      if (twin !== null) {
        // The system copies the file without giving it to the memory. A crash
        // may have left an earlier copy.
        for (const name of await this.list()) {
          if (name.startsWith(COPY_PREFIX)) {
            await this.remove(name);
          }
        }
        await this.makeFolder();
        await this.adapter.copy(path, twin);
      }
      const address = this.adapter.getResourcePath(twin ?? path);
      const file = new RangedFile(size, address, this.fetchLocal, release);
      // The second piece shows that the device looks at where a piece starts.
      const start = Math.min(2 * OVERLAP, size);
      await file.read(0, start);
      await file.read(start, Math.min(1, size - start));
      return file;
    } catch (error) {
      await release();
      if (size > MEMORY_LIMIT) {
        throw error;
      }
      return new HeldFile(new Uint8Array(await this.adapter.readBinary(path)));
    }
  }

  /**
   * Get the path of a hidden file.
   *
   * @param name The name of the file.
   * @returns The path in the vault.
   */
  pathOf(name: string): string {
    return `${this.folder}/${name}${EXTENSION}`;
  }

  /**
   * List the names of the hidden files.
   *
   * @returns The names, in no particular order.
   */
  async list(): Promise<string[]> {
    if (!(await this.adapter.exists(this.folder))) {
      return [];
    }
    const { files } = await this.adapter.list(this.folder);
    return files
      .filter((path) => path.endsWith(EXTENSION))
      .map((path) => path.slice(path.lastIndexOf("/") + 1, -EXTENSION.length));
  }

  /**
   * Open a hidden file.
   *
   * @param name The name of the file.
   * @returns The file, or `null` when there is none.
   */
  async open(name: string): Promise<OpenFile | null> {
    const path = this.pathOf(name);
    const stat = await this.adapter.stat(path);
    if (!stat) {
      return null;
    }
    return stat.size === 0
      ? new HeldFile(new Uint8Array())
      : this.openAt(path, stat.size);
  }

  /**
   * Add bytes at the end of a hidden file, which is created when needed.
   *
   * @param name The name of the file.
   * @param bytes The bytes to add.
   */
  async append(name: string, bytes: Uint8Array): Promise<void> {
    const path = this.pathOf(name);
    const data = bytes.slice().buffer;
    if (await this.adapter.exists(path)) {
      await this.adapter.appendBinary(path, data);
    } else {
      await this.makeFolder();
      await this.adapter.writeBinary(path, data);
    }
  }

  /**
   * Delete a hidden file, if it exists.
   *
   * @param name The name of the file.
   */
  async remove(name: string): Promise<void> {
    const path = this.pathOf(name);
    if (await this.adapter.exists(path)) {
      await this.adapter.remove(path);
    }
  }

  /**
   * Create the hidden folder, unless it exists.
   */
  private async makeFolder(): Promise<void> {
    if (!(await this.adapter.exists(this.folder))) {
      await this.adapter.mkdir(this.folder);
    }
  }
}
