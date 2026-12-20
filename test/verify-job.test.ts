import assert from 'node:assert/strict';
import { test } from 'node:test';
import { answerFetcher, commitmentOf, hashAnswer, JobNotDelivered, verifyJob } from '../src/agents.ts';

test('match when the answer hashes to the commitment', async () => {
  const res = await verifyJob('1', {
    getCommitment: async () => ({ commitment: hashAnswer('the answer'), delivered: true }),
    fetchR: async () => 'the answer',
  });
  assert.equal(res.match, true);
  assert.equal(res.delivered, true);
});

test('mismatch fails closed', async () => {
  const res = await verifyJob('1', {
    getCommitment: async () => ({ commitment: hashAnswer('the answer'), delivered: true }),
    fetchR: async () => 'tampered',
  });
  assert.equal(res.match, false);
});

test('not delivered rejects with JobNotDelivered', async () => {
  await assert.rejects(
    verifyJob('1', {
      getCommitment: async () => ({ commitment: `0x${'0'.repeat(64)}`, delivered: false }),
      fetchR: async () => 'x',
    }),
    JobNotDelivered,
  );
});

test('commitmentOf reads responseCiphertextHash and ignores responseBlobHash', () => {
  const ct = hashAnswer('x');
  const blob = `0x01${'8b'.repeat(31)}` as const;
  assert.deepEqual(commitmentOf({ responseCiphertextHash: ct, responseBlobHash: blob }), {
    commitment: ct,
    delivered: true,
  });
});

test('commitmentOf: zero ciphertext hash is not delivered even with a blob hash', () => {
  const zero = `0x${'0'.repeat(64)}` as const;
  const blob = `0x01${'8b'.repeat(31)}` as const;
  assert.deepEqual(commitmentOf({ responseCiphertextHash: zero, responseBlobHash: blob }), {
    commitment: zero,
    delivered: false,
  });
});

test('answerFetcher returns the given string', async () => {
  assert.equal(await answerFetcher('hello')('1'), 'hello');
});
