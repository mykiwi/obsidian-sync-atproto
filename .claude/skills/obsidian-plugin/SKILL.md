---
name: obsidian-plugin
description: Crée, modifie, débogue, teste ou publie un plugin Obsidian (TypeScript) qui marche sur desktop (Linux, Windows, macOS) ET mobile (iOS, Android). À utiliser dès qu'il est question d'un plugin Obsidian - scaffolding, manifest.json, commandes, vues, réglages, requestUrl, OAuth, secrets, accès au vault, "ça plante sur iPhone/Android", isDesktopOnly, release, BRAT, soumission au répertoire communautaire - même si le mobile n'est pas mentionné.
---

# Plugin Obsidian multiplateforme

Un seul `main.js` (CommonJS) est chargé partout. Desktop = Electron (Chromium + Node). Mobile = Capacitor : WebView système Android, **WebKit sur iOS**, sans Node ni Electron. Règle de base : écrire pour le navigateur + l'API `obsidian`, et traiter le desktop comme un bonus optionnel.

L'API évolue vite. En cas de doute, la vérité est dans `node_modules/obsidian/obsidian.d.ts` (`@since`, `@deprecated`), puis le [CHANGELOG de l'API](https://github.com/obsidianmd/obsidian-api/blob/master/CHANGELOG.md) et [docs.obsidian.md](https://docs.obsidian.md) (sources : `obsidianmd/obsidian-developer-docs`). Ne pas inventer de méthode de mémoire.

Références à lire selon le besoin :
- `references/multiplateforme.md` : avant d'écrire du code touchant réseau, OAuth, fichiers, crypto, UI ou une dépendance npm ; et pour tout bug propre à une plateforme.
- `references/tester-publier.md` : pour tester sur appareil, faire une release ou soumettre le plugin.

## 1. Démarrer

Partir du template officiel plutôt que d'une config maison :

```bash
tmp=$(mktemp -d)
git clone --depth 1 https://github.com/obsidianmd/obsidian-sample-plugin "$tmp/tpl"
rm -rf "$tmp/tpl/.git"
cp -rn "$tmp/tpl/." .        # -n : n'écrase rien d'existant
npm install
npm install -D obsidian@latest eslint-plugin-obsidianmd@latest   # le lockfile du template fige de vieilles versions
```

Puis :
1. Renommer `MyPlugin`, `MyPluginSettings`, `SampleSettingTab`, et supprimer tout le code d'exemple (clic global, `setInterval`, modale).
2. Remplir `manifest.json` :

```json
{
	"id": "mon-id",
	"name": "Mon nom",
	"version": "0.1.0",
	"minAppVersion": "1.13.0",
	"description": "Sync notes with an external service.",
	"author": "…",
	"isDesktopOnly": false
}
```

- `id` : minuscules et tirets, sans `obsidian`, ne finit pas par `plugin`, **définitif après publication**. En dev, le dossier du plugin porte le même nom.
- `name` : ni « Obsidian » (ou `obsi`/`sidian`), ni « Plugin ».
- `description` : 250 caractères max, commence par un verbe, finit par un point, sans « Obsidian » ni « this plugin ».
- `minAppVersion` : 1.13.0 est un bon défaut pour un nouveau plugin (réglages déclaratifs, `secretStorage`). `versions.json` associe version du plugin → `minAppVersion`.
- Retirer `fundingUrl` s'il n'y a pas de dons, et ajuster `LICENSE`.

3. Vérifier que `node_modules/obsidian/package.json` est au moins à la version de `minAppVersion` : avec des types trop anciens, `getSettingDefinitions` n'existe pas et TypeScript réclame `display()`.
4. Garder dans esbuild `format: 'cjs'`, `external: ['obsidian', 'electron', '@codemirror/*', …]` et `target: 'es2021'`. Ne pas monter la cible sans vérifier : Obsidian accepte iOS 15, dont le WebKit ignore une partie d'ES2022+.

## 2. Structurer

`src/main.ts` ne contient que le cycle de vie ; la logique va dans des modules sans dépendance à `obsidian` quand c'est possible (donc testables sous Node).

```ts
import { Notice, Plugin } from 'obsidian';

export default class NotesSyncPlugin extends Plugin {
	settings!: NotesSyncSettings;

	async onload() {
		await this.loadSettings();
		this.addSettingTab(new NotesSyncSettingTab(this.app, this));
		this.addCommand({
			id: 'sync-now',            // sans l'id du plugin ni raccourci par défaut
			name: 'Sync now',
			callback: () => void this.syncNow(),
		});
		this.app.workspace.onLayoutReady(() => {
			// Ici seulement : travail coûteux, vault.on('create')
			// (sinon déclenché pour chaque fichier au démarrage).
		});
	}

	async loadSettings() {
		this.settings = Object.assign({}, DEFAULT_SETTINGS,
			(await this.loadData()) as Partial<NotesSyncSettings> | null);
	}

	// data.json modifié par Sync/iCloud/Syncthing depuis un autre appareil
	async onExternalSettingsChange() {
		await this.loadSettings();
	}

	private async syncNow() {
		try { /* … */ }
		catch (e) { console.error(e); new Notice('Sync failed. Check your connection.'); }
	}
}
```

Réglages (≥ 1.13) : décrire, ne pas dessiner. Obsidian gère rendu, recherche et sauvegarde dans `this.plugin.settings`.

```ts
getSettingDefinitions() {
	return [{
		name: 'Sync on startup',
		control: { type: 'toggle' as const, key: 'syncOnStartup' },
	}];
}
```

`display()` ne sert que si `minAppVersion` < 1.13. Un seul contrôle par ligne (ils s'empilent sur mobile).

Nettoyage : tout passer par `registerEvent`, `registerDomEvent`, `registerInterval`, `registerView`, `addCommand`. Ne pas détacher les leaves dans `onunload`.

## 3. Les réflexes multiplateformes

| Éviter | Utiliser | Raison |
|---|---|---|
| `fetch`, axios | `requestUrl` | CORS |
| `fs`, `path` | `app.vault`, `normalizePath` | pas de Node sur mobile |
| `crypto`, `Buffer` de Node | `crypto.subtle`, `Uint8Array`, `TextEncoder` | idem |
| `process.platform`, `navigator.userAgent` | `Platform` | fiable partout |
| `vault.adapter as FileSystemAdapter` | `instanceof FileSystemAdapter` | `CapacitorAdapter` sur mobile |
| `.obsidian` en dur | `vault.configDir` | dossier configurable |
| regex `(?<=…)`, `(?<!…)` | groupe capturant | iOS < 16.4 : **le plugin entier ne charge pas** |
| barre d'état seule | commande, ribbon ou vue en plus | absente sur mobile |
| survol, clic droit seuls | bouton ou menu visible | tactile |
| `document`, `window` dans l'UI | `el.doc`, `el.win` | réglages et pop-out ont leur propre document |
| `vault.modify` | `Editor` (note active), `vault.process`, `fileManager.processFrontMatter` | atomique |
| `vault.delete` | `fileManager.trashFile` | préférence utilisateur |
| token dans `data.json` | `app.secretStorage` (≥ 1.11.4) | `data.json` est en clair et synchronisé |
| `innerHTML`, `el.style` | `createEl`, classes + variables CSS | sécurité, thèmes |

Fonction réservée au desktop : la garder optionnelle, avec import **dynamique** gardé. Un `import` statique de Node en tête de fichier casse le chargement sur mobile, même s'il n'est jamais utilisé.

```ts
if (Platform.isDesktopApp) {
	const { execFile } = await import('child_process');
}
```

Sans préfixe `node:` : la liste `external` du template ne contient que les noms nus, et le build échoue sur `node:child_process` (sinon, ajouter `'node:*'` à `external`).

`isDesktopApp`/`isMobileApp` = l'application réelle (choix des API). `isMobile`/`isPhone`/`isTablet` = l'interface (choix de la mise en page). Ne mettre `isDesktopOnly: true` que si le cœur du plugin exige Node ou Electron, et le dire à l'utilisateur, puisque cela supprime iOS et Android.

## 4. Vérifier avant de dire que c'est fini

```bash
npm run build && npm run lint
node <dossier-du-skill>/scripts/check-mobile.mjs .
```

Le script charge `main.js` dans un contexte sans Node et signale modules Node, lookbehinds et erreurs de manifeste. Il ne prouve que le chargement : il n'exécute pas `onload()`. Si Obsidian et sa CLI sont disponibles, tester aussi dans l'app (`plugin:reload`, `dev:mobile on`, `dev:errors`), voir `references/tester-publier.md`.

Dans le compte rendu, dire ce qui a été réellement testé et sur quoi. L'émulation mobile ne remplace pas un vrai iPhone ou Android : la signaler comme telle.
