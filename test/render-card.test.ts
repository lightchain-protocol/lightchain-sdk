import assert from 'node:assert/strict';
import { test } from 'node:test';
import { stringToHex } from 'viem';
import { cardsEqual, renderCard, toolsOf, type LiveState } from '../src/render-card.ts';

const profile = stringToHex(
  JSON.stringify({
    description: 'A test agent',
    lightchain: {
      tools: [
        {
          id: 'summarise',
          name: 'Summarise',
          description: 'Summarises text',
          inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
        },
      ],
    },
  }),
);

const liveState: LiveState = {
  owner: '0x0000000000000000000000000000000000000001',
  modelId: '0x00',
  registryBalance: 0n,
  paused: false,
  retired: false,
  profileVersion: 1,
  profileHash: '0x00',
  policy: { dailyCap: 0n },
  spentToday: 0n,
};

const card = renderCard({ label: 'alice', profile, liveState, agentsDomain: 'agents.testnet.lightchain.ai' });

test('renderCard renders name, version and skills from the profile', () => {
  assert.equal(card.name, 'alice.lcai');
  assert.equal(card.version, '1');
  assert.ok(card.skills.some((s) => s.id === 'summarise'));
  assert.equal(toolsOf(profile)[0]?.id, 'summarise');
});

test('renderCard lists the A2A interface at the agent host', () => {
  assert.deepEqual(card.supportedInterfaces, [
    { url: 'https://alice.agents.testnet.lightchain.ai/a2a', protocolBinding: 'JSONRPC', protocolVersion: '1.0' },
  ]);
  // Key order is irrelevant to cardsEqual: a gateway may serve the entry in any order.
  const reordered = {
    ...card,
    supportedInterfaces: [{ protocolVersion: '1.0', protocolBinding: 'JSONRPC', url: 'https://alice.agents.testnet.lightchain.ai/a2a' }],
  };
  assert.equal(cardsEqual(card, reordered), true);
  assert.equal(cardsEqual(card, { ...card, supportedInterfaces: [] }), false);
});

test('cardsEqual ignores signatures and _meta', () => {
  assert.equal(cardsEqual(card, { ...card, signatures: [{}], _meta: { x: 1 } }), true);
});

test('cardsEqual detects a changed field', () => {
  assert.equal(cardsEqual(card, { ...card, name: 'evil.lcai' }), false);
});
