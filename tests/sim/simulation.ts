import type { CycleReport } from "../../src/core/contracts.js";
import { isExcluded } from "../../src/core/format/paths.js";
import { RemoteError } from "../../src/core/remote/errors.js";
import { isTooLarge } from "../../src/core/sync/scan.js";
import { Device } from "../helpers/device.js";
import { FakeServer } from "../helpers/fake-remote.js";
import type { HookPoint } from "../helpers/hook.js";
import { Random } from "../helpers/random.js";
import { seedKeyring } from "../helpers/seed.js";
import { Actor } from "./actor.js";
import { hashOf, tokensOf } from "./model.js";
import {
  type Event,
  type Interrupt,
  type Scenario,
  scenarioOf,
  shrink,
  type Step,
} from "./scenario.js";
import { pathOf, Users } from "./users.js";
import { readJournal, verify, Violation } from "./verify.js";

/**
 * The names of the devices, in the order of the scenario.
 */
const NAMES = ["Laptop", "Phone", "Tablet", "Desktop"];

/**
 * The signal that the app was killed.
 */
class Crash extends Error {}

/**
 * The hash of an empty file.
 */
const EMPTY = hashOf(new Uint8Array());

/**
 * The maximum size that holds no file back.
 */
const NO_LIMIT = 0;

/**
 * A limit that makes almost every file a large one, in bytes.
 */
const SMALL = 24;

/**
 * The size of a blob that holds a few lines of a note, in bytes.
 */
const TINY_BLOB = 130;

/**
 * The size of the parts of a large file, in bytes. With tiny blobs, a note that
 * is a little long already has one.
 */
const PARTS = { tiny: 100, usual: 300_000 };

/**
 * The largest number of rounds before the devices must be at rest.
 */
const MAX_ROUNDS = 14;

/**
 * The run of one scenario.
 */
export class Simulation extends Users {
  /**
   * The server of the vault.
   */
  readonly server: FakeServer;

  /**
   * The devices with their users.
   */
  readonly actors: Actor[] = [];

  /**
   * Create a new simulation instance.
   *
   * @param scenario What has to happen.
   */
  constructor(private readonly scenario: Scenario) {
    super(scenario.seed);
    this.server = new FakeServer({
      now: this.clock.now,
      ...(this.hasTinyBlobs ? { blobLimit: TINY_BLOB } : {}),
    });
  }

  /**
   * Run the scenario, let everything come to rest, then verify.
   *
   * @throws {Violation} When a requirement is not met.
   */
  async run(): Promise<void> {
    await seedKeyring(this.server);
    for (const [at, spec] of this.scenario.devices.entries()) {
      this.model.looseCase ||= spec.ignoreCase;
      this.model.isSkewed ||= spec.skew !== 0;
      const actor = new Actor(NAMES[at]!, spec.ignoreCase);
      const now = (): number => this.clock.now() + spec.skew;
      actor.device = await Device.start(this.server, this.clock, {
        name: actor.name,
        seed: this.scenario.seed * 10 + at,
        skew: spec.skew,
        // Half of the devices handle almost every file piece by piece.
        ...((this.scenario.seed + at) % 2 === 0 ? { wholeLimit: SMALL } : {}),
        partSize: this.hasTinyBlobs ? PARTS.tiny : PARTS.usual,
        vault: {
          now,
          ignoreCase: spec.ignoreCase,
          granularity: spec.granularity,
        },
      });
      actor.device.hook = (point, side) => this.reached(actor, point, side);
      this.watch(actor);
      this.guard(actor);
      this.actors.push(actor);
    }
    for (const step of this.scenario.steps) {
      await this.step(step);
    }
    await this.settle();
    verify(
      await readJournal(this.server, this.model),
      this.model,
      this.actors.map(({ name, device }) => ({ name, vault: device.vault })),
    );
    await this.rest();
  }

  /**
   * Get a device of the scenario.
   *
   * @param at Its number.
   * @returns The device with its user.
   */
  private actor(at: number): Actor {
    return this.actors[at % this.actors.length]!;
  }

  // --- Steps -----------------------------------------------------------------

  /**
   * Carry out one step.
   *
   * @param step The step to carry out.
   */
  private async step(step: Step): Promise<void> {
    switch (step.do) {
      case "user":
        await this.act(this.actor(step.device), step.action);
        return;
      case "closed": {
        // Obsidian is not there to see what happens to its files.
        const actor = this.actor(step.device);
        const { vault } = actor.device;
        const listener = vault.onEvent;
        vault.onEvent = undefined;
        this.note(actor, "closes Obsidian");
        for (const action of step.actions) {
          await this.act(actor, action, true);
        }
        vault.onEvent = listener;
        this.note(actor, "opens Obsidian");
        await actor.device.restart();
        return;
      }
      case "cycle":
        await this.cycle(this.actor(step.device), step.interrupts);
        return;
      case "sync":
        for (let turn = 0; turn < 2; turn++) {
          for (const actor of this.actors) {
            for (let left = 6; left > 0; left--) {
              if ((await this.cycle(actor, []))?.again !== true) {
                break;
              }
            }
          }
        }
        return;
      case "forget":
        await this.forget(this.actor(step.device));
        return;
      case "network": {
        const actor = this.actor(step.device);
        actor.online = step.online;
        this.note(actor, step.online ? "goes online" : "goes offline");
        return;
      }
      case "exclude": {
        const actor = this.actor(step.device);
        const { exclusions } = actor.device.settings;
        exclusions.splice(0, exclusions.length);
        if (step.pattern !== null) {
          exclusions.push(step.pattern);
          this.covered.add("exclude");
          this.excuse(actor);
        }
        this.note(actor, `excludes ${step.pattern ?? "nothing"}`);
        return;
      }
      case "limit": {
        const actor = this.actor(step.device);
        actor.device.settings.maxSize = step.size ?? NO_LIMIT;
        if (step.size !== null) {
          this.covered.add("limit");
          this.excuse(actor);
        }
        this.note(actor, `takes files up to ${step.size ?? "any size"}`);
        return;
      }
      case "disk": {
        const actor = this.actor(step.device);
        const { vault } = actor.device;
        const path = this.pick(actor, step.file) ?? pathOf(step.file);
        if (step.fault === null) {
          vault.faults.clear();
          this.note(actor, "has a disk that works");
        } else {
          vault.faults.set(path, step.fault);
          this.covered.add(`disk ${step.fault}`);
          this.excuse(actor);
          this.note(actor, `cannot ${step.fault} ${path}`);
        }
        return;
      }
      case "decide":
        await this.decide(this.actor(step.device), step.answer);
        return;
      case "wait":
        this.clock.pass(step.ms);
        this.note(null, `${step.ms} ms pass`);
        return;
    }
  }

  /**
   * Run one cycle of a device.
   *
   * @param actor The device.
   * @param interrupts What happens in the middle.
   * @returns The report, or `null` when the app was killed.
   *
   * @throws {Violation} When the engine throws an error of its own.
   */
  private async cycle(
    actor: Actor,
    interrupts: Interrupt[],
  ): Promise<CycleReport | null> {
    this.note(actor, "cycle {");
    this.leaveOut(actor);
    actor.running = true;
    actor.interrupts.push(...interrupts.map((interrupt) => ({ ...interrupt })));
    let report: CycleReport | null = null;
    let failure: unknown;
    try {
      report = await actor.device.cycle();
    } catch (error) {
      failure = error;
    }
    // A request that fails does not wait for the ones sent at the same time.
    await Promise.all(actor.nested.splice(0));
    actor.running = false;
    actor.writing = undefined;
    if (actor.dead) {
      // The requests that were running at the same time die too.
      await new Promise((resolve) => setTimeout(resolve, 0));
      actor.dead = false;
      if (actor.purged) {
        actor.purged = false;
        await this.forget(actor);
      } else {
        await actor.device.restart();
      }
      this.note(actor, "} killed, then started again");
      return null;
    }
    if (failure !== undefined) {
      const { stack = "" } = failure as Error;
      throw new Violation(
        "engine-threw",
        `${actor.name}: ${stack.split("\n").slice(0, 8).join("\n")}`,
      );
    }
    const { outcome, again, sent, applied } = report!;
    this.note(
      actor,
      `} ${outcome.kind}, sent ${sent}, applied ${applied}${again ? ", again" : ""}`,
    );
    if (outcome.kind === "stopped" || outcome.kind === "update") {
      throw new Violation(
        "stopped",
        `${actor.name}: ${JSON.stringify(outcome)}`,
      );
    }
    this.covered.add(`outcome ${outcome.kind}`);
    for (const [place, { hash, target }] of actor.partial) {
      if (hash === target) {
        actor.partial.delete(place);
      }
    }
    if (outcome.kind === "done" && !again) {
      const { state } = actor.device.engine;
      // A file that could not be read was not seen to come back.
      const unread = [...state.problems.values()].flatMap(({ code, path }) => {
        const bytes =
          code === "read-failed" && path !== undefined
            ? actor.device.vault.bytes(path)
            : null;
        return bytes ? tokensOf(bytes) : [];
      });
      const fresh = actor.fresh.splice(0);
      actor.fresh.push(...fresh.filter(({ token }) => unread.includes(token)));
      actor.folders.clear();
      const left = [...state.intents.values()].map(({ to }) => to);
      for (const place of [...actor.announced]) {
        if (!left.some((to) => to !== null && actor.place(to) === place)) {
          actor.announced.delete(place);
        }
      }
      const held = state.get("held") ?? [];
      for (const deletion of this.model.deletions) {
        if (
          deletion.device === actor.name &&
          !held.some(({ file }) => file === deletion.file)
        ) {
          deletion.cycles += 1;
        }
      }
    }
    return report;
  }

  /**
   * Note the files that a reconstruction does not look at.
   *
   * Once they are not excluded or too large anymore, nothing tells an old file
   * from one that the user took out of the trash.
   *
   * @param actor The device.
   */
  private leaveOut(actor: Actor): void {
    const { engine, vault, settings } = actor.device;
    if (engine.state.get("firstDone")) {
      return;
    }
    for (const [path, hash] of vault.snapshot()) {
      if (
        isExcluded(path, settings.exclusions) ||
        isTooLarge(vault.bytes(path)?.length ?? 0, settings.maxSize)
      ) {
        this.model.untrashed.add(`${actor.name} ${hash}`);
      }
    }
  }

  /**
   * Lose the local state of a device.
   *
   * @param actor The device.
   */
  private async forget(actor: Actor): Promise<void> {
    this.excuse(actor);
    // Without its state, a device cannot tell a file that came back from one
    // that was never deleted: the deletion of the journal applies.
    for (const removal of actor.fresh.splice(0)) {
      removal.undone = false;
    }
    actor.announced.clear();
    this.covered.add("forget");
    this.note(actor, "loses its local state");
    await actor.device.forget();
    this.guard(actor);
  }

  /**
   * Answer the question about many deletions, when there is one.
   *
   * @param actor The device.
   * @param answer Whether to delete, or to bring the files back.
   */
  private async decide(
    actor: Actor,
    answer: "delete" | "restore",
  ): Promise<void> {
    const { engine } = actor.device;
    const held = engine.state.get("held") ?? [];
    if (held.length === 0) {
      return;
    }
    this.covered.add(`decide ${answer}`);
    this.note(actor, `answers ${answer} for ${held.length} deletions`);
    if (answer === "restore") {
      for (const { file, base, side } of held) {
        for (const deletion of this.model.deletions) {
          deletion.excused ||= deletion.file === file;
        }
        if (side === "remote") {
          const node = engine.state.journal.graph(file)?.node(base);
          this.model.asked.push({
            device: actor.name,
            kind: "restore",
            file,
            hash: node?.state.hash ?? null,
          });
        }
      }
    }
    await engine.decide(answer);
  }

  /**
   * Allow the last deletions of a device to be undone.
   *
   * A deletion that the engine had no quiet cycle to see may be lost with the
   * local state, or while the file is left alone.
   *
   * @param actor The device.
   */
  private excuse(actor: Actor): void {
    for (const deletion of this.model.deletions) {
      if (deletion.device === actor.name && deletion.cycles < 2) {
        deletion.excused = true;
      }
    }
  }

  // --- Interruptions ---------------------------------------------------------

  /**
   * Keep a killed app from recording anything.
   *
   * The engine may handle the error that stands for its end, and go on.
   *
   * @param actor The device.
   */
  private guard(actor: Actor): void {
    const { store } = actor.device;
    const write = store.write.bind(store);
    store.write = async (writes) => {
      // What the user did just before the end was already on its way.
      if (actor.dead && writes.some(({ table }) => table !== "events")) {
        throw new Crash();
      }
      await write(writes);
    };
  }

  /**
   * Observe the writes and deletions of the engine on a disk.
   *
   * @param actor The device.
   */
  private watch(actor: Actor): void {
    const { vault } = actor.device;
    const write = vault.write.bind(vault);
    vault.write = (path, bytes, expected, mtime) => {
      actor.writing = {
        path,
        before: expected,
        target: this.model.know(bytes.slice()),
        started: false,
      };
      return write(path, bytes, expected, mtime);
    };
    const adopt = vault.adopt.bind(vault);
    vault.adopt = (name, hash, path, expected, mtime, onStart) => {
      actor.writing = {
        path,
        before: expected,
        target: hash,
        started: false,
      };
      return adopt(name, hash, path, expected, mtime, onStart);
    };
    const remove = vault.remove.bind(vault);
    vault.remove = async (path, expected) => {
      const count = vault.trash.length;
      try {
        return await remove(path, expected);
      } finally {
        for (const { bytes } of vault.trash.slice(count)) {
          if (hashOf(bytes) === expected) {
            this.model.replaced.add(expected);
          }
        }
      }
    };
  }

  /**
   * Handle a point where a device waits for its disk or for the server.
   *
   * @param actor The device.
   * @param point The method and the moment.
   * @param side Whether the server or the disk is concerned.
   *
   * @throws {Crash} When the app is killed there.
   * @throws {RemoteError} When the request fails, or loses its answer.
   */
  private async reached(
    actor: Actor,
    point: HookPoint,
    side: "remote" | "vault",
  ): Promise<void> {
    if (actor.dead) {
      throw new Crash();
    }
    this.follow(actor, point);
    const { method, when } = point;
    for (const interrupt of [...actor.interrupts]) {
      const { event } = interrupt;
      const network = event.do === "offline" || event.do === "limited";
      if (
        !actor.interrupts.includes(interrupt) ||
        (interrupt.method !== undefined && interrupt.method !== method) ||
        (interrupt.when !== undefined && interrupt.when !== when) ||
        (network && side === "vault") ||
        (event.do === "limited" && when !== "before")
      ) {
        continue;
      }
      if (interrupt.skip > 0) {
        interrupt.skip -= 1;
        continue;
      }
      actor.interrupts.splice(actor.interrupts.indexOf(interrupt), 1);
      await this.happen(actor, event, point);
    }
    if (side === "remote" && !actor.online && when === "before") {
      throw new RemoteError("offline", "NetworkError");
    }
  }

  /**
   * Follow the content of the file that the engine writes.
   *
   * @param actor The device.
   * @param point The point that was reached.
   */
  private follow(actor: Actor, { method, when }: HookPoint): void {
    const { writing } = actor;
    if ((method !== "write" && method !== "adopt") || !writing) {
      return;
    }
    const place = actor.place(writing.path);
    const bytes = actor.device.vault.bytes(writing.path);
    if (when === "during") {
      const hash = this.model.know(bytes!);
      const half = actor.partial.get(place);
      if (
        !writing.started &&
        writing.before !== null &&
        half?.hash !== writing.before &&
        // Nobody can tell a file cut at its start from one that was emptied,
        // even when the app ended just before it touched the file.
        ((half === undefined && !actor.announced.has(place)) ||
          writing.before !== EMPTY)
      ) {
        this.model.replaced.add(writing.before);
      }
      writing.started = true;
      if (hash !== writing.target) {
        actor.partial.set(place, { ...writing, hash });
      }
    } else if (when === "after") {
      if (bytes && hashOf(bytes) === writing.target) {
        actor.partial.delete(place);
        actor.announced.delete(place);
      }
    }
  }

  /**
   * Follow the files that the engine wrote, or was about to write, just before
   * the end of the app.
   *
   * The engine does not know how far the write went, and cannot tell what the
   * user does next from a modification of the previous content.
   *
   * @param actor The device.
   * @param at The point where the app ends.
   */
  private leaveUnrecorded(actor: Actor, at: string): void {
    const { writing } = actor;
    const bytes = writing && actor.device.vault.bytes(writing.path);
    if (
      writing &&
      at === "after write" &&
      // A write that failed on a full disk left its half, already followed.
      bytes &&
      hashOf(bytes) === writing.target
    ) {
      actor.partial.set(actor.place(writing.path), {
        ...writing,
        hash: writing.target,
      });
    }
    for (const { kind, to } of actor.device.engine.state.intents.values()) {
      if (kind === "create" || kind === "replace") {
        actor.announced.add(actor.place(to!));
      }
    }
  }

  /**
   * Make an event happen in the middle of a cycle.
   *
   * @param actor The device whose cycle is running.
   * @param event What happens there.
   * @param point The point where the cycle is.
   *
   * @throws {Crash} When the event kills the app.
   * @throws {RemoteError} When the event is a failed request.
   */
  private async happen(
    actor: Actor,
    event: Event,
    { method, when }: HookPoint,
  ): Promise<void> {
    const at = `${when} ${method}`;
    this.covered.add(`${event.do} ${at}`);
    switch (event.do) {
      case "user":
        this.note(actor, `  ${at}:`);
        await this.act(actor, event.action);
        return;
      case "other": {
        const other = this.actor(event.device);
        if (!other.running) {
          this.note(actor, `  ${at}: ${other.name} runs a cycle`);
          const nested = this.cycle(other, []);
          actor.nested.push(nested);
          await nested;
        }
        return;
      }
      case "offline":
        this.note(
          actor,
          `  ${at}: ${when === "after" ? "the answer is lost" : "the network fails"}`,
        );
        throw new RemoteError("offline", "NetworkError");
      case "slow":
        this.note(actor, `  ${at}: a minute passes`);
        this.clock.pass(61_000);
        return;
      case "limited":
        this.note(actor, `  ${at}: 429`);
        throw new RemoteError("waiting", "RateLimitExceeded", {
          status: 429,
          until: this.clock.now() + 30_000,
          budget:
            method === "uploadBlob"
              ? "blobs"
              : method === "applyWrites"
                ? "writes"
                : "other",
        });
      case "crash":
        this.note(actor, `  ${at}: the app is killed`);
        actor.dead = true;
        this.leaveUnrecorded(actor, at);
        actor.purged = event.forget;
        throw new Crash();
    }
  }

  // --- The end ---------------------------------------------------------------

  /**
   * Repair everything, and run cycles until nothing moves.
   *
   * @throws {Violation} When the devices never come to rest.
   */
  private async settle(): Promise<void> {
    this.note(null, "--- everything is repaired ---");
    for (const actor of this.actors) {
      actor.online = true;
      actor.interrupts.length = 0;
      actor.device.vault.faults.clear();
      actor.device.settings.exclusions.splice(0);
      actor.device.settings.maxSize = NO_LIMIT;
    }
    let quiet = 0;
    for (let round = 0; quiet < 2; round++) {
      if (round === MAX_ROUNDS) {
        throw new Violation(
          "never-rests",
          this.actors.flatMap((actor) => this.problems(actor)).join("\n"),
        );
      }
      // The problems are tried again after a growing delay. What a scan cannot
      // see is found once a day.
      const isLong = round === 0 && this.model.isDisguised;
      this.clock.pass(isLong ? 90_000_000 : 3_700_000);
      const writes = this.server.writes;
      let moved = false;
      for (const actor of this.actors) {
        let report: CycleReport | null;
        let left = 40;
        do {
          report = await this.cycle(actor, []);
          moved ||= report!.applied > 0;
        } while (report!.again && --left > 0);
        if (left === 0) {
          throw new Violation("never-rests", `${actor.name} asks again.`);
        }
        moved = (await this.unblock(actor)) || moved;
      }
      quiet = moved || this.server.writes !== writes ? 0 : quiet + 1;
    }
    for (const actor of this.actors) {
      for (const problem of this.problems(actor)) {
        this.note(actor, `still shows ${problem}`);
      }
    }
  }

  /**
   * Describe what a device still has to say.
   *
   * @param actor The device.
   * @returns The problems, one line each.
   */
  private problems(actor: Actor): string[] {
    const { state } = actor.device.engine;
    return [
      ...[...state.problems.values()].map(
        ({ code, path, detail }) => `${code} ${path} (${detail})`,
      ),
      ...[...state.intents.values()].map(
        ({ kind, from, to }) => `an unfinished ${kind} from ${from} to ${to}`,
      ),
      ...(state.get("pending") ? ["a batch that never arrived"] : []),
    ];
  }

  /**
   * Do what the plugin asks a user to do.
   *
   * @param actor The device.
   * @returns Whether there was something to do.
   */
  private async unblock(actor: Actor): Promise<boolean> {
    const { engine, vault } = actor.device;
    if ((engine.state.get("held") ?? []).length > 0) {
      await this.decide(actor, this.random.pick(["delete", "restore"]));
      return true;
    }
    const problems = [...engine.state.problems.values()];
    if (problems.some(({ code }) => code === "write-interrupted")) {
      this.covered.add("retry");
      this.note(actor, "tries again what was interrupted");
      await engine.retry();
      return true;
    }
    const leftover = problems.find(({ code }) => code === "move-interrupted");
    if (leftover?.path !== undefined && vault.bytes(leftover.path)) {
      this.note(actor, `deletes the leftover ${leftover.path}`);
      vault.delete(leftover.path);
      return true;
    }
    const clash = problems.find(({ code }) => code === "case-clash");
    if (clash?.path !== undefined && vault.bytes(clash.path)) {
      this.covered.add("case clash");
      const path = actor.device
        .paths()
        .find((other) => other.toLowerCase() === clash.path!.toLowerCase())!;
      const free = `other ${this.clock.now()}${path.slice(path.lastIndexOf("."))}`;
      this.rename(actor, path, free, false);
      return true;
    }
    return false;
  }

  /**
   * Verify that a device at rest stays at rest, even started again.
   *
   * @throws {Violation} When a cycle writes something.
   */
  private async rest(): Promise<void> {
    const writes = this.server.writes;
    const stuck = this.actors.flatMap((actor) => this.problems(actor));
    if (stuck.length > 0) {
      throw new Violation("not-at-rest", stuck.join("\n"));
    }
    for (const actor of this.actors) {
      const before = actor.device.vault.snapshot();
      await actor.device.restart();
      const report = await this.cycle(actor, []);
      const after = actor.device.vault.snapshot();
      if (
        this.server.writes !== writes ||
        report!.applied > 0 ||
        report!.again ||
        report!.outcome.kind !== "done" ||
        JSON.stringify([...before]) !== JSON.stringify([...after])
      ) {
        throw new Violation("not-at-rest", `${actor.name} still has work.`);
      }
    }
  }
}

/**
 * The result of one scenario.
 */
export interface Result {
  /**
   * The requirement that was not met, if any.
   */
  violation: Violation | null;

  /**
   * What happened, one line each.
   */
  log: string[];

  /**
   * What really took place.
   */
  covered: Set<string>;
}

/**
 * Run a scenario from start to end.
 *
 * @param scenario What has to happen.
 * @returns The result, the same for the same scenario.
 *
 * @throws {Error} When the simulation itself is wrong.
 */
export async function runScenario(scenario: Scenario): Promise<Result> {
  const random = new Random(scenario.seed + 1);
  // The identifiers of the packs decide the order of some operations.
  crypto.getRandomValues = <T extends ArrayBufferView | null>(array: T): T => {
    const { buffer, byteOffset, byteLength } = array!;
    new Uint8Array(buffer, byteOffset).set(random.bytes(byteLength));
    return array;
  };
  const simulation = new Simulation(scenario);
  const { log, covered } = simulation;
  try {
    await simulation.run();
    return { violation: null, log, covered };
  } catch (error) {
    if (!(error instanceof Violation)) {
      throw error;
    }
    return { violation: error, log, covered };
  } finally {
    // The real one is still on the prototype.
    Reflect.deleteProperty(crypto, "getRandomValues");
  }
}

/**
 * Describe a failing seed by the shortest scenario that fails the same way.
 *
 * @param seed The failing seed.
 * @param violation How it failed.
 * @returns The text to print.
 */
export async function explain(
  seed: number,
  violation: Violation,
): Promise<string> {
  const best = await shrink(
    scenarioOf(seed),
    async (candidate) =>
      (await runScenario(candidate)).violation?.rule === violation.rule,
  );
  const result = await runScenario(best);
  return [
    `seed ${seed}: ${violation.rule}`,
    result.violation!.message,
    `devices: ${JSON.stringify(best.devices)}`,
    ...result.log,
    `Replay with SIM_START=${seed} SIM_SEEDS=1.`,
  ].join("\n");
}
