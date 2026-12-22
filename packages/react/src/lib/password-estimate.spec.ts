import { type PasswordScorer, withPhraseEstimate } from './password-estimate';

// The pure step only, over a stand-in scorer. What it does to real zxcvbn estimates is
// pinned on each platform, against that platform's own loader
// (password-strength.spec.ts, web-ui and bracemark-expo).
describe('withPhraseEstimate', () => {
  // One point per character, so closing a gap is visible in the number.
  const byLength: PasswordScorer = (password) => password.length;
  const seen = (password: string) => {
    const calls: string[] = [];
    withPhraseEstimate((p) => {
      calls.push(p);
      return p.length;
    })(password, []);
    return calls;
  };

  it('scores four separated words with the gaps closed, plus one for the separator', () => {
    expect(seen('able baker charlie delta')).toEqual([
      'able baker charlie delta',
      'ablebakercharliedelta',
    ]);
    expect(withPhraseEstimate(byLength)('able baker charlie delta', [])).toBe(
      'ablebakercharliedelta'.length + 1,
    );
  });

  it('closes every gap once three share a separator', () => {
    expect(seen('able-baker-charlie-delta. echo')[1]).toBe('ablebakercharliedeltaecho');
  });

  // Three gaps that don't match are what a random password's symbols look like, so they
  // are not a phrase, even between real words.
  it('leaves gaps with different separators alone', () => {
    expect(seen('able-baker_charlie. delta')).toHaveLength(1);
    expect(seen('ORj!Tqb]$aZy(*lx0f8!')).toHaveLength(1);
  });

  // Safari's and iOS's own suggestion. Refusing one would leave a user arguing with the
  // password their phone made for them.
  it('leaves a three-group suggested password alone', () => {
    expect(seen('patwo1-hyDhug-cejviq')).toEqual(['patwo1-hyDhug-cejviq']);
  });

  it('leaves symbols that are not between words alone', () => {
    expect(seen('Qx7-vT2m_pR9wLd4Zk1B-nH6')).toHaveLength(1);
  });

  it('never raises an estimate', () => {
    // The joined form scoring HIGHER than the typed one must not win.
    const contrary: PasswordScorer = (password) => (password.includes(' ') ? 5 : 50);
    expect(withPhraseEstimate(contrary)('able baker charlie delta', [])).toBe(5);
  });

  it('passes the caller’s penalty terms through to both passes', () => {
    const inputs: string[][] = [];
    withPhraseEstimate((_, userInputs) => {
      inputs.push(userInputs);
      return 0;
    })('able baker charlie delta', ['somebody']);

    expect(inputs).toHaveLength(2);
    for (const list of inputs) expect(list).toContain('somebody');
  });
});
