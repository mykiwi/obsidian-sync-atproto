# Tests manuels

Ce qui ne tourne pas en local : un vrai Obsidian, un vrai téléphone, un vrai PDS.

## Avant de confier de vraies notes

- [ ] Jalon G0 : vrai compte, portée `space:` accordée, création d'un Space, `applyWrites`, blob de 2 Mio puis de 5 Mio.
- [ ] Jalon G1 : build jetable sur les téléphones : Argon2id à 64 Mio, `requestUrl` en envoi et réception de 2 et 5 Mio, IndexedDB après redémarrage.
- [ ] `mise run dev:local` : le plugin se charge dans le vault de test.

## Scénarios

- [ ] Créer un vault avec une phrase, rejoindre depuis un second appareil, modifier des deux côtés, vérifier la convergence.
- [ ] Supprimer un fichier d'un côté, vérifier qu'il disparaît de l'autre et qu'il est récupérable dans l'historique.
- [ ] Créer un conflit, vérifier que les deux versions sont gardées et que l'écran de résolution choisit.
- [ ] Changer de phrase depuis un appareil déverrouillé, vérifier que l'autre appareil ouvre toujours.
- [ ] Verrouiller un appareil, vérifier que la clé disparaît du coffre.

## Reste à vérifier sur du réel

- Durée et mémoire d'Argon2id sur téléphone (G1).
- Cible de paquet de 5 Mio sur téléphone (G1).
- Écriture conditionnelle du keyring sur un PDS autre que le PDS de référence.
- Session OAuth de 2 semaines : reconnexion guidée.
