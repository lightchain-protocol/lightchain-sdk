import assert from 'node:assert/strict';
import { test } from 'node:test';
import { callAgent, defaultResolveDeps, networks, resolveAgent, verifyCall } from '../src/index.ts';

const ATLAS = '0x32bFeB5A2e1e0540A62d5010EeFE44F66dc1cEb9';
const net = networks.testnet;

const live = !!process.env.LIGHTCHAIN_TESTNET || 'set LIGHTCHAIN_TESTNET=1 to run live testnet tests';
const paidCall =
  !(process.env.LIGHTCHAIN_TESTNET && process.env.LIGHTCHAIN_TESTNET_CALL) &&
  'set LIGHTCHAIN_TESTNET=1 and LIGHTCHAIN_TESTNET_CALL=1 to run a real (paid) testnet job';

test('testnet: resolves atlas.lcai', { skip: live === true ? false : live }, async () => {
  const agent = await resolveAgent('atlas.lcai', defaultResolveDeps(net));
  assert.equal(agent.address.toLowerCase(), ATLAS.toLowerCase());
  assert.equal(agent.name, 'atlas.lcai');
  assert.ok(agent.tools.some((t) => t.id === 'summarise'));
  assert.equal(agent.live.paused, false);
});

test('testnet: resolve, call and verify atlas.lcai', { skip: paidCall, timeout: 120_000 }, async () => {
  const agent = await resolveAgent('atlas.lcai', defaultResolveDeps(net));
  const res = await callAgent(
    agent,
    'summarise',
    { text: 'Lightchain is an EVM chain where AI agents are named on chain and their answers are verifiable.' },
    { fetch },
  );
  console.log('job_id', res.job.job_id);
  const v = await verifyCall(agent, res, net);
  assert.deepEqual(v.reasons, []);
  assert.equal(v.match, true);
});
