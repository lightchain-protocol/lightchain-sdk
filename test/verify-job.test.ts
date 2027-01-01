import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type Address, type Hex, keccak256, stringToHex, toHex } from 'viem';
import {
  type Agent,
  answerFetcher,
  type CallResult,
  hashAnswer,
  type JobFacts,
  JobNotDelivered,
  type VerifyDeps,
  verifyCall,
  verifyJob,
} from '../src/agents.ts';
import { networks } from '../src/networks.ts';

const AGENT = '0x32bFeB5A2e1e0540A62d5010EeFE44F66dc1cEb9' as Address;
const OTHER = '0x00000000000000000000000000000000000000aa' as Address;
const WORKER = '0x00000000000000000000000000000000000000bb' as Address;
const MODEL = `0x${'11'.repeat(32)}` as Hex;
const R = JSON.stringify({ answer: 'the answer', valid: false });
const ZERO = `0x${'0'.repeat(64)}` as Hex;

function facts(over: Partial<JobFacts> = {}): JobFacts {
  return {
    commitment: keccak256(toHex(R)),
    state: 2,
    sessionId: 7n,
    worker: WORKER,
    sessionUser: AGENT,
    sessionModelId: MODEL,
    submitBlockNumber: 100n,
    ...over,
  };
}
function deps(f: JobFacts, r = R): VerifyDeps {
  return { getJobFacts: async () => f, fetchR: async () => r };
}
const expectAll = { agent: AGENT, modelId: MODEL, sessionId: '7', worker: WORKER };

test('C3: hashAnswer of a hex-looking r equals keccak256(toHex(r))', () => {
  assert.equal(hashAnswer('0x6869'), keccak256(toHex('0x6869')));
  assert.equal(hashAnswer(R), keccak256(toHex(R)));
});

test("C3: '0x'+hex(R) does not match a commitment of R", async () => {
  const forged = stringToHex(R);
  assert.notEqual(hashAnswer(forged), keccak256(toHex(R)));
  const res = await verifyJob('1', deps(facts(), forged), expectAll);
  assert.equal(res.match, false);
  assert.ok(res.reasons.includes('answer hash mismatch'));
});

test('clean happy path matches with no reasons', async () => {
  const res = await verifyJob('1', deps(facts()), expectAll);
  assert.equal(res.match, true);
  assert.deepEqual(res.reasons, []);
  assert.equal(res.state, 2);
  assert.equal(res.computed, keccak256(toHex(R)));
});

test('state 6 (Released) is a clean delivery; commitment compare is case-insensitive', async () => {
  const c = keccak256(toHex(R)).toUpperCase().replace('0X', '0x') as Hex;
  const res = await verifyJob('1', deps(facts({ state: 6, commitment: c })), {
    ...expectAll,
    agent: AGENT.toLowerCase() as Address,
  });
  assert.equal(res.match, true);
});

test('tampered r fails closed', async () => {
  const res = await verifyJob('1', deps(facts(), 'tampered'), expectAll);
  assert.equal(res.match, false);
  assert.deepEqual(res.reasons, ['answer hash mismatch']);
});

test("C2: a replayed job from another agent's session does not match", async () => {
  const res = await verifyJob('1', deps(facts({ sessionUser: OTHER })), expectAll);
  assert.equal(res.match, false);
  assert.deepEqual(res.reasons, [`job session belongs to ${OTHER}, not ${AGENT}`]);
});

test('wrong worker, sessionId and modelId each add a reason', async () => {
  const res = await verifyJob(
    '1',
    deps(facts({ worker: OTHER, sessionId: 8n, sessionModelId: `0x${'22'.repeat(32)}` })),
    expectAll,
  );
  assert.equal(res.match, false);
  assert.equal(res.reasons.length, 3);
  assert.ok(res.reasons.some((r) => /worker/.test(r)));
  assert.ok(res.reasons.some((r) => /session id/.test(r)));
  assert.ok(res.reasons.some((r) => /model/.test(r)));
});

for (const state of [0, 1]) {
  test(`state ${state} throws JobNotDelivered`, async () => {
    await assert.rejects(verifyJob('1', deps(facts({ state })), expectAll), JobNotDelivered);
  });
}

test('state 3 (TimedOut) does not match and does not throw, even with no commitment', async () => {
  for (const commitment of [ZERO, keccak256(toHex(R))]) {
    const res = await verifyJob('1', deps(facts({ state: 3, commitment })), expectAll);
    assert.equal(res.match, false);
    assert.deepEqual(res.reasons, ['job timed out']);
    assert.equal(res.state, 3);
  }
});

test('submittedAtOrAfterBlock: a job submitted before the call does not match', async () => {
  const before = await verifyJob('1', deps(facts({ submitBlockNumber: 99n })), { ...expectAll, submittedAtOrAfterBlock: 100n });
  assert.equal(before.match, false);
  assert.deepEqual(before.reasons, ['job was submitted before this call']);
  const at = await verifyJob('1', deps(facts({ submitBlockNumber: 100n })), { ...expectAll, submittedAtOrAfterBlock: 100n });
  assert.equal(at.match, true);
});

test('zero commitment throws JobNotDelivered', async () => {
  await assert.rejects(verifyJob('1', deps(facts({ commitment: ZERO })), expectAll), JobNotDelivered);
});

test('state 4 (Disputed) does not match', async () => {
  const res = await verifyJob('1', deps(facts({ state: 4 })), expectAll);
  assert.equal(res.match, false);
  assert.deepEqual(res.reasons, ['job state 4 is not a clean delivery']);
});

test('answerFetcher returns the given string', async () => {
  assert.equal(await answerFetcher('hello')('1'), 'hello');
});

const agent = { address: AGENT, name: 'atlas.lcai', endpoint: 'https://x', tools: [], live: { modelId: MODEL } } as unknown as Agent;
function callResult(over: Partial<CallResult> = {}): CallResult {
  return {
    answer: 'the answer',
    valid: false,
    r: R,
    agent: AGENT,
    tool: 'summarise',
    chainId: networks.testnet.chainId,
    job: { job_id: '42', session_id: '7', tx_hash: '0x01', worker: WORKER },
    ...over,
  } as CallResult;
}

test('verifyCall wires expect from the agent and receipt', async () => {
  const seen: string[] = [];
  const getJobFacts = async (id: string) => {
    seen.push(id);
    return facts();
  };
  const ok = await verifyCall(agent, callResult(), networks.testnet, undefined, { getJobFacts });
  assert.deepEqual(seen, ['42']);
  assert.equal(ok.match, true);
  assert.deepEqual(ok.reasons, []);

  const replay = await verifyCall(agent, callResult(), networks.testnet, undefined, {
    getJobFacts: async () => facts({ sessionUser: OTHER }),
  });
  assert.equal(replay.match, false);

  const wrongWorker = await verifyCall(agent, callResult(), networks.testnet, undefined, {
    getJobFacts: async () => facts({ worker: OTHER }),
  });
  assert.equal(wrongWorker.match, false);

  const wrongModel = await verifyCall(
    { ...agent, live: { ...agent.live, modelId: `0x${'33'.repeat(32)}` } } as Agent,
    callResult(),
    networks.testnet,
    undefined,
    { getJobFacts },
  );
  assert.equal(wrongModel.match, false);

  const wrongSession = await verifyCall(
    agent,
    callResult({ job: { job_id: '42', session_id: '9', tx_hash: '0x01', worker: WORKER } }),
    networks.testnet,
    undefined,
    { getJobFacts },
  );
  assert.equal(wrongSession.match, false);

  const wrongR = await verifyCall(agent, callResult({ r: 'x' }), networks.testnet, undefined, { getJobFacts });
  assert.equal(wrongR.match, false);
});

test('verifyCall flags a receipt naming another agent or chain', async () => {
  const getJobFacts = async () => facts();
  const a = await verifyCall(agent, callResult({ agent: OTHER }), networks.testnet, undefined, { getJobFacts });
  assert.equal(a.match, false);
  assert.ok(a.reasons.some((r) => /receipt/.test(r)));
  const c = await verifyCall(agent, callResult({ chainId: 1 }), networks.testnet, undefined, { getJobFacts });
  assert.equal(c.match, false);
  assert.ok(c.reasons.some((r) => /chain/.test(r)));
});

test('verifyCall does not retry a timed-out job', async () => {
  let n = 0;
  const res = await verifyCall(agent, callResult(), networks.testnet, undefined, {
    getJobFacts: async () => {
      n++;
      return facts({ state: 3, commitment: ZERO });
    },
    sleep: async () => assert.fail('no retry'),
  });
  assert.equal(n, 1);
  assert.equal(res.match, false);
  assert.deepEqual(res.reasons, ['job timed out']);
});

test('verifyCall bounds replay by the call\'s startBlock when it has one', async () => {
  const getJobFacts = async () => facts({ submitBlockNumber: 100n });
  const late = await verifyCall(agent, callResult({ startBlock: 101n }), networks.testnet, undefined, { getJobFacts });
  assert.equal(late.match, false);
  assert.ok(late.reasons.includes('job was submitted before this call'));
  const ok = await verifyCall(agent, callResult({ startBlock: 100n }), networks.testnet, undefined, { getJobFacts });
  assert.equal(ok.match, true);
  const none = await verifyCall(agent, callResult(), networks.testnet, undefined, { getJobFacts });
  assert.equal(none.match, true);
});

test('verifyCall retries JobNotDelivered, then rethrows after 12 tries', async () => {
  let n = 0;
  const sleeps: number[] = [];
  const sleep = async (ms: number) => {
    sleeps.push(ms);
  };
  const res = await verifyCall(agent, callResult(), networks.testnet, undefined, {
    getJobFacts: async () => (++n < 3 ? facts({ state: 1 }) : facts()),
    sleep,
  });
  assert.equal(res.match, true);
  assert.deepEqual(sleeps, [5000, 5000]);

  n = 0;
  await assert.rejects(
    verifyCall(agent, callResult(), networks.testnet, undefined, {
      getJobFacts: async () => {
        n++;
        return facts({ state: 0 });
      },
      sleep,
    }),
    JobNotDelivered,
  );
  assert.equal(n, 12);
});
