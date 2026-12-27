import type { SendRequest } from "../../src/obsidian/fetch.js";
import type { Account } from "./local-pds.js";
import { nodeModule } from "./node.js";

/**
 * What the helper uses of the module `node:http`.
 */
interface NodeHttp {
  /**
   * Send a request.
   */
  request(
    url: URL,
    options: { method: string; headers: Record<string, string> },
    respond: (answer: NodeAnswer) => void,
  ): {
    /**
     * Listen to the failure of the request.
     */
    on(event: "error", listener: (error: Error) => void): void;

    /**
     * Send the body and finish.
     */
    end(body?: string): void;
  };
}

/**
 * An answer of the module `node:http`.
 */
interface NodeAnswer {
  /**
   * The HTTP status.
   */
  statusCode: number;

  /**
   * The headers, with lower-case names.
   */
  headers: Record<string, string> & { "set-cookie"?: string[] };

  /**
   * Choose text rather than bytes.
   */
  setEncoding(encoding: string): void;

  /**
   * Listen to the body.
   */
  on(event: "data" | "end", listener: (chunk: string) => void): void;
}

/**
 * Send a request as a page of a browser would.
 *
 * A `fetch` cannot do it, because it writes the `sec-fetch` headers itself.
 *
 * @param url The address to reach.
 * @param headers The headers to send.
 * @param body The body, which makes the request a `POST`.
 * @returns The answer.
 */
function browse(
  url: URL,
  headers: Record<string, string>,
  body?: string,
): Promise<{ answer: NodeAnswer; text: string }> {
  const http = nodeModule<NodeHttp>("node:http");
  return new Promise((resolve, reject) => {
    const method = body === undefined ? "GET" : "POST";
    const request = http.request(url, { method, headers }, (answer) => {
      let text = "";
      answer.setEncoding("utf8");
      answer.on("data", (chunk) => {
        text += chunk;
      });
      answer.on("end", () => resolve({ answer, text }));
    });
    request.on("error", reject);
    request.end(body);
  });
}

/**
 * Answer the page of the server in place of the user.
 *
 * It sends what the scripts of that page send, through routes that belong to
 * the reference server: an upgrade may change them.
 *
 * @param page The page to open.
 * @param account Who signs in, or `null` to refuse.
 * @returns The address that the server sends the browser to.
 *
 * @throws {Error} When the server refuses a step.
 */
export async function answerSignIn(
  page: URL,
  account: Account | null,
): Promise<string> {
  const cookies = new Map<string, string>();
  const visit = async (
    path: string,
    headers: Record<string, string>,
    body?: object,
  ) => {
    const { answer, text } = await browse(
      new URL(path, page),
      {
        cookie: [...cookies].map((pair) => pair.join("=")).join("; "),
        ...headers,
      },
      body && JSON.stringify(body),
    );
    for (const cookie of answer.headers["set-cookie"] ?? []) {
      const [, name = "", value = ""] = /^([^=]+)=([^;]*)/.exec(cookie) ?? [];
      cookies.set(name, value);
    }
    if (answer.statusCode >= 400) {
      throw new Error(`${path}: ${answer.statusCode} ${text.slice(0, 300)}`);
    }
    return { location: answer.headers.location, text };
  };
  const opened = await visit(page.href, {
    accept: "text/html",
    "sec-fetch-mode": "navigate",
    "sec-fetch-dest": "document",
    "sec-fetch-site": "none",
  });
  if (opened.location !== undefined) {
    return opened.location;
  }
  const call = async (action: string, body: object, token?: string) => {
    const { text } = await visit(
      `/@atproto/oauth-provider/~api/${action}`,
      {
        "content-type": "application/json",
        "x-csrf-token": cookies.get("csrf-token") ?? "",
        origin: page.origin,
        referer: page.href,
        "sec-fetch-mode": "same-origin",
        "sec-fetch-site": "same-origin",
        ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
      },
      body,
    );
    return JSON.parse(text) as {
      url: string;
      account: { did: string };
      ephemeralToken?: string;
    };
  };
  let end: string;
  if (account === null) {
    ({ url: end } = await call("reject", {}));
  } else {
    const signedIn = await call("sign-in", {
      locale: "en",
      identifier: account.handle,
      password: account.password,
      remember: true,
    });
    ({ url: end } = await call(
      "consent",
      { did: signedIn.account.did },
      signedIn.ephemeralToken,
    ));
  }
  // This last page of the server only redirects, and holds the same parameters.
  const { searchParams } = new URL(end);
  const target = searchParams.get("redirect_uri") ?? "";
  searchParams.delete("redirect_uri");
  searchParams.delete("redirect_mode");
  return `${target}#${searchParams.toString()}`;
}

/**
 * Send requests as Obsidian does, on the network of the tests.
 *
 * It copies what the desktop application was seen to do: a plain object for the
 * headers, a list for a repeated one, and only exact buffers for the body.
 *
 * @param request The parameters of the request.
 * @returns The answer.
 *
 * @throws {TypeError} When the network fails.
 */
export const requestLikeObsidian: SendRequest = async (request) => {
  const { url, method, contentType, body } = request;
  const response = await fetch(url, {
    method,
    headers: {
      ...request.headers,
      ...(contentType === undefined ? {} : { "Content-Type": contentType }),
    },
    body: body instanceof ArrayBuffer ? body : undefined,
  });
  const headers: Record<string, string | string[]> = {};
  response.headers.forEach((value, name) => {
    headers[name] = name === "set-cookie" ? [value] : value;
  });
  return {
    status: response.status,
    headers: headers as Record<string, string>,
    arrayBuffer: await response.arrayBuffer(),
    text: "",
    json: null,
  };
};
