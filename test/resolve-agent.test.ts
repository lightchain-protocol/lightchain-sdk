import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type Address, stringToHex, zeroAddress } from 'viem';
import {
  AgentUnavailable,
  AgentsNotDeployed,
  CardFetchError,
  CardMismatch,
  chainReader,
  defaultResolveDeps,
  resolveAgent,
  type ResolveDeps,
} from '../src/agents.ts';
import { networks } from '../src/networks.ts';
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

function deps(
  over: {
    live?: Partial<LiveState>;
    agent?: Address;
    served?: (c: object) => unknown;
    /** Older chain state by block, for manifest(agent, block). */
    history?: Record<string, Partial<LiveState>>;
    head?: bigint;
    /** With several RPCs, the highest head; the agreed one is `head`. */
    highest?: bigint;
    manifestBlocks?: (bigint | undefined)[];
    resolveBlocks?: (bigint | undefined)[];
    headCalls?: { n: number };
  } = {},
): ResolveDeps {
  const live = { ...baseLive, ...over.live };
  const head = over.head ?? 1000n;
  const card = renderCard({ label: 'atlas', profile, liveState: live, agentsDomain: 'agents.test' });
  const reader: ResolveDeps['reader'] = {
    resolve: async (_label, block) => {
      over.resolveBlocks?.push(block);
      return { owner: OWNER, agent: over.agent ?? AGENT };
    },
    manifest: async (_agent, block) => {
      over.manifestBlocks?.push(block);
      if (block === undefined || block === head) return { profile, live };
      const old = over.history?.[block.toString()];
      if (!old) throw new Error(`no state at block ${block}`);
      return { profile, live: { ...baseLive, ...old } };
    },
    blockNumber: async () => {
      if (over.headCalls) over.headCalls.n++;
      return head;
    },
  };
  if (over.highest !== undefined) {
    const highest = over.highest;
    reader.heads = async () => {
      if (over.headCalls) over.headCalls.n++;
      return { agreed: head, highest };
    };
  }
  return {
    chainId: 8200,
    reader,
    fetchCard: async () => (over.served ? over.served(card) : card),
    endpointFor: (label) => `https://${label}.agents.test`,
    agentsDomain: 'agents.test',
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

test('an upper-case name resolves', async () => {
  const agent = await resolveAgent('Atlas.LCAI', deps());
  assert.equal(agent.name, 'atlas.lcai');
  assert.equal(agent.endpoint, 'https://atlas.agents.test');
});

const meta = (block: string, extra: Record<string, unknown> = {}) => ({
  'ai.lightchain/agent': AGENT.toUpperCase().replace('0X', '0x'),
  'ai.lightchain/chainId': 8200,
  'ai.lightchain/block': block,
  ...extra,
});
const olderCard = (block: string) => ({
  ...renderCard({ label: 'atlas', profile, liveState: { ...baseLive, profileVersion: 0 }, agentsDomain: 'agents.test' }),
  _meta: meta(block),
});

test('a stale card within the window is accepted, and the Agent uses the latest state', async () => {
  const blocks: (bigint | undefined)[] = [];
  const agent = await resolveAgent(
    'atlas',
    deps({
      live: { spentToday: 3n },
      history: { '990': { profileVersion: 0 } },
      head: 1000n,
      manifestBlocks: blocks,
      served: () => olderCard('990'),
    }),
  );
  assert.deepEqual(blocks, [1000n, 990n]);
  assert.equal(agent.live.profileVersion, 1);
  assert.equal(agent.live.spentToday, 3n);
});

test('resolve and manifest are read at one block, taken once', async () => {
  const resolveBlocks: (bigint | undefined)[] = [];
  const manifestBlocks: (bigint | undefined)[] = [];
  const headCalls = { n: 0 };
  await resolveAgent('atlas', deps({ head: 1000n, resolveBlocks, manifestBlocks, headCalls }));
  assert.deepEqual(resolveBlocks, [1000n]);
  assert.deepEqual(manifestBlocks, [1000n]);
  assert.equal(headCalls.n, 1);

  // With several RPCs: the agreed head, from one heads() call.
  const many = { resolveBlocks: [] as (bigint | undefined)[], manifestBlocks: [] as (bigint | undefined)[], headCalls: { n: 0 } };
  await resolveAgent('atlas', deps({ head: 1000n, highest: 1004n, ...many }));
  assert.deepEqual(many.resolveBlocks, [1000n]);
  assert.deepEqual(many.manifestBlocks, [1000n]);
  assert.equal(many.headCalls.n, 1);
});

test('several RPCs: a card from a block above the agreed head but not above the highest is read at its block', async () => {
  const blocks: (bigint | undefined)[] = [];
  const agent = await resolveAgent(
    'atlas',
    deps({ head: 1000n, highest: 1005n, history: { '1003': { profileVersion: 0 } }, manifestBlocks: blocks, served: () => olderCard('1003') }),
  );
  assert.deepEqual(blocks, [1000n, 1003n]);
  assert.equal(agent.live.profileVersion, 1, 'the Agent is the agreed state');
  // ... and at the highest head itself.
  await resolveAgent('atlas', deps({ head: 1000n, highest: 1005n, history: { '1005': { profileVersion: 0 } }, served: () => olderCard('1005') }));
});

test('a card from a block above the highest head is a CardMismatch', async () => {
  await assert.rejects(
    resolveAgent('atlas', deps({ head: 1000n, highest: 1005n, history: { '1006': { profileVersion: 0 } }, served: () => olderCard('1006') })),
    CardMismatch,
  );
  // With one RPC the agreed head is the highest.
  await assert.rejects(
    resolveAgent('atlas', deps({ head: 1000n, history: { '1001': { profileVersion: 0 } }, served: () => olderCard('1001') })),
    CardMismatch,
  );
});

test('a stale card is refused when the current state is paused', async () => {
  await assert.rejects(
    resolveAgent(
      'atlas',
      deps({ live: { paused: true }, history: { '990': { profileVersion: 0 } }, served: () => olderCard('990') }),
    ),
    AgentUnavailable,
  );
});

test('a stale card outside the window is a CardMismatch', async () => {
  await assert.rejects(
    resolveAgent('atlas', deps({ head: 1000n, history: { '900': { profileVersion: 0 } }, served: () => olderCard('900') })),
    CardMismatch,
  );
  // the window is configurable
  const d = deps({ head: 1000n, history: { '900': { profileVersion: 0 } }, served: () => olderCard('900') });
  await resolveAgent('atlas', { ...d, maxCardStaleBlocks: 100n });
});

test('a card claiming an old block that does not match chain at that block is a CardMismatch', async () => {
  await assert.rejects(
    resolveAgent('atlas', deps({ history: { '990': { profileVersion: 7 } }, served: () => olderCard('990') })),
    CardMismatch,
  );
});

test('a served card with no block in _meta and a different body is a CardMismatch', async () => {
  await assert.rejects(
    resolveAgent('atlas', deps({ served: (c) => ({ ...c, version: '0', _meta: { 'ai.lightchain/chainId': 8200 } }) })),
    CardMismatch,
  );
});

test('served _meta naming another agent is a CardMismatch', async () => {
  await assert.rejects(
    resolveAgent(
      'atlas',
      deps({ served: (c) => ({ ...c, _meta: meta('1000', { 'ai.lightchain/agent': OWNER }) }) }),
    ),
    CardMismatch,
  );
});

test('served _meta naming another chain is a CardMismatch', async () => {
  await assert.rejects(
    resolveAgent('atlas', deps({ served: (c) => ({ ...c, _meta: meta('1000', { 'ai.lightchain/chainId': 9200 }) }) })),
    CardMismatch,
  );
});

test('served _meta matching agent and chain is accepted', async () => {
  const agent = await resolveAgent('atlas', deps({ served: (c) => ({ ...c, _meta: meta('1000') }) }));
  assert.equal(agent.address, AGENT);
});

test('a non-ok card fetch is a CardFetchError; the fetch is uncached', async () => {
  const seen: { url: string; init?: RequestInit }[] = [];
  const fakeFetch = (async (url: string, init?: RequestInit) => {
    seen.push({ url, init });
    return new Response('nope', { status: 503 });
  }) as typeof fetch;
  const d = defaultResolveDeps(networks.testnet, undefined, { fetch: fakeFetch });
  await assert.rejects(
    d.fetchCard('https://atlas.agents.test'),
    (e: unknown) => e instanceof CardFetchError && e.status === 503,
  );
  assert.match(seen[0].url, /^https:\/\/atlas\.agents\.test\/\.well-known\/agent-card\.json\?t=\d+$/);
  assert.equal(seen[0].init?.cache, 'no-store');
});

test('defaultResolveDeps fills chainId and agentsDomain', () => {
  const d = defaultResolveDeps(networks.testnet);
  assert.equal(d.chainId, 8200);
  assert.equal(d.agentsDomain, networks.testnet.agentsDomain);
});

test('the rendered card the served one is checked against lists the A2A interface', async () => {
  await assert.rejects(
    resolveAgent('atlas', deps({ served: (c) => ({ ...c, supportedInterfaces: [] }) })),
    CardMismatch,
  );
});

test('mainnet (no AgentRegistry) is AgentsNotDeployed', () => {
  assert.throws(() => defaultResolveDeps(networks.mainnet), AgentsNotDeployed);
  assert.throws(() => chainReader(networks.mainnet), AgentsNotDeployed);
  assert.throws(
    () => chainReader({ ...networks.testnet, agentRegistry: '0x0000000000000000000000000000000000000000' }),
    /9200|8200/,
  );
  assert.throws(() => defaultResolveDeps({ ...networks.testnet, agentsDomain: undefined }), AgentsNotDeployed);
});
