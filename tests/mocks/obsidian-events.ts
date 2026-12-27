/**
 * What a subscription gives back, to end it.
 */
export interface EventRef {
  /**
   * The object that delivers the event.
   */
  source: Events;

  /**
   * The event that the callback waits for.
   */
  name: string;

  /**
   * The function to call, whatever its arguments.
   */
  callback: (...data: never[]) => unknown;

  /**
   * The value of `this` in the callback.
   */
  context: unknown;
}

/**
 * An object that delivers events, in the order of the subscriptions.
 */
export class Events {
  /**
   * The subscriptions, oldest first.
   */
  private refs: EventRef[] = [];

  /**
   * Subscribe to an event.
   *
   * @param name The event to wait for.
   * @param callback The function to call each time.
   * @param context The value of `this` in the callback.
   * @returns The subscription.
   */
  on(
    name: string,
    callback: (...data: never[]) => unknown,
    context?: unknown,
  ): EventRef {
    const ref = { source: this, name, callback, context };
    this.refs.push(ref);
    return ref;
  }

  /**
   * End the subscriptions of a function.
   *
   * @param name The event that it waited for.
   * @param callback The function that was given to `on`.
   */
  off(name: string, callback: (...data: never[]) => unknown): void {
    this.refs = this.refs.filter(
      (ref) => ref.name !== name || ref.callback !== callback,
    );
  }

  /**
   * End a subscription.
   *
   * @param ref The subscription that `on` returned.
   */
  offref(ref: EventRef): void {
    this.refs = this.refs.filter((other) => other !== ref);
  }

  /**
   * Deliver an event at once.
   *
   * An error in a callback never reaches the one that delivers the event.
   *
   * @param name The event to deliver.
   * @param data The arguments of the callbacks.
   */
  trigger(name: string, ...data: unknown[]): void {
    for (const ref of [...this.refs]) {
      if (ref.name === name) {
        try {
          (ref.callback as (...data: unknown[]) => unknown).apply(
            ref.context,
            data,
          );
        } catch (error) {
          setTimeout(() => {
            throw error;
          }, 0);
        }
      }
    }
  }
}

/**
 * Something with a life cycle, which releases what it registered.
 */
export class Component {
  /**
   * Indicates if `load` ran, and `unload` did not.
   */
  protected loaded = false;

  /**
   * What to run when the component ends, oldest first.
   */
  private readonly cleanups: (() => unknown)[] = [];

  /**
   * The components that live as long as this one.
   */
  private readonly children: Component[] = [];

  /**
   * Start the component, then its children.
   *
   * @returns A promise when `onload` is asynchronous.
   */
  load(): void | Promise<void> {
    if (this.loaded) {
      return undefined;
    }
    this.loaded = true;
    const started = this.onload();
    for (const child of [...this.children]) {
      void child.load();
    }
    return started;
  }

  /**
   * Prepare the component. A subclass overrides it.
   */
  onload(): void | Promise<void> {
    return undefined;
  }

  /**
   * End the children, then release what was registered.
   *
   * As in the app, nothing happens when the component is not loaded.
   */
  unload(): void {
    if (!this.loaded) {
      return;
    }
    this.loaded = false;
    while (this.children.length > 0) {
      this.children.pop()!.unload();
    }
    while (this.cleanups.length > 0) {
      this.cleanups.pop()!();
    }
    this.onunload();
  }

  /**
   * Finish the component. A subclass overrides it.
   */
  onunload(): void {}

  /**
   * Tie the life of another component to this one.
   *
   * @template T The class of the child.
   *
   * @param child The component to start and end with this one.
   */
  addChild<T extends Component>(child: T): T {
    this.children.push(child);
    if (this.loaded) {
      void child.load();
    }
    return child;
  }

  /**
   * End a child before its parent.
   *
   * @template T The class of the child.
   *
   * @param child The component to end.
   */
  removeChild<T extends Component>(child: T): T {
    const index = this.children.indexOf(child);
    if (index !== -1) {
      this.children.splice(index, 1);
      child.unload();
    }
    return child;
  }

  /**
   * Run a function when the component ends.
   *
   * @param cleanup The function to run once.
   */
  register(cleanup: () => unknown): void {
    this.cleanups.push(cleanup);
  }

  /**
   * End a subscription with the component.
   *
   * @param ref The subscription.
   */
  registerEvent(ref: EventRef): void {
    this.register(() => ref.source.offref(ref));
  }

  /**
   * Listen to a DOM event until the component ends.
   *
   * @param target The window, document or element to listen to.
   * @param type The name of the event.
   * @param callback The function to call each time.
   * @param options The options of `addEventListener`.
   */
  registerDomEvent(
    target: EventTarget,
    type: string,
    callback: (event: Event) => unknown,
    options?: boolean | AddEventListenerOptions,
  ): void {
    target.addEventListener(type, callback, options);
    this.register(() => target.removeEventListener(type, callback, options));
  }

  /**
   * Stop a timer with the component.
   *
   * @param id The timer that `setInterval` returned.
   * @returns The same timer.
   */
  registerInterval(id: number): number {
    this.register(() => clearInterval(id));
    return id;
  }
}
