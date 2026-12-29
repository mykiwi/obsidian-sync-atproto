# Changelog

All notable changes to this project are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

#### Sync

- See the size of the files that are too large to be synced, and raise the limit
  of the device from the sync status to sync them.

### Changed

#### Sync

- Sync large files without filling the memory: they are read, sent and written
  in small pieces. After a cut, only the missing pieces are sent or received,
  and your notes do not wait for the end of a long transfer.
- Sync files of any size, instead of 1 GB at most. No device has a limit any
  more unless you set one, instead of 50 MB on a computer and 20 MB on a phone.
  If you already changed a setting, your limit stays as it is: set `0` in
  **Maximum file size** to remove it.
- Update the plugin on all your devices: an older version cannot receive a file
  over about 64 MB that this one sends.

### Fixed

#### Sync

- Say when a file is too large for the server, instead of blaming the maximum
  size of your settings.
- Keep a note that you rename to the name of a deleted one apart from it, even
  when Obsidian was closed in the middle of a sync: the text of one no longer
  ends up in the history of the other.

## [0.2.0] - 2026-12-29

### Added

#### Sync

- See how far a sync is. The status bar says if it sends (↑) or receives (↓),
  with a percentage of the total size, and the sync status gives the megabytes.

#### History and conflicts

- See what takes the space on your server, folder by folder and file by file:
  the current files, their old versions, and the deleted files. Open `Storage`
  in the settings of the plugin.

### Fixed

#### Sync

- See in the status bar that a sync is running, until its last file, and how
  many files were sent or received, even when some files have a problem.

#### History and conflicts

- Show a size of the history close to what your server stores. It was the size
  of the notes before their compression, often twice as much.

## [0.1.0] - 2026-12-29

### Added

#### Sync

- Sync a vault between your devices, through a private Space of your own AT
  Protocol account.
- Sync by itself after each change, or only when you ask for it.
- Choose what to sync: excluded paths, and a maximum file size for each device.
- Ask before many files are deleted at once. A deleted file goes to the trash
  of the other devices.
- When a file cannot be synced, set it aside and say why. The others go on.

#### Encryption

- Encrypt everything before it leaves the device: contents, names, folders and
  dates.
- Open a vault with a generated recovery key, a passphrase, or both. Each one
  can be replaced.
- Lock a device, or disconnect it. Your notes stay on it.
- Stop and warn you when the server alters, deletes or takes back a change that
  the device already received.
- Repair the record that opens the vault, from a device that is still unlocked.

#### History and conflicts

- Keep every version of every file, with its date and its device. Compare
  versions, restore one, or bring back deleted files.
- Merge the changes that two devices make to the same note. Only the lines that
  both changed are in conflict, and both versions are kept until you choose.
- Compare the two versions of a conflict before you choose. The choice only
  changes the lines in conflict.

#### Setup and tools

- Set up a device in four steps, with a preview of what will be sent or
  received.
- Sign in in your browser, with OAuth. The session is never written in the
  vault.
- Read the state, sync, list and restore versions, and settle conflicts from a
  terminal or with an AI, through the command line interface of Obsidian. Every
  answer is JSON.
- Describe the format of a vault in `docs/format.md`, precisely enough to write
  another program that reads it.
