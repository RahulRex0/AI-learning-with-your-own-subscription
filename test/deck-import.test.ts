import assert from 'node:assert/strict';
import test from 'node:test';
import { parseDeckTsv } from '../server/deck-import.js';

test('loads two-column decks with an optional header, BOM, and Windows line endings', () => {
  assert.deepEqual(parseDeckTsv('\uFEFFFront\tBack\r\n\r\n Mass \t Measure of inertia \r\nForce\tMass × acceleration'), [
    { front: 'Mass', back: 'Measure of inertia' },
    { front: 'Force', back: 'Mass × acceleration' },
  ]);
  assert.deepEqual(parseDeckTsv('Velocity\tChange in displacement per unit time'), [
    { front: 'Velocity', back: 'Change in displacement per unit time' },
  ]);
});

test('rejects missing fields, empty decks, null characters and oversized decks', () => {
  assert.throws(() => parseDeckTsv('Front\tBack\n\tanswer'), /Line 2/);
  assert.throws(() => parseDeckTsv('Front\tBack\nquestion\tanswer\textra'), /Line 2/);
  assert.throws(() => parseDeckTsv('Front\tBack\n'), /no flashcards/);
  assert.throws(() => parseDeckTsv('question\t\u0000answer'), /Line 1/);
  assert.throws(() => parseDeckTsv('question\t' + 'a'.repeat(1801)), /1,800/);
  assert.throws(() => parseDeckTsv('question\tanswer\n'.repeat(25)), /24 cards/);
});
