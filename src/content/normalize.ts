import { splitMath } from './math';

/**
 * Normalise for comparison and hashing (spec §5 + §6.6: NFC, trim, case-fold, collapse spaces).
 *
 * Deviation (agreed): only TEXT is lowercased. Maths keeps its case because it carries meaning
 * ($\Delta x$ vs $\delta x$, $A$ vs $a$); only its whitespace is collapsed.
 * Devanagari has no case, so Hindi/Sanskrit text is only NFC- and whitespace-normalised.
 */
export const normalize = (text: string): string => {
  const { segments } = splitMath(text.normalize('NFC'));
  return segments
    .map((s) => {
      if (s.type === 'math') return s.display ? `$$${s.value}$$` : `$${s.value}$`;
      return s.value.toLocaleLowerCase('en');
    })
    .join('')
    .replace(/\s+/g, ' ')
    .trim();
};
