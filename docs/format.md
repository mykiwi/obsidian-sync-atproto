# Vault format, version 1

This document describes everything that the plugin stores on an AT Protocol
server. It is meant to be enough to write another client. The JSON schemas are
in `lexicons/`; the reference code is in `src/core/crypto/` and
`src/core/format/`.

Conventions: `||` joins bytes; `u16be` and `u32be` are big-endian unsigned
integers; `lp(x) = u16be(length of x) || x`; a text in a formula stands for its
UTF-8 bytes; hex is always lower case; `KiB` and `MiB` are powers of 1024; times
are in milliseconds since 1970, UTC. **White space** is what `\s` matches in
ECMAScript: U+0009 to U+000D, U+0020, U+00A0, U+1680, U+2000 to U+200A, U+2028,
U+2029, U+202F, U+205F, U+3000 and U+FEFF. Other languages have other lists.

## Overview

A vault is one Space, in the account of its owner. The server only sees sealed
bytes. The history is a journal of **commits** that are created and never
modified nor deleted. A commit holds new versions of some files. The contents
are in **packs**, which the commits point into. One **keyring** holds the
master key of the vault, wrapped by a passphrase or by a generated key.

| Type                           | Role                               | Record key                            | Fields                        |
| ------------------------------ | ---------------------------------- | ------------------------------------- | ----------------------------- |
| `software.mk.obsidian.space`   | The type of the Space              | `tid`, chosen by the server           |                               |
| `software.mk.obsidian.keyring` | The wrapped master key             | `self`, and `gen-<n>` for the markers | `v`, `keyId`, `slots`, `info` |
| `software.mk.obsidian.commit`  | A batch of changes                 | The commit key                        | `v`, `body`, `blobs`          |
| `software.mk.obsidian.pack`    | Contents small enough for a record | The pack identifier                   | `v`, `data`                   |

The server does not know these lexicons, so clients must check every record
that they read. The field `v` of a record is `1` and only informs: readers
ignore it, and rely on the versions inside the envelopes.

A hash of a content never appears in a record key or in a clear field, because
the server could recognise a known file.

## Identifiers

| Identifier    | Form                                                                                    |
| ------------- | --------------------------------------------------------------------------------------- |
| Commit key    | 28 hex: the time on 12, then 16 random                                                  |
| Pack          | 32 random hex                                                                           |
| File          | 32 random hex, chosen when the file appears, and kept when it is renamed                |
| Conflict copy | A file identifier that is computed, see [Conflict copies](#conflict-copies)             |
| Device        | 16 random hex, next to a name chosen by the user. Readers accept any text as identifier |

The time of a commit is the largest of: the clock, the time of its most recent
parent plus one, and the time of the last commit of this device plus one. A
commit key is thus always greater than the ones of its parents. Commits are
ordered by comparing their keys as text.

## Keys

`DS` is the text `atproto-obsidian-e2ee-v1`. `Z32` is 32 zero bytes.
`HKDF(ikm, salt, info, length)` is HKDF-SHA-256.

- `MK`, the master key: 32 random bytes, created once for a vault.
- `keyId = HKDF(MK, Z32, DS || "/keyid", 16)` names the master key.
- `K_meta = HKDF(MK, Z32, DS || "/meta", 32)` seals commits and `info`.
- `K_content = HKDF(MK, Z32, DS || "/content", 32)` seals packs.
- `K_ident = HKDF(MK, Z32, DS || "/ident", 32)` computes hidden identifiers.

**Hidden identifier** of a label and a value: the first 16 bytes, in hex, of
`HMAC-SHA-256(K_ident, label || 0x00 || value)`.

## Envelope

Everything that is encrypted with `K_meta` or `K_content` has this form:

```
0x01 || nonce || AES-256-GCM(K_msg, iv = 12 zero bytes, plaintext, aad)
```

- `nonce` is 24 random bytes.
- `K_msg = HKDF(K_meta or K_content, nonce, DS || "/msg", 32)`. Each message has
  its own key, so the fixed IV is never used twice with a key.
- The 16-byte GCM tag is at the end, as usual.

The associated data binds an envelope to its place. The collection is the full
type name:

| Envelope            | Key         | Associated data                                          |
| ------------------- | ----------- | -------------------------------------------------------- |
| Commit body, `info` | `K_meta`    | `0x01 \|\| 0x02 \|\| lp(collection) \|\| lp(record key)` |
| Pack in a record    | `K_content` | `0x01 \|\| 0x03 \|\| lp(collection) \|\| lp(record key)` |
| Pack in a blob      | `K_content` | `0x01 \|\| 0x04 \|\| lp(pack identifier)`                |

**Padding.** The plaintexts sealed with `K_meta`, and only them, are padded:
`plaintext || 0x80 || 0x00…` up to the next multiple of 256 bytes. There is
always at least one byte of padding. A reader checks it, then removes it.

**Reading.** An envelope of less than 41 bytes, or whose first byte is not
`0x01`, is not supported. When the tag does not verify, the record is rejected.
A reader never falls back to clear text.

## Commit

The record has the fields `v` (`1`), `body` (an envelope) and `blobs`, the
references of **every** blob that its changes need. That includes the blobs of
older packs that a rename, a restoration or an identical content uses again:
the server deletes a blob that no record references. `blobs` may be absent when
there is none.

The plaintext of `body` is this JSON, in UTF-8, of 262,144 bytes at most before
padding:

```ts
interface CommitBody {
  v: 1;
  device: { id: string; name: string };
  at: number; // the time that the commit key holds
  blobPacks?: Record<string, number>; // pack identifier -> position in `blobs`
  changes: Change[]; // 500 at most, one by file
}

interface Change {
  file: string; // file identifier
  parents: string[]; // commits of the versions of this file that it replaces
  path: string; // from the root of the vault
  deleted?: true;
  hash?: string; // SHA-256 of the content, hex
  size?: number; // in bytes
  mtime?: number; // modification time of the file, for information
  chunks?: [packId: string, offset: number, length: number][];
  origin?:
    | "edit"
    | "merge"
    | "restore"
    | "conflict-copy"
    | "collision"
    | "dedupe";
  conflicts?: { loser: string; copy: string }[];
  counterpart?: string; // file identifier
}
```

A **version** of a file is one change: a commit key and a file identifier.

- A living version has `hash`, `size` and `chunks`. The chunks are in the order
  of the content, none is empty, and their lengths add up to `size`. An empty
  file has `size: 0`, `chunks: []` and the SHA-256 of zero bytes.
- A deletion has `deleted: true` and none of these three fields. Its `path` is
  the last path of the file.
- `parents` is empty for the first version of a file. Every parent is an
  earlier commit: its key is smaller than the one of this commit.
- `origin` tells how the version came to be: a modification by the user
  (`edit`, also when absent), a merge of several versions, the restoration of an
  old version, the copy of a version that lost a conflict, a rename because
  another file had the path (`collision`), or the removal of a double
  (`dedupe`).
- `conflicts`, on a merge, lists the versions that could not be included:
  `loser` is the commit key of the version, `copy` the identifier of the file
  that now holds its content.
- `counterpart` is the original of a conflict copy, or the file that had the
  path of a collision. It must be present on the first version of a
  `conflict-copy` and on every version of origin `collision`.

### Paths

A path is relative to the vault, with `/` as separator. It must not:

- be empty, start or end with `/`, or have an empty segment;
- have a segment `.` or `..`;
- have a backslash, a control character (Unicode category `Cc`), an unpaired
  surrogate, U+00A0 or U+202F;
- take more than 1,024 bytes in UTF-8;
- differ from its NFC form.

A client never sends the files that have a segment starting with `.`, nor those
in the configuration folder of Obsidian. It does not write them either when it
receives one, but the change is valid. The same goes for a name that is
impossible on some systems only, or that takes more than the 255 bytes or 255
UTF-16 units of their file systems: the change is valid, and the devices that
cannot write it say so.

### Reading a commit

| Case                                                                                                                     | Effect                                                          |
| ------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------- |
| The envelope does not open, the padding or the JSON is not valid, `v` is not a positive integer                          | The commit is set aside and reported, never applied             |
| `body.v` is greater than 1                                                                                               | The client stops, and asks for an update. This is checked first |
| The key is not a commit key, `at` is not its time, `device` or `changes` is not valid, the body or the list is too large | The commit is set aside and reported, never applied             |
| A change without a valid `file`                                                                                          | The change is ignored                                           |
| Any other wrong field that a version needs, a wrong path, two changes for one file (both of them)                        | The change is refused, the others are applied                   |
| A wrong `mtime`, `conflicts`, `counterpart` or entry of `blobPacks`                                                      | This field, or this entry, is ignored                           |
| An unknown `origin`                                                                                                      | It counts as `edit`                                             |
| An unknown field                                                                                                         | It is ignored                                                   |

A refused change stays in the history of its file, with those of its parents
that are valid. The client then leaves this file alone on its disk, since it
does not know what the newest version is. A writer checks its own commits with
the same rules, and never sends one that a reader would refuse in part.

## Pack

The content of a pack is made of chunks, one after the other. The offsets and
lengths in a commit count the bytes of this content, before compression. The
plaintext of the envelope is a codec byte, then the stored content:

| Codec  | Stored content                                     |
| ------ | -------------------------------------------------- |
| `0x00` | The content as is                                  |
| `0x01` | The content compressed with raw deflate (RFC 1951) |

An authenticated pack with another codec needs a newer client. Only the files
that use this pack are affected.

A reader refuses a content of more than 8 MiB, once decompressed. It must stop
the decompression at this limit, because a small pack can expand a thousand
times. After it puts the chunks of a file together, it checks the size and the
hash.

A pack is stored in one of two ways:

- **In a record**, when the envelope is 512 KiB at most: the record
  `software.mk.obsidian.pack/<pack identifier>`, whose field `data` is the envelope.
- **In a blob** of type `application/octet-stream`: the 8 bytes
  `41 4f 50 41 43 4b 00 01` (`AOPACK`, zero, one), then the envelope.

A pack identifier present in `blobPacks` is a blob, and its value is the
position of the reference in `blobs`. Any other pack is a record. The blob does
not hold its own identifier: a server that swaps two blobs makes both
unreadable.

What this plugin does, and that readers must not rely on: a pack stops at 2 MiB
of content less 50 bytes, counted before compression. The text files (`md`,
`markdown`, `txt`, `canvas`, `base`, `json`, `csv`, `tsv`, `yaml`, `yml`,
`css`, `tex`, `org`) are in packs of their own, which are compressed, unless
that makes the pack larger; the other files are stored as is. A larger file has
one chunk by pack. A content that the journal already holds is not sent again:
the new version points to the old chunks.

## Writing

1. Upload the blobs.
2. Create the packs and the commit in one `applyWrites`, with creations only. A
   commit must never arrive before its packs, nor before its parents. A merge and
   its conflict copies are always in the same commit.
3. When the answer is lost, read the commit by its key. If it is there, the
   write worked. If it is not, send the same bytes again; `RecordAlreadyExists`
   for the commit then means that the first attempt arrived after all.

A server refuses a request of more than 1,000,000 bytes of JSON, where bytes
take a third more because of base64.

## History

- Two versions of a file with the same state (path, deletion, hash) and the same
  parents are **twins**, and count as one version. A reference to one is a
  reference to all. Two devices that make the same merge create twins. Where one
  key must stand for the group, it is the smallest.
- The **heads** of a file are the versions that no other version has as parent.
  They are only known once every commit was received.
- A new version has for parents all the heads that it replaces.
- Several heads that differ are merged. A client is free to merge in its own
  way: the result is a version like any other, whose parents are the heads.
- When a parent does not exist on the server, or cannot be read, the history of
  the file is incomplete. The client must not guess its heads.

### Conflict copies

The version that loses a conflict becomes a new file next to the original, with
the same chunks. Every device must get the same identifier and the same path, so
that the copies are twins instead of doubles.

**Identifier**: the hidden identifier of the label `copy` and of the value
`<file>:<commit key of the losing version>`, with the smallest key among the
twins. When no commit holds the losing content, the value is
`<file>:<SHA-256 of the content>`.

**Path**: the folder of the losing version, then
`<title> (conflict <date> <device> <id>)<extension>`, for example
`Notes (conflict 2026-12-27 1432 Laptop 9f3a).md`.

1. Remove the first match of the regular expression below, which is one or more
   conflict suffixes before an optional extension. When the rest would start
   with `.`, which hides a file, remove nothing.
2. The extension starts at the last `.` of the name, unless this is the first
   character. An extension of more than 64 bytes, dot included, is a part of the
   title.
3. The date is the one of the losing version, in UTC, as `YYYY-MM-DD hhmm`. It
   stays between 1970-01-01 0000 and 9999-12-31 2359.
4. The device is the name in the losing commit, in the NFC form. Each run of
   white space, control characters, unpaired surrogates and `\ / : * ? " < > |`
   becomes one space. Trim, cut to 48 bytes between two code points, and trim
   again. When nothing is left, the device and its space are left out.
5. `<id>` is the first 4 characters of the identifier of the copy.
6. Cut the title, between two code points, so that the whole name takes 200
   bytes at most.
7. When the path takes more than 1,024 bytes, move up one folder until it fits.

The expression of the first step, in ECMAScript with the flag `u`:

```
(?: \(conflict \d{4}-\d{2}-\d{2} \d{4} (?:(?:(?! \(conflict \d{4}-).)* )?[0-9a-f]{4}\))+(?=(?:\.[^.]*)?$)
```

For a `collision`, the renamed file gets a path by the same rules, with its own
identifier, and the date and device of its first version.

## Keyring

The record `software.mk.obsidian.keyring/self`:

```ts
interface Keyring {
  v: 1;
  keyId: Uint8Array; // 16 bytes
  slots: { kdf: Kdf; wrapped: Uint8Array }[]; // 1 to 8
  info: Uint8Array; // an envelope
}

type Kdf =
  | {
      name: "argon2id";
      version: 19;
      m: number; // KiB
      t: number;
      p: number;
      salt: Uint8Array; // 16 bytes
    }
  | { name: "hkdf-sha256"; salt: Uint8Array };
```

Each slot wraps the same master key for one secret:

- `S`, for a **passphrase**, is
  `Argon2id(normalized passphrase, salt, m, t, p, version 0x13, 32 bytes)`. New
  slots use `m = 65536`, `t = 3`, `p = 1`.
- `S`, for a **generated key**, is its 20 bytes, with the name `hkdf-sha256`.
- `KEK = HKDF(S, salt, DS || "/kek", 32)`.
- `wrapped = nonce || AES-256-GCM(KEK, nonce, MK, aad)`, 60 bytes, where the
  nonce is 12 random bytes.
- `aad = 0x01 || 0x01 || lp(keyId) || lp(name) || lp(params) || lp(salt)`, where
  `params` is `u32be(version) || u32be(m) || u32be(t) || u32be(p)` for Argon2id,
  and empty for HKDF.

Each wrapping takes a new salt and a new nonce.

**Passphrase.** To normalize it, replace each of `“ ” „ ‟ « »` by `"` and each
of `‘ ’ ‚ ‛ ‹ ›` by `'`, apply NFKC, trim, and replace each run of white space
by one space.

**Generated key.** 20 random bytes in Crockford base32
(`0123456789ABCDEFGHJKMNPQRSTVWXYZ`), most significant bits first, written as 8
groups of 4 characters separated by `-`. To read one, change it to upper case,
remove white space and dashes (Unicode category `Pd`), then read `O` as `0`, and
`I` and `L` as `1`. A text has the form of a generated key when this leaves 32
characters of the alphabet.

**Unlocking.** A server chooses the parameters that a new device reads, so a
client does not use a slot, and keeps it as is when it writes the keyring again,
when: the name is unknown, `version` is not 19, `m` is not in 19,456 to 262,144,
`t` not in 1 to 10, `p` not in 1 to 4, `m × t` is more than 786,432, the salt is
not 16 bytes, or `wrapped` is not 60 bytes. More than 8 slots: the whole keyring
is refused. When the text has the form of a generated key, try the HKDF slots
first. Then, in every case, try the Argon2id slots, because a passphrase can look
like a generated key. At last, compute the `keyId` of the unwrapped key and
compare it to the one of the record, which nothing else protects.

### Information

The plaintext of `info` is this JSON, sealed with `K_meta` for the key `self`:

```ts
interface KeyringInfo {
  name: string; // the name of the vault
  gen: number; // the generation, 1 at the creation
  slotsHash: string; // hex
  slots: { label: string; createdAt: number }[]; // in the order of the slots
}
```

`slotsHash` is the SHA-256 of the list of slots in a canonical form, which
covers the fields that a client does not know: keep them all when reading. Each
value is a tag byte, then a length as `u32be`, then:

| Tag | Value                 | Length            | Followed by                                                                                              |
| --- | --------------------- | ----------------- | -------------------------------------------------------------------------------------------------------- |
| `0` | Number, boolean, null | Bytes of its text | Its text: an integer in decimal, `true`, `false` or `null`                                               |
| `1` | Text                  | Bytes in UTF-8    | The text                                                                                                 |
| `2` | Bytes                 | Number of bytes   | The bytes                                                                                                |
| `3` | List                  | Number of items   | The canonical form of each item                                                                          |
| `4` | Object                | Number of fields  | For each field, by increasing name: the canonical form of the name, as a text, then the one of the value |

Names are compared by UTF-16 unit, which is the order of the bytes for ASCII
names. For example, the slot `{ kdf: { name: "x" }, wrapped: <the byte 09> }`,
alone in its list, is:

```
0300000001040000000201000000036b6466040000000101000000046e616d65
010000000178010000000777726170706564020000000109
```

A keyring whose `info` does not open, or whose `slotsHash` differs, was altered.

### Changing the keyring

- The first keyring is a **creation** of `self`. A second device that tries the
  same gets `RecordAlreadyExists`, and reads the existing one.
- A change is one `applyWrites` with the creation of the marker `gen-<n>`, where
  `n` is the generation left behind, and the update of `self` with the
  generation `n + 1`. When two devices do it at once, the second gets
  `RecordAlreadyExists`, reads the keyring and starts again.
- A marker has the fields of a keyring, with an empty `slots` and an empty
  `info`. It must never hold a slot, which an old passphrase could open forever.
- A device remembers the last keyring that it accepted. A smaller generation, an
  altered or a missing keyring is a warning, and never a silent change.
- A slot whose derivation is unknown is written back unchanged.

## Evolution

- An optional field may be added without a new version, since readers ignore the
  fields that they do not know.
- Any change to the meaning of a field increments `body.v`, in the same
  collection. A new form of envelope must first be announced by a commit that
  the envelope `0x01` can carry.
- A parent has no `/`: it is a commit of the same repository. The form
  `<did>/<commit key>` is reserved for the commits of another account.

## What the server sees

The number of records, their sizes and dates, the number of blobs, the time of
each commit on the clock of its device, the session that sent it, which commits
share a blob, and the number and kind of the keyring slots. It can also hide
records, or serve an old state. It can try passphrases without any limit.

A change of passphrase, or of generated key, does not change the master key. A
person who kept an old keyring and its secret can still open the vault.

## Test vectors

`MK` is the bytes `00` to `1f`. All values are in hex, cut every 64 characters.
The tests `tests/unit/crypto.test.ts` and `tests/unit/format.test.ts` check
them.

### Keys

| Value                                                                                           | Hex                                                                |
| ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `keyId`                                                                                         | `b9897a56726989972df686998384c0b3`                                 |
| `K_meta`                                                                                        | `6285a7f3f7ba09a5947de0e0dca688e1fe3fdc16ec70ecf396700cab1be928ef` |
| `K_content`                                                                                     | `514106583461713ea294ec54559bce0076fc23765444795d561c68c2c7d45f14` |
| `K_ident`                                                                                       | `a69482b464120f804c65e6d7214fb1df8c74f19d0f652fc60ae6cf305dcf518e` |
| Hidden identifier of `path` and `Projets/Idées.md`                                              | `901fa59b897f82585d24fc6546fb1caf`                                 |
| Hidden identifier of `copy` and `e0e1e2e3e4e5e6e7e8e9eaebecedeeef:01a2b7ea5f00c0c1c2c3c4c5c6c7` | `b4335aa74fb78e0262737e5c59e9825c`                                 |

### Keyring slots

The passphrase `Correct horse battery fish staple`, salt `10` to `1f`,
`m = 65536`, `t = 3`, `p = 1`, nonce `20` to `2b`:

```
202122232425262728292a2b72bcebfe8a4c3b6bdc9081911fb49ae3c1b227c6
ed6fd135b5cecccf3b1a1dd394a7547d1e064cfff5c383fc6a89ad55
```

The generated key `60RK-4CSM-6MV3-EE1S-78XK-RF9Y-7X04-2GJ3` (the bytes `30` to
`43`), salt `40` to `4f`, nonce `50` to `5b`:

```
505152535455565758595a5b2eaca2e9daf0866664c614081112175fd34b694d
d8bff638dcebb30d41e6082019a3e6f1990426ad938aaf871d119e09
```

### Keyring information

For the two slots above, in this order, `slotsHash` is
`f5a5a8f71ca6a1a2a0f2d2ba15a6a677db3f1c6cac283e640a45ec55f4f4d66a`. The
plaintext of `info`, before padding, is this JSON, without the line breaks and
the indentation:

```json
{
  "name": "Carnet d’été",
  "gen": 1,
  "slotsHash": "f5a5a8f71ca6a1a2a0f2d2ba15a6a677db3f1c6cac283e640a45ec55f4f4d66a",
  "slots": [
    { "label": "Passphrase", "createdAt": 1798381920000 },
    { "label": "Recovery key", "createdAt": 1798381920000 }
  ]
}
```

Sealed with the nonce `88` to `9f`:

```
0188898a8b8c8d8e8f909192939495969798999a9b9c9d9e9f3dad2ef13337a5
08e2423cb4cb81ec237fcde5baae92863003257e18dcf949406b9c1f4a456c08
1dd4c901d5482e49197e4c2b67c205e17f9bced967338e5b05415c88a25627d5
9bf8383815e307eff2bd5f4618a5d7f9518326906d15ed0a205250cdedaf264d
d4659c3c4560e1f34f3733144b4b4845eeb5c917ec1550d80ffdf867400acd74
98f7432a762320350621f8bb34278c4c1bd44fd4186ee0f348dadbc51bd706c3
2576fe973e4d707a4ea34eca1638f7ea0641730e18ba1d648eb4d38e3ab8855d
2683db4bf5163cade2fcf9c6b51bd78411cc7151925ada6b5ebed16a5a5210a9
5a32d96e5df0cec8038ff9c02221df5b118c17c74f1510f4c63257882fa2bff4
b3dfbb059ba8da65ea
```

### Metadata envelope

The text `{"path":"Projets/Idées.md","size":1234}`, padded, in the collection
`software.mk.obsidian.file` under the key `3lzkvqe2abc2x`, nonce `60` to `77`. This
collection does not exist: the vector only checks the envelope. The associated
data is:

```
01020019736f6674776172652e6d6b2e6f6273696469616e2e66696c65000d33
6c7a6b767165326162633278
```

The envelope is:

```
01606162636465666768696a6b6c6d6e6f7071727374757677b2f3e853bf1676
1dc89e60c31865a3ab0863d71d4e183423971ab331962cdd2eae9d5a90e9c58b
bd529b6f0f0c9083fdda200ba8b082b10914f2aab69b176d36e848e2dd0dd80f
d0a24af7adf2eda06e315d0300ca35f70540806c5adaae86d9120077adf9c91c
2cb60700ada1205dee7a6d61b4f4b534d9d7526fec09aaf09275a2fe35c4eaec
0546ed2095b2889efa30efd1d8e6b481b81f0c667f751434cf52737de940cc05
87b9b4371f55a7ce08d8f027189096a4f8a0b6f826faf487325e0feca2545a2f
6e55c6e694dd5c95eb62ba83460d1e1071448036f443f5e96b0083f8fb12f5f7
d23c4d6279108ab7762cb1392d33c021cc8671b1deabe9791caf1a21094b096a
c8f9da446ec2f17637
```

### Packs

The content of the packs stored as is, 14 bytes, is `Hello, vault!` and a line
feed. The content of the compressed ones, 184 bytes, is 8 times the line
`- [ ] water the plants`, line feed included. Another deflate implementation may
give other bytes: check that yours reads these.

In the record `a0a1a2a3a4a5a6a7a8a9aaabacadaeaf`, as is:

```
01101112131415161718191a1b1c1d1e1f20212223242526279c404589eb81c9
b8eb67524ca504199aaa9c4cc0a6569ccd7ffc2b0be95ec3
```

In the record `b0b1b2b3b4b5b6b7b8b9babbbcbdbebf`, compressed:

```
0128292a2b2c2d2e2f303132333435363738393a3b3c3d3e3f434b827173fc85
bb6e7c4985a2289497986da9e28bab9300653735101bf6e6eabd963b66fd06bf
d7b58062b3a6
```

In a blob, `a0a1a2a3a4a5a6a7a8a9aaabacadaeaf`, as is:

```
414f5041434b000101404142434445464748494a4b4c4d4e4f50515253545556
570712a56b34baebe7856d03620d39d50c2620c24b99d42272905235396e3aa2
```

In a blob, `b0b1b2b3b4b5b6b7b8b9babbbcbdbebf`, compressed:

```
414f5041434b00010158595a5b5c5d5e5f606162636465666768696a6b6c6d6e
6ff1435ff729a163cec021a37070f71b169f3fc4de019ae9a693b344b4398577
80c8f34d8d4b359e229d9e2b732e
```

### Commit

The key is `01a2b7ea5f00c0c1c2c3c4c5c6c7`, for 2026-12-27 14:32:00 UTC. The body
is this JSON, without the line breaks and the indentation:

```json
{
  "v": 1,
  "device": { "id": "0123456789abcdef", "name": "Laptop" },
  "at": 1798381920000,
  "blobPacks": { "b0b1b2b3b4b5b6b7b8b9babbbcbdbebf": 0 },
  "changes": [
    {
      "file": "e0e1e2e3e4e5e6e7e8e9eaebecedeeef",
      "parents": ["01a2b7ea5b18d0d1d2d3d4d5d6d7"],
      "path": "Projets/Idées.md",
      "hash": "a501f62c4c685d9eabc90285c71ec473b65dbe92f58b6661348638af403fe6d6",
      "size": 198,
      "mtime": 1798381915000,
      "chunks": [
        ["a0a1a2a3a4a5a6a7a8a9aaabacadaeaf", 0, 14],
        ["b0b1b2b3b4b5b6b7b8b9babbbcbdbebf", 0, 184]
      ],
      "origin": "edit"
    },
    {
      "file": "f0f1f2f3f4f5f6f7f8f9fafbfcfdfeff",
      "parents": ["01a2b7ea5b18d0d1d2d3d4d5d6d7"],
      "path": "Old.md",
      "deleted": true
    }
  ]
}
```

Its first file is the content of the record pack above that is stored as is,
then the content of the compressed blob. The envelope is:

```
01707172737475767778797a7b7c7d7e7f8081828384858687478ebaf869abdf
13b907262184151ef99f2e6aed78aabe0122a5152f5a49080b60677f3266ef78
5774703d920e4866a8be3c4560080f0cadd1b60bc396060ea875d3aca0d9c5b5
2ce97689da8177428e511b0734dd3639b320c43222461bfc14827f525e38c409
d3f794a26ad70b29d2ef0ecbd1b4e5114d7995c6325316c44058a0e92040c924
1ff10e6a14f0aa93f037ac2e8213e5cf2757cdbed45512b2ca0767828f68439c
9c72002cc4b3d05c4e311b278e3e1a70346cee9e0fe65bec35014dca65adeb7c
f1c13092bb7412448baa3e6a6ad9af87ab273fb5722ac8a59e61a27c163c21fa
75024aed4c7f972eb87a03fe2807a140c5e9ae9be0fbe238803c054832976d66
38e80c7dd939369b41c64f459ac7ba831caf60bf5e2a4970f4fb65dc83c60017
c12dc9adb96e80718a3dfeace63e4098d115a50fed69d43e02de40a53a217699
6582f675d7de664176e4d19660967c71528d37075f1479fbdd849d2c1d15df87
819de6148da0a3e18d1d17eb0b9495e3d4b95f02df9fc101e2cff0395068ed6a
eebedd05e017bec8ddf26970135635829d83b4557bde73eb023ff30a4f8ae44f
d52a05308a3dbbc965e1e4dacad905feed5c9145c17535c3d4fa129d925d7107
355140b42ee6bdb71b962c400b77ce9cc662bf92c4fff1199421ac30c20c9c7d
ff74f6800a6c080a7f3d916a62e3993aaea8648a377e453e76a333c83c73646f
7fbd4de40ff41ff679230c81d70ace27c8d8d26b5b8c5a801583a1e476d1b3cc
7d54db39afb8f4db7fb5f36e70cb987ad6d69dff2b30ce73d1b974b2fe02f27c
e659ce32a10fa5acaf80b1761aae7d39c4db19428dfe818350d92aef2b759ec4
db87553ea52b33137bb19d1491d4a870a1c8467c17f8c4624f7ea7f343d41288
bb93faf8e723fce5fa8031b642d9b6353ab18d317c9ba915d5ad05593a081604
5c1f80f72b4f7d620e95534b48d404ae97fe5b0b6783260bc4a9686ccc9de115
0edaf9d3b9073734825cc8e3d5e9db49722eba7054ea17ab921e5b09db91a21d
9a8d54ec5dc9dbce5eccd7f376f5ea285ee5f1966a39fefb4f3d2507c2983592
163d8b3cac89e0bad4
```
