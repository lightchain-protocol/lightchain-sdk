import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type Agent, AgentCallError, callAgent, callDeps, InvalidArguments } from '../src/agents.ts';
import { Lightchain } from '../src/client.ts';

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

const R = JSON.stringify({ output: { summary: 'a summary' }, valid: true });
const receipt = {
  agent: '0x0000000000000000000000000000000000000001',
  tool: 'summarise',
  chainId: 8200,
  jobId: '42',
  sessionId: '7',
  txHash: '0xtx',
  worker: '0xwrk',
};
function ok(body: unknown, status = 200) {
  return fake({ ok: true, status, json: async () => body });
}
function rejectsWith(p: Promise<unknown>, status: number, error?: string) {
  return assert.rejects(p, (e: unknown) => {
    assert.ok(e instanceof AgentCallError, `expected AgentCallError, got ${e}`);
    assert.equal(e.status, status);
    if (error) assert.deepEqual(e.body, { error });
    return true;
  });
}

test('happy path: output/answer/valid are derived from r; receipt kept', async () => {
  const { f, calls } = ok({ output: { summary: 'a summary' }, valid: true, r: R, receipt });
  const r = await callAgent(agent, 'summarise', { text: 'hello' }, { fetch: f });
  assert.deepEqual(r.output, { summary: 'a summary' });
  assert.equal(r.answer, undefined);
  assert.equal(r.valid, true);
  assert.equal(r.r, R);
  assert.equal(r.job.job_id, '42');
  assert.equal(r.job.session_id, '7');
  assert.equal(r.job.tx_hash, '0xtx');
  assert.equal(r.job.worker, '0xwrk');
  assert.equal(r.agent, receipt.agent);
  assert.equal(r.tool, 'summarise');
  assert.equal(r.chainId, 8200);
  assert.equal(calls[0][0], 'https://atlas.agents.testnet.lightchain.ai/v1/call/summarise');
});

test('with a blockNumber seam, the block before the call is recorded as startBlock', async () => {
  const order: string[] = [];
  const f = (async () => {
    order.push('fetch');
    return { ok: true, status: 200, json: async () => ({ r: R, receipt }) };
  }) as unknown as typeof fetch;
  const blockNumber = async () => {
    order.push('blockNumber');
    return 123n;
  };
  const r = await callAgent(agent, 'summarise', { text: 'a' }, { fetch: f, blockNumber });
  assert.equal(r.startBlock, 123n);
  assert.deepEqual(order, ['blockNumber', 'fetch']);

  const { f: plain } = ok({ r: R, receipt });
  const without = await callAgent(agent, 'summarise', { text: 'a' }, { fetch: plain });
  assert.equal('startBlock' in without, false);
});

test('gateway error', async () => {
  const { f } = fake({ ok: false, status: 409, json: async () => ({ error: 'agent_paused', retryable: false }) });
  await assert.rejects(callAgent(agent, 'summarise', { text: 'a' }, { fetch: f }), (e: unknown) => {
    assert.ok(e instanceof AgentCallError);
    assert.equal(e.status, 409);
    return true;
  });
});

test('text answer is derived from r even when the body omits it', async () => {
  const { f } = ok({ r: JSON.stringify({ answer: 'hi', valid: false }), receipt });
  const r = await callAgent(agent, 'summarise', { text: 'a' }, { fetch: f });
  assert.equal(r.answer, 'hi');
  assert.equal(r.output, undefined);
  assert.equal(r.valid, false);
});

test('C1: forged output with an honest r is rejected', async () => {
  const { f } = ok({ output: { summary: 'FORGED' }, valid: true, r: R, receipt });
  await rejectsWith(callAgent(agent, 'summarise', { text: 'a' }, { fetch: f }), 200, 'gateway_output_mismatch');
});

test('C1: forged answer with an honest r is rejected', async () => {
  const { f } = ok({ answer: 'FORGED', r: JSON.stringify({ answer: 'real', valid: false }), receipt });
  await rejectsWith(callAgent(agent, 'summarise', { text: 'a' }, { fetch: f }), 200, 'gateway_output_mismatch');
});

test('missing receipt is an AgentCallError', async () => {
  const { f } = ok({ output: { summary: 'a summary' }, valid: true, r: R });
  await rejectsWith(callAgent(agent, 'summarise', { text: 'a' }, { fetch: f }), 200);
});

test('malformed receipt is an AgentCallError', async () => {
  const { f } = ok({ r: R, receipt: { ...receipt, jobId: 42 } });
  await rejectsWith(callAgent(agent, 'summarise', { text: 'a' }, { fetch: f }), 200);
});

test('non-string r is an AgentCallError', async () => {
  const { f } = ok({ r: 5, receipt });
  await rejectsWith(callAgent(agent, 'summarise', { text: 'a' }, { fetch: f }), 200);
});

test('r that is not JSON is an AgentCallError', async () => {
  const { f } = ok({ r: 'not json', receipt });
  await rejectsWith(callAgent(agent, 'summarise', { text: 'a' }, { fetch: f }), 200);
});

test('callDeps(lc, agent): callAgent goes out through the agent-pinned fetch, with no API key', async () => {
  const sent: Request[] = [];
  const lc = new Lightchain({
    network: 'testnet',
    apiKey: 'lcai_test',
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      sent.push(new Request(input, init));
      return Response.json({ r: R, receipt });
    }) as typeof fetch,
  });

  const r = await callAgent(agent, 'summarise', { text: 'a' }, callDeps(lc, agent));

  assert.equal(r.r, R);
  assert.equal(sent[0].url, 'https://atlas.agents.testnet.lightchain.ai/v1/call/summarise');
  assert.equal(sent[0].headers.get('authorization'), null);
});
