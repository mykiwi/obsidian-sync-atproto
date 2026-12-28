# Changelog

All notable changes to this project are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Three-way merge of texts, which gives the same result on every device. A
  conflict covers only the lines that both devices changed, even inside a list.
- Encryption of everything that leaves the device, with a key that a
  passphrase or a generated recovery key opens.
- The format of a vault on the server, described in `docs/format.md` with
  test vectors.
- Storage of the vault in a private Space, with a check that the server lost
  nothing, and separate pauses when it asks to wait.
- History of each file, as git keeps it: versions with one or two parents,
  found again from the journal alone.
- Creation, opening and change of the keys of a vault, with a refusal of the
  keys of another vault.
- Reads and writes of the vault that never take a file that changed
  meanwhile, and that send what is deleted to the trash.
- Sync of the vault in both directions: conflicts merged or shown, files set
  aside one by one, and a stop before a large deletion.
- Sign-in in the browser, with OAuth. The session is kept in a database of
  the device, never in the vault.
- Screens for the setup, the status, the history, the conflicts, the deleted
  files and the settings.
- The plugin itself: commands, status bar, settings and automatic sync.
- Commands for a terminal or an AI, through the command line interface of
  Obsidian: status, sync, history, conflicts, deleted files, restoration and
  answer to a conflict, all in JSON.
- A choice between two versions that only changes the lines in conflict, and a
  comparison that shows exactly what it will do.
- The MIT license.
