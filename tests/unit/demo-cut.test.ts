import { afterEach, beforeEach, expect, test } from "vitest";
import { nodeModule } from "../helpers/node.js";

/**
 * What the test uses of the module `node:child_process`.
 */
interface NodeChildProcess {
  /**
   * Run a program to its end, and fail when it does.
   */
  execFileSync(
    file: string,
    parameters: string[],
    options: { encoding: "utf8"; stdio: "pipe" },
  ): string;
}

/**
 * What the test uses of the module `node:fs`.
 */
interface NodeFs {
  /**
   * Create a new folder whose name starts with a prefix.
   */
  mkdtempSync(prefix: string): string;

  /**
   * Delete a folder and what it contains.
   */
  rmSync(path: string, options: { recursive: true }): void;
}

/**
 * The files of this machine, which the tools work with.
 */
const fs = nodeModule<NodeFs>("node:fs");

/**
 * Where the images and the videos of the test are.
 */
let folder: string;

beforeEach(() => {
  const system = nodeModule<{ tmpdir(): string }>("node:os");
  folder = fs.mkdtempSync(`${system.tmpdir()}/demo-cut-`);
});

afterEach(() => {
  fs.rmSync(folder, { recursive: true });
});

/**
 * A program that films two screens for four seconds, cuts the videos, and
 * tells what they are made of. The second screen changes after two seconds.
 */
const PROGRAM = `
import sharp from "sharp";
import { cutVideos } from "./tools/demo/cut.mjs";
const folder = process.argv[1];
const image = async (name, background) => {
  const path = folder + "/" + name + ".jpg";
  await sharp({ create: { width: 1280, height: 800, channels: 3, background } })
    .jpeg()
    .toFile(path);
  return path;
};
const screens = {
  left: { images: [{ time: 0, path: await image("a", "#ff0000") }] },
  right: {
    images: [
      { time: 0, path: await image("b", "#00ff00") },
      { time: 2000, path: await image("c", "#0000ff") },
    ],
  },
};
const scenes = [
  { video: "one", caption: "A < B & C", screens: ["left", "right"], start: 0, end: 4000, speed: 1 },
  { video: "one", caption: "", screens: [], start: 4000, end: 9000, speed: 1 },
  { video: "two", caption: "Fast", screens: ["right"], start: 0, end: 4000, speed: 2, intro: { caption: "Intro", speed: 4 } },
];
await cutVideos({ scenes, screens }, folder);
const result = {};
for (const name of ["one", "two", "intro"]) {
  const video = sharp(folder + "/" + name + ".webp", { animated: true });
  const { width, pageHeight, delay } = await video.metadata();
  const { data, info } = await sharp(folder + "/" + name + ".webp", { page: 1 })
    .raw()
    .toBuffer({ resolveWithObject: true });
  const at = (300 * info.width + 900) * info.channels;
  result[name] = { width, height: pageHeight, delay, pixel: [...data.subarray(at, at + 3)] };
}
console.log(JSON.stringify(result));
`;

test("the videos show each screen for as long as it stayed", () => {
  const said = nodeModule<NodeChildProcess>("node:child_process").execFileSync(
    "node",
    ["--input-type=module", "-e", PROGRAM, folder],
    {
      encoding: "utf8",
      stdio: "pipe",
    },
  );
  const videos = JSON.parse(said.trim().split("\n").pop() ?? "") as Record<
    string,
    { width: number; height: number; delay: number[]; pixel: number[] }
  >;
  // The last image stays two seconds more.
  expect(videos).toMatchObject({
    one: { width: 1200, height: 660, delay: [2000, 4000] },
    two: { width: 1200, height: 660, delay: [1000, 3000] },
    intro: { width: 1200, height: 660, delay: [500, 2500] },
  });
  for (const { pixel } of Object.values(videos)) {
    const [red = 255, green = 255, blue = 0] = pixel;
    expect(blue).toBeGreaterThan(200);
    expect(red + green).toBeLessThan(80);
  }
});
