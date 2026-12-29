# See it work

These videos show two real copies of Obsidian, with a test account on a test
server, at `localhost`. The sign-in comes back through the hosted pages of the
plugin, as it does for everyone. Nothing is simulated, but the waits are cut: a
change usually takes about a minute to reach the other device by itself.

## Set up the first device

Sign in, create the vault, and save its recovery key. The steps are described in
the [README](../README.md#set-up-your-first-device).

![The setup, from the sign-in to the first sync](media/setup.webp)

## Add another device

Sign in to the same account, and type the recovery key. The notes arrive.

![A device with an empty vault receives the notes](media/second-device.webp)

## Settle a conflict

Changes to different places of a note are merged without a question. When two
devices change the same line, both versions are kept, and **Show conflicts**
compares them. The one that you do not choose stays in the history.

![Two devices change the same line, then the user compares both versions and chooses one](media/conflicts.webp)

## Go back in time

**Show history of the current file** lists its versions, with the device that
wrote each one. Restoring an old version adds a new one: nothing is erased.

![The user opens the first version of a note, compares it, and restores it](media/history.webp)

## Bring back deleted files

A deletion reaches every device, and **Restore deleted files** undoes it.

![A folder is deleted on a device, then restored from the other one](media/deleted-files.webp)

## See what takes the space

**Storage**, in the settings of the plugin, shows what the files take on the
server, with their old versions and the deleted files. Open a folder, then a
file, to see the size of each version, with the mouse or the arrow keys.

![The user opens the storage page, a folder, then a picture with three versions, and lists the largest files](media/storage.webp)

## Look at it from the server

This is the database of the account, on the disk of the server. The names and
the words of the notes are nowhere in it. The README lists
[what the server does see](../README.md#what-others-can-see).

![Commands on the server list the records, show one, and search the notes without finding anything](media/server.webp)

## Film them again

After a change of the screens, this command plays the whole story again and
replaces the videos of `docs/media/`:

```sh
mise run demo
```

It takes a few minutes, and needs Docker, Google Chrome, `sqlite3`, `xxd`, and
the sign-in pages online: see the end of the [README](../README.md).
The story is in `tools/demo/story.mjs`, with the captions.
