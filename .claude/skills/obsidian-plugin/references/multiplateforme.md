# Pièges par plateforme

Sommaire : Réseau · OAuth · Secrets et état local · Fichiers · Dépendances npm · Interface · Cycle de vie mobile · Diagnostic

## Réseau

`requestUrl` contourne CORS sur toutes les plateformes, contrairement à `fetch`.

```ts
const res = await requestUrl({ url, method: 'POST', contentType: 'application/json',
	body: JSON.stringify(payload), throw: false });
if (res.status >= 400) throw new Error(`HTTP ${res.status}`);
const data: unknown = res.json;   // propriété, pas une méthode ; lève si le corps n'est pas du JSON
```

- Sans `throw: false`, tout statut ≥ 400 lève une exception et on perd le corps de l'erreur.
- Le type n'expose ni streaming, ni `AbortSignal`, ni progression, ni contrôle des redirections. Pour du SSE, il faut `fetch`/`EventSource`/`WebSocket` et un serveur qui accepte CORS.
- Casse des en-têtes de réponse : ne pas la supposer, comparer en minuscules.
- Gros fichiers : des utilisateurs rapportent des échecs sur mobile vers 20-50 Mo ([forum](https://forum.obsidian.md/t/bug-mobile-requesturl-has-performance-issue/84177)). Découper, ou tester sur appareil.
- SDK qui accepte un `fetch` personnalisé : lui donner un adaptateur.

```ts
export const obsidianFetch: typeof fetch = async (input, init) => {
	const req = new Request(input, init);
	const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
	const headers: Record<string, string> = {};
	req.headers.forEach((v, k) => { headers[k] = v; });
	const res = await requestUrl({
		url: req.url, method: req.method, headers,
		body: hasBody ? await req.arrayBuffer() : undefined,
		throw: false,
	});
	const noBody = [204, 205, 304].includes(res.status);
	return new Response(noBody ? null : res.arrayBuffer, { status: res.status, headers: res.headers });
};
```

`Request` supprime les en-têtes interdits aux navigateurs (`Cookie`, `Origin`, `Host`…) et `Response.url` est vide : certains SDK vérifient ce dernier champ.

## OAuth

Un serveur `localhost` exige Node, donc ne marche que sur desktop. Flux commun :

1. Ouvrir l'URL d'autorisation dans le navigateur avec `window.open(url)`, avec PKCE (`crypto.subtle.digest('SHA-256', …)`) et un `state` aléatoire.
2. Recevoir le retour :

```ts
this.registerObsidianProtocolHandler('mon-id-auth', (params) => {
	// obsidian://mon-id-auth?code=…&state=…
	void this.finishLogin(params);
});
```

3. Vérifier `state`, puis échanger le code avec `requestUrl`.

- Si le fournisseur refuse le schéma `obsidian://`, passer par une page HTTPS statique qui redirige vers lui.
- Tout plugin peut enregistrer n'importe quelle action : `state` + PKCE sont indispensables, et un plugin est un client public (pas de client secret dans le bundle).
- Sur mobile, l'OS peut tuer Obsidian pendant que le navigateur est ouvert : persister `state` et `code_verifier` (stockage local) avant d'ouvrir l'URL.
- Prévoir un repli manuel (coller le code, ou un token d'application).
- L'OS peut aussi **démarrer** Obsidian avec le lien de retour : enregistrer le gestionnaire dans `onload`, avant `onLayoutReady`.
- N'accepter que les paramètres attendus, et ne rien afficher de leur texte.

## Secrets et état local

- Secrets : `app.secretStorage.setSecret(id, value)` / `getSecret(id)` (≥ 1.11.4, synchrones ; `id` en minuscules, chiffres et tirets). Dans les réglages, `SecretComponent` laisse choisir un secret par son nom ; ne stocker que ce nom. Un secret est propre à l'appareil et au vault : prévoir l'état « non connecté » sur chaque appareil.
- `data.json` (`loadData`/`saveData`) voyage avec le vault. Y mettre les préférences, pas l'état propre à un appareil (curseur de sync, cache).
- État par appareil : `app.loadLocalStorage` / `app.saveLocalStorage` (≥ 1.8.7), propres au vault. Gros volumes : IndexedDB, reconstructible, car l'OS peut le purger.

## Fichiers

- Chemins relatifs au vault, séparateur `/` partout. `normalizePath()` sur tout chemin saisi ou construit.
- `normalizePath` **ne retire pas** les caractères interdits. Pour un nom venant de l'extérieur, remplacer `\ / : * ? " < > |` et les caractères de contrôle ; éviter aussi `# ^ [ ]` (cassent les liens), les points ou espaces finaux et les noms réservés Windows (`CON`, `NUL`, `COM1`…). Borner la longueur.
- Linux distingue la casse, Windows et macOS non par défaut : ne pas créer `Note.md` et `note.md`.
- Créer les dossiers parents avant `vault.create`, et gérer le cas « existe déjà » (l'autre appareil a pu synchroniser le même fichier).
- `getFileByPath`, pas de parcours de `getFiles()`. `instanceof TFile`, pas de cast. Depuis 1.14.4, `TExternalFile` étend `TFile` mais vit hors du vault.
- `getBasePath()` n'existe que sur `FileSystemAdapter` (desktop). Afficher une image du vault : `vault.getResourcePath(file)`.
- Les dossiers cachés ne sont pas indexés par `vault` : passer par `vault.adapter` (API commune aux deux adaptateurs).

## Dépendances npm

Tout est embarqué dans `main.js`, qui est lu à chaque démarrage : préférer petit et compatible navigateur. Avant d'ajouter un paquet, regarder ses champs `browser`/`exports` et ses imports Node. Si esbuild laisse un `require("crypto")` dans le bundle, le plugin casse sur mobile ; options :
1. remplacer le paquet (`@noble/*` pour la crypto, par exemple) ;
2. `platform: 'browser'` et `conditions: ['browser']` dans esbuild, puis relancer `check-mobile.mjs` ;
3. alias esbuild vers un polyfill, en dernier recours.

Retirer `...builtinModules` de `external` rend ces erreurs visibles dès le build. Ne le faire que si aucun code desktop gardé n'utilise Node.

Modules natifs (`.node`) : jamais. WASM : l'embarquer dans `main.js` (loader `binary`), car seuls `main.js`, `manifest.json` et `styles.css` sont installés. Pas de téléchargement de code à l'exécution (interdit par les règles du répertoire). `moment` s'importe depuis `obsidian`.

## Interface

- Barre d'état : non prise en charge sur mobile. Tout doit rester accessible par une commande.
- Cibles tactiles d'environ 44 px, pas d'information au survol seul. Glisser-déposer : prévoir une alternative.
- CSS : `body.is-mobile`, `body.is-phone`, `body.is-tablet` ; variables Obsidian (`--size-4-2`, `--text-normal`…) ; ne pas redéfinir `--safe-area-inset-*`.
- Depuis 1.16, sur iPhone et Android 12+, menus, notices, alertes et barres sont **natifs** : le CSS visant `.menu`, `.notice` ou `.mobile-navbar` n'a plus d'effet. Passer par les API (`Menu`, `Notice`, `Modal`) sans manipuler leur DOM.
- Depuis 1.16 mobile, les réglages ont leur propre document : `el.doc` et `el.win`, jamais `document`/`window` pour manipuler l'UI.
- `leaf.view` peut être une `DeferredView` : `instanceof MaVue` après `await workspace.revealLeaf(leaf)`.
- Raccourcis clavier : aucun par défaut ; `Mod` et non `Ctrl` dans un `Scope`.
- Texte d'interface : casse de phrase (« Sync now »).

## Cycle de vie mobile

L'OS suspend l'application en arrière-plan : `setInterval` s'arrête et une requête en cours peut échouer. Donc :
- resynchroniser au retour (`visibilitychange` via `registerDomEvent`) en plus de l'intervalle ;
- écrire des opérations idempotentes et reprenables, avec un curseur sauvegardé après chaque lot ;
- traiter les fichiers par lots, sans charger tout le vault en mémoire ;
- supposer le réseau intermittent.

Empêcher deux syncs simultanées avec un simple verrou en mémoire.

## Diagnostic

| Symptôme | Cause probable |
|---|---|
| « Failed to load plugin » sur mobile uniquement | module Node au premier niveau, ou lookbehind sur ancien iOS |
| `Buffer`/`process is not defined` | dépendance pensée pour Node |
| Erreur CORS | `fetch` au lieu de `requestUrl`, souvent dans un SDK |
| Plugin absent sur mobile | `isDesktopOnly: true`, ou version d'Obsidian < `minAppVersion` |
| Marche en émulation, pas sur le téléphone | l'émulation tourne toujours dans Electron, avec Node |
| Styles sans effet sur téléphone | interface native 1.16 |
| Déconnecté sur le second appareil | normal : les secrets ne sont pas dans `data.json` |
