import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hashAnswer, JobNotDelivered, verifyJob } from '../src/agents.ts';

test('match when the answer hashes to the commitment', async () => {
  const res = await verifyJob('1', {
    getCommitment: async () => ({ responseBlobHash: hashAnswer('the answer'), delivered: true }),
    fetchR: async () => 'the answer',
  });
  assert.equal(res.match, true);
  assert.equal(res.delivered, true);
});

test('mismatch fails closed', async () => {
  const res = await verifyJob('1', {
    getCommitment: async () => ({ responseBlobHash: hashAnswer('the answer'), delivered: true }),
    fetchR: async () => 'tampered',
  });
  assert.equal(res.match, false);
});

test('not delivered rejects with JobNotDelivered', async () => {
  await assert.rejects(
    verifyJob('1', {
      getCommitment: async () => ({ responseBlobHash: `0x${'0'.repeat(64)}`, delivered: false }),
      fetchR: async () => 'x',
    }),
    JobNotDelivered,
  );
});
