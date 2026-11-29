import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { OBJECT_WORDS, SAME_AS } from '../lib/workers/objects';

/**
 * The pipeline reads annotators' sheets with the same words the voice timer
 * hears ("estufa", "poceta"), from a JSON copy of lib/workers/objects.ts.
 * A word added on one side and not the other is a stove that the person
 * annotated and the evaluation cannot match — so the copy is checked here.
 *
 * To refresh it after changing the words:
 *   npx tsx -e "import('./lib/workers/objects').then((m) => require('fs').writeFileSync('pipeline/klaudy_pipeline/object_words.json', JSON.stringify({ words: m.OBJECT_WORDS, sameAs: m.SAME_AS }, null, 2) + '\n'))"
 */
test('the pipeline’s copy of the object words matches the app’s', () => {
  const copy = JSON.parse(readFileSync('pipeline/klaudy_pipeline/object_words.json', 'utf8'));
  assert.deepEqual(copy, { words: OBJECT_WORDS, sameAs: SAME_AS });
});
