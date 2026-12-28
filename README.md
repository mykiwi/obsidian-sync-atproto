# Obsidian sync AT Protocol

An Obsidian plugin that keeps a vault in sync between your devices, through
your own AT Protocol account. It is made for desktop, iOS and Android.

- **Encrypted.** Everything is encrypted on your device before it leaves:
  contents, names, folders and dates. Your notes stay ordinary files in your
  vault: only the copy on the server is unreadable.
- **With a history.** Each version of each file is kept, with its date and its
  device. You can compare versions, restore one, or bring back a deleted file.
- **Without lost edits.** Changes made on two devices are merged. When they
  touch the same place, both versions are kept and you choose.

![Two copies of Obsidian sync a note, keep both sides of a conflict, and the server finds none of its words](docs/media/intro.webp)

More videos: [set up, conflicts, history, deleted files, and what the server
sees](docs/tour.md).

## What you need

- Obsidian 1.13 or later.
- An AT Protocol account on a server that offers **Spaces**, the private part
  of the protocol. Many servers do not offer them yet. The plugin tells you so
  after the sign-in, and writes nothing.

## Install

There is no published version yet. Build the plugin, then copy it by hand:

```sh
mise run build
```

Copy the three files of `dist/` into `.obsidian/plugins/atproto/` in your
vault, then turn the plugin on in **Settings → Community plugins**. On a phone,
copy the same folder with a file manager. On iOS, the folder of the vault is in
the Files app, but hidden folders do not show there: copy the plugin from a
computer.

## Set up your first device

Run the command **Set up sync**.

1. **Account.** Enter your handle and approve the plugin in your browser. If
   the browser does not bring you back to Obsidian, paste the address of the
   last page into the window.
2. **Vault.** Create a vault. The plugin offers a recovery key, which nobody
   can guess. You can use a passphrase instead, or both.
3. **Device.** Name this device. The history shows this name.
4. **Preview.** Look at what will be sent, then press **Start**. Nothing is
   written on the server before.

**Write the recovery key down, outside of this vault.** Nobody can open your
vault without the key or the passphrase: not us, and not your server.

## Add another device

Run **Set up sync** there, sign in to the same account, choose the vault, and
enter the passphrase or the recovery key. Files that are already on the device
are compared with the vault. Identical files are left alone, and different ones
are both kept.

## Every day

Changes leave a few seconds after you stop typing, and a little later for the
note that you are writing. The other devices receive them within minutes, or at
once with **Sync now**. On a phone, the synchronization only runs while
Obsidian is open.

| Command                          | What it does                                         |
| -------------------------------- | ---------------------------------------------------- |
| Sync now                         | Send and receive at once                             |
| Show sync status                 | Say what is going on, and which files have a problem |
| Show history of the current file | List its versions, compare them, restore one         |
| Show vault history               | List what changed in the vault, by device            |
| Show conflicts                   | Choose between two versions                          |
| Restore deleted files            | Bring files back                                     |
| Unlock this device               | Enter the passphrase or the key again                |
| Sign in again                    | Renew the session, which servers end now and then    |

### Conflicts

When two devices change the same line of a note, the note keeps the version of
one device, and the other one is saved next to it, in a file named
`Note (conflict <date> <device> …).md`. Nothing is lost while you decide.

Your choice only changes the lines in conflict: everything else in the note is
merged already, and stays. An image or a PDF is taken as a whole.

### Deletions

A deletion travels to the other devices, where the file goes to the trash. When
many files disappear together, the plugin asks before it goes on.

### What is not synced

Hidden files and folders are never synced, and so the settings of Obsidian and
of its plugins are not. You can exclude more paths in the settings. Excluding a
file never deletes it elsewhere.

Large files are not synced either: by default, the ones over 50 MB on a
computer and over 20 MB on a phone. **Show sync status** lists them, and
**Maximum file size** in the settings changes the limit of each device.

## Use it from a terminal, or with an AI

On a computer, the plugin adds commands to the
[command line interface of Obsidian](https://obsidian.md/help/cli). Turn it on
in **Settings → General → Command line interface**. Obsidian has to be running.

```sh
obsidian atproto
obsidian atproto:history path="Folder/Note.md"
obsidian vault="My vault" atproto:restore path="Folder/Note.md"
```

| Command             | What it does                                      | Parameters                                       |
| ------------------- | ------------------------------------------------- | ------------------------------------------------ |
| `atproto`           | Say if all is synced, and what waits for you      | `limit=`                                         |
| `atproto:sync`      | Send and receive now                              | `timeout=`                                       |
| `atproto:history`   | List the versions of a file, or the vault changes | `path=`, `limit=`, `before=`                     |
| `atproto:conflicts` | List the conflicts                                | `limit=`                                         |
| `atproto:deleted`   | List the deleted files                            | `limit=`                                         |
| `atproto:restore`   | Bring back a deleted file, or an old version      | `path=`, `version=`, `timeout=`                  |
| `atproto:resolve`   | Settle a conflict                                 | `path=`, `keep=original\|copy\|both`, `timeout=` |

`atproto:status` is the same as `atproto`. Every answer is JSON, with `"ok": true`,
or `"ok": false` and an `error` that has a `code` and a `message`. A command
waits 60 seconds for the sync, unless you give another `timeout`. After that it
answers `"done": false`, and the sync goes on.

To let an AI use it, tell it to run `obsidian atproto` first, and to read
`message`: when something needs you, it says what to do in Obsidian.

These commands never confirm a large deletion, set up or disconnect a device,
unlock the vault, or show a key. You do that in Obsidian. **This protects from a
mistake, not from a hostile program**: the command line of Obsidian can also run
any code in the app, with `obsidian eval`, and read your notes and your key. Only
give it to a tool that you trust with your vault.

## Limits to know

- **Nothing is ever erased from the server.** The history only grows. The
  plugin does not even ask for the right to erase, so a stolen session cannot
  destroy your history either.
- **A first sync can take days.** The reference server accepts 1,000 uploads a
  day, which is about 2 GB. Notes leave first, attachments after.
- **A new device reads the whole history once.**
- **Phones have not been measured.** Opening a vault with a passphrase uses
  64 MiB of memory for a few seconds. A recovery key needs none of that.

### What others can see

Your server cannot read your notes or their names. It does see:

- that you use this plugin, with how many vaults and since when;
- when you sync, from which address, and with which session;
- how many changes you send, how large they are, and which ones follow which. A
  large file that somebody already knows can be recognized by its size;
- how many passphrases and recovery keys open the vault, and when they changed.

Two other services learn that you sign in: `bsky.social` receives the handle
that you type, unless you type the address of your server instead, and
`plc.directory`, the public directory of accounts, is asked where your account
lives.

The plugin notices when a server alters, deletes or takes back a change that
this device already received. Then it stops and tells you. It does not stop for
the rest:

- When the server loses the content of a file, a device that still has this
  content sends it again, without a word. Otherwise you learn it when the
  content is needed, for instance to restore an old version.
- When the server loses or damages the record that opens the vault, the sync
  status says so, and a device that is still unlocked can repair it.

It **cannot** notice a server that keeps new changes for itself, or that shows
an old vault to a brand new device.

### What encryption does not do

- Anyone who has your passphrase or your recovery key can read the vault, and
  its past. **Replacing them does not lock out a person who already opened the
  vault.** Create a new vault for that.
- A server can try passphrases for as long as it wants. Prefer the generated
  key, or a long passphrase.
- On your device, notes are ordinary files, and the plugin keeps the names of
  their past versions. The key and the session are kept by Obsidian and its
  database: **the other plugins of the same vault can use them**. On Linux
  without a keychain, such as GNOME Keyring or KWallet, the key is not
  protected on the disk.
- **Sign out** ends the session and keeps the key. **Lock this device** removes
  the key. **Disconnect this device** removes everything except your notes.
- Somebody who steals a session cannot delete anything, but can replace the
  record that opens the vault. A device that is still unlocked can repair it,
  so keep one.

## Development

[mise](https://mise.jdx.dev/) installs the tools and runs every task.

```sh
mise run check      # everything that must pass before a commit
mise run dev:local  # a test vault and a test server
mise run format
mise run test:soak  # the simulation, on many more random stories
```

To try the plugin in a real Obsidian without installing it, run one in a
container, with [Docker](https://docs.docker.com/engine/install/):

```sh
mise run obsidian:start    # builds the plugin, and says where Obsidian is
mise run obsidian:start 2  # a second device, to sync with the first one
mise run obsidian:stop 2   # stops it, and keeps its vault
```

Open the address in a browser. A click on **Trust author and enable plugins**
turns the plugin on. The sign-in happens in the browser of the container, so do
it on that screen. Each device is a folder of `devices/`, with its test vault.
From another machine, use an HTTPS proxy: the screen stays black over HTTP.

The sign-in needs a few pages on the web, so that phones can come back to
Obsidian by themselves. They are at `https://obsidian.mk.software`, hosted by
Cloudflare Pages:

```sh
mise run oauth:login    # once: signs in to Cloudflare
mise run oauth:setup    # once: creates the project
mise run oauth:deploy   # puts the pages online
mise run oauth:domain   # once: signs in again, and sets the address
mise run oauth:check    # says if they are online, and up to date
mise run oauth:preview  # serves them on this machine instead
```

Each sign-in gives a code to type in a browser, which can be on another machine.
The address needs its own one, with the right to change the DNS, and signs out
at the end.

To use another host, set `OAUTH_SITE_URL` to its address, run
`mise run oauth:site`, and host `dist-site/` there. An empty `OAUTH_SITE_URL`
builds a plugin without these pages: the user then pastes an address by hand.

- `docs/format.md`: the records and the encryption, precise enough to write
  another program that reads a vault.
- `docs/bugs.md`: the failures that this plugin was built to avoid, with the
  test that guards against each.
- `docs/manual-testing.md`: what no automatic test can prove.

## Other plugins

<!-- comparison -->

<details>
<summary>Compare with the other plugins that sync through the AT Protocol</summary>

Compared on 2026-12-28, by reading the code of each version. Nothing was run. A
newer version may do more: tell us when a line is wrong.

✅ yes · ⚠️ in part · ❌ no

|                                                | This plugin               | [PDS Sync](https://github.com/moshyfawn/obsidian-pds-sync) | [ATProto Sync](https://github.com/thats-it-dev/atproto-sync) | [ATProto Spaces Sync](https://github.com/nozamdavid/obsidian-atproto-space-sync) |
| ---------------------------------------------- | ------------------------- | ---------------------------------------------------------- | ------------------------------------------------------------ | -------------------------------------------------------------------------------- |
| Version compared                               | 0.1.0, not published yet  | 2.0.1, 2026-12-04                                          | 0.1.15, 2026-12-21                                           | 0.1.8, 2026-12-14                                                                |
| Where the notes are kept                       | Private Space             | Private Space                                              | Public repository, encrypted                                 | Private Space                                                                    |
| End-to-end encryption                          | ✅ always                 | ✅ on by default                                           | ✅ always, except the published notes                        | ✅ optional, off by default                                                      |
| Names hidden from the server                   | ✅                        | ✅ with the encryption                                     | ✅ except the name of the vault                              | ✅ with the encryption                                                           |
| Recovery key                                   | ✅                        | ✅                                                         | ❌                                                           | ❌                                                                               |
| Change the passphrase                          | ✅                        | ✅                                                         | ❌                                                           | ⚠️ by decrypting everything first                                                |
| See and restore old versions                   | ✅                        | ❌                                                         | ❌                                                           | ❌                                                                               |
| Restore deleted files                          | ✅                        | ❌                                                         | ❌                                                           | ⚠️ until the deletion is sent                                                    |
| Merge the changes of two devices               | ✅ text files up to 2 MiB | ✅ Markdown                                                | ✅ Markdown                                                  | ✅ text files up to 64 KiB                                                       |
| Same line changed on two devices               | Both kept, one in a copy  | Both kept, one in a copy                                   | Both kept, one in a copy on one device                       | Both kept, one in a copy, or the side you set                                    |
| Compare the versions of a conflict             | ✅                        | ❌                                                         | ❌                                                           | ❌                                                                               |
| Ask before many deletions                      | ✅                        | ❌                                                         | ❌                                                           | ⚠️ only when you send by hand                                                    |
| Send edits made while Obsidian was closed      | ✅                        | ✅                                                         | ✅                                                           | ❌ only after another edit                                                       |
| Send deletions made while Obsidian was closed  | ✅                        | ✅                                                         | ✅                                                           | ⚠️ off by default                                                                |
| Exclude files or folders                       | ✅                        | ✅                                                         | ✅                                                           | ✅                                                                               |
| Sync the settings of Obsidian                  | ❌                        | ❌                                                         | ❌                                                           | ⚠️ optional, only recent changes                                                 |
| Download large files on demand                 | ❌                        | ❌                                                         | ❌                                                           | ✅                                                                               |
| Publish notes                                  | ❌                        | ✅                                                         | ✅                                                           | ❌                                                                               |
| Use from a terminal                            | ✅ while Obsidian runs    | ❌                                                         | ✅ without Obsidian                                          | ❌                                                                               |
| Install from the community plugins of Obsidian | ❌ not yet                | ✅                                                         | ✅                                                           | ✅                                                                               |

</details>

<!-- /comparison -->

## License

[MIT](LICENSE)
