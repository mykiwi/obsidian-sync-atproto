---
name: atproto-spaces
description: Développe avec AT Protocol (atproto) et ses Spaces (données privées ou partagées, "permissioned data") en TypeScript - lexicons, SDK @atproto/lex et @atproto/lex-space, OAuth, membres, synchronisation, PDS local de test - et met en place la base d'un dépôt avec mise. À utiliser dès qu'il est question d'atproto, Bluesky PDS, DID, lexicon, NSID, space, at:space/, com.atproto.space, memberspace, de synchroniser des notes via un PDS, ou de choisir les outils et le langage d'un projet atproto, même si le mot "space" n'est pas dit.
---

# atproto et Spaces

Les Spaces sont en **bêta** et changent vite. Ne rien écrire de mémoire. La vérité est, dans l'ordre :
1. les types et le `README.md` de `node_modules/@atproto/lex-space` ;
2. les lexicons `com.atproto.space.*` du dépôt [bluesky-social/atproto](https://github.com/bluesky-social/atproto/tree/main/lexicons/com/atproto) ;
3. la [proposition 0016](https://github.com/bluesky-social/proposals/tree/main/0016-permissioned-data).

Vérifié le 2026-12-27 avec `lex-space` 0.2.0. Si la version installée est plus récente, lire son `CHANGELOG.md` d'abord.

## Le modèle en bref

- Un space = `at:space/{did de l'autorité}/{type}/{clé}`. Un enregistrement ajoute `/{did de l'auteur}/{collection}/{rkey}`.
- Chaque compte écrit dans **son** dépôt, sur **son** PDS. Lire un space, c'est réunir les dépôts de ses auteurs.
- Le PDS de l'autorité décide qui lit. Politiques de base : `personalspace` (soi seul), `memberspace` (liste de membres), `managedspace` (une app décide).
- **Contrôle d'accès, pas chiffrement** : les PDS et les apps autorisées lisent tout. Le dire à l'utilisateur, et chiffrer côté client si ça ne suffit pas.
- Ni relay ni firehose pour les spaces : un client interroge les PDS.

## Base du dépôt

Langage : **TypeScript**, celui des SDK officiels. Outils et tâches : **mise**, seul point d'entrée (pas de scripts dans `package.json`).

```toml
# mise.toml
[tools]
node = "26"
pnpm = "12"

[settings]
lockfile = true

[env]
_.path = ["{{config_root}}/node_modules/.bin"]

[tasks.install]
run = "pnpm install"
sources = ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml"]
outputs = ["node_modules/.modules.yaml"]

[tasks.lexicons]
depends = ["install"]
run = "lex build --lexicons ./lexicons --out ./src/lexicons --clear --index-file"

[tasks."check:types"]
depends = ["lexicons"]
run = "tsc --noEmit"

[tasks."check:test"]
depends = ["lexicons"]
run = "vitest run"

[tasks.check]
depends = ["check:*"]
```

Puis `mise trust && mise lock && mise run check`.

| Besoin | Paquet | Remarque |
|---|---|---|
| Client, lexicons typés | `@atproto/lex` | fournit la commande `lex` |
| Spaces | `@atproto/lex-space` | |
| Connexion | `@atproto/oauth-client-browser` | aussi pour un plugin Obsidian |
| PDS local de test | `@atproto/dev-env` (dev) | Node ≥ 24 |
| Session de test | `@atproto/lex-password-session` (dev) | |
| Types | `@typescript/native` = `npm:typescript@^7`, `typescript` = `npm:@typescript/typescript6@^6` | `tsc` vient de la 7 ; `typescript-eslint` 8 a besoin de l'API de la 6 |
| Tests, format | `vitest`, `oxfmt` | |
| Plugin Obsidian | `esbuild`, `eslint` 10, `eslint-plugin-obsidianmd` | ce dernier dépend de plugins qui déclarent ESLint 9 au plus mais marchent avec la 10 : `overrides` `"<plugin>>eslint:peer": "10"` dans `pnpm-workspace.yaml` ; voir le skill `obsidian-plugin` |

pnpm bloque les scripts d'installation : autoriser `esbuild` et `better-sqlite3` sous `allowBuilds` dans `pnpm-workspace.yaml`.

## Déclarer ses types

Un NSID part d'un domaine que l'utilisateur contrôle et devient définitif une fois publié : **le demander, ne pas l'inventer**.

```json
{ "lexicon": 1, "id": "com.example.vault", "defs": { "main": {
  "type": "space", "key": "any", "title": "Example vault",
  "collections": ["com.example.vaultFile"] } } }
```

```json
{ "lexicon": 1, "id": "com.example.vaultFile", "defs": { "main": {
  "type": "record", "key": "any", "record": { "type": "object",
    "required": ["path", "createdAt"], "properties": {
      "path": { "type": "string", "maxLength": 4096 },
      "text": { "type": "string", "maxLength": 100000 },
      "createdAt": { "type": "string", "format": "datetime" } } } } } }
```

Un schéma publié ne peut que gagner des champs optionnels. Pas de nombre flottant.

## Lire et écrire

```ts
import { Client } from '@atproto/lex';
import { MemberspacePolicyManager, SpaceManager, Spaces, listSpaces, memberspace } from '@atproto/lex-space';
import { com } from './lexicons/index.js';

const client = new Client(session); // session OAuth
const spaces = new Spaces({ safeFetch: globalThis.fetch }); // une instance pour toute l'app

const space = await spaces.createSpace(client.agent, com.example.vault, {
	skey: 'notes',
	policy: memberspace.policy.$build({}),
});
// ou : spaces.openSpace(com.example.vault, uri, { agent: client.agent })

await space.put(com.example.vaultFile.$build({ path, text, createdAt }), { rkey });
for await (const r of space.allRecords()) {
	if (r.valid) console.log(r.repo, r.rkey, r.record);
}

const manager = await SpaceManager.open(client.agent, space.uri, { policies: [MemberspacePolicyManager] });
await manager.putMembers([{ did, read: true, write: true }]);
await new SpaceManager(client.agent, space.uri).deleteSpace(); // absent des managers de politique

const { spaces: mine } = await client.call(listSpaces, { spaceType: com.example.vault.$spaceType });
```

`safeFetch` est obligatoire hors navigateur. **Obsidian desktop compte comme « hors navigateur »** (`process.versions.node` y existe) : sans lui, le plugin marche sur mobile et plante sur desktop. Sur la machine de l'utilisateur, `globalThis.fetch` convient ; sur un serveur, utiliser `createSafeFetch()` de `@atproto-labs/fetch-node` (protection SSRF).

Données publiques : mêmes méthodes sur `client` (`create`, `get`, `put`, `list`, `delete`), sans space, visibles par tout le monde.

## Pièges

| Fait | Conséquence |
|---|---|
| `put` écrase sans condition (pas de compare-and-swap) | deux appareils du même compte se détruisent leurs modifications |
| L'ancienne valeur n'est pas conservée | garder localement le texte de la dernière synchro pour fusionner |
| `create` sur une clé existante → `RecordAlreadyExists` | s'en servir quand il ne faut pas écraser |
| Un non-membre peut écrire sans erreur | c'est stocké chez lui, invisible des autres : vérifier l'accès avec `space.authorize()` |
| Accès refusé et space absent → même erreur `SpaceNotFound` | ne pas conclure que le space n'existe pas |
| `listSpaces` ignore un space où l'on est membre sans y avoir écrit | transmettre l'URI par un lien d'invitation |
| Membre retiré → ses enregistrements disparaissent des lectures | une absence n'est **jamais** une suppression |
| Space supprimé → `SpaceDeleted` ; chacun garde ses propres enregistrements | |
| Mot de passe d'application refusé (`Bad token scope`) | OAuth obligatoire |
| Requête JSON ≤ 1 000 000 octets, enregistrement ≤ 1 Mio, `applyWrites` ≤ 200 opérations (atomique) | gros contenus en blob |
| 5 000 points/h et 35 000/jour (création 3, `put` 2, suppression 1) | environ 1 660 créations/h : étaler la première synchro |

Les limites sont celles du PDS de référence ; un autre PDS peut différer.

## Synchroniser des fichiers

Deux modèles, selon qui écrit :

**Un seul compte, plusieurs appareils** (ce dépôt, voir `docs/format.md`) : tous écrivent dans le même dépôt, donc :
- des enregistrements **immuables**, créés avec une clé aléatoire (`create`, jamais `put`) : deux appareils ne peuvent pas s'écraser ;
- un journal de commits, où chaque version d'un fichier cite ses parentes : l'ordre vient de ces liens, jamais de l'horloge ;
- une suppression = une version « supprimée » explicite, jamais une absence ;
- un lot d'envoi gardé avec ses octets exacts avant de partir : sans réponse, le renvoyer tel quel et accepter `RecordAlreadyExists` ;
- le seul enregistrement modifiable (les clés) s'écrit avec `swapRecord` ;
- le curseur de lecture n'avance qu'à la réception, jamais après un envoi.

**Plusieurs personnes dans un Space** : un enregistrement par fichier et par appareil, chacun n'écrivant que les siens.

Dans les deux cas, garder les deux versions d'un conflit qui ne se fusionne pas, et valider les chemins reçus.

Tirer les changements d'un dépôt :

```ts
const pulled = await space.pullRepo({ repo, head, lookup: async (collection, rkey) => store.getCid(repo, collection, rkey) });
if (pulled.type === 'changes') {
	for (const c of pulled.changes) {
		if (c.cid) store.put(repo, c.collection, c.rkey, c.cid, c.record);
		else store.delete(repo, c.collection, c.rkey);
	}
} else {
	store.replace(repo, pulled.type === 'snapshot' ? pulled.records : []);
}
head = pulled.type === 'empty' ? undefined : pulled.head; // { rev, state } : à persister
```

`store` est le miroir local du dépôt, pas les fichiers de l'utilisateur. `lookup` rend le `cid` tel que reçu (un objet). Les dépôts à tirer viennent de `space.writers()`. Les notifications exigent un serveur HTTPS : un plugin interroge à intervalle régulier et au retour au premier plan.

## OAuth

- Le `client_id` est l'URL HTTPS d'un `client-metadata.json` hébergé par l'utilisateur.
- Scopes, au plus juste : `atproto space:com.example.vault?authority=*`. Ajouter `&manage=create&manage=update` pour créer un space et gérer ses membres, et `blob:*/*` pour envoyer des blobs. Sans `authority=*`, seuls les spaces de l'utilisateur sont couverts : c'est ce qu'il faut pour un vault personnel, voir `src/auth/scope.ts`. Après la connexion, comparer la portée accordée à la portée demandée : un serveur sans Spaces ne la donne pas.
- `obsidian://` est **refusé** comme `redirect_uri`. Rediriger vers une page HTTPS qui renvoie à `obsidian://<action>?…`, puis passer les paramètres à `client.callback(new URLSearchParams(params))`. Obtenir l'URL avec `client.authorize(handle)` et l'ouvrir avec `window.open`.
- `BrowserOAuthClient` suppose un onglet de navigateur (redirection, `BroadcastChannel`, une base commune à tous les vaults). Dans un plugin, prendre la classe de base `OAuthClient` de `@atproto/oauth-client` avec ses propres stockages IndexedDB, un par vault, voir `src/auth/`. La session est propre à l'appareil : jamais dans `data.json`.
- Sans page hébergée, le client `http://localhost?redirect_uri=…&scope=…` marche partout : l'utilisateur colle l'adresse de la dernière page.
- Client public (sans serveur) : la session dure **2 semaines au plus** sur le PDS de référence. Prévoir la reconnexion.

## Tester

Sur un PDS local, jamais sur le compte réel sans accord :

```ts
import { TestNetworkNoAppView } from '@atproto/dev-env';

const net = await TestNetworkNoAppView.create({ extraPdses: 1 }); // environ 5 s, sans Docker
// comptes : POST {net.pds.url}/xrpc/com.atproto.server.createAccount { handle: 'alice.test', email, password }
// second PDS : net.extraPdses[0], handles en .test2
const session = await PasswordSession.login({ service: net.pds.url, identifier: 'alice.test', password });
const spaces = new Spaces({ safeFetch: globalThis.fetch, plcDirectoryUrl: net.plc.url });
// après une écriture, avant de lire depuis un autre compte :
await net.processAll();
await net.close();
```

Couvrir au moins : deux comptes sur deux PDS, deux appareils du même compte, membre retiré, space supprimé. Dans le compte rendu, dire ce qui a tourné en local et ce qui a été testé sur un vrai PDS.
