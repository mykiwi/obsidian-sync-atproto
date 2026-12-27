import { randomBytes } from "./bytes.js";

/**
 * The reason for which a passphrase is refused.
 */
export type PassphraseProblem =
  | "too-short"
  | "too-simple"
  | "sequence"
  | "repeated"
  | "common"
  | "personal";

/**
 * What anyone knows about a vault, and that its passphrase must not contain.
 */
export interface PassphraseContext {
  /**
   * The public name of the account, with or without its `@`.
   */
  handle?: string;

  /**
   * The name shown in the list of vaults.
   */
  vaultName?: string;
}

/**
 * The Crockford base32 alphabet, without `I`, `L`, `O` and `U`.
 */
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/**
 * The rows and columns of keys that people run a finger along.
 *
 * They cover the alphabet, the digits, and the QWERTY, AZERTY and QWERTZ
 * layouts, and are also read from right to left.
 */
const KEY_RUNS = [
  "abcdefghijklmnopqrstuvwxyz",
  "01234567890123456789",
  "!@#$%^&*()_+",
  "&é\"'(-è_çà)=",
  "qwertyuiop",
  "asdfghjkl",
  "zxcvbnm",
  "azertyuiop",
  "qsdfghjklm",
  "wxcvbn",
  "qwertzuiop",
  "yxcvbnm",
  ..."1qaz 2wsx 3edc 4rfv 5tgb 6yhn 7ujm 1aqw 2zsx 1qay 6zhn".split(" "),
].flatMap((run) => [run, Array.from(run).reverse().join("")]);

/**
 * The words that lead the lists of leaked passwords, in English and in French.
 *
 * They are in lower case, without accents, spaces or apostrophes.
 */
const COMMON_WORDS = new Set(
  // Secrets and accounts.
  (
    "password passwords passwort passphrase passcode motdepasse " +
    "secret secrets access acces admin administrator administrateur root " +
    "user utilisateur login connexion compte account default changeme " +
    "letmein opensesame sesame ouvretoi trustno trustnoone security " +
    "securite private prive private master system systeme server serveur " +
    "computer ordinateur internet windows google facebook twitter youtube " +
    "instagram samsung android iphone apple microsoft linux ubuntu " +
    "bluesky atproto obsidian vault coffre notes note test testing tester " +
    "demo guest invite welcome bienvenue temp temporary qwerty azerty " +
    "qwertz qwertyuiop azertyuiop " +
    // Greetings and feelings.
    "hello bonjour bonsoir salut coucou hola goodbye aurevoir merci thanks " +
    "please iloveyou ilove loveyou loveme lovely lover love jetaime " +
    "jetadore amour amoureux amoureuse monamour bisous bisou doudou " +
    "cheri cherie chouchou loulou loulous poupette princess princesse " +
    "prince queen king reine angel ange anges baby bebe honey sweet sweetie " +
    "beautiful bonheur happy heureux heureuse whatever nothing freedom " +
    "liberte forever toujours family famille maman papa mother father " +
    "maison home friends friend copain copine enfant enfants children " +
    "fuckyou fuckoff fuck asshole bitch pussy merde putain connard connasse " +
    "salope encule nique sexy " +
    // Animals, nature and seasons.
    "dragon monkey tiger tigre lion eagle falcon panther panthere wolf loup " +
    "horse cheval chien chat chaton chats kitty kitten puppy doggy dolphin " +
    "dauphin lapin rabbit butterfly papillon spider flower flowers fleur " +
    "fleurs rainbow sunshine soleil sunset moonlight lune etoile star stars " +
    "nature ocean summer winter spring autumn printemps hiver automne " +
    "january february march april june july august september october " +
    "november december janvier fevrier mars avril juin juillet aout " +
    "septembre octobre novembre decembre monday friday sunday lundi " +
    "vendredi samedi dimanche vacances holiday christmas noel " +
    // Colours, food and objects.
    "orange banana cherry cerise fraise strawberry chocolate chocolat " +
    "cookie cookies cheese pepper ginger caramel vanille coffee cafe " +
    "purple yellow silver golden black white green blue rouge bleu " +
    "diamond diamant crystal money argent guitar guitare musique music " +
    "ferrari porsche mercedes mustang corvette harley yamaha honda peugeot " +
    "renault citroen moto voiture " +
    // Characters, games and sports.
    "superman batman spiderman ironman pokemon pikachu naruto sasuke " +
    "goku dragonball starwars skywalker matrix gandalf merlin minecraft " +
    "fortnite playstation nintendo mario zelda tetris warcraft " +
    "football soccer baseball basketball basket hockey rugby tennis " +
    "handball swimming natation judo danse dance dancer danseuse champion " +
    "arsenal liverpool chelsea barcelona barcelone realmadrid juventus " +
    "marseille allezlom paris parissaintgermain lyon bordeaux toulouse " +
    "nantes lille rennes strasbourg nice london londres newyork france " +
    "francais francaise england america canada quebec bretagne corse " +
    "algerie maroc tunisie portugal espagne italie " +
    "shadow killer hunter ranger warrior soldier phoenix thunder ninja " +
    "samurai pirate pirates power player gamer legend hacker " +
    // Long enough to pass alone, and among the most used at that length.
    "motherfucker leavemealone iloveyousomuch justinbieber michaeljackson " +
    "transformers finalfantasy counterstrike needforspeed residentevil " +
    "unbelievable supernatural international intelligence professional " +
    "sanfrancisco philadelphia anticonstitutionnellement " +
    // First names.
    "michael michel michelle jennifer jessica jordan ashley daniel daniela " +
    "danielle andrew anthony joshua matthew mathieu matthieu robert thomas " +
    "william charlie charles charlotte george georges amanda nicole " +
    "nicolas nicholas andrea hannah samantha melissa elizabeth alexander " +
    "alexandre alexandra alexis alex benjamin christian christine " +
    "christophe christopher chris david richard steven stephane stephanie " +
    "sophie sandrine sabrina valerie virginie vanessa veronique isabelle " +
    "nathalie natacha caroline catherine camille celine cedric claire " +
    "claude clement chloe emilie emma eric estelle fabien fabrice florian " +
    "florence francois francoise frederic gabriel gauthier gautier " +
    "guillaume helene hugo jacques jean jeanne jerome jeremy jonathan " +
    "joseph julian julie julien juliette justine karine kevin laura " +
    "laurent laurence lauren leo louis louise loic lucas lucie ludovic " +
    "manon marc marcel margot marguerite maria marie marine marion martin " +
    "martine mathilde maxime melanie mickael monique morgane nadine noah " +
    "noemie olivia olivier oceane pascal patrice patricia patrick paul " +
    "pauline peter philippe pierre quentin rachel raphael romain romane " +
    "samuel sarah sebastien serge simon steve susan sylvain sylvie theo " +
    "thierry tiffany valentin valentine vincent xavier yann yannick " +
    "yasmine mohamed ahmed karim fatima"
  ).split(" "),
);

/**
 * The digits and signs that stand for a letter, as in `p4ssw0rd`.
 */
const LOOK_ALIKES: Record<string, string> = {
  "0": "o",
  "1": "i",
  "3": "e",
  "4": "a",
  "5": "s",
  "7": "t",
  "@": "a",
  $: "s",
  "!": "i",
};

/**
 * Normalize a passphrase, so that every keyboard gives the same bytes.
 *
 * @param value The passphrase as typed.
 * @returns The normalized passphrase.
 */
export function normalizePassphrase(value: string): string {
  return value
    .replace(/[“”„‟«»]/gu, '"')
    .replace(/[‘’‚‛‹›]/gu, "'")
    .normalize("NFKC")
    .trim()
    .replace(/\s+/gu, " ");
}

/**
 * Remove the case and the accents of a text.
 *
 * @param value The text to compare with others.
 * @returns The simplified text.
 */
function fold(value: string): string {
  return normalizePassphrase(value)
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{M}/gu, "");
}

/**
 * Count the characters that belong to a run of neighbour keys.
 *
 * @param text The lower-case phrase, without spaces.
 * @returns The number of characters in runs.
 */
function countInRuns(text: string): number {
  const chars = Array.from(text);
  const lengths = new Map<number, number>();
  for (let at = 0; at < chars.length;) {
    let length = 1;
    while (
      at + length < chars.length &&
      KEY_RUNS.some((run) =>
        run.includes(chars.slice(at, at + length + 1).join("")),
      )
    ) {
      length += 1;
    }
    if (length >= 3) {
      lengths.set(at, length);
    }
    at += length >= 3 ? length : 1;
  }
  const ends = new Set(Array.from(lengths, ([at, length]) => at + length));
  const isLetter = (at: number) => /\p{L}/u.test(chars[at] ?? "");
  let count = 0;
  for (const [at, length] of lengths) {
    const end = at + length;
    // Many words hold 3 or 4 letters in a row, as "first" does: a short run
    // only counts when no other letter touches it.
    const isLoose =
      (isLetter(at) && isLetter(at - 1) && !ends.has(at)) ||
      (isLetter(end - 1) && isLetter(end) && !lengths.has(end));
    if (length >= 5 || !isLoose) {
      count += length;
    }
  }
  return count;
}

/**
 * Determine if runs of neighbour keys make up most of a phrase.
 *
 * @param text The lower-case phrase, without spaces.
 * @returns Whether half of the phrase or more is in runs.
 */
function isSequence(text: string): boolean {
  // "1-2-3" and "112233" are the same run as "123".
  const plain = text.replace(/[^\p{L}\p{N}]/gu, "").replace(/(.)\1+/gu, "$1");
  // "1a2s3d4f" follows two rows at once.
  const chars = Array.from(text);
  const woven = [0, 1].map((rest) => chars.filter((_, at) => at % 2 === rest));
  return (
    countInRuns(text) * 2 >= chars.length ||
    (plain.length * 2 >= text.length &&
      countInRuns(plain) * 2 >= Array.from(plain).length) ||
    woven.every((half) => countInRuns(half.join("")) * 2 >= half.length)
  );
}

/**
 * Determine if repeated blocks make up most of a phrase.
 *
 * @param text The lower-case phrase, without spaces.
 * @returns Whether much of the phrase only copies what precedes it.
 */
function isRepeated(text: string): boolean {
  // Copies of 3 characters are endings, as in "boring" and "kissing".
  let copied = 0;
  for (let at = 1; at < text.length;) {
    let length = 0;
    while (
      at + length < text.length &&
      text.indexOf(text.slice(at, at + length + 1)) < at
    ) {
      length += 1;
    }
    copied += length >= 4 ? length : 0;
    at += length >= 4 ? length : 1;
  }
  return copied >= text.length * 0.4;
}

/**
 * Determine if a phrase is a common word, or two, with digits and signs.
 *
 * @param phrase The folded phrase.
 * @returns Whether hardly any letter is left besides the common words.
 */
function isCommon(phrase: string): boolean {
  const core = phrase.replace(/^[^\p{L}]+|[^\p{L}]+$/gu, "");
  const decoded = Array.from(core, (char) => LOOK_ALIKES[char] ?? char);
  return [core, decoded.join("")].some((candidate) => {
    const letters = candidate.replace(/[^\p{L}]/gu, "");
    for (const word of COMMON_WORDS) {
      if (letters.includes(word)) {
        const rest = letters.replace(word, "");
        // Up to 3 letters are a "my", a "mon" or a pair of initials.
        if (rest.length <= 3 || COMMON_WORDS.has(rest)) {
          return true;
        }
      }
    }
    return false;
  });
}

/**
 * Determine if a phrase contains a name that anyone can know.
 *
 * @param phrase The folded phrase.
 * @param name The handle, a part of it, or the vault name.
 * @returns Whether the phrase contains the name.
 */
function containsName(phrase: string, name: string): boolean {
  const toWords = (value: string) =>
    value.replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  const words = toWords(phrase);
  const spaced = toWords(fold(name));
  return [spaced, spaced.replace(/ /gu, "")].some((wanted) => {
    if (wanted.length >= 5) {
      return words.includes(wanted);
    }
    // A short name is a part of many words: only count it as a whole word,
    // and ignore it under 3 characters.
    return (
      wanted.length >= 3 &&
      new RegExp(`(^|[^\\p{L}])${wanted}($|[^\\p{L}])`, "u").test(words)
    );
  });
}

/**
 * Find the reason to refuse a new passphrase.
 *
 * The server can try phrases without any limit, so this refuses the ones it
 * would try first. It is not a measure of strength.
 *
 * @param value The passphrase as typed.
 * @param context The names that the passphrase must not contain.
 * @returns The first problem found, or `null` when the passphrase is accepted.
 */
export function passphraseProblem(
  value: string,
  context: PassphraseContext = {},
): PassphraseProblem | null {
  const phrase = normalizePassphrase(value);
  const chars = Array.from(phrase);
  if (chars.length < 12) {
    return "too-short";
  }
  const compact = phrase.toLowerCase().replace(/ /gu, "");
  const different = new Set(chars).size;
  if (different < 6) {
    // Name the block when there is one: it is what the person can see.
    return different > 1 && isRepeated(compact) ? "repeated" : "too-simple";
  }
  if (isSequence(compact)) {
    return "sequence";
  }
  if (isRepeated(compact)) {
    return "repeated";
  }
  const folded = fold(phrase);
  if (isCommon(folded)) {
    return "common";
  }
  const { handle = "", vaultName = "" } = context;
  // The rest of a handle is often the name of the provider.
  const [account = ""] = handle.replace(/^@/u, "").split(".");
  const isPersonal = [handle, account, vaultName].some((name) =>
    containsName(folded, name),
  );
  return isPersonal ? "personal" : null;
}

/**
 * Generate a new recovery key.
 *
 * @returns The 20 random bytes of the key.
 */
export function newSeed(): Uint8Array<ArrayBuffer> {
  return randomBytes(20);
}

/**
 * Render a generated key as 8 groups of 4 Crockford base32 characters.
 *
 * @param seed The 20 bytes of the key.
 * @returns The grouped text.
 *
 * @throws {RangeError} When the key is not 20 bytes.
 */
export function seedToText(seed: Uint8Array): string {
  if (seed.length !== 20) {
    throw new RangeError("A generated key is 20 bytes.");
  }
  let pending = 0;
  let bits = 0;
  let out = "";
  for (const byte of seed) {
    pending = (pending << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += ALPHABET.charAt((pending >> bits) & 31);
      if (out.length % 5 === 4 && out.length < 39) {
        out += "-";
      }
    }
  }
  return out;
}

/**
 * Read a generated key as a person types it.
 *
 * A passphrase can have the shape of a generated key by accident.
 *
 * @param value The text as typed.
 * @returns The 20 bytes, or `null` when the text is not a generated key.
 */
export function textToSeed(value: string): Uint8Array<ArrayBuffer> | null {
  const letters = value
    .toUpperCase()
    .replace(/[\s\p{Pd}]+/gu, "")
    .replace(/O/gu, "0")
    .replace(/[IL]/gu, "1");
  if (!/^[0-9A-HJKMNP-TV-Z]{32}$/u.test(letters)) {
    return null;
  }
  const seed = new Uint8Array(20);
  let pending = 0;
  let bits = 0;
  let at = 0;
  for (const letter of letters) {
    pending = (pending << 5) | ALPHABET.indexOf(letter);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      seed[at++] = (pending >> bits) & 0xff;
    }
  }
  return seed;
}
