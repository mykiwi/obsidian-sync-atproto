# Chaque bug de `FEATURE.md` → un test nommé ou une vérification manuelle

| Bug                                                         | Garantie                                            | Vérification                                                               |
| ----------------------------------------------------------- | --------------------------------------------------- | -------------------------------------------------------------------------- |
| `atproto-sync` 1 : un fichier ignoré est supprimé partout   | Une absence à distance n'est jamais une suppression | `tests/unit/first-sync.test.ts` : `safeguard keeps local-only files`       |
| `atproto-sync` 2 : une frappe pendant la synchro est perdue | Intention marquée avant écriture, relecture après   | `tests/unit/intents.test.ts`                                               |
| `atproto-sync` 3 : un élément refusé bloque tout            | Classement d'erreur `file`                          | `tests/unit/remote.test.ts` : `classifies session, wait and file errors`   |
| `atproto-sync` 4 : du contenu non chiffré accepté           | GCM rejette, jamais de repli sur du clair           | `tests/unit/crypto.test.ts` : `envelope round-trips and rejects tampering` |
| `atproto-sync` 5 : dossiers réservés sensibles à la casse   | Chemins validés en NFC, casse insensible            | `tests/unit/format.test.ts` : `paths`                                      |
| `atproto-sync` 6 : phrase attaquable hors ligne             | Argon2id, sel par emplacement, règle de phrase      | `tests/unit/crypto.test.ts` : `passphrase`                                 |
| `atproto-sync` 7 : deux vaults confondus                    | Identifiant propre au vault distant                 | `src/core/auth/oauth.ts` : stockages par vault                             |
| `space-sync` 1 : changement de clé = corbeille              | Index remis à zéro avec le vault                    | Manuel : `docs/manual-testing.md`                                          |
| `space-sync` 2 : modifications distantes sautées            | Curseur sur la dernière page de `listRepoOps`       | `tests/unit/remote-contract.test.ts`                                       |
| `space-sync` 3 : modification hors Obsidian écrasée         | Relevé disque contre index                          | `tests/sim/five.test.ts`                                                   |
| `space-sync` 4 : modification pendant l'envoi oubliée       | Lot en attente persisté                             | `tests/unit/local-store.test.ts`                                           |
| `space-sync` 5 : suppression de dossier = tout le dossier   | Suppression par version, jamais par absence         | `tests/unit/first-sync.test.ts`                                            |
| `space-sync` 6 : désactiver le chiffrement envoie en clair  | Chiffrement toujours actif                          | `src/core/format/pack.ts` : `buildPack`                                    |
| `space-sync` 7 : contenu non chiffré accepté                | Enveloppe `0x01` obligatoire                        | `tests/unit/crypto.test.ts`                                                |
| `space-sync` 8 : réglages `.obsidian` rarement envoyés      | Exclusion par `configDir`                           | `src/core/vault/vault-io.ts` : `list`                                      |
| `space-sync` 9 : `data.json` avec jetons et clés            | Secrets dans `secretStorage`, préférences seules    | `src/main.ts` : `DEFAULT_SETTINGS`                                         |
