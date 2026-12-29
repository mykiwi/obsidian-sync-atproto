import type { FetchLocal } from "../../src/obsidian/large-files.js";
import type { App } from "../mocks/obsidian.js";

/**
 * The way that a web view answers when it is asked for a part of a file.
 *
 * - `ranges` gives the part.
 * - `media` gives the part of a sound or a video, and refuses the others, as an
 *   iPhone does.
 * - `whole` gives the whole file.
 * - `start` gives the beginning of the file, with the right length.
 */
export type WebViewKind = "ranges" | "media" | "whole" | "start";

/**
 * A web view that shows the files of a vault in memory.
 */
export class WebView {
  /**
   * The ranges that were asked, each with the path of the file.
   */
  readonly asked: string[] = [];

  /**
   * What happens when a part of a file is asked, before the answer.
   */
  onAsk: (path: string) => void = () => undefined;

  /**
   * The largest number of bytes that left at once.
   */
  largest = 0;

  /**
   * Create a new web view instance.
   *
   * @param app The app that has the vault.
   * @param kind How it answers.
   */
  constructor(
    private readonly app: App,
    public kind: WebViewKind = "ranges",
  ) {}

  /**
   * Answer a request, in packets of 5 bytes.
   *
   * @param url The address of the file.
   * @param options The options of the request.
   * @returns The answer.
   */
  readonly fetch: FetchLocal = async (url, options) => {
    const path = decodeURI(new URL(url).pathname.slice(1));
    const range = options.headers["Range"]!;
    this.asked.push(`${path} ${range}`);
    const bytes = this.app.disk.bytes(path);
    this.onAsk(path);
    if (!bytes || (this.kind === "media" && !path.endsWith(".m4a"))) {
      return new Response("no", { status: 404 });
    }
    const [from, to] = range.replace("bytes=", "").split("-").map(Number);
    const length = to! + 1 - from!;
    const start = this.kind === "start" ? 0 : from!;
    const part =
      this.kind === "whole" ? bytes : bytes.slice(start, start + length);
    let at = 0;
    return new Response(
      new ReadableStream({
        pull: (controller) => {
          if (at >= part.length) {
            controller.close();
            return;
          }
          controller.enqueue(part.slice(at, at + 5));
          at += 5;
          this.largest = Math.max(this.largest, Math.min(at, part.length));
        },
      }),
    );
  };
}
