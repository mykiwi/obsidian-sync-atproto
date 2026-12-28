/**
 * Film the plugin again, for the README and the documentation.
 *
 * Usage: node tools/demo/main.mjs [folder of the videos]
 *
 * It needs Docker, Google Chrome, sqlite3 and xxd. Everything is local, with a
 * test account, but the sign-in pages: they are the ones of OAUTH_SITE_URL.
 * Nothing stays but the videos.
 */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { cutVideos } from "./cut.mjs";
import { prepareSet } from "./set.mjs";
import { playStory } from "./story.mjs";

/**
 * Film the story, and write its videos.
 *
 * @param {string} target The folder of the videos.
 */
async function film(target) {
  await mkdir(target, { recursive: true });
  await using running = new AsyncDisposableStack();
  for (const signal of ["SIGINT", "SIGTERM"]) {
    // The containers would stay after the program.
    process.once(signal, () => {
      void running.disposeAsync().finally(() => process.exit(1));
    });
  }
  const images = await mkdtemp(join(tmpdir(), "demo-film-"));
  running.defer(() => rm(images, { recursive: true, force: true }));
  const set = await prepareSet(running);
  await cutVideos(await playStory(set, images), target);
}

await film(resolve(process.argv[2] ?? "docs/media"));
