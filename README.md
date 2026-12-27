# AT Protocol vault

Synchronise un vault Obsidian chiffré dans un Space privé atproto.

## Utilisation

1. Connectez-vous à votre compte atproto (OAuth).
2. Créez un vault distant ou rejoignez-en un avec une phrase secrète ou une clé générée.
3. Laissez la synchro tourner : envoi après une modification, réception régulière.

Tout ce qui part vers le PDS est chiffré avant l'envoi : contenu, noms, dossiers, dates. Sur le disque et dans Obsidian, les fichiers restent en clair.

## Développement

```sh
mise run check
mise run dev:local
```

## Documentation

- `docs/format.md` : le format des données.
- `docs/bugs.md` : chaque bug de `FEATURE.md` → un test nommé.
- `docs/manual-testing.md` : ce qui reste à vérifier sur du réel.
