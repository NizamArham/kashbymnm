import { DEFAULT_PASSWORD } from "./seedDefaults";

// WHAT A PASSWORD MUST BE. One place, used when a login is made, when an admin resets one, when a person changes their own, and at sign-in
// to notice an OLD password that wouldn't pass today (that login is then made to choose a new one).
//
// The rules follow what actually stops guessing, not fussy character-class rules: long enough, not one of the passwords everybody tries
// first, nothing that is just the person's own name or login. A sentence of a few ordinary words ("blue tea kettle morning") is welcome.
export const MIN_PASSWORD_LENGTH = 10;
// bcrypt only reads the first 72 bytes of a password, so a longer one would be silently cut short — better to say so.
export const MAX_PASSWORD_BYTES = 72;

export const PASSWORD_HINT = `At least ${MIN_PASSWORD_LENGTH} characters. Not a common password, and not your own name or login.`;

// The passwords tried first by anyone guessing (a short list of the very worst, plus this shop's own words). Matched after lower-casing and
// dropping spaces and punctuation, and again with trailing digits taken off — so "Password123!" and "welcome2024" are caught as well.
const COMMON = new Set(
  [
    "password", "passw0rd", "p4ssword", "pass", "passcode", "letmein", "welcome", "login", "admin", "administrator", "root", "user", "guest",
    "qwerty", "qwertyuiop", "qwerty123", "asdfgh", "asdfghjkl", "zxcvbn", "zxcvbnm", "1qaz2wsx", "qazwsx", "azerty",
    "iloveyou", "monkey", "dragon", "master", "shadow", "superman", "batman", "football", "cricket", "baseball", "soccer", "hockey",
    "sunshine", "princess", "starwars", "whatever", "freedom", "trustno1", "changeme", "secret", "default", "test", "testing", "demo",
    "abc123", "abcd1234", "abcdefg", "abcdefgh", "abcdef", "111111", "000000", "123123", "123456", "1234567", "12345678", "123456789",
    "1234567890", "0987654321", "987654321", "654321", "696969", "121212", "112233", "11223344", "123321", "666666", "7777777", "88888888",
    "mynameis", "myname", "mypassword", "newpassword", "password1", "password12", "password123", "welcome1", "welcome123", "hello", "hello123",
    "lovely", "loveyou", "colombo", "srilanka", "lanka", "ceylon",
    // this shop
    "kash", "kashbymnm", "kashbymm", "mnm", "mmclothing", "mandm", "clothing", "clothes", "fashion", "shop", "store", "cashier", "staff", "pos",
  ]
);

const SEQUENCES = ["abcdefghijklmnopqrstuvwxyz", "0123456789", "qwertyuiopasdfghjklzxcvbnm", "9876543210", "zyxwvutsrqponmlkjihgfedcba"];

// The password as a guesser would see it: lower case, letters and digits only, the usual look-alike swaps undone.
function squash(p: string): string {
  return p
    .toLowerCase()
    .replace(/[@]/g, "a")
    .replace(/[$]/g, "s")
    .replace(/[!|]/g, "i")
    .replace(/[^a-z0-9]/g, "");
}

function isCommon(p: string): boolean {
  const s = squash(p);
  if (!s) return false;
  if (COMMON.has(s)) return true;
  const noDigits = s.replace(/\d+$/, "");
  if (noDigits && COMMON.has(noDigits)) return true;
  // a common word with a few characters either side: "mypasswordhere" is still "password"
  for (const w of ["password", "passw0rd", "qwerty", "letmein", "welcome", "iloveyou", "admin", "kashbymnm", "123456"]) {
    if (s.includes(w) && s.length <= w.length + 6) return true;
  }
  return false;
}

// One character repeated, or a straight run along the alphabet / digits / keyboard: "aaaaaaaaaa", "abcdefghij", "1234567890".
function isPattern(p: string): boolean {
  const s = p.toLowerCase();
  if (new Set(s).size <= 3) return true;
  for (const seq of SEQUENCES) {
    if (seq.includes(s.replace(/\s+/g, ""))) return true;
  }
  return false;
}

export interface WhoIsIt {
  username?: string | null;
  name?: string | null;
}

// Says what is wrong with a password in plain words, or returns null if it is fine.
export function passwordProblem(password: string, who: WhoIsIt = {}): string | null {
  if (password.length < MIN_PASSWORD_LENGTH) return `Use at least ${MIN_PASSWORD_LENGTH} characters.`;
  if (Buffer.byteLength(password, "utf8") > MAX_PASSWORD_BYTES) return `Use at most ${MAX_PASSWORD_BYTES} characters.`;
  if (password === DEFAULT_PASSWORD) return "That is the password the system started with — choose your own.";
  if (isCommon(password)) return "That is a very common password — choose something harder to guess.";
  if (isPattern(password)) return "That is too simple (a repeated or in-order run) — choose something harder to guess.";

  // The person's own login or name — alone, or with only a few characters or digits added ("anura1234", "AnuraPerera!").
  const sq = squash(password);
  const parts = [who.username ?? "", who.name ?? "", ...(who.name ?? "").split(/\s+/)].map(squash).filter((x) => x.length >= 4);
  for (const part of parts) {
    if (!sq.includes(part)) continue;
    const rest = sq.split(part).join("");
    if (rest.length <= 4 || /^\d+$/.test(rest)) return "Don't use your own name or login in the password.";
  }
  return null;
}

export const passwordOk = (password: string, who?: WhoIsIt) => passwordProblem(password, who) === null;
