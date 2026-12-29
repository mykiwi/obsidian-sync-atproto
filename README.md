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

More videos: [set up, conflicts, history, deleted files, storage, and what the
server sees](docs/tour.md).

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

<!-- oxfmt-ignore -->
| Command | What it does |
| --- | --- |
| Sync now | Send and receive at once |
| Show sync status | Say what is going on, how much was sent or received, and which files have a problem |
| Show history of the current file | List its versions, compare them, restore one |
| Show vault history | List what changed in the vault, by device |
| Show conflicts | Choose between two versions |
| Restore deleted files | Bring files back |
| Unlock this device | Enter the passphrase or the key again |
| Sign in again | Renew the session, which servers end now and then |

### Conflicts

When two devices change the same line of a note, the note keeps the version of
one device, and the other one is saved next to it, in a file named
`Note (conflict <date> <device> …).md`. Nothing is lost while you decide.

Your choice only changes the lines in conflict: everything else in the note is
merged already, and stays. An image or a PDF is taken as a whole.

### Deletions

A deletion travels to the other devices, where the file goes to the trash. When
many files disappear together, the plugin asks before it goes on.

### Storage

**Storage**, in the settings of the plugin, shows what takes the space on your
server: the files as they are now, their old versions, and the deleted files.
Open a folder, then a file, to see what each version takes. **Largest files**
lists the files of every folder together.

### What is not synced

Hidden files and folders are never synced, and so the settings of Obsidian and
of its plugins are not. You can exclude more paths in the settings. Excluding a
file never deletes it elsewhere.

Files over 1.8 GB are not synced either. The others travel in small pieces, so
that a large file does not fill the memory. On a phone, the limit starts at
20 MB. **Show sync status** lists the files that are too large with their size,
and has a button that raises the limit to sync them. **Maximum file size** in
the settings changes it too. Each device has its own limit.

## Use it from a terminal, or with an AI

On a computer, the plugin adds commands to the
[command line interface of Obsidian](https://obsidian.md/help/cli). Turn it on
in **Settings → General → Command line interface**. Obsidian has to be running.

```sh
obsidian atproto
obsidian atproto:history path="Folder/Note.md"
obsidian vault="My vault" atproto:restore path="Folder/Note.md"
```

<!-- oxfmt-ignore -->
| Command | What it does | Parameters |
| --- | --- | --- |
| `atproto` | Say if all is synced, and what waits for you | `limit=` |
| `atproto:sync` | Send and receive now | `timeout=` |
| `atproto:history` | List the versions of a file, or the vault changes | `path=`, `limit=`, `before=` |
| `atproto:conflicts` | List the conflicts | `limit=` |
| `atproto:deleted` | List the deleted files | `limit=` |
| `atproto:restore` | Bring back a deleted file, or an old version | `path=`, `version=`, `timeout=` |
| `atproto:resolve` | Settle a conflict | `path=`, `keep=original\|copy\|both`, `timeout=` |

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
  destroy your history either. **Storage** in the settings shows what the
  history takes.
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

---

<details>
<summary><h3>Development: run, test and build the plugin</h3></summary>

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
GitHub Pages. Their files are in `oauth/`. At each push to `main`,
`.github/workflows/pages.yml` puts them online as they are, and checks what is
online:

```sh
mise run oauth:check    # says if they are online, and up to date
mise run oauth:deploy   # asks GitHub to put them online again
mise run oauth:preview  # serves them on this machine instead
```

The address is set once, in this order:

1. `mise run oauth:pages` turns GitHub Pages on, at this address.
2. In the settings of the GitHub account, under **Pages**, add the domain
   `obsidian.mk.software`, and copy the code that GitHub gives.
3. `mise run oauth:domain <code>` adds this code to the DNS, and points the
   address at GitHub. It gives a code to type in a browser, which can be on
   another machine, to sign in to Cloudflare with the right to change the DNS,
   and signs out at the end.
4. Press **Verify** next to the domain: no other account can then serve pages at
   this address.
5. `mise run oauth:https` waits for the certificate, then refuses plain HTTP.
   Until the certificate is there, up to an hour, nobody can sign in.

To use another host, write its address in `oauth/client-metadata.json`, and as
the default of `OAUTH_SITE_URL` in `mise.toml`, then host `oauth/` there. An
empty `OAUTH_SITE_URL` builds a plugin without these pages: the user then pastes
an address by hand.

To publish a version:

```sh
mise run release        # the next version
mise run release 1.0.0  # or the one that you choose
```

It publishes the `main` of GitHub, with what its `CHANGELOG.md` says under
`Unreleased`, and asks before it starts. What is only on this machine does not
count. GitHub runs every check, builds the plugin, signs its files and publishes
them, and Obsidian offers them to the users at once.

If GitHub refuses, nothing is left of the version: correct, and run the command
again. If a sign-in page is old, run `mise run oauth:deploy` first, and wait
until GitHub has put it online. After an interruption, the same command goes on.

The mirror on Tangled then gets `main`, the tag, and the same files as GitHub,
attached to the tag. For the files, sign in once with
`tangled auth login <handle>`. When Tangled did not get them, the version is
published all the same, and this gives them later:

```sh
mise run release:attach 1.0.0
```

- `docs/format.md`: the records and the encryption, precise enough to write
  another program that reads a vault.
- `docs/bugs.md`: the failures that this plugin was built to avoid, with the
  test that guards against each.
- `docs/manual-testing.md`: what no automatic test can prove.

</details>

<!-- comparison -->

<details>
<summary>Compare with the other plugins that sync through the AT Protocol</summary>

Compared on 2026-12-29, by reading the code of each version. Nothing was run. A
newer version may do more: tell us when a line is wrong.

✅ yes · ⚠️ in part · ❌ no

<!-- oxfmt-ignore -->
|  | This plugin | [PDS Sync](https://github.com/moshyfawn/obsidian-pds-sync) | [ATProto Sync](https://github.com/thats-it-dev/atproto-sync) | [ATProto Spaces Sync](https://github.com/nozamdavid/obsidian-atproto-space-sync) |
| --- | --- | --- | --- | --- |
| Version compared | 0.2.0, not published yet | 2.0.1, 2026-12-04 | 0.1.15, 2026-12-21 | 0.1.8, 2026-12-14 |
| Where the notes are kept | Private Space | Private Space | Public repository, encrypted | Private Space |
| End-to-end encryption | ✅ always | ✅ on by default | ✅ always, except the published notes | ✅ optional, off by default |
| Names hidden from the server | ✅ | ✅ with the encryption | ✅ except the name of the vault | ✅ with the encryption |
| Recovery key | ✅ | ✅ | ❌ | ❌ |
| Change the passphrase | ✅ | ✅ | ❌ | ⚠️ by decrypting everything first |
| See and restore old versions | ✅ | ❌ | ❌ | ❌ |
| Restore deleted files | ✅ | ❌ | ❌ | ⚠️ until the deletion is sent |
| See what takes the space on the server | ✅ | ❌ | ❌ only the number of files | ❌ only the number of files |
| Merge the changes of two devices | ✅ text files up to 2 MiB | ✅ Markdown | ✅ Markdown | ✅ text files up to 64 KiB |
| Same line changed on two devices | Both kept, one in a copy | Both kept, one in a copy | Both kept, one in a copy on one device | Both kept, one in a copy, or the side you set |
| Compare the versions of a conflict | ✅ | ❌ | ❌ | ❌ |
| Ask before many deletions | ✅ | ❌ | ❌ | ⚠️ only when you send by hand |
| Send edits made while Obsidian was closed | ✅ | ✅ | ✅ | ❌ only after another edit |
| Send deletions made while Obsidian was closed | ✅ | ✅ | ✅ | ⚠️ off by default |
| See how far a sync is | ✅ files and megabytes | ✅ number of new files | ⚠️ only above 50 changes | ⚠️ percentage, but not when it receives by itself |
| Exclude files or folders | ✅ | ✅ | ✅ | ✅ |
| Sync the settings of Obsidian | ❌ | ❌ | ❌ | ⚠️ optional, only recent changes |
| Download large files on demand | ❌ | ❌ | ❌ | ✅ |
| Publish notes | ❌ | ✅ | ✅ | ❌ |
| Use from a terminal | ✅ while Obsidian runs | ❌ | ✅ without Obsidian | ❌ |

<!--
The code that proves each cell. Generated from docs/comparison.json.

Where the notes are kept
- PDS Sync: Private Space
  https://github.com/moshyfawn/obsidian-pds-sync/blob/4e825dbb249f23d0ef0b68cad3ab62d0c77e1c27/src/remote/space.ts#L29-L44
  https://github.com/moshyfawn/obsidian-pds-sync/blob/4e825dbb249f23d0ef0b68cad3ab62d0c77e1c27/src/remote/space.ts#L82-L98
  https://github.com/moshyfawn/obsidian-pds-sync/blob/4e825dbb249f23d0ef0b68cad3ab62d0c77e1c27/src/remote/space.ts#L120-L122
- ATProto Sync: Public repository, encrypted
  https://github.com/thats-it-dev/atproto-sync/blob/1eecb8f2226b950de380fe755094f55a3f307e15/packages/core/src/atproto/pds-client.ts#L91
  https://github.com/thats-it-dev/atproto-sync/blob/1eecb8f2226b950de380fe755094f55a3f307e15/packages/core/src/atproto/pds-client.ts#L104
  https://github.com/thats-it-dev/atproto-sync/blob/1eecb8f2226b950de380fe755094f55a3f307e15/packages/core/src/atproto/pds-client.ts#L164
- ATProto Spaces Sync: Private Space
  https://github.com/nozamdavid/obsidian-atproto-space-sync/blob/0081fc9c5ea44d92d3fc55a146a1f13caf769ccd/src/atproto/spaceClient.ts#L38-L43
  https://github.com/nozamdavid/obsidian-atproto-space-sync/blob/0081fc9c5ea44d92d3fc55a146a1f13caf769ccd/src/atproto/spaceClient.ts#L88-L93
  https://github.com/nozamdavid/obsidian-atproto-space-sync/blob/0081fc9c5ea44d92d3fc55a146a1f13caf769ccd/src/atproto/spaceClient.ts#L181-L224

End-to-end encryption
- PDS Sync: ✅ on by default
  https://github.com/moshyfawn/obsidian-pds-sync/blob/4e825dbb249f23d0ef0b68cad3ab62d0c77e1c27/src/ui/remoteVault.ts#L300-L305
  https://github.com/moshyfawn/obsidian-pds-sync/blob/4e825dbb249f23d0ef0b68cad3ab62d0c77e1c27/src/ui/remoteVault.ts#L311-L319
  https://github.com/moshyfawn/obsidian-pds-sync/blob/4e825dbb249f23d0ef0b68cad3ab62d0c77e1c27/src/ui/remoteVault.ts#L346-L357
- ATProto Sync: ✅ always, except the published notes
  https://github.com/thats-it-dev/atproto-sync/blob/1eecb8f2226b950de380fe755094f55a3f307e15/packages/obsidian/src/main.ts#L380-L383
  https://github.com/thats-it-dev/atproto-sync/blob/1eecb8f2226b950de380fe755094f55a3f307e15/packages/obsidian/src/main.ts#L539-L558
  https://github.com/thats-it-dev/atproto-sync/blob/1eecb8f2226b950de380fe755094f55a3f307e15/packages/core/src/sync/engine.ts#L430-L453
- ATProto Spaces Sync: ✅ optional, off by default
  https://github.com/nozamdavid/obsidian-atproto-space-sync/blob/0081fc9c5ea44d92d3fc55a146a1f13caf769ccd/src/types.ts#L308
  https://github.com/nozamdavid/obsidian-atproto-space-sync/blob/0081fc9c5ea44d92d3fc55a146a1f13caf769ccd/src/atproto/e2ee.ts#L8
  https://github.com/nozamdavid/obsidian-atproto-space-sync/blob/0081fc9c5ea44d92d3fc55a146a1f13caf769ccd/src/atproto/e2ee.ts#L53

Names hidden from the server
- PDS Sync: ✅ with the encryption
  https://github.com/moshyfawn/obsidian-pds-sync/blob/4e825dbb249f23d0ef0b68cad3ab62d0c77e1c27/src/codec/envelope.ts#L36-L44
  https://github.com/moshyfawn/obsidian-pds-sync/blob/4e825dbb249f23d0ef0b68cad3ab62d0c77e1c27/src/codec/encrypting.ts#L20-L29
  https://github.com/moshyfawn/obsidian-pds-sync/blob/4e825dbb249f23d0ef0b68cad3ab62d0c77e1c27/src/engine/engine.ts#L786-L790
- ATProto Sync: ✅ except the name of the vault
  https://github.com/thats-it-dev/atproto-sync/blob/1eecb8f2226b950de380fe755094f55a3f307e15/packages/core/src/crypto/note.ts#L18-L29
  https://github.com/thats-it-dev/atproto-sync/blob/1eecb8f2226b950de380fe755094f55a3f307e15/packages/obsidian/src/onboarding.ts#L41
  https://github.com/thats-it-dev/atproto-sync/blob/1eecb8f2226b950de380fe755094f55a3f307e15/packages/obsidian/src/onboarding.ts#L70-L72
- ATProto Spaces Sync: ✅ with the encryption
  https://github.com/nozamdavid/obsidian-atproto-space-sync/blob/0081fc9c5ea44d92d3fc55a146a1f13caf769ccd/src/atproto/recordCodec.ts#L122-L198
  https://github.com/nozamdavid/obsidian-atproto-space-sync/blob/0081fc9c5ea44d92d3fc55a146a1f13caf769ccd/src/sync/push.ts#L231-L236
  https://github.com/nozamdavid/obsidian-atproto-space-sync/blob/0081fc9c5ea44d92d3fc55a146a1f13caf769ccd/src/sync/push.ts#L309-L314

Recovery key (to find it in a new version: recovery.?key|backup.?key)
- PDS Sync: ✅
  https://github.com/moshyfawn/obsidian-pds-sync/blob/4e825dbb249f23d0ef0b68cad3ab62d0c77e1c27/src/codec/wraps.ts#L24-L48
  https://github.com/moshyfawn/obsidian-pds-sync/blob/4e825dbb249f23d0ef0b68cad3ab62d0c77e1c27/src/codec/wraps.ts#L63-L69
  https://github.com/moshyfawn/obsidian-pds-sync/blob/4e825dbb249f23d0ef0b68cad3ab62d0c77e1c27/src/ui/remoteVault.ts#L80-L89
- ATProto Sync: ❌
  https://github.com/thats-it-dev/atproto-sync/blob/1eecb8f2226b950de380fe755094f55a3f307e15/packages/obsidian/src/settings.ts#L61-L62
  https://github.com/thats-it-dev/atproto-sync/blob/1eecb8f2226b950de380fe755094f55a3f307e15/packages/core/src/lexicon/types.ts#L56-L63
- ATProto Spaces Sync: ❌
  https://github.com/nozamdavid/obsidian-atproto-space-sync/blob/0081fc9c5ea44d92d3fc55a146a1f13caf769ccd/src/ui/settingsTab.ts#L457
  https://github.com/nozamdavid/obsidian-atproto-space-sync/blob/0081fc9c5ea44d92d3fc55a146a1f13caf769ccd/src/atproto/e2ee.ts#L263-L313

Change the passphrase (to find it in a new version: change.{0,12}pass|new.?pass|rewrap)
- PDS Sync: ✅
  https://github.com/moshyfawn/obsidian-pds-sync/blob/4e825dbb249f23d0ef0b68cad3ab62d0c77e1c27/src/ui/settingsTab.ts#L348-L353
  https://github.com/moshyfawn/obsidian-pds-sync/blob/4e825dbb249f23d0ef0b68cad3ab62d0c77e1c27/src/ui/encryption.ts#L53-L66
  https://github.com/moshyfawn/obsidian-pds-sync/blob/4e825dbb249f23d0ef0b68cad3ab62d0c77e1c27/src/codec/wraps.ts#L34-L40
- ATProto Sync: ❌
  https://github.com/thats-it-dev/atproto-sync/blob/1eecb8f2226b950de380fe755094f55a3f307e15/packages/obsidian/src/settings.ts#L232-L254
  https://github.com/thats-it-dev/atproto-sync/blob/1eecb8f2226b950de380fe755094f55a3f307e15/packages/obsidian/src/settings.ts#L409-L444
  https://github.com/thats-it-dev/atproto-sync/blob/1eecb8f2226b950de380fe755094f55a3f307e15/packages/core/src/crypto/keys.ts#L49-L64
- ATProto Spaces Sync: ⚠️ by decrypting everything first
  https://github.com/nozamdavid/obsidian-atproto-space-sync/blob/0081fc9c5ea44d92d3fc55a146a1f13caf769ccd/src/main.ts#L347-L362

See and restore old versions (to find it in a new version: (note|file|version) history|(old|older|past|previous) version|restore.{0,10}version)
- PDS Sync: ❌
  https://github.com/moshyfawn/obsidian-pds-sync/blob/4e825dbb249f23d0ef0b68cad3ab62d0c77e1c27/src/main.ts#L116-L130
  https://github.com/moshyfawn/obsidian-pds-sync/blob/4e825dbb249f23d0ef0b68cad3ab62d0c77e1c27/src/main.ts#L166-L178
  https://github.com/moshyfawn/obsidian-pds-sync/blob/4e825dbb249f23d0ef0b68cad3ab62d0c77e1c27/src/ui/publishing.ts#L78
- ATProto Sync: ❌
  https://github.com/thats-it-dev/atproto-sync/blob/1eecb8f2226b950de380fe755094f55a3f307e15/packages/core/src/sync/engine.ts#L979-L1001
  https://github.com/thats-it-dev/atproto-sync/blob/1eecb8f2226b950de380fe755094f55a3f307e15/packages/obsidian/src/main.ts#L187-L196
- ATProto Spaces Sync: ❌
  https://github.com/nozamdavid/obsidian-atproto-space-sync/blob/0081fc9c5ea44d92d3fc55a146a1f13caf769ccd/src/ui/modals.ts#L64
  https://github.com/nozamdavid/obsidian-atproto-space-sync/blob/0081fc9c5ea44d92d3fc55a146a1f13caf769ccd/src/ui/modals.ts#L167
  https://github.com/nozamdavid/obsidian-atproto-space-sync/blob/0081fc9c5ea44d92d3fc55a146a1f13caf769ccd/src/ui/modals.ts#L285

Restore deleted files (to find it in a new version: undelete|restore.{0,12}(delet|file|folder)|recover.{0,12}(delet|file|folder))
- PDS Sync: ❌
  https://github.com/moshyfawn/obsidian-pds-sync/blob/4e825dbb249f23d0ef0b68cad3ab62d0c77e1c27/src/engine/engine.ts#L392
  https://github.com/moshyfawn/obsidian-pds-sync/blob/4e825dbb249f23d0ef0b68cad3ab62d0c77e1c27/src/engine/engine.ts#L418-L423
  https://github.com/moshyfawn/obsidian-pds-sync/blob/4e825dbb249f23d0ef0b68cad3ab62d0c77e1c27/src/engine/engine.ts#L598-L611
- ATProto Sync: ❌
  https://github.com/thats-it-dev/atproto-sync/blob/1eecb8f2226b950de380fe755094f55a3f307e15/packages/core/src/sync/engine.ts#L1090-L1118
  https://github.com/thats-it-dev/atproto-sync/blob/1eecb8f2226b950de380fe755094f55a3f307e15/packages/obsidian/src/vault-adapter.ts#L118-L123
  https://github.com/thats-it-dev/atproto-sync/blob/1eecb8f2226b950de380fe755094f55a3f307e15/packages/core/src/lexicon/types.ts#L65-L73
- ATProto Spaces Sync: ⚠️ until the deletion is sent
  https://github.com/nozamdavid/obsidian-atproto-space-sync/blob/0081fc9c5ea44d92d3fc55a146a1f13caf769ccd/src/ui/modals.ts#L122-L156
  https://github.com/nozamdavid/obsidian-atproto-space-sync/blob/0081fc9c5ea44d92d3fc55a146a1f13caf769ccd/src/sync/pull.ts#L296-L312
  https://github.com/nozamdavid/obsidian-atproto-space-sync/blob/0081fc9c5ea44d92d3fc55a146a1f13caf769ccd/src/sync/pull.ts#L425-L449

See what takes the space on the server (to find it in a new version: (storage|disk|space).{0,3}(used|usage|size)|format.?(bytes|size)|total.?(bytes|size)|largest)
- PDS Sync: ❌
  https://github.com/moshyfawn/obsidian-pds-sync/blob/4e825dbb249f23d0ef0b68cad3ab62d0c77e1c27/src/ui/status.ts#L14-L24
  https://github.com/moshyfawn/obsidian-pds-sync/blob/4e825dbb249f23d0ef0b68cad3ab62d0c77e1c27/src/ui/status.ts#L74-L98
  https://github.com/moshyfawn/obsidian-pds-sync/blob/4e825dbb249f23d0ef0b68cad3ab62d0c77e1c27/src/ui/settingsTab.ts#L215-L239
- ATProto Sync: ❌ only the number of files
  https://github.com/thats-it-dev/atproto-sync/blob/1eecb8f2226b950de380fe755094f55a3f307e15/packages/cli/src/session.ts#L327-L340
  https://github.com/thats-it-dev/atproto-sync/blob/1eecb8f2226b950de380fe755094f55a3f307e15/packages/obsidian/src/settings.ts#L166-L282
- ATProto Spaces Sync: ❌ only the number of files
  https://github.com/nozamdavid/obsidian-atproto-space-sync/blob/0081fc9c5ea44d92d3fc55a146a1f13caf769ccd/src/ui/settingsTab.ts#L774-L796

Merge the changes of two devices
- PDS Sync: ✅ Markdown
  https://github.com/moshyfawn/obsidian-pds-sync/blob/4e825dbb249f23d0ef0b68cad3ab62d0c77e1c27/src/engine/merge.ts#L4-L12
  https://github.com/moshyfawn/obsidian-pds-sync/blob/4e825dbb249f23d0ef0b68cad3ab62d0c77e1c27/src/engine/engine.ts#L475-L485
  https://github.com/moshyfawn/obsidian-pds-sync/blob/4e825dbb249f23d0ef0b68cad3ab62d0c77e1c27/src/codec/codec.ts#L39-L49
- ATProto Sync: ✅ Markdown
  https://github.com/thats-it-dev/atproto-sync/blob/1eecb8f2226b950de380fe755094f55a3f307e15/packages/core/src/sync/merge.ts#L54-L85
  https://github.com/thats-it-dev/atproto-sync/blob/1eecb8f2226b950de380fe755094f55a3f307e15/packages/core/src/sync/engine.ts#L316-L333
  https://github.com/thats-it-dev/atproto-sync/blob/1eecb8f2226b950de380fe755094f55a3f307e15/packages/obsidian/src/vault-adapter.ts#L73
- ATProto Spaces Sync: ✅ text files up to 64 KiB
  https://github.com/nozamdavid/obsidian-atproto-space-sync/blob/0081fc9c5ea44d92d3fc55a146a1f13caf769ccd/src/sync/merge.ts#L145-L222
  https://github.com/nozamdavid/obsidian-atproto-space-sync/blob/0081fc9c5ea44d92d3fc55a146a1f13caf769ccd/src/sync/pull.ts#L475-L511
  https://github.com/nozamdavid/obsidian-atproto-space-sync/blob/0081fc9c5ea44d92d3fc55a146a1f13caf769ccd/src/atproto/recordCodec.ts#L57-L62

Same line changed on two devices
- PDS Sync: Both kept, one in a copy
  https://github.com/moshyfawn/obsidian-pds-sync/blob/4e825dbb249f23d0ef0b68cad3ab62d0c77e1c27/src/engine/engine.ts#L473-L490
  https://github.com/moshyfawn/obsidian-pds-sync/blob/4e825dbb249f23d0ef0b68cad3ab62d0c77e1c27/src/engine/engine.ts#L590-L593
- ATProto Sync: Both kept, one in a copy on one device
  https://github.com/thats-it-dev/atproto-sync/blob/1eecb8f2226b950de380fe755094f55a3f307e15/packages/core/src/sync/merge.ts#L71-L81
  https://github.com/thats-it-dev/atproto-sync/blob/1eecb8f2226b950de380fe755094f55a3f307e15/packages/core/src/sync/engine.ts#L67-L68
  https://github.com/thats-it-dev/atproto-sync/blob/1eecb8f2226b950de380fe755094f55a3f307e15/packages/core/src/sync/reconcile.ts#L204-L213
- ATProto Spaces Sync: Both kept, one in a copy, or the side you set
  https://github.com/nozamdavid/obsidian-atproto-space-sync/blob/0081fc9c5ea44d92d3fc55a146a1f13caf769ccd/src/types.ts#L300
  https://github.com/nozamdavid/obsidian-atproto-space-sync/blob/0081fc9c5ea44d92d3fc55a146a1f13caf769ccd/src/sync/pull.ts#L513-L572
  https://github.com/nozamdavid/obsidian-atproto-space-sync/blob/0081fc9c5ea44d92d3fc55a146a1f13caf769ccd/src/sync/operations.ts#L535-L552

Compare the versions of a conflict (to find it in a new version: \bdiff(s|ing)?\b|compar(e|ison).{0,20}(version|conflict)|resolve.{0,3}conflict)
- PDS Sync: ❌
  https://github.com/moshyfawn/obsidian-pds-sync/blob/4e825dbb249f23d0ef0b68cad3ab62d0c77e1c27/src/ui/syncIssues.ts#L34-L63
  https://github.com/moshyfawn/obsidian-pds-sync/blob/4e825dbb249f23d0ef0b68cad3ab62d0c77e1c27/src/ui/status.ts#L114-L120
  https://github.com/moshyfawn/obsidian-pds-sync/blob/4e825dbb249f23d0ef0b68cad3ab62d0c77e1c27/src/ui/statusBar.ts#L97-L107
- ATProto Sync: ❌
  https://github.com/thats-it-dev/atproto-sync/blob/1eecb8f2226b950de380fe755094f55a3f307e15/packages/obsidian/src/settings.ts#L28
  https://github.com/thats-it-dev/atproto-sync/blob/1eecb8f2226b950de380fe755094f55a3f307e15/packages/obsidian/src/setup-wizard.ts#L18
- ATProto Spaces Sync: ❌
  https://github.com/nozamdavid/obsidian-atproto-space-sync/blob/0081fc9c5ea44d92d3fc55a146a1f13caf769ccd/src/ui/settingsTab.ts#L893-L920

Ask before many deletions (to find it in a new version: threshold|bulk|mass|confirm)
- PDS Sync: ❌
  https://github.com/moshyfawn/obsidian-pds-sync/blob/4e825dbb249f23d0ef0b68cad3ab62d0c77e1c27/src/engine/engine.ts#L206-L209
  https://github.com/moshyfawn/obsidian-pds-sync/blob/4e825dbb249f23d0ef0b68cad3ab62d0c77e1c27/src/engine/engine.ts#L369-L370
  https://github.com/moshyfawn/obsidian-pds-sync/blob/4e825dbb249f23d0ef0b68cad3ab62d0c77e1c27/src/engine/engine.ts#L385-L395
- ATProto Sync: ❌
  https://github.com/thats-it-dev/atproto-sync/blob/1eecb8f2226b950de380fe755094f55a3f307e15/packages/core/src/sync/engine.ts#L865-L909
  https://github.com/thats-it-dev/atproto-sync/blob/1eecb8f2226b950de380fe755094f55a3f307e15/packages/core/src/sync/engine.ts#L1090-L1127
  https://github.com/thats-it-dev/atproto-sync/blob/1eecb8f2226b950de380fe755094f55a3f307e15/packages/core/src/sync/reconcile.ts#L204-L231
- ATProto Spaces Sync: ⚠️ only when you send by hand
  https://github.com/nozamdavid/obsidian-atproto-space-sync/blob/0081fc9c5ea44d92d3fc55a146a1f13caf769ccd/src/sync/push.ts#L118-L127
  https://github.com/nozamdavid/obsidian-atproto-space-sync/blob/0081fc9c5ea44d92d3fc55a146a1f13caf769ccd/src/main.ts#L627
  https://github.com/nozamdavid/obsidian-atproto-space-sync/blob/0081fc9c5ea44d92d3fc55a146a1f13caf769ccd/src/sync/pull.ts#L319-L343

Send edits made while Obsidian was closed (to find it in a new version: mtime|hash|offline)
- PDS Sync: ✅
  https://github.com/moshyfawn/obsidian-pds-sync/blob/4e825dbb249f23d0ef0b68cad3ab62d0c77e1c27/src/main.ts#L150-L162
  https://github.com/moshyfawn/obsidian-pds-sync/blob/4e825dbb249f23d0ef0b68cad3ab62d0c77e1c27/src/autoSync.ts#L26-L30
  https://github.com/moshyfawn/obsidian-pds-sync/blob/4e825dbb249f23d0ef0b68cad3ab62d0c77e1c27/src/engine/engine.ts#L52
- ATProto Sync: ✅
  https://github.com/thats-it-dev/atproto-sync/blob/1eecb8f2226b950de380fe755094f55a3f307e15/packages/obsidian/src/main.ts#L267-L285
  https://github.com/thats-it-dev/atproto-sync/blob/1eecb8f2226b950de380fe755094f55a3f307e15/packages/obsidian/src/main.ts#L459-L466
  https://github.com/thats-it-dev/atproto-sync/blob/1eecb8f2226b950de380fe755094f55a3f307e15/packages/obsidian/src/vault-adapter.ts#L70-L88
- ATProto Spaces Sync: ❌ only after another edit
  https://github.com/nozamdavid/obsidian-atproto-space-sync/blob/0081fc9c5ea44d92d3fc55a146a1f13caf769ccd/src/sync/operations.ts#L393-L406
  https://github.com/nozamdavid/obsidian-atproto-space-sync/blob/0081fc9c5ea44d92d3fc55a146a1f13caf769ccd/src/sync/pull.ts#L463-L473
  https://github.com/nozamdavid/obsidian-atproto-space-sync/blob/0081fc9c5ea44d92d3fc55a146a1f13caf769ccd/src/sync/helpers.ts#L150-L176

Send deletions made while Obsidian was closed (to find it in a new version: offline|deletes)
- PDS Sync: ✅
  https://github.com/moshyfawn/obsidian-pds-sync/blob/4e825dbb249f23d0ef0b68cad3ab62d0c77e1c27/src/engine/engine.ts#L352-L363
  https://github.com/moshyfawn/obsidian-pds-sync/blob/4e825dbb249f23d0ef0b68cad3ab62d0c77e1c27/src/engine/engine.ts#L378-L391
  https://github.com/moshyfawn/obsidian-pds-sync/blob/4e825dbb249f23d0ef0b68cad3ab62d0c77e1c27/src/engine/engine.ts#L418-L423
- ATProto Sync: ✅
  https://github.com/thats-it-dev/atproto-sync/blob/1eecb8f2226b950de380fe755094f55a3f307e15/packages/core/src/sync/reconcile.ts#L194-L216
  https://github.com/thats-it-dev/atproto-sync/blob/1eecb8f2226b950de380fe755094f55a3f307e15/packages/obsidian/src/auth-settings.ts#L3-L22
  https://github.com/thats-it-dev/atproto-sync/blob/1eecb8f2226b950de380fe755094f55a3f307e15/packages/obsidian/src/main.ts#L267-L285
- ATProto Spaces Sync: ⚠️ off by default
  https://github.com/nozamdavid/obsidian-atproto-space-sync/blob/0081fc9c5ea44d92d3fc55a146a1f13caf769ccd/src/types.ts#L305
  https://github.com/nozamdavid/obsidian-atproto-space-sync/blob/0081fc9c5ea44d92d3fc55a146a1f13caf769ccd/src/sync/operations.ts#L373-L391
  https://github.com/nozamdavid/obsidian-atproto-space-sync/blob/0081fc9c5ea44d92d3fc55a146a1f13caf769ccd/src/ui/settingsTab.ts#L678-L690

See how far a sync is (to find it in a new version: progress|percent|bytes.?(done|sent|total))
- PDS Sync: ✅ number of new files
  https://github.com/moshyfawn/obsidian-pds-sync/blob/4e825dbb249f23d0ef0b68cad3ab62d0c77e1c27/src/engine/engine.ts#L181-L182
  https://github.com/moshyfawn/obsidian-pds-sync/blob/4e825dbb249f23d0ef0b68cad3ab62d0c77e1c27/src/ui/status.ts#L60-L63
  https://github.com/moshyfawn/obsidian-pds-sync/blob/4e825dbb249f23d0ef0b68cad3ab62d0c77e1c27/src/ui/statusBar.ts#L48-L49
- ATProto Sync: ⚠️ only above 50 changes
  https://github.com/thats-it-dev/atproto-sync/blob/1eecb8f2226b950de380fe755094f55a3f307e15/packages/core/src/sync/engine.ts#L883-L889
  https://github.com/thats-it-dev/atproto-sync/blob/1eecb8f2226b950de380fe755094f55a3f307e15/packages/obsidian/src/main.ts#L428-L431
- ATProto Spaces Sync: ⚠️ percentage, but not when it receives by itself
  https://github.com/nozamdavid/obsidian-atproto-space-sync/blob/0081fc9c5ea44d92d3fc55a146a1f13caf769ccd/src/sync/operations.ts#L520-L528
  https://github.com/nozamdavid/obsidian-atproto-space-sync/blob/0081fc9c5ea44d92d3fc55a146a1f13caf769ccd/src/sync/push.ts#L292-L293
  https://github.com/nozamdavid/obsidian-atproto-space-sync/blob/0081fc9c5ea44d92d3fc55a146a1f13caf769ccd/src/sync/pull.ts#L102-L104
  https://github.com/nozamdavid/obsidian-atproto-space-sync/blob/0081fc9c5ea44d92d3fc55a146a1f13caf769ccd/src/main.ts#L822-L827

Exclude files or folders
- PDS Sync: ✅
  https://github.com/moshyfawn/obsidian-pds-sync/blob/4e825dbb249f23d0ef0b68cad3ab62d0c77e1c27/src/vault/rules.ts#L1-L58
  https://github.com/moshyfawn/obsidian-pds-sync/blob/4e825dbb249f23d0ef0b68cad3ab62d0c77e1c27/src/ui/settingsTab.ts#L35-L39
  https://github.com/moshyfawn/obsidian-pds-sync/blob/4e825dbb249f23d0ef0b68cad3ab62d0c77e1c27/src/ui/settingsTab.ts#L253-L323
- ATProto Sync: ✅
  https://github.com/thats-it-dev/atproto-sync/blob/1eecb8f2226b950de380fe755094f55a3f307e15/packages/obsidian/src/settings.ts#L278-L282
  https://github.com/thats-it-dev/atproto-sync/blob/1eecb8f2226b950de380fe755094f55a3f307e15/packages/core/src/sync/ignore.ts#L3-L42
  https://github.com/thats-it-dev/atproto-sync/blob/1eecb8f2226b950de380fe755094f55a3f307e15/packages/obsidian/src/vault-adapter.ts#L75
- ATProto Spaces Sync: ✅
  https://github.com/nozamdavid/obsidian-atproto-space-sync/blob/0081fc9c5ea44d92d3fc55a146a1f13caf769ccd/src/sync/operations.ts#L24-L98
  https://github.com/nozamdavid/obsidian-atproto-space-sync/blob/0081fc9c5ea44d92d3fc55a146a1f13caf769ccd/src/sync/operations.ts#L159-L163
  https://github.com/nozamdavid/obsidian-atproto-space-sync/blob/0081fc9c5ea44d92d3fc55a146a1f13caf769ccd/src/ui/settingsTab.ts#L749-L765

Sync the settings of Obsidian (to find it in a new version: configDir|\.obsidian)
- PDS Sync: ❌
  https://github.com/moshyfawn/obsidian-pds-sync/blob/4e825dbb249f23d0ef0b68cad3ab62d0c77e1c27/src/vault/paths.ts#L1-L8
  https://github.com/moshyfawn/obsidian-pds-sync/blob/4e825dbb249f23d0ef0b68cad3ab62d0c77e1c27/src/vault/obsidian.ts#L38-L40
  https://github.com/moshyfawn/obsidian-pds-sync/blob/4e825dbb249f23d0ef0b68cad3ab62d0c77e1c27/src/vault/obsidian.ts#L118-L124
- ATProto Sync: ❌
  https://github.com/thats-it-dev/atproto-sync/blob/1eecb8f2226b950de380fe755094f55a3f307e15/packages/obsidian/src/vault-adapter.ts#L22-L28
  https://github.com/thats-it-dev/atproto-sync/blob/1eecb8f2226b950de380fe755094f55a3f307e15/packages/cli/src/config.ts#L50
- ATProto Spaces Sync: ⚠️ optional, only recent changes
  https://github.com/nozamdavid/obsidian-atproto-space-sync/blob/0081fc9c5ea44d92d3fc55a146a1f13caf769ccd/src/sync/operations.ts#L5-L18
  https://github.com/nozamdavid/obsidian-atproto-space-sync/blob/0081fc9c5ea44d92d3fc55a146a1f13caf769ccd/src/sync/operations.ts#L121-L157
  https://github.com/nozamdavid/obsidian-atproto-space-sync/blob/0081fc9c5ea44d92d3fc55a146a1f13caf769ccd/src/sync/operations.ts#L573-L639

Download large files on demand (to find it in a new version: on.?demand|lazy|placeholder|defer)
- PDS Sync: ❌
  https://github.com/moshyfawn/obsidian-pds-sync/blob/4e825dbb249f23d0ef0b68cad3ab62d0c77e1c27/src/engine/engine.ts#L211-L221
  https://github.com/moshyfawn/obsidian-pds-sync/blob/4e825dbb249f23d0ef0b68cad3ab62d0c77e1c27/src/engine/engine.ts#L276-L287
  https://github.com/moshyfawn/obsidian-pds-sync/blob/4e825dbb249f23d0ef0b68cad3ab62d0c77e1c27/src/engine/engine.ts#L590-L596
- ATProto Sync: ❌
  https://github.com/thats-it-dev/atproto-sync/blob/1eecb8f2226b950de380fe755094f55a3f307e15/packages/core/src/sync/engine.ts#L455-L473
  https://github.com/thats-it-dev/atproto-sync/blob/1eecb8f2226b950de380fe755094f55a3f307e15/packages/core/src/sync/engine.ts#L1003-L1019
- ATProto Spaces Sync: ✅
  https://github.com/nozamdavid/obsidian-atproto-space-sync/blob/0081fc9c5ea44d92d3fc55a146a1f13caf769ccd/src/types.ts#L16
  https://github.com/nozamdavid/obsidian-atproto-space-sync/blob/0081fc9c5ea44d92d3fc55a146a1f13caf769ccd/src/types.ts#L306-L307
  https://github.com/nozamdavid/obsidian-atproto-space-sync/blob/0081fc9c5ea44d92d3fc55a146a1f13caf769ccd/src/sync/pull.ts#L420-L437

Publish notes (to find it in a new version: publish|public)
- PDS Sync: ✅
  https://github.com/moshyfawn/obsidian-pds-sync/blob/4e825dbb249f23d0ef0b68cad3ab62d0c77e1c27/src/ui/publishing.ts#L46-L50
  https://github.com/moshyfawn/obsidian-pds-sync/blob/4e825dbb249f23d0ef0b68cad3ab62d0c77e1c27/src/ui/publishing.ts#L72-L87
  https://github.com/moshyfawn/obsidian-pds-sync/blob/4e825dbb249f23d0ef0b68cad3ab62d0c77e1c27/src/ui/publishing.ts#L107-L130
- ATProto Sync: ✅
  https://github.com/thats-it-dev/atproto-sync/blob/1eecb8f2226b950de380fe755094f55a3f307e15/packages/obsidian/src/publish.ts#L238-L259
  https://github.com/thats-it-dev/atproto-sync/blob/1eecb8f2226b950de380fe755094f55a3f307e15/packages/core/src/sync/engine.ts#L430-L443
  https://github.com/thats-it-dev/atproto-sync/blob/1eecb8f2226b950de380fe755094f55a3f307e15/packages/core/src/sync/engine.ts#L1171-L1181
- ATProto Spaces Sync: ❌
  https://github.com/nozamdavid/obsidian-atproto-space-sync/blob/0081fc9c5ea44d92d3fc55a146a1f13caf769ccd/src/main.ts#L167-L253

Use from a terminal (to find it in a new version: \bcli\b|registerCli|terminal|"bin")
- PDS Sync: ❌
  https://github.com/moshyfawn/obsidian-pds-sync/blob/4e825dbb249f23d0ef0b68cad3ab62d0c77e1c27/src/main.ts#L116-L130
- ATProto Sync: ✅ without Obsidian
  https://github.com/thats-it-dev/atproto-sync/blob/1eecb8f2226b950de380fe755094f55a3f307e15/packages/cli/package.json#L4-L6
- ATProto Spaces Sync: ❌
  https://github.com/nozamdavid/obsidian-atproto-space-sync/blob/0081fc9c5ea44d92d3fc55a146a1f13caf769ccd/src/main.ts#L167-L253
-->

</details>

<!-- /comparison -->
