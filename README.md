# atproto-obsidian

An [Obsidian](https://obsidian.md) plugin for the
[AT Protocol](https://atproto.com), for desktop, iOS and Android. It is at its
start: the plugin loads and does nothing yet.

## Develop

[mise](https://mise.jdx.dev) installs the tools and runs every task.

```sh
mise trust
mise install
mise run dev
```

`mise run dev` rebuilds the plugin at each change, in a test vault. Open the
`vault/` folder in Obsidian and turn on the plugin in **Settings → Community
plugins**. After a change, turn the plugin off and on.

| Task              | What it does                                        |
| ----------------- | --------------------------------------------------- |
| `mise run dev`    | Rebuild in the test vault at each change            |
| `mise run check`  | Format, lint, types, tests and loading without Node |
| `mise run format` | Format the files                                    |
| `mise run build`  | Build a release in `dist/`                          |

The tests start a PDS on this computer. They need no account and no Docker.

TypeScript 7 checks the types. In `package.json`, `typescript` is TypeScript 6
under an alias: the linter needs its API, which version 7 no longer has.

Lexicons go in `lexicons/`. `mise run lexicons` generates their TypeScript in
`src/lexicons/`, and `dev`, `build` and `check` do it too.
