import test from 'node:test';
import assert from 'node:assert/strict';
import { splitIds, onlyIds } from './client-ids.mjs';

// El bug: `pnpm setup-clients --only claude,cursor` llegaba al script como UN
// argumento con espacios ("claude cursor"), porque pnpm reescribe la lista
// con comas. El script solo hacia split(',') y responders "unknown client(s):
// claude cursor", que parece que faltan clientes y no un problema de parseo.
test('splitIds acepta comas', () => {
  assert.deepEqual(splitIds('claude,cursor,hermes'), ['claude', 'cursor', 'hermes']);
});

test('splitIds acepta espacios (como lo deja pnpm)', () => {
  assert.deepEqual(splitIds('claude cursor hermes'), ['claude', 'cursor', 'hermes']);
});

test('splitIds acepta comas con espacios alrededor', () => {
  assert.deepEqual(splitIds('claude, cursor ,hermes'), ['claude', 'cursor', 'hermes']);
});

test('splitIds acepta la forma mixta que produce pnpm con --only=', () => {
  assert.deepEqual(splitIds('claude cursor,hermes'), ['claude', 'cursor', 'hermes']);
});

test('splitIds ignora vacios', () => {
  assert.deepEqual(splitIds(''), []);
  assert.deepEqual(splitIds(null), []);
  assert.deepEqual(splitIds('  ,  '), []);
});

test('onlyIds lee la forma --only ids', () => {
  assert.deepEqual(onlyIds(['--only', 'claude,cursor', '--yes']), ['claude', 'cursor']);
});

test('onlyIds lee la forma --only=ids', () => {
  assert.deepEqual(onlyIds(['--yes', '--only=claude,cursor']), ['claude', 'cursor']);
});

test('onlyIds lee la forma --only=ids con espacios (pnpm)', () => {
  assert.deepEqual(onlyIds(['--only=claude cursor codex']), ['claude', 'cursor', 'codex']);
});

test('onlyIds devuelve null si no hay --only', () => {
  assert.equal(onlyIds(['--yes', '--readonly']), null);
});
