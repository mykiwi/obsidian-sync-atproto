# Changelog

All notable changes to this project are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Tooling for the first milestones: vitest configuration with an Obsidian mock,
  JSDoc description lint rules, `dist-dev/` for development builds, and a
  `tools/` directory for Node scripts.
- End-to-end encryption of a vault in a private atproto Space: Argon2id
  passphrase and generated recovery key, AES-256-GCM envelopes, an append-only
  commit journal, and content packs.
- Three-way merge, history (twins, heads, common ancestor) and the pure
  planning function for one sync cycle.
- Remote and local stores: a contract suite on a fake store and a real local
  PDS, index, pending batch and cursor, rate limits and LtHash control.
- The sync engine: write intents, freezing on a missing parent, first sync in
  batches of 100, safeguard, and two devices converging on a real local PDS.
- The plugin shell: base `OAuthClient` with per-vault stores, an Obsidian
  vault adapter, cadence, settings, and the sync state, wizard and views.
- `docs/bugs.md`, `docs/manual-testing.md` and a README.
