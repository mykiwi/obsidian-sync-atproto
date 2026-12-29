# Manual testing

The automatic tests run the plugin in a copy of the behaviour of Obsidian,
against the reference server on the same machine. This list is what they cannot
prove. A checked line was seen once, and an empty one never.

## Before trusting it with real notes

### With a hosted account

The checked lines were tried on 2026-12-28 with the code of the plugin, but
without Obsidian and without the hosted sign-in pages, on a server that runs the
version 0.6.0 of the reference one.

- [x] The server grants the permission for Spaces, and the sign-in ends well.
- [ ] `mise run oauth:check`: the sign-in pages are online, and the server
      accepts them.
- [ ] A vault can be created, and a note arrives on a second device.
- [x] Files of 2 MiB and 5 MiB leave, and come back the same.
- [ ] A recording of 80 MB leaves, and comes back the same.
- [ ] The passphrase can be changed, and the other device still opens.
- [ ] The sign-in renews itself after a day, and after two weeks the plugin
      asks to sign in again without losing anything.

### On a phone, iOS then Android

- [ ] The plugin loads.
- [ ] After the approval in the browser, Obsidian comes back by itself.
- [ ] The passphrase opens the vault. Note how long it takes, and whether the
      system closes Obsidian.
- [ ] A photo of 5 MB leaves and arrives.
- [ ] Raise the limit, then send a video of 300 MB from the phone, and receive
      another one. Note whether the system closes Obsidian.
- [ ] Do the same with a file that is neither a sound nor a video, such as a
      `.zip`: an iPhone reads it through a copy.
- [ ] Close Obsidian in the middle of both, then open it again: the sync goes on
      with the missing pieces, and the files are the same on both sides.
- [ ] After a restart of the phone, nothing is asked again.
- [ ] Leave Obsidian in the middle of a large sync, then come back: it goes on.
- [ ] Each screen can be used with the keyboard open.
- [ ] The page **Storage** of the settings opens quickly, and its rows open with
      a finger.

### In a desktop vault

The checked lines were tried on 2026-12-28 in two containers of
`mise run obsidian:start`, with Obsidian 1.16.2 and the server of
`mise run dev:local`. The ones about large files were tried there on 2026-12-29.

- [x] The plugin loads in the test vault, the sign-in ends, and a second vault
      receives the notes.
- [x] After a restart, the vault is still open. After a cut of the network, the
      sync goes on by itself.
- [x] Two devices change the same line. Both versions are there.
- [x] Type without a pause in a note while another device changes it. No
      character is lost.
- [x] The page **Storage** of the settings opens, works with the arrow keys and
      the mouse, and follows a new file (2026-12-29).
- [x] A video of 1,000 MB leaves and arrives, the same on both sides, while a
      note is written every 10 seconds. Each note leaves within 75 seconds, and
      Obsidian never takes more than 400 MB of memory.
- [x] Obsidian restarts in the middle of the reception of this video: it goes on
      with the missing pieces.
- [x] A recording of 90 MB replaces another one on the other device.
- [ ] Two devices change the same large file: both versions are there.
- [ ] The cursor stays in place meanwhile, in the middle of a long note.
- [ ] Change files with another program while Obsidian is closed, then open it.

### In a terminal

- [x] With the command line interface of Obsidian on, `obsidian help` lists the
      `atproto` commands, and they answer with JSON.
- [ ] `obsidian atproto` while Obsidian is closed: it starts, and the answer says
      that the plugin is starting or synced.
- [x] A path with spaces and accents works in `atproto:history`.

## Stories to follow by hand

1. Create a vault with a recovery key, join from another device, change both
   sides, and compare the two folders.
2. Delete a folder on one side. It reaches the trash of the other side, and
   **Restore deleted files** brings it back.
3. Change the same line on two devices without network, then connect both. Both
   versions are there, and **Show conflicts** lets you choose.
4. Delete 200 files on one side. The plugin asks first.
5. Lock a device, restart Obsidian, unlock it.
6. Disconnect a device. Its notes stay, and nothing is asked at the next start.
