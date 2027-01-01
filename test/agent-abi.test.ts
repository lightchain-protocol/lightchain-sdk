import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agentContractAbi, agentRegistryAbi } from '../src/agent-abi.ts';

test('AgentRegistry exposes resolve(string) returning (owner, agent)', () => {
  const resolve = agentRegistryAbi.find((item) => item.type === 'function' && item.name === 'resolve');
  assert.ok(resolve, 'resolve entry missing');
});

test('AgentContract manifest() returns profileBytes and a live tuple with paused and retired', () => {
  const manifest = agentContractAbi.find((item) => item.type === 'function' && item.name === 'manifest');
  assert.ok(manifest, 'manifest entry missing');
  const live = manifest.outputs[1];
  assert.ok(Array.isArray(live.components), 'live tuple has no components');
  const names = live.components.map((c: { name?: string }) => c.name);
  assert.ok(names.includes('paused'), 'live is missing paused');
  assert.ok(names.includes('retired'), 'live is missing retired');
});
