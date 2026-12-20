import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type Agent, AgentCallError, callAgent, InvalidArguments } from '../src/agents.ts';

const agent = {
  address: '0x0000000000000000000000000000000000000001',
  name: 'atlas',
  endpoint: 'https://atlas.agents.testnet.lightchain.ai',
  tools: [
    {
      id: 'summarise',
      name: 'S',
      description: 'x',
      inputSchema: { type: 'object', required: ['text'], properties: { text: { type: 'string' } } },
      params: { numCtx: 0, numPredict: 0 },
    },
  ],
  live: 'live',
} as unknown as Agent;

function fake(res: unknown) {
  const calls: unknown[][] = [];
  const f = (async (...a: unknown[]) => {
    calls.push(a);
    return res;
  }) as unknown as typeof fetch;
  return { f, calls };
}

test('unknown tool id rejects', async () => {
  const { f } = fake({});
  await assert.rejects(callAgent(agent, 'nope', {}, { fetch: f }), /unknown tool/);
});

test('missing required arg rejects without fetching', async () => {
  const { f, calls } = fake({});
  await assert.rejects(callAgent(agent, 'summarise', {}, { fetch: f }), InvalidArguments);
  assert.equal(calls.length, 0);
});

test('happy path', async () => {
  const { f, calls } = fake({
    ok: true,
    json: async () => ({
      output: 'a summary',
      valid: true,
      r: '...',
      receipt: { jobId: '0xjob', sessionId: '0xsess', txHash: '0xtx', worker: '0xwrk' },
    }),
  });
  const r = await callAgent(agent, 'summarise', { text: 'hello' }, { fetch: f });
  assert.equal(r.output, 'a summary');
  assert.equal(r.r, '...');
  assert.equal(r.job.job_id, '0xjob');
  assert.equal(r.job.tx_hash, '0xtx');
  assert.equal(calls[0][0], 'https://atlas.agents.testnet.lightchain.ai/v1/call/summarise');
});

test('gateway error', async () => {
  const { f } = fake({ ok: false, status: 409, json: async () => ({ error: 'agent_paused', retryable: false }) });
  await assert.rejects(callAgent(agent, 'summarise', { text: 'a' }, { fetch: f }), (e: unknown) => {
    assert.ok(e instanceof AgentCallError);
    assert.equal(e.status, 409);
    return true;
  });
});
