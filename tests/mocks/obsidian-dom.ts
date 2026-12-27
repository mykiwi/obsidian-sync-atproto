/**
 * What an element gets when it is created.
 */
interface ElementInfo {
  /**
   * The classes, as a list or separated by spaces.
   */
  cls?: string | string[];

  /**
   * The content.
   */
  text?: string | DocumentFragment;

  /**
   * The attributes.
   */
  attr?: Record<string, string | number | boolean | null>;

  /**
   * The parent, when the function has none.
   */
  parent?: Node;

  /**
   * Whether to add the element before the other children.
   */
  prepend?: boolean;

  /**
   * The tooltip.
   */
  title?: string;

  /**
   * The value of a field.
   */
  value?: string;

  /**
   * The type of a field.
   */
  type?: string;

  /**
   * The hint of an empty field.
   */
  placeholder?: string;

  /**
   * The target of a link.
   */
  href?: string;
}

/**
 * The attributes that have their own name in `ElementInfo`.
 */
const DIRECT_ATTRIBUTES = [
  "title",
  "value",
  "type",
  "placeholder",
  "href",
] as const;

/**
 * Split classes that are separated by spaces.
 */
function classesOf(value: string | string[]): string[] {
  return [value].flat().flatMap((part) => part.split(" ").filter(Boolean));
}

/**
 * Set an attribute as Obsidian does: `null` removes it.
 */
function setAttribute(
  element: Element,
  name: string,
  value: string | number | boolean | null,
): void {
  if (value === null) {
    element.removeAttribute(name);
  } else {
    element.setAttribute(name, String(value));
  }
}

/**
 * Create an element with the helper that Obsidian adds to every node.
 *
 * @param tag The kind of element, such as `div`.
 * @param info Its classes, or its description.
 * @param setUp What to do with the element.
 * @param parent The node that gets the element.
 *
 * @throws {Error} When the test has no DOM.
 */
export function newElement(
  tag: string,
  info: ElementInfo | string = {},
  setUp?: (element: HTMLElement) => void,
  parent?: Node,
): HTMLElement {
  if (typeof document === "undefined") {
    throw new Error(
      "This test needs the comment `@vitest-environment happy-dom`.",
    );
  }
  const element = document.createElement(tag);
  const options = typeof info === "string" ? { cls: info } : info;
  element.classList.add(...classesOf(options.cls ?? []));
  if (options.text !== undefined) {
    element.append(options.text);
  }
  for (const name of DIRECT_ATTRIBUTES) {
    if (options[name] !== undefined) {
      setAttribute(element, name, options[name]);
    }
  }
  for (const [name, value] of Object.entries(options.attr ?? {})) {
    setAttribute(element, name, value);
  }
  const target = parent ?? options.parent;
  if (options.prepend) {
    target?.insertBefore(element, target.firstChild);
  } else {
    target?.appendChild(element);
  }
  setUp?.(element);
  return element;
}

/**
 * The functions that Obsidian adds to every node.
 */
const NODE_HELPERS = {
  createEl(
    this: Node,
    tag: string,
    info?: ElementInfo | string,
    setUp?: (element: HTMLElement) => void,
  ) {
    return newElement(tag, info, setUp, this);
  },
  createDiv(
    this: Node,
    info?: ElementInfo | string,
    setUp?: (element: HTMLElement) => void,
  ) {
    return newElement("div", info, setUp, this);
  },
  createSpan(
    this: Node,
    info?: ElementInfo | string,
    setUp?: (element: HTMLElement) => void,
  ) {
    return newElement("span", info, setUp, this);
  },
  empty(this: Node) {
    while (this.lastChild) {
      this.removeChild(this.lastChild);
    }
  },
  detach(this: Node) {
    this.parentNode?.removeChild(this);
  },
  appendText(this: Node, text: string) {
    this.appendChild(document.createTextNode(text));
  },
};

/**
 * The functions that Obsidian adds to every element.
 */
const ELEMENT_HELPERS = {
  getText(this: Element) {
    return this.textContent ?? "";
  },
  setText(this: Element, text: string | DocumentFragment) {
    this.replaceChildren(text);
  },
  addClass(this: Element, ...classes: string[]) {
    this.classList.add(...classesOf(classes));
  },
  addClasses(this: Element, classes: string[]) {
    this.classList.add(...classesOf(classes));
  },
  removeClass(this: Element, ...classes: string[]) {
    this.classList.remove(...classesOf(classes));
  },
  removeClasses(this: Element, classes: string[]) {
    this.classList.remove(...classesOf(classes));
  },
  toggleClass(this: Element, classes: string | string[], value: boolean) {
    for (const name of classesOf(classes)) {
      this.classList.toggle(name, value);
    }
  },
  hasClass(this: Element, name: string) {
    return this.classList.contains(name);
  },
  getAttr(this: Element, name: string) {
    return this.getAttribute(name);
  },
  setAttr(
    this: Element,
    name: string,
    value: string | number | boolean | null,
  ) {
    setAttribute(this, name, value);
  },
  setAttrs(
    this: Element,
    attributes: Record<string, string | number | boolean | null>,
  ) {
    for (const [name, value] of Object.entries(attributes)) {
      setAttribute(this, name, value);
    }
  },
  find(this: Element, selector: string) {
    return this.querySelector(selector);
  },
  findAll(this: Element, selector: string) {
    return [...this.querySelectorAll(selector)];
  },
};

/**
 * The functions that Obsidian adds to the elements of a page.
 */
const HTML_HELPERS = {
  show(this: HTMLElement) {
    this.style.removeProperty("display");
  },
  hide(this: HTMLElement) {
    this.style.setProperty("display", "none");
  },
  toggle(this: HTMLElement, show: boolean) {
    HTML_HELPERS[show ? "show" : "hide"].call(this);
  },
  isShown(this: HTMLElement) {
    // The test DOM has no layout: only the styles tell what is visible.
    return this.isConnected && !this.closest('[style*="display: none"]');
  },
  setCssProps(this: HTMLElement, props: Record<string, string>) {
    for (const [name, value] of Object.entries(props)) {
      this.style.setProperty(name, value);
    }
  },
  setCssStyles(this: HTMLElement, styles: Partial<CSSStyleDeclaration>) {
    Object.assign(this.style, styles);
  },
  onClickEvent(
    this: HTMLElement,
    listener: (event: MouseEvent) => unknown,
    options?: boolean | AddEventListenerOptions,
  ) {
    this.addEventListener("click", listener, options);
    this.addEventListener("auxclick", listener, options);
  },
};

/**
 * Add the helpers of Obsidian to the DOM of the test, when it has one.
 */
export function installHelpers(): void {
  const scope = globalThis as unknown as Record<string, unknown>;
  // Node has no `window`, which the code of the plugin uses for its timers.
  scope.window ??= globalThis;
  if (typeof document === "undefined") {
    return;
  }
  scope.activeWindow = window;
  scope.activeDocument = document;
  const define = (target: object, helpers: object): void => {
    for (const [name, value] of Object.entries(helpers)) {
      Object.defineProperty(target, name, {
        value: value as unknown,
        configurable: true,
        writable: true,
      });
    }
  };
  define(Node.prototype, NODE_HELPERS);
  define(Element.prototype, ELEMENT_HELPERS);
  define(HTMLElement.prototype, HTML_HELPERS);
  Object.defineProperty(Node.prototype, "doc", {
    get: () => document,
    configurable: true,
  });
  Object.defineProperty(Node.prototype, "win", {
    get: () => window,
    configurable: true,
  });
  define(globalThis, {
    createEl: (
      tag: string,
      info?: ElementInfo | string,
      setUp?: (element: HTMLElement) => void,
    ) => newElement(tag, info, setUp),
    createDiv: (
      info?: ElementInfo | string,
      setUp?: (element: HTMLElement) => void,
    ) => newElement("div", info, setUp),
    createSpan: (
      info?: ElementInfo | string,
      setUp?: (element: HTMLElement) => void,
    ) => newElement("span", info, setUp),
    createFragment: (setUp?: (fragment: DocumentFragment) => void) => {
      const fragment = document.createDocumentFragment();
      setUp?.(fragment);
      return fragment;
    },
  });
}

/**
 * Show an icon in an element, as an attribute that a test can read.
 *
 * @param parent The element that gets the icon.
 * @param icon The name of the icon.
 *
 * @throws {Error} When the test has no DOM.
 */
export function setIcon(parent: HTMLElement, icon: string): void {
  parent.replaceChildren(
    newElement("span", { cls: "svg-icon", attr: { "data-icon": icon } }),
  );
}

/**
 * Give a tooltip to an element.
 *
 * @param element The element to describe.
 * @param tooltip The text, which screen readers also use.
 */
export function setTooltip(element: HTMLElement, tooltip: string): void {
  element.setAttribute("aria-label", tooltip);
}

installHelpers();
