# Format des données

Le préfixe des types d'enregistrement est **`dev.mykiwi.vault`**, défini une
seule fois dans `lexicons/` et dans `src/core/format/nsid.ts`.

| NSID                       | Rôle                                  | Clé                                        |
| -------------------------- | ------------------------------------- | ------------------------------------------ |
| `dev.mykiwi.vault.space`   | Type du Space                         | `tid` (serveur)                            |
| `dev.mykiwi.vault.keyring` | Paramètres de clé, un seul par vault  | `any` : `self`, et les marqueurs `gen-<n>` |
| `dev.mykiwi.vault.commit`  | Un lot de changements                 | `any`                                      |
| `dev.mykiwi.vault.pack`    | Un paquet de contenu de petite taille | `any`                                      |

## Chiffrement

`DS = "atproto-obsidian-e2ee-v1"`. `lp(x) = u16be(longueur) || x`.
`HKDF` est HKDF-SHA-256. `Z32` = 32 octets nuls.

- `MK` : 32 octets aléatoires, créés une fois par vault.
- `keyId = HKDF(MK, Z32, DS + "/keyid", 16)`.
- `K_meta`, `K_content` = `HKDF(MK, Z32, DS + "/meta" | "/content", 32)`.
  `K_ident = HKDF(MK, Z32, DS + "/ident", 32)`, clé HMAC-SHA-256.
- Phrase : `S = Argon2id(phrase normalisée, sel, m = 65536 Kio, t = 3, p = 1,
  v1.3, 32 octets)`. Clé générée : `S` = ses 20 octets.
- `KEK = HKDF(S, sel, DS + "/kek", 32)`.
- `wrapped = nonce(12) || AES-256-GCM(KEK, nonce, MK, A)`, avec
  `A = 0x01 || 0x01 || lp(keyId) || lp(nom) || lp(params) || lp(sel)`.
- Enveloppe : `0x01 || nonce(24 aléatoires) || AES-256-GCM(K_msg, iv = 12
  octets nuls, clair, aad)`, avec `K_msg = HKDF(K_meta | K_content, nonce,
  DS + "/msg", 32)`.
- Données associées : métadonnées `0x01 || 0x02 || lp(collection) || lp(clé)` ;
  contenu dans un enregistrement `0x01 || 0x03 || lp(collection) || lp(clé)` ;
  paquet-blob `0x01 || 0x04 || lp(packId)`.
- Le clair des métadonnées est complété avant chiffrement :
  `clair || 0x80 || 0x00…` jusqu'au multiple de 256 octets suivant.
- Identifiant caché : 16 premiers octets de `HMAC(K_ident, libellé || 0x00 ||
  valeur)`, en hex.

## Vecteurs de test

Clé maîtresse `00..1f` :

- `keyId = b9897a56726989972df686998384c0b3`
- `wrapped` (emplacement phrase, sel `10..1f`, nonce `20..2b`) :
  `202122232425262728292a2b72bcebfe8a4c3b6bdc9081911fb49ae3c1b227c6ed6fd135b5cecccf3b1a1dd394a7547d1e064cfff5c383fc6a89ad55`
- `wrapped` (emplacement clé générée `30..43`, sel `40..4f`, nonce `50..5b`) :
  `505152535455565758595a5b2eaca2e9daf0866664c614081112175fd34b694dd8bff638dcebb30d41e6082019a3e6f1990426ad938aaf871d119e09`
- Identifiant caché de `Projets/Idées.md` avec le libellé `path` :
  `901fa59b897f82585d24fc6546fb1caf`

Les tests de `tests/unit/crypto.test.ts` et `tests/unit/format.test.ts`
vérifient ces vecteurs.
