import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type Address, stringToHex, zeroAddress } from 'viem';
import { AgentUnavailable, CardMismatch, resolveAgent, type ResolveDeps } from '../src/agents.ts';
import { type LiveState, renderCard } from '../src/render-card.ts';

const AGENT = '0x00000000000000000000000000000000000a71a5' as Address;
const OWNER = '0x00000000000000000000000000000000000000b0' as Address;
const profile = stringToHex(
  JSON.stringify({
    description: 'd',
    lightchain: {
      tools: [{ id: 'summarise', name: 'S', description: 'x', inputSchema: { type: 'object' } }],
    },
  }),
);
const baseLive: LiveState = {
  owner: OWNER,
  modelId: `0x${'11'.repeat(32)}`,
  registryBalance: 1n,
  paused: false,
  retired: false,
  profileVersion: 1,
  profileHash: `0x${'22'.repeat(32)}`,
  policy: { dailyCap: 5n },
  spentToday: 0n,
};

function deps(over: { live?: Partial<LiveState>; agent?: Address; served?: (c: object) => unknown } = {}): ResolveDeps {
  const live = { ...baseLive, ...over.live };
  const card = renderCard({ label: 'atlas', profile, liveState: live });
  return {
    reader: {
      resolve: async () => ({ owner: OWNER, agent: over.agent ?? AGENT }),
      manifest: async () => ({ profile, live }),
    },
    fetchCard: async () => (over.served ? over.served(card) : card),
    endpointFor: (label) => `https://${label}.agents.test`,
  };
}

test('resolves atlas.lcai to a verified agent', async () => {
  const agent = await resolveAgent('atlas.lcai', deps());
  assert.equal(agent.address, AGENT);
  assert.equal(agent.name, 'atlas.lcai');
  assert.equal(agent.endpoint, 'https://atlas.agents.test');
  assert.ok(agent.tools.some((t) => t.id === 'summarise'));
});

test('a paused agent is unavailable', async () => {
  await assert.rejects(resolveAgent('atlas', deps({ live: { paused: true } })), AgentUnavailable);
});

test('a retired agent is unavailable', async () => {
  await assert.rejects(resolveAgent('atlas', deps({ live: { retired: true } })), AgentUnavailable);
});

test('a served card that disagrees with chain is rejected', async () => {
  await assert.rejects(
    resolveAgent('atlas.lcai', deps({ served: (c) => ({ ...c, name: 'evil.lcai' }) })),
    CardMismatch,
  );
});

test('an unregistered name is not found', async () => {
  await assert.rejects(resolveAgent('atlas', deps({ agent: zeroAddress })), /agent not found/);
});

test('an invalid label is rejected', async () => {
  await assert.rejects(resolveAgent('Bad_Name.lcai', deps()), /invalid/);
});
