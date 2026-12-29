An Obsidian plugin (desktop, iOS, Android) that syncs a vault, end-to-end encrypted and with its history, through a private Space of the user's AT Protocol account.

[GitHub](https://github.com/mykiwi/obsidian-sync-atproto) is the source of truth, because Obsidian reads the plugin and downloads its releases there. Tangled is a mirror, which only gets what is pushed to it.

## Commands

[mise](https://mise.jdx.dev/) installs the tools and runs every task (`mise tasks` lists them). There are no npm scripts. The packages come from pnpm, through `mise run install`.

```sh
mise run check         # everything that must pass before a commit
mise run check:test    # or one check alone: check:format, check:lint, check:types, check:unused, check:docs, check:bundle, check:mobile
mise run format        # oxfmt
mise run build         # release build, in dist/
mise run dev:local     # rebuild into vault/ at each change, with a local PDS and two accounts
mise run obsidian:start  # a real Obsidian in a Docker container; add a number for more devices
```

For one test, call vitest directly. mise puts `node_modules/.bin` in the path:

```sh
mise exec -- vitest run tests/unit/paths.test.ts
mise exec -- vitest run tests/unit/paths.test.ts -t "configuration folder"
```

`src/core/lexicons/` is generated from `lexicons/` and ignored by git. On a fresh clone, or after changing a lexicon, run `mise run lexicons` before calling `vitest`, `tsc` or `eslint` directly; the mise tasks do it themselves.

The simulation in `tests/sim` plays random stories on several devices, with crashes and faults, and prints the failing seeds. To replay one, or to run many more:

```sh
SIM_START=1234 SIM_SEEDS=1 mise exec -- vitest run tests/sim
mise run test:soak     # 5000 seeds, or SIM_SEEDS
```

## Architecture

Three layers, whose direction ESLint enforces:

- `src/core/` holds all the logic. It cannot import `obsidian`, `src/cli/` or `src/obsidian/`, nor use `window`, `document`, `fetch`, `indexedDB`, `localStorage` or `navigator`. What it needs is given to it through interfaces.
- `src/cli/` holds the JSON commands for the command line of Obsidian. It works on `AppModel` only, and cannot import `obsidian` either.
- `src/obsidian/` is the entry point (`main.ts`), the implementations of the interfaces, and the screens (`ui/`).

The interfaces that matter most:

- `src/core/contracts.ts`: `RemoteStore` (the journal on the server), `VaultIO` (the files on the disk), `LocalStore` (the local database), and the types that the sync shares.
- `src/core/app/platform.ts`: `Platform` (everything a host must provide: storage, secrets, clock, randomness, timers), `Gateway` (sign-in) and `Session`.
- `src/core/app/model.ts`: `AppModel`, the only thing that the screens and the CLI see. `App` in `app.ts` implements it, and keeps the session, the keys, the local state and the engine together.

### A sync cycle

`SyncEngine.cycle` in `src/core/sync/engine.ts` runs these steps, each in its own file:

1. `receive`: read the new commits into the local journal.
2. Finish what a crash interrupted: disk operations recorded as intents (`disk.ts`), then a sealed batch whose arrival is unknown (`send.ts`).
3. `scan`: compare the disk with the index, the last state that both sides agreed on.
4. `Planner`: decide the new versions, merges and conflict copies.
5. `buildBatch` and `send`, batch by batch.
6. `Applier`: change the disk last. `DeletionGuard` holds large deletions until the user answers.

`SyncState` is loaded once and written through to `LocalStore`. User actions such as a restoration or the answer to a conflict are not executed at once: they are recorded as requests, which the next cycle carries out. `Cadence` chooses when cycles run.

### Data model

`docs/format.md` is the specification of the records and of the encryption, meant to be enough to write another client. Keep it in step with `src/core/format/` and `src/core/crypto/`.

- The server holds an append-only journal: commits and packs are created, and never modified or deleted. The plugin does not ask for the right to delete.
- A file has a random identifier, kept across renames. Its versions form a graph, where each one names as parents the versions that it replaces. Several heads that differ call for a merge.
- Merges and conflict copies must be deterministic: devices that do the same merge must produce the same content, identifier and path, so that the results count as one version.

### Rules that protect the notes

`docs/bugs.md` lists the failures that the design avoids, each with the test that guards it. In particular:

- Every write, move or deletion in `VaultIO` declares the content it expects, and does nothing when the disk has something else.
- What cannot be read, sent or written is frozen and reported as a problem, for that file alone. It is never taken for a deletion.
- An error is never an absence: a `RemoteStore` returns `null` only when the server says that the thing does not exist, and otherwise rejects with a `RemoteError`.
- Nothing is ever accepted in clear text from the server.

### Large files

A file over `WHOLE_LIMIT` (`src/core/sync/pieces.ts`) is never held as a whole in memory. `VaultIO.open` reads it in pieces, and `sendLarge` in `large.ts` sends each piece before the hash of the whole is known: when the file changed meanwhile, no version cites what left.

Its size has no limit, because no commit lists all its chunks. Every `PART_SIZE` bytes, a part leaves in a commit of its own, and the version only names the last one (see "Parts" in `docs/format.md`). A part that the journal has, whoever sent it, is cited again instead of being sent. The commit keys that the plan reserved are then too old: `buildBatch` stops, and `sendAll` plans again. `Uploads` remembers in memory how far each file is. After a restart, the file is read from its start, and its parts are found by their hashes. The end of the file, or all of it when it is not larger than a part, is in the version itself.

A received one grows in a partial file, in the hidden folder of the plugin, and `VaultIO.adopt` gives it its place once its hash is right. A transfer that lasts more than a minute stops (`Turn`), so that the notes leave and arrive, and the next cycle goes on with the missing pieces. `src/obsidian/large-files.ts` asks the web view for each piece, because the Obsidian API only reads whole files.

## Mobile constraints

The bundle must load without Node, and on iOS before 15.4. ESLint forbids `structuredClone`, `randomUUID`, `navigator.locks`, `.at()` and `Object.hasOwn` in `src/`. `src/obsidian/polyfills.ts` must stay the first import of `main.ts`, because the sign-in library uses missing APIs as soon as it loads. Requests go through `src/obsidian/fetch.ts`, which wraps `requestUrl`, and throws `RequestError` rather than `TypeError`: on a `TypeError`, the sign-in library deletes the session.

## Tests

- `obsidian` resolves to `tests/mocks/obsidian.ts`, an Obsidian in memory. Tests with screens start with `// @vitest-environment happy-dom`.
- `tests/pds/` runs against a real PDS started in the process. The other suites mostly use the fakes of `tests/helpers/`.
- `tests/helpers/remote-contract.ts` and `local-contract.ts` run the same tests on the fakes and on the real implementations. A change of behaviour in `RemoteStore` or `LocalStore` belongs there.
- What only a real device or a hosted account can prove is listed in `docs/manual-testing.md`.

## Conventions

- Lint requires a JSDoc block on every declaration, interface member and class property: a description in sentences that start with a capital and end with a period, never on a single line, with `@throws` where it applies. A constructor starts with "Create a new … instance." Comments at the end of a line and `TODO` are refused.
- `tools/*.mjs` is JavaScript whose JSDoc types are checked by `tsc -p tools`.
- `src/core/merge/merge3.ts` and its tests are ported verbatim, and exempt from the comment rules.
- `check:unused` fails on an export of `src/` that only the tests use.
- `check:docs` fails when `README.md`, `CHANGELOG.md`, `CLAUDE.md` or `docs/` name a file, a mise task or a quoted test title that does not exist. Renaming a test can therefore break it.
- A table in Markdown has one space around each cell, and `<!-- oxfmt-ignore -->` on the line above it. Without this comment, the formatter aligns the columns, and one long cell changes every row in the diff.
- Commits follow `<gitmoji> <type>(<scope>): <subject>`, in English, as in `git log`. They are small, one for each logical step.

### Changelog and documents

`CHANGELOG.md`, and `README.md` before its folded `Development` part, are for the people who use the plugin, not for those who write it.

- A change that a user can notice goes in `CHANGELOG.md`, under `Unreleased`, in the same commit. Refactorings, tests, build tools and videos do not.
- An entry says what the user can do, or what is different for them, starting with a verb: "Compare two versions before you choose", not "Three-way merge with a common ancestor". It names no class, algorithm or internal step.
- Put it under the theme that it belongs to (`Sync`, `Encryption`, `History and conflicts`, `Setup and tools`). When an entry already covers the subject, change that entry instead of adding one.
- When no theme fits, do not force the entry into one, and do not create a theme alone: propose it to the user, with its name and why it is worth having, and wait for the answer. Once accepted, add it to the list above.
- `Fixed` is only for bugs of a published version. Before the first release, a fix changes nothing in the changelog.
- Never write that something works when nobody saw it working. `docs/manual-testing.md` tells what was tried. The README has no warning about what was not tried, on phones or elsewhere: the user chose so.

### Releases

`mise run release` publishes the `main` of GitHub, whatever the working folder holds. `tools/release.mjs` commits the version and pushes its tag, which starts `.github/workflows/release.yml`. It pushes `main` once the release is there, to GitHub then to the mirror. Last, it downloads the files that GitHub published, and attaches them to the tag on Tangled with the `tangled` command line, which mise installs. A failure there does not undo the release: `mise run release:attach <version>` attaches them later.

The sign-in pages are not part of a release: `.github/workflows/pages.yml` puts those of `main` online at each push, on GitHub Pages, and `release.yml` only checks that they are there.

- A workflow must not commit, tag or push: the mirror would not get it.
- The workflows turn `tangled` off with `MISE_DISABLE_TOOLS`: only the machine that runs `mise run release` is signed in to Tangled, and a workflow must not fail when its site is down.
- The files on Tangled are the ones of GitHub, checked against the hash that GitHub gives. They are never built again.
- The job that runs the npm packages has no right to write. The one that publishes has it, and runs no code of the project.
- Actions are pinned to a commit, with their version in a comment.

### Sign-in pages

`oauth/` holds the pages as they are online, written by hand: nothing generates them. Two of its files repeat what `src/core/auth/config.ts` says, so change both sides in the same commit:

- `oauth/client-metadata.json` is what `clientMetadata()` returns for a release. Update it after a change in `clientMetadata()`, in `AUTH_SCOPE` (`src/core/auth/scope.ts`), in the names of the collections that it uses (`src/core/format/nsid.ts`), or in the default address of `OAUTH_SITE_URL` in `mise.toml`. A server refuses a sign-in that differs from this file.
- `oauth/callback.js` has its own copy of `RETURN_ACTION` and `RETURN_PARAMETERS`.

To update them, run `mise exec -- vitest run tests/unit/oauth-site.test.ts`: when a file is late, it fails and shows the values that differ. Correct the file in `oauth/`, not the test, and run it again.

The pages go online at the push to `main`, before the release, while the users still have the published version. Do not remove or rename there what that version still uses, such as a right of `scope` or an address of `redirect_uris`: add the new one first, and tell the user when this is not possible.

### Comparison with the other plugins

The table at the end of `README.md` is generated: edit `docs/comparison.json`, then run `mise run compare:write`. `check:docs` fails when both differ. The links to the code that proves each cell are in a comment under the table, which the README does not show.

1. `mise run compare` says which plugins have a new version, and for each one: the rows whose proofs changed, with a link to the new lines, and the ❌ and ⚠️ that may have become true, because new lines hold the words of `search`. It also lists the new plugins of the directory. When nothing changed, there is nothing to read.
2. Read only these rows, in the code of the new version and not only in its README. Never run that code. A wrong ❌ is unfair to its author: search before you write one.
3. Run `mise run compare:update <plugin>`: it notes the new version, and moves the proofs to where their lines are now. Then correct by hand the `text` and the `proofs` of the rows that you read again, and the `date` of the comparison. A plugin of the directory that does not sync a vault goes in `ignored`.
4. When you add a feature that a user can notice, update the table in the same commit. Change the `own` cell of its row, or add a row when none covers it. A new row needs a cell with its proofs for each other plugin, read in its code as in step 2, and the words of `search`.

### Names

- The project is "Obsidian sync AT Protocol", and its repository `obsidian-sync-atproto`.
- In Obsidian, the plugin is "Sync AT Protocol", with the id `atproto`: the rules of the community directory forbid the word "Obsidian" in the name of a plugin.
- `atproto-obsidian-e2ee-v1` in `src/core/crypto/bytes.ts` keeps the old name on purpose. It is part of the encryption: changing it makes the existing vaults unreadable.
