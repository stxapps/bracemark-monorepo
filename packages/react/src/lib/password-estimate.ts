// The entropy gate's ESTIMATE: zxcvbn's, corrected for the one shape it scores far too
// high, words with something between them. Shared because the gate is policy: the same
// typed password must be admitted or refused identically on web and native, and each
// platform's `loadPasswordScorer` wraps its own zxcvbn in this (docs/account.md,
// _password — rules and entropy_).

export type PasswordScorer = (password: string, userInputs: string[]) => number;

// A run of spaces or ASCII punctuation with at least two letters on each side, i.e. the
// gap between two words. The left letters are captured and put back rather than looked
// behind for: Safari has lookbehind only from 16.4.
const WORD_GAP = /([A-Za-z]{2})([\s!-/:-@[-`{-~]+)(?=[A-Za-z]{2})/g;

// How many gaps WITH THE SAME SEPARATOR make a phrase. Three is four words. ⚠ Not two:
// the strong password Safari and iOS suggest is three groups joined by two hyphens
// (`patwo1-hyDhug-cejviq`), and it is only 20 characters, so counting its hyphens as gaps
// refused some of them.
//
// ⚠ And not three of any kind: a random password full of symbols has three gaps by chance
// (`ORj!Tqb]$aZy(*lx0f8!`), and closing them costs it the length it passes on. Counting
// mixed gaps refused about 3% of 20-character ones a password manager made. Chance gaps
// almost never share a separator; a phrase's nearly always do.
const PHRASE_GAPS = 3;

// What guessing the separator costs, in log10: ten tries, the price zxcvbn itself puts on
// one. Charged once, because a phrase nearly always uses the same one throughout.
const SEPARATOR_LOG10 = 1;

// Phrases so well known that their words are no measure of them. zxcvbn's dictionaries
// hold passwords and words, not this, the example half the internet teaches; fed as a
// penalty term it scores as one known word, whatever its capitals or a trailing "!".
const FAMOUS_PHRASES = ['correcthorsebatterystaple'];

// zxcvbn charges for the NUMBER of pieces it splits a password into, steeply, and a
// separator is a piece. So "correct horse battery staple" scored 10^20.2 and passed the
// 10^18 gate while the same four words run together scored 10^14.4 and didn't. Measured
// over random BIP-39 words, four of them with a space or a hyphen passed about three
// times in four, at a true 10^13.2.
//
// So a phrase is scored twice, as typed and with its gaps closed, and the LOWER wins.
// The minimum is what makes this safe to add: it can refuse something zxcvbn would have
// passed, and never the reverse.
export function withPhraseEstimate(score: PasswordScorer): PasswordScorer {
  return (password, userInputs) => {
    const inputs = [...userInputs, ...FAMOUS_PHRASES];
    const asTyped = score(password, inputs);

    const gaps = new Map<string, number>();
    const joined = password.replace(WORD_GAP, (_, letters: string, separator: string) => {
      gaps.set(separator, (gaps.get(separator) ?? 0) + 1);
      return letters;
    });
    if (Math.max(0, ...gaps.values()) < PHRASE_GAPS) return asTyped;

    return Math.min(asTyped, score(joined, inputs) + SEPARATOR_LOG10);
  };
}
