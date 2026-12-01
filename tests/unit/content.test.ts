import { describe, expect, it } from 'vitest';
import {
  contentHash,
  devanagariRatio,
  normalize,
  sanitizeMd,
  scriptRatio,
  splitMath,
  validateKatex,
} from '../../src/content';

describe('splitMath', () => {
  it('finds inline and display maths', () => {
    const { segments, unbalanced } = splitMath('Find $x$ if $$x^2 = 4$$ holds.');
    expect(unbalanced).toBe(false);
    expect(segments).toEqual([
      { type: 'text', value: 'Find ' },
      { type: 'math', value: 'x', display: false },
      { type: 'text', value: ' if ' },
      { type: 'math', value: 'x^2 = 4', display: true },
      { type: 'text', value: ' holds.' },
    ]);
  });

  it('treats \\$ as a literal dollar and ignores $ inside inline code', () => {
    const { segments, unbalanced } = splitMath('It costs \\$5. Run `echo $HOME` now.');
    expect(unbalanced).toBe(false);
    expect(segments.some((s) => s.type === 'math')).toBe(false);
    expect(segments.find((s) => s.type === 'code')).toEqual({ type: 'code', value: '`echo $HOME`' });
  });

  it('allows escaped dollars inside maths', () => {
    expect(splitMath('$\\$5 + \\$3$').segments).toEqual([
      { type: 'math', value: '\\$5 + \\$3', display: false },
    ]);
  });

  it('reports an unclosed $', () => {
    expect(splitMath('Price is $5').unbalanced).toBe(true);
    expect(splitMath('Open $$x').unbalanced).toBe(true);
  });
});

describe('sanitizeMd', () => {
  it('strips tags but keeps their text', () => {
    expect(sanitizeMd('<b>Bold</b> and <span class="x">span</span>')).toBe('Bold and span');
    expect(sanitizeMd('line<br/>break')).toBe('linebreak');
  });

  it('removes script/style blocks and comments entirely', () => {
    expect(sanitizeMd('a<script>alert(1)</script>b')).toBe('ab');
    expect(sanitizeMd('a<style>p{}</style>b<!-- hidden -->c')).toBe('abc');
    expect(sanitizeMd('<img src=x onerror=alert(1)>ok')).toBe('ok');
  });

  it('cannot be tricked into reassembling a tag', () => {
    expect(sanitizeMd('<scr<script>x</script>ipt>alert(1)</script>')).not.toMatch(/<script/i);
  });

  it('leaves maths, inline code and Markdown alone', () => {
    const md = '**Bold**, _it_, [link](https://x.org), `a<b>` and $a<b$ and $$x > y$$';
    expect(sanitizeMd(md)).toBe(md);
  });

  it('applies NFC and trims, and is idempotent', () => {
    const decomposed = '  क़ <i>x</i>  ';
    const once = sanitizeMd(decomposed);
    // U+0958 is a composition exclusion: its NFC form is the two-code-point क + ़
    expect(once).toBe(`${'क़'.normalize('NFC')} x`);
    expect(sanitizeMd('क़ x')).toBe(once);
    expect(sanitizeMd(once)).toBe(once);
  });
});

describe('validateKatex', () => {
  it('accepts valid maths and mhchem chemistry', () => {
    expect(validateKatex('Simplify $\\frac{1}{2} + \\frac{1}{3}$.').ok).toBe(true);
    expect(validateKatex('$$\\sqrt{x^2 + y^2}$$').ok).toBe(true);
    expect(validateKatex('Balance $\\ce{2H2 + O2 -> 2H2O}$').ok).toBe(true);
    expect(validateKatex('No maths at all, costs \\$5').ok).toBe(true);
  });

  it('rejects broken maths with a message per segment', () => {
    const r = validateKatex('Bad $\\frac{1}{$ and $\\notacommand{x}$');
    expect(r.ok).toBe(false);
    expect(r.errors.length).toBeGreaterThanOrEqual(1);
    expect(validateKatex('$\\notacommand{x}$').errors[0]!.segment).toBe('\\notacommand{x}');
  });

  it('rejects an unclosed $ and empty maths', () => {
    expect(validateKatex('Price $5').ok).toBe(false);
    expect(validateKatex('$$ $$').ok).toBe(false);
  });

  it('rejects links and other untrusted commands', () => {
    const r = validateKatex('$\\href{https://evil.example}{click}$');
    expect(r.ok).toBe(false);
    expect(r.errors[0]!.message).toMatch(/\\href/);
  });
});

describe('normalize', () => {
  it('case-folds and collapses whitespace in text', () => {
    expect(normalize('  What   IS\tthe\nANSWER? ')).toBe('what is the answer?');
  });

  it('keeps the case of maths (agreed deviation)', () => {
    expect(normalize('Find $\\Delta x$')).toBe('find $\\Delta x$');
    expect(normalize('Find $\\Delta x$')).not.toBe(normalize('Find $\\delta x$'));
    expect(normalize('FIND $A$')).toBe(normalize('find $A$'));
    expect(normalize('$x  +   y$')).toBe('$x + y$');
  });

  it('makes different Unicode encodings of Devanagari equal', () => {
    expect(normalize('क़')).toBe(normalize('क़'));
  });
});

describe('contentHash', () => {
  const stem = 'What is $\\tan 45^\\circ$?';
  const options = ['1', '0', '$\\sqrt{3}$', 'Undefined'];

  it('is 64 hex chars', () => {
    expect(contentHash(stem, options)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('ignores option order, text case and spacing', () => {
    const a = contentHash(stem, options);
    expect(contentHash(stem, [...options].reverse())).toBe(a);
    expect(contentHash('WHAT  is $\\tan 45^\\circ$?', ['1', '0', '$\\sqrt{3}$', 'undefined'])).toBe(a);
  });

  it('changes when the stem, an option or the maths changes', () => {
    const a = contentHash(stem, options);
    expect(contentHash('What is $\\tan 60^\\circ$?', options)).not.toBe(a);
    expect(contentHash(stem, ['1', '0', '$\\sqrt{2}$', 'Undefined'])).not.toBe(a);
  });

  it('does not let option boundaries shift (ab|c ≠ a|bc)', () => {
    expect(contentHash('q', ['ab', 'c', 'x', 'y'])).not.toBe(contentHash('q', ['a', 'bc', 'x', 'y']));
  });
});

describe('scriptRatio / devanagariRatio', () => {
  it('Hindi text is Devanagari, English is Latin', () => {
    expect(devanagariRatio('त्रिभुज का क्षेत्रफल ज्ञात कीजिए।')).toBe(1);
    expect(scriptRatio('Find the area of the triangle.')).toEqual({ devanagari: 0, latin: 1 });
  });

  it('ignores maths, digits and punctuation', () => {
    expect(devanagariRatio('यदि $\\sin\\theta = \\frac{3}{5}$ है, तो 25 का मान?')).toBe(1);
  });

  it('measures mixed text', () => {
    const r = scriptRatio('कोण angle');
    expect(r.devanagari).toBeGreaterThan(0.3);
    expect(r.latin).toBeGreaterThan(0.3);
    expect(r.devanagari + r.latin).toBeCloseTo(1);
  });

  it('returns zeros when there are no letters', () => {
    expect(scriptRatio('$x^2$ 123 ?!')).toEqual({ devanagari: 0, latin: 0 });
  });
});
