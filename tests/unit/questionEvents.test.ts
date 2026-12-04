import { describe, expect, it } from 'vitest';
import { contentDiff, type ContentSnapshot } from '../../src/modules/questionbank/events';

const base = (): ContentSnapshot => ({
  subtopicId: 's1',
  language: 'en',
  difficulty: 2,
  bloomLevel: null,
  stem: 'How tall is the tower?',
  explanation: 'tan 45° = 1',
  tags: ['trig', 'height'],
  options: [
    { content: '25 m', isCorrect: true, rationale: null },
    { content: '30 m', isCorrect: false, rationale: null },
    { content: '35 m', isCorrect: false, rationale: null },
    { content: '40 m', isCorrect: false, rationale: null },
  ],
});

describe('contentDiff (question history)', () => {
  it('nothing changed → no changes', () => {
    expect(contentDiff(base(), base())).toEqual([]);
  });

  it('records only the fields that changed, with before and after', () => {
    const after = base();
    after.stem = 'How high is the tower?';
    after.difficulty = 3;
    after.options[1]!.content = '32 m';
    expect(contentDiff(base(), after)).toEqual([
      { field: 'stem', before: 'How tall is the tower?', after: 'How high is the tower?' },
      { field: 'difficulty', before: 2, after: 3 },
      { field: 'option.1', before: '30 m', after: '32 m' },
    ]);
  });

  it('a moved answer key is one correctOption change (indexes)', () => {
    const after = base();
    after.options[0]!.isCorrect = false;
    after.options[2]!.isCorrect = true;
    expect(contentDiff(base(), after)).toEqual([{ field: 'correctOption', before: 0, after: 2 }]);
  });

  it('tag order does not matter; rationale changes are per option', () => {
    const after = base();
    after.tags = ['height', 'trig'];
    after.options[3]!.rationale = 'too big';
    expect(contentDiff(base(), after)).toEqual([{ field: 'rationale.3', before: null, after: 'too big' }]);
  });

  it('long texts are capped', () => {
    const after = base();
    after.explanation = 'x'.repeat(5000);
    const [change] = contentDiff(base(), after);
    expect((change!.after as string).length).toBe(2001);
  });
});
