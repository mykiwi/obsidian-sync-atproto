/**
 * Turn the images of the film into videos, as animated WebP images: a README
 * shows them everywhere, without a player.
 */
import { stat } from "node:fs/promises";
import { join } from "node:path";
import sharp from "sharp";
import { SCREEN } from "./screen.mjs";

/**
 * The size of a video before it is reduced: two narrow screens, and a caption.
 */
const FRAME = { width: 1600, height: 880 };

/**
 * The height of the caption.
 */
const CAPTION = FRAME.height - SCREEN.height;

/**
 * The width of a finished video.
 */
const WIDTH = 1200;

/**
 * The height of a video, for a width of one.
 */
const RATIO = FRAME.height / FRAME.width;

/**
 * The number of images per second.
 */
const RATE = 12;

/**
 * How long the last image stays, in milliseconds.
 */
const LAST = 2000;

/**
 * A part of a video.
 *
 * @typedef {object} Shot
 * @property {string[]} screens The names of the screens to show.
 * @property {string} caption What to read above them.
 * @property {number} start When it starts in the film, in milliseconds.
 * @property {number} end When it ends.
 * @property {number} speed How many times faster than what happened.
 */

/**
 * Make a text safe in an SVG.
 *
 * @param {string} text Any text.
 * @returns {string} The text, escaped.
 */
function escapeText(text) {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;");
}

/**
 * Write the texts of an image: the caption, and the name of each screen.
 *
 * @param {string} caption What to read at the top.
 * @param {string[]} names The names of the screens.
 * @returns {Promise<Buffer>} The background of the image, as a PNG.
 */
function paintTexts(caption, names) {
  const alone = names.length === 1;
  const labels = names.map((name, index) => {
    const x = alone ? 80 : index === 0 ? 16 : FRAME.width - 16;
    const anchor = alone ? "middle" : index === 0 ? "start" : "end";
    const y = alone ? CAPTION + 26 : CAPTION - 10;
    return `<text x="${x}" y="${y}" text-anchor="${anchor}" font-size="20" fill="#c4b5fd">${name.toUpperCase()}</text>`;
  });
  const svg = `<svg viewBox="0 0 ${FRAME.width} ${FRAME.height}" width="${WIDTH}" height="${WIDTH * RATIO}" font-family="Noto Sans, sans-serif" font-weight="bold">
<rect width="100%" height="100%" fill="#1e1b2e"/>
<text x="50%" y="${alone ? 52 : 42}" text-anchor="middle" font-size="34" fill="#fff">${escapeText(caption)}</text>${labels.join("")}</svg>`;
  return sharp(Buffer.from(svg)).removeAlpha().png().toBuffer();
}

/**
 * Paint an image of a video.
 *
 * @param {Buffer} texts The background, with its texts.
 * @param {string[]} paths The images of the screens to show.
 * @returns {Promise<Buffer>} The image, as a PNG.
 */
async function paint(texts, paths) {
  const scale = WIDTH / FRAME.width;
  const width = paths.length === 1 ? SCREEN.width : FRAME.width / 2 - 2;
  const lefts =
    paths.length === 1 ? [(FRAME.width - width) / 2] : [0, FRAME.width - width];
  const pictures = await Promise.all(
    paths.map((path) =>
      sharp(path)
        .resize(Math.round(width * scale), Math.round(SCREEN.height * scale), {
          fit: "fill",
        })
        .toBuffer(),
    ),
  );
  return sharp(texts)
    .composite(
      pictures.map((input, index) => ({
        input,
        left: Math.round((lefts[index] ?? 0) * scale),
        top: Math.round(CAPTION * scale),
      })),
    )
    .png({ compressionLevel: 1 })
    .toBuffer();
}

/**
 * Write a video.
 *
 * @param {string} path The file to write.
 * @param {Shot[]} shots What it shows, in order.
 * @param {Record<string, { images: { time: number; path: string }[] }>} screens The images of the film.
 */
export async function cutVideo(path, shots, screens) {
  /**
   * The images to paint, each with the time that it stays.
   *
   * @type {{ caption: string; shown: { name: string; path: string }[]; delay: number }[]}
   */
  const frames = [];
  for (const { caption, start, end, speed, ...shot } of shots) {
    const count = Math.max(
      1,
      Math.round(((end - start) / speed / 1000) * RATE),
    );
    for (let index = 0; index < count; index++) {
      const time = start + (index * speed * 1000) / RATE;
      const shown = shot.screens.map((name) => {
        const images = screens[name]?.images ?? [];
        const image = images.findLast((one) => one.time <= time) ?? images[0];
        return { name, path: image?.path ?? "" };
      });
      const last = frames.at(-1);
      const isSame =
        last?.caption === caption &&
        last.shown.length === shown.length &&
        last.shown.every((one, at) => one.path === shown[at]?.path);
      if (isSame) {
        last.delay += 1000 / RATE;
      } else {
        frames.push({ caption, shown, delay: 1000 / RATE });
      }
    }
  }
  const last = frames.at(-1);
  if (last) {
    last.delay += LAST;
  }
  const captions = new Map();
  const images = await Promise.all(
    frames.map(async ({ caption, shown }) => {
      const names = shown.map(({ name }) => name);
      const key = [caption, ...names].join("|");
      if (!captions.has(key)) {
        captions.set(key, paintTexts(caption, names));
      }
      return paint(
        await captions.get(key),
        shown.map(({ path: image }) => image),
      );
    }),
  );
  await sharp(images, { join: { animated: true }, limitInputPixels: false })
    .webp({
      quality: 72,
      effort: 2,
      delay: frames.map(({ delay }) => Math.round(delay)),
      loop: 0,
    })
    .toFile(path);
  const seconds = frames.reduce((sum, { delay }) => sum + delay, 0) / 1000;
  const { size } = await stat(path);
  console.log(
    `${path}: ${seconds.toFixed(0)} s, ${(size / 1e6).toFixed(1)} MB`,
  );
}

/**
 * Write every video of the story.
 *
 * @param {Awaited<ReturnType<typeof import("./story.mjs").playStory>>} story What was filmed.
 * @param {string} folder Where to write them.
 */
export async function cutVideos({ scenes, screens }, folder) {
  const intro = scenes.flatMap((scene) =>
    scene.intro ? [{ ...scene, ...scene.intro }] : [],
  );
  const videos = Map.groupBy(
    scenes.filter(({ video, caption }) => video && caption),
    ({ video }) => video,
  );
  videos.set("intro", intro);
  await Promise.all(
    [...videos].map(([name, shots]) =>
      cutVideo(join(folder, `${name}.webp`), shots, screens),
    ),
  );
}
