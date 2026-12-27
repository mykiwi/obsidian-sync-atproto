# Tester et publier

## Boucle de dev (Linux, Windows)

Utiliser un vault de test, jamais le vault réel de l'utilisateur sans son accord. Y placer le projet, ou un lien :

```bash
mkdir -p "$VAULT/.obsidian/plugins"
ln -s "$PWD" "$VAULT/.obsidian/plugins/<id>"      # Windows : mklink /J
npm run dev                                        # esbuild en mode watch
```

Sous Flatpak ou Snap, le sandbox peut bloquer un lien qui sort du vault : copier `main.js`, `manifest.json`, `styles.css`. Le plugin [Hot-Reload](https://github.com/pjeby/hot-reload) recharge à chaque build.

### CLI Obsidian (installeur ≥ 1.12.7)

À activer dans **Settings → General → Command line interface**. L'app doit tourner (sinon la première commande la lance). `vault=<nom>` se place juste après `obsidian`.

```bash
obsidian vault=Test plugin:enable id=<id>
obsidian vault=Test plugin:reload id=<id>
obsidian vault=Test dev:errors
obsidian vault=Test dev:console level=error
obsidian vault=Test command id=<id>:sync-now
obsidian vault=Test dev:mobile on            # puis off
obsidian vault=Test dev:screenshot path=mobile.png
obsidian vault=Test eval code="app.plugins.plugins['<id>'].settings"
```

Sans CLI, dans la console (Ctrl+Shift+I) : `this.app.emulateMobile(true)`.

L'émulation vérifie la mise en page. Elle reste dans Electron : Node, Chromium et le réseau desktop sont toujours là. D'où `check-mobile.mjs`, puis un vrai appareil.

## Vrai appareil

Installer la build, au choix :
- **BRAT** : release GitHub, puis ajout du dépôt dans [BRAT](https://github.com/TfTHacker/obsidian42-brat). Le plus simple sur iOS.
- **Obsidian Sync** ou autre synchronisation qui inclut le dossier de configuration.
- **Android** : copie par USB ou `adb push main.js manifest.json /sdcard/<chemin du vault>/.obsidian/plugins/<id>/` si le vault est dans le stockage partagé.

Déboguer :
- **Android** : débogage USB, puis `chrome://inspect` dans un Chromium (depuis Linux ou Windows).
- **iOS ≥ 16.4** : la méthode documentée passe par Safari sur macOS. Sans Mac, rendre les erreurs visibles dans le plugin (`Notice`, ou commande « Copy debug log » sans secret ni contenu de notes).

À vérifier sur chaque plateforme :
- [ ] activation, désactivation, réactivation sans erreur
- [ ] chaque commande et chaque réglage ; valeurs conservées après redémarrage
- [ ] réseau : succès, erreur 4xx/5xx, mode avion
- [ ] connexion complète, avec retour du navigateur vers l'app
- [ ] mise en arrière-plan pendant une opération
- [ ] noms de fichiers avec accents, emoji, `:` et `?`
- [ ] téléphone en portrait avec clavier ouvert ; thèmes clair et sombre

## Release

Obsidian télécharge les fichiers depuis une **release GitHub**. Si le dépôt principal est ailleurs (Tangled, GitLab, Codeberg), il faut un miroir GitHub avec le code, le manifeste et les releases.

```bash
npm version patch       # met à jour package.json, manifest.json et versions.json, puis commit et tag
git push --follow-tags  # à faire seulement si l'utilisateur l'a demandé
```

- Tag **identique** à `manifest.json` : `1.0.1`, sans `v` (le `.npmrc` du template s'en charge). Format `x.y.z` uniquement.
- `npm version` crée un tag annoté, donc `--follow-tags` le pousse.
- Fichiers joints un par un, pas dans un zip : `main.js`, `manifest.json`, `styles.css` éventuel.
- Le workflow `release.yml` du template construit, atteste et crée une release **brouillon** : il faut la publier à la main.
- `main.js` n'est pas commité ; le lockfile l'est.

## Répertoire communautaire

La soumission se fait sur [community.obsidian.md](https://community.obsidian.md) (compte Obsidian + compte GitHub lié), et non plus par PR sur `obsidian-releases`. Une revue automatique signale les corrections à faire, puis chaque nouvelle release GitHub est proposée aux utilisateurs.

Avant de soumettre :
- [ ] `README.md`, `LICENSE`, `manifest.json` à la racine de la branche par défaut
- [ ] README : usage du réseau et services contactés, compte requis, paiement, accès hors du vault
- [ ] aucune télémétrie côté client, aucun code obscurci, aucune auto-mise à jour
- [ ] `npm run lint` propre, code d'exemple supprimé, build de production minifiée
- [ ] id correct : il ne pourra plus changer

Textes de référence : [Developer policies](https://docs.obsidian.md/Developer+policies), [Submission requirements](https://docs.obsidian.md/community-directory/submission-requirements-for-plugins), [Plugin guidelines](https://docs.obsidian.md/Plugins/Releasing/Plugin+guidelines).
