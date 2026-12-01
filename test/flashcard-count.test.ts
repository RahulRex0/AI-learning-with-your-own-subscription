import assert from 'node:assert/strict';
import test from 'node:test';
import { requestedFlashcardCount, requestsFlashcards } from '../shared/flashcards.js';

test('extracts one unambiguous card count from digits and English number words', () => {
  assert.equal(requestedFlashcardCount('Create four flashcards about inertia.'), 4);
  assert.equal(requestedFlashcardCount('1 flashcard on motion, please.'), 1);
  assert.equal(requestedFlashcardCount('Make twenty-four FLASHCARDS.'), 24);
  assert.equal(requestedFlashcardCount('Can you give me twenty one study cards?'), 21);
  assert.equal(requestedFlashcardCount('Study chapter 8 and make 4 flashcards.'), 4);
  for (const request of [
    'Make flashcards.', 'Make 25 flashcards.', 'Make twenty-five flashcards.',
    'Make one hundred and five flashcards.', 'Make anywhere from 2 to 4 flashcards.',
    'Make three or four flashcards.', 'Make 2.4 flashcards.', 'Make -4 flashcards.',
    'Make 4 flashcards on motion and 5 flashcards on electricity.',
  ]) {
    assert.equal(requestedFlashcardCount(request), undefined, request);
  }
});

test('recognizes bare numbered requests without treating counts in statements as requests', () => {
  assert.ok(requestsFlashcards('four flashcards on acceleration'));
  assert.ok(requestsFlashcards('4 flashcards'));
  assert.ok(requestsFlashcards('one flashcard, please.'));
  assert.equal(requestsFlashcards('I have 4 flashcards.'), false);
  assert.equal(requestsFlashcards('4 flashcards are more useful than my notes.'), false);
  assert.equal(requestsFlashcards('4 flashcards, or two short questions?'), false);
});
