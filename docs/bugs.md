# Failures this plugin was built to avoid

Before the first line of code, two similar plugins were read in search of what
can lose or leak notes. Each failure found there is listed here, with the rule
that prevents it and a test that fails when the rule is broken.

<!-- oxfmt-ignore -->
| Failure | Rule | Guard |
| --- | --- | --- |
| Excluding a synced file deletes it on every device | A file that is no longer followed is frozen, not deleted | `tests/sync/freeze.test.ts`: test "a frozen file is not sent, received, deleted or replaced, then catches up" |
| What is typed during a sync is overwritten | The file is compared again right before each write | `tests/sync/apply.test.ts`: test "what is typed at any place of a cycle is kept, once" |
| One refused file blocks the whole vault | The refused file is set aside alone, and shown | `tests/sync/send.test.ts`: test "a new file that the server refuses even alone is frozen, and the others pass" |
| Contents in clear text are accepted from the server | Everything that is read must be authentic, without exception | `tests/unit/format.test.ts`: test "a commit in clear text is unreadable" |
| Reserved folders are recognized only in lower case | The configuration folder is hidden whatever its case | `tests/unit/paths.test.ts`: test "the configuration folder is hidden whatever its name and case" |
| A weak passphrase can be guessed from the server | Weak passphrases are refused, each guess is slow, and a generated key is offered first | `tests/unit/passphrase.test.ts`: test "common words and names with digits are refused" |
| Two vaults with the same name are taken for one | A vault is known by its address and its key, never by its name | `tests/unit/keyring-service.test.ts`: test "the keyring of another vault is refused, even with a secret that opens it" |
| Changing the vault sends every note to the trash | A device linked to another vault starts from nothing | `tests/sync/first-sync.test.ts`: test "a device linked to another vault starts empty and deletes nothing" |
| Changes made elsewhere during a send are skipped | A send never moves the place where the reading stopped | `tests/sync/receive.test.ts`: test "what another device writes between our reception and our send is received" |
| A note changed while Obsidian is closed is overwritten | The disk is compared with the last synced state, by date, by size, and once a day by content | `tests/sync/scan.test.ts`: test "a change that kept the date and the size is found within a day" |
| A change made during a send is forgotten | What leaves is remembered with its exact content | `tests/sync/send.test.ts`: test "what is typed while the batch travels becomes the next version" |
| Deleting a folder takes files that never left | Files are deleted one by one, and a folder only once it is empty | `tests/unit/vault-io.test.ts`: test "a hidden file or folder keeps them" |
| Encryption can be turned off, and the rest goes clear | There is no such setting | `tests/unit/format.test.ts`: test "a commit in clear text is unreadable" |
| The code of plugins comes from the server | The configuration folder is neither sent nor written | `tests/sync/scan.test.ts`: test "hidden files and the configuration are never sent" |
| The settings file holds the tokens and the keys | The key is in the secret storage of Obsidian, the session in a database of the device, and the settings hold preferences only | `tests/app/keys.test.ts`: test "the key is in the secret storage only, and no typed secret is kept" |
