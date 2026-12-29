import type { IndexEntry } from "../../src/core/contracts.js";
import { isExcluded } from "../../src/core/format/paths.js";
import { isTooLarge } from "../../src/core/sync/scan.js";
import { Clock } from "../helpers/device.js";
import { Random } from "../helpers/random.js";
import type { Actor } from "./actor.js";
import { type Removal, UserModel } from "./model.js";
import { type Action, type ContentKind, FOLDERS, PATHS } from "./scenario.js";

/**
 * The number of extra names that a user may give to a note.
 */
const SPARE_PATHS = 12;

/**
 * The names that a random number most often gives, spare ones included.
 */
const USUAL_PATHS = PATHS.length + 3;

/**
 * The words of the ordinary lines, few enough to be repeated.
 */
const WORDS = ["alpha", "bravo", "charlie", "delta", "echo"];

/**
 * Get the path that a number stands for.
 *
 * @param number The number given by the scenario.
 * @returns One of the paths that the users share.
 */
export function pathOf(number: number): string {
  const at =
    number < PATHS.length + SPARE_PATHS ? number : number % USUAL_PATHS;
  return PATHS[at] ?? `n${at - PATHS.length}.md`;
}

/**
 * Determine if a path is one that the engine gives in the middle of a swap.
 *
 * @param path The path to look at.
 * @returns Whether it is a temporary one.
 */
export function isTemporary(path: string): boolean {
  return path.endsWith(".sync-move");
}

/**
 * Determine if a file holds text, which users change line by line.
 *
 * @param path The path of the file.
 * @returns Whether it is a note.
 */
function isNote(path: string): boolean {
  return path.toLowerCase().endsWith(".md");
}

/**
 * Change the case of the first letter of a file name.
 *
 * @param path The path to change.
 * @returns The path, with the other case.
 */
function otherCase(path: string): string {
  const at = path.lastIndexOf("/") + 1;
  const letter = path.charAt(at);
  const upper = letter.toUpperCase();
  return (
    path.slice(0, at) +
    (letter === upper ? letter.toLowerCase() : upper) +
    path.slice(at + 1)
  );
}

/**
 * The users of the devices, and what they do.
 */
export class Users {
  /**
   * What happened, one line each.
   */
  readonly log: string[] = [];

  /**
   * What really took place: the actions, the events and their points.
   */
  readonly covered = new Set<string>();

  /**
   * What the users did.
   */
  readonly model = new UserModel();

  /**
   * The time that every device shares.
   */
  readonly clock = new Clock();

  /**
   * The source of the ordinary contents.
   */
  protected readonly random: Random;

  /**
   * Indicates if the server only takes tiny blobs, so that a note leaves in
   * several parts.
   */
  protected readonly hasTinyBlobs: boolean;

  /**
   * Create a new users instance.
   *
   * @param seed The number that gives the ordinary contents.
   */
  constructor(seed: number) {
    this.random = new Random(seed);
    this.hasTinyBlobs = seed % 3 === 0;
  }

  /**
   * Write a line of the log.
   *
   * @param actor The device concerned, if any.
   * @param text What happened.
   */
  protected note(actor: Actor | null, text: string): void {
    this.log.push(actor ? `${actor.name}: ${text}` : text);
  }

  /**
   * Choose a file of a disk.
   *
   * @param actor The device.
   * @param number The number given by the scenario.
   * @returns The path, or `undefined` on an empty disk.
   */
  protected pick(actor: Actor, number: number): string | undefined {
    const { engine } = actor.device;
    const temporary = [...engine.state.intents.values()].map(
      ({ temp }) => temp,
    );
    // Without its record, nobody knows what a temporary file is.
    const paths = actor.device
      .paths()
      .filter((path) => !isTemporary(path) || temporary.includes(path));
    return paths[number % paths.length];
  }

  /**
   * Find the interrupted write that a user has under the eyes.
   *
   * While Obsidian runs, the editor still shows the content of before.
   *
   * @param actor The device.
   * @param path The path of the file.
   * @returns The content that the user modifies.
   */
  private seen(actor: Actor, path: string): Uint8Array {
    const half = actor.halfWritten(path);
    if (half && actor.running && half.before !== null) {
      return this.model.contents.get(half.before)!;
    }
    return actor.device.vault.bytes(path)!;
  }

  /**
   * Note that the content of a path changes by the hand of the user.
   *
   * @param actor The device.
   * @param path The path of the file.
   * @param after The new content, or `null` for a deletion.
   * @param inserted The mark that the modification inserted, if any.
   * @returns The marks that the user took away.
   */
  private changing(
    actor: Actor,
    path: string,
    after: Uint8Array | null,
    inserted?: string,
  ): Removal[] {
    const { model } = this;
    const { vault } = actor.device;
    const exists = vault.bytes(path) !== null;
    const half = exists ? actor.halfWritten(path) : undefined;
    const before = exists ? model.know(this.seen(actor, path)) : null;
    const next = after && model.know(after);
    if (half) {
      const kept = model.marks(next);
      model.spoil(actor.name, half.before, kept);
      model.spoil(actor.name, half.target, kept);
      // What the user took for the note of before was this on the disk.
      model.leave(actor.name, model.know(vault.bytes(path)!));
    }
    return model.change(actor.name, before, next, inserted);
  }

  /**
   * Note a new content that nothing distinguishes from the one that the engine
   * knows, as long as it is not read.
   *
   * @param actor The device.
   * @param path The path that has the content now.
   */
  private compareSigns(actor: Actor, path: string): void {
    const { vault, engine } = actor.device;
    const bytes = vault.bytes(path)!;
    const known = [...engine.state.index.values()].find(
      ({ localPath }) => localPath === path,
    );
    this.model.isDisguised ||=
      known !== undefined &&
      known.hash !== this.model.know(bytes) &&
      known.size === bytes.length &&
      known.mtime === vault.dateOf(path);
  }

  /**
   * Write a file as its user does.
   *
   * @param actor The device.
   * @param path The path of the file.
   * @param text The new content.
   * @param inserted The mark that it brings.
   * @param what What the log says.
   */
  private put(
    actor: Actor,
    path: string,
    text: string | Uint8Array,
    inserted: string | undefined,
    what: string,
  ): void {
    const bytes =
      typeof text === "string" ? new TextEncoder().encode(text) : text;
    const { vault } = actor.device;
    // Another program cannot write where a file stands for a folder.
    try {
      const isNew = vault.bytes(path) === null;
      const removed = this.changing(actor, path, bytes, inserted);
      vault.put(path, bytes);
      if (this.model.isSkewed) {
        this.compareSigns(actor, path);
      }
      const hash = this.model.know(bytes);
      this.model.appear(actor.name, path, hash);
      if (isNew) {
        this.model.untrashed.add(`${actor.name} ${hash}`);
      }
      this.note(
        actor,
        `${what} ${path}${inserted === undefined ? "" : ` +${inserted}`}${removed.map(({ token }) => ` -${token}`).join("")}`,
      );
    } catch (error) {
      if (inserted !== undefined) {
        this.model.inserted.delete(inserted);
      }
      this.note(actor, `cannot write ${path}: ${(error as Error).message}`);
    }
  }

  /**
   * Invent the content of a new file.
   *
   * @param path The path of the file.
   * @param kind The nature of the content.
   * @param token The mark to put in it.
   * @returns The content.
   */
  private invent(
    path: string,
    kind: ContentKind,
    token: string,
  ): string | Uint8Array {
    if (!isNote(path)) {
      const usual = kind === "large" ? 700_000 : 2_000;
      const size = this.hasTinyBlobs ? Math.min(700, usual) : usual;
      const block = this.random.bytes(500);
      const bytes = new Uint8Array(size);
      for (let at = 0; at < size; at += block.length) {
        bytes.set(block.subarray(0, size - at), at);
      }
      bytes.set(new TextEncoder().encode(`${token}\0`));
      return bytes;
    }
    const lines = ["# Title", "", `${token} ${this.random.pick(WORDS)}`];
    const count = 3 + this.random.int(8);
    for (let i = 0; i < count; i++) {
      lines.push(
        this.random.chance(0.3)
          ? ""
          : `${this.random.pick(WORDS)} ${this.random.pick(WORDS)}`,
      );
    }
    if (kind === "dated") {
      lines.unshift("---", `modified: ${this.clock.now()}`, "---");
    }
    return lines.join(kind === "crlf" ? "\r\n" : "\n") + "\n";
  }

  /**
   * Insert a marked line in a note, or put it in the place of another line.
   *
   * @param text The note.
   * @param at The number that chooses the line.
   * @param token The mark of the new line.
   * @param replace Whether a line goes.
   * @returns The new text.
   */
  private modify(
    text: string,
    at: number,
    token: string,
    replace: boolean,
  ): string {
    const ending = text.includes("\r\n") ? "\r\n" : "\n";
    const lines = text.split(ending);
    let first = 0;
    if (lines[0] === "---") {
      first = lines.indexOf("---", 1) + 1;
      const date = lines.findIndex((line) => line.startsWith("modified:"));
      if (date > 0 && date < first) {
        lines[date] = `modified: ${this.clock.now()}`;
      }
    }
    const line = `${token} ${this.random.pick(WORDS)}`;
    const marked = lines.flatMap((other, i) =>
      i >= first && /tok\d+x/u.test(other) ? [i] : [],
    );
    if (replace && marked.length > 0) {
      const target = marked[at % marked.length]!;
      lines.splice(target, 1);
      const place = first + (at % (lines.length - first + 1));
      // Half of the time, the new line is where the old one was.
      lines.splice(at % 2 === 0 ? target : place, 0, line);
    } else {
      lines.splice(first + (at % (lines.length - first + 1)), 0, line);
    }
    return lines.join(ending);
  }

  /**
   * Do what a user does.
   *
   * @param actor The device of the user.
   * @param action What the user does.
   * @param silent Whether Obsidian is closed.
   */
  protected async act(
    actor: Actor,
    action: Action,
    silent = false,
  ): Promise<void> {
    // Two actions never have the same time, except on a disk without precision.
    this.clock.pass(3);
    const { vault } = actor.device;
    this.covered.add(`action ${action.do}${silent ? " silent" : ""}`);
    if (action.do === "create") {
      const path =
        action.content === "large"
          ? PATHS[PATHS.length - 1 - (action.path % 2)]!
          : pathOf(action.path);
      if (vault.bytes(path)) {
        this.edit(actor, path, action.path, true);
        return;
      }
      this.covered.add(`content ${action.content}`);
      if (action.content === "empty") {
        this.put(actor, path, "", undefined, "creates an empty");
        return;
      }
      const token = this.model.token();
      const content = this.invent(path, action.content, token);
      this.put(actor, path, content, token, "creates");
      return;
    }
    if (action.do === "folder") {
      this.renameFolder(actor, action.to, silent);
      return;
    }
    if (action.do === "clean") {
      const paths = actor.device.paths();
      // A user does this with many files, or by mistake.
      for (const path of paths) {
        this.erase(actor, path);
      }
      return;
    }
    if (action.do === "untrash") {
      this.untrash(actor, action.file);
      return;
    }
    if (action.do === "restore" || action.do === "resolve") {
      if (!silent) {
        await this.ask(actor, action);
      }
      return;
    }
    const path = this.pick(actor, action.file);
    if (path === undefined) {
      return;
    }
    switch (action.do) {
      case "insert":
      case "replace":
        this.edit(actor, path, action.at, action.do === "replace");
        return;
      case "clear":
        this.put(actor, path, "", undefined, "empties");
        return;
      case "copy": {
        const to = pathOf(action.path);
        if (isNote(to) === isNote(path) && vault.bytes(to) === null) {
          this.put(
            actor,
            to,
            this.seen(actor, path),
            undefined,
            `copies ${path} to`,
          );
        }
        return;
      }
      case "delete":
        this.erase(actor, path);
        return;
      case "case":
        this.rename(actor, path, otherCase(path), silent);
        return;
      case "rename": {
        const to = pathOf(action.path);
        if (isNote(to) === isNote(path)) {
          this.rename(actor, path, to, silent);
        }
        return;
      }
      case "swap": {
        const other = this.pick(actor, action.other)!;
        if (other !== path && isNote(other) === isNote(path)) {
          const aside = `swap ${this.clock.now()}.md`;
          this.rename(actor, path, aside, silent);
          this.rename(actor, other, path, silent);
          this.rename(actor, aside, other, silent);
        }
      }
    }
  }

  /**
   * Modify a file.
   *
   * @param actor The device of the user.
   * @param path The path of the file.
   * @param at The number that chooses the place.
   * @param replace Whether something goes at the same time.
   */
  private edit(actor: Actor, path: string, at: number, replace: boolean): void {
    const token = this.model.token();
    const before = this.seen(actor, path);
    const text = isNote(path)
      ? this.modify(new TextDecoder().decode(before), at, token, replace)
      : this.invent(path, "note", token);
    this.put(actor, path, text, token, "edits");
  }

  /**
   * Rename a file.
   *
   * @param actor The device of the user.
   * @param from The current path.
   * @param to The new path.
   * @param silent Whether Obsidian is closed.
   * @returns Whether the file has its new name.
   */
  protected rename(
    actor: Actor,
    from: string,
    to: string,
    silent: boolean,
  ): boolean {
    const { vault } = actor.device;
    const bytes = vault.bytes(from);
    const half = actor.halfWritten(from);
    try {
      vault.rename(from, to);
    } catch {
      this.note(actor, `cannot rename ${from} to ${to}`);
      return false;
    }
    for (const [place, partial] of [...actor.partial]) {
      const old = actor.place(from);
      if (place === old || place.startsWith(`${old}/`)) {
        actor.partial.delete(place);
        actor.partial.set(actor.place(to) + place.slice(old.length), partial);
      }
    }
    for (const place of [...actor.announced]) {
      const old = actor.place(from);
      if (place === old || place.startsWith(`${old}/`)) {
        actor.announced.delete(place);
        actor.announced.add(actor.place(to) + place.slice(old.length));
      }
    }
    if (bytes) {
      const hash = this.model.know(bytes);
      this.model.appear(actor.name, to, hash);
      this.model.untrashed.add(`${actor.name} ${hash}`);
      this.model.moves.push({ device: actor.name, to, hash });
    }
    if (silent && bytes) {
      // Without an event, this may be seen as a deletion and a creation.
      this.model.leave(actor.name, this.model.know(bytes));
      this.compareSigns(actor, to);
      if (half) {
        this.model.spoil(actor.name, half.before, []);
        this.model.spoil(actor.name, half.target, []);
      }
    }
    this.note(actor, `renames ${from} to ${to}`);
    return true;
  }

  /**
   * Rename the shared folder.
   *
   * @param actor The device of the user.
   * @param to The number of the new name.
   * @param silent Whether Obsidian is closed.
   */
  private renameFolder(actor: Actor, to: number, silent: boolean): void {
    const target = FOLDERS[to]!;
    const paths = actor.device.paths();
    const from = FOLDERS.find(
      (name) =>
        name !== target && paths.some((path) => path.startsWith(`${name}/`)),
    );
    if (from === undefined) {
      return;
    }
    const inside = paths
      .filter((path) => path.startsWith(`${from}/`))
      .map((path) => actor.device.vault.bytes(path)!);
    if (!this.rename(actor, from, target, false)) {
      return;
    }
    if (silent) {
      actor.folders.add(from);
    }
    // Whatever name it had in between, a folder that comes back with another
    // case is the same one for a device that did not see each step.
    this.model.looseCase ||= [...actor.folders].some(
      (name) => name !== target && name.toLowerCase() === target.toLowerCase(),
    );
    if (silent) {
      for (const bytes of inside) {
        this.model.leave(actor.name, this.model.know(bytes));
      }
    }
  }

  /**
   * Delete a file.
   *
   * @param actor The device of the user.
   * @param path The path of the file.
   */
  private erase(actor: Actor, path: string): void {
    const { vault, engine, settings } = actor.device;
    const entry = [...engine.state.index.values()].find(
      ({ localPath }) => localPath === path,
    );
    if (
      entry?.base &&
      this.isWatched(actor, entry) &&
      !isExcluded(path, settings.exclusions) &&
      !isTooLarge(vault.bytes(path)!.length, settings.maxSize)
    ) {
      this.model.deletions.push({
        device: actor.name,
        path,
        file: entry.file,
        base: entry.base,
        hash: this.model.know(vault.bytes(path)!),
        cycles: 0,
        excused: false,
      });
    }
    const removals = this.changing(actor, path, null);
    vault.delete(path);
    actor.binned.set(vault.trash[vault.trash.length - 1]!, removals);
    this.note(
      actor,
      `deletes ${path}${removals.map(({ token }) => ` -${token}`).join("")}`,
    );
  }

  /**
   * Determine if the engine follows a file without any reserve.
   *
   * @param actor The device of the user.
   * @param entry The index entry of the file.
   * @returns Whether a deletion made now has to reach the other devices.
   */
  private isWatched(actor: Actor, entry: IndexEntry): boolean {
    const { state } = actor.device.engine;
    return (
      !actor.running &&
      entry.frozen !== true &&
      !state.problems.has(entry.file) &&
      !state.intents.has(entry.file) &&
      state.events.size === 0 &&
      actor.device.vault.faults.size === 0
    );
  }

  /**
   * Take a file out of the trash.
   *
   * @param actor The device of the user.
   * @param number The number that chooses the file.
   */
  private untrash(actor: Actor, number: number): void {
    const { vault } = actor.device;
    if (vault.trash.length === 0) {
      return;
    }
    const chosen = vault.trash[number % vault.trash.length]!;
    // The vault gives the last file that had this path.
    const last = vault.trash.map(({ path }) => path).lastIndexOf(chosen.path);
    const file = vault.trash[last]!;
    try {
      vault.restore(file.path);
    } catch {
      return;
    }
    const hash = this.model.know(file.bytes);
    this.model.untrashed.add(`${actor.name} ${hash}`);
    // During a reconstruction, an old content only says that the device is late,
    // when the file was there from the start.
    const { state } = actor.device.engine;
    const initial = state.get("initial");
    if (
      state.get("firstDone") ||
      (initial !== undefined && !initial.includes(file.path))
    ) {
      for (const removal of actor.binned.get(file) ?? []) {
        removal.undone = true;
        actor.fresh.push(removal);
      }
    }
    for (const deletion of this.model.deletions) {
      if (deletion.device === actor.name && deletion.path === file.path) {
        deletion.excused = true;
      }
    }
    this.note(actor, `takes ${file.path} out of the trash`);
  }

  /**
   * Ask the plugin for something, as its screens do.
   *
   * @param actor The device of the user.
   * @param action The request.
   */
  private async ask(
    actor: Actor,
    action: Extract<Action, { do: "restore" | "resolve" }>,
  ): Promise<void> {
    const { engine } = actor.device;
    const { journal, index } = engine.state;
    if (action.do === "restore") {
      const files = [...journal.fileIds()].sort();
      const file = files[action.file % files.length];
      if (file === undefined) {
        return;
      }
      const nodes = [...journal.graph(file)!.nodes.values()].filter(
        ({ state }) => state.hash !== null,
      );
      const node = nodes[action.version % nodes.length];
      if (!node) {
        return;
      }
      this.model.asked.push({
        device: actor.name,
        kind: "restore",
        file,
        hash: node.state.hash,
      });
      this.note(
        actor,
        `asks for ${node.state.path} of ${node.id.slice(0, 16)} (${this.model.marks(node.state.hash).join(" ")})`,
      );
      await engine.request({ kind: "restore", file, commit: node.id });
      return;
    }
    const copies = [...index.keys()]
      .filter((file) => {
        const graph = journal.graph(file);
        const head = graph?.heads()[0]?.versions[0]!.change;
        return head?.origin === "conflict-copy" || head?.origin === "collision";
      })
      .sort();
    const copy = copies[action.file % copies.length];
    if (copy === undefined) {
      return;
    }
    this.covered.add(`choice ${action.choice}`);
    if (action.choice !== "keep-both") {
      this.model.asked.push({
        device: actor.name,
        kind: "resolve",
        file: copy,
        hash: null,
      });
    }
    this.note(actor, `${action.choice} for ${index.get(copy)!.localPath}`);
    await engine.request({ kind: "resolve", copy, action: action.choice });
  }
}
