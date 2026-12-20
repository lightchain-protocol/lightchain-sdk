import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type Address, type Hex, stringToHex } from 'viem';
import { agentReader, jobFactsReader } from '../src/agents.ts';
import { networks } from '../src/networks.ts';
import {
  agreedBlock,
  assertChain,
  type ChainClient,
  canonicalJson,
  type ChainNode,
  DEFAULT_MAX_HEAD_DISTANCE,
  RpcDisagreement,
  readAll,
  WrongChain,
} from '../src/quorum.ts';

type Read = { functionName: string; args?: readonly unknown[]; blockNumber?: bigint };

/** A fake RPC node: a chain id, a head, and an answer per read; records the block of every read. */
function node(
  url: string,
  o: { chainId?: number; head?: bigint | (() => bigint); read?: (r: Read) => unknown } = {},
): ChainNode & { reads: Read[] } {
  const reads: Read[] = [];
  const client: ChainClient = {
    getChainId: async () => o.chainId ?? 8200,
    getBlockNumber: async () => (typeof o.head === 'function' ? o.head() : (o.head ?? 100n)),
    readContract: async (r) => {
      reads.push({ functionName: r.functionName, args: r.args, blockNumber: r.blockNumber });
      return o.read ? o.read(r) : null;
    },
  };
  return { url, client, reads };
}

test('assertChain passes when every node is on the chain', async () => {
  await assertChain([node('a'), node('b')], 8200);
});

test('assertChain throws WrongChain when any node is on another chain', async () => {
  await assert.rejects(assertChain([node('a'), node('b', { chainId: 9200 })], 8200), WrongChain);
});

test('agreedBlock is the lowest head', async () => {
  assert.equal(await agreedBlock([node('a', { head: 110n }), node('b', { head: 100n })], 32n), 100n);
});

test('agreedBlock throws RpcDisagreement when heads are too far apart', async () => {
  await assert.rejects(
    agreedBlock([node('a', { head: 200n }), node('b', { head: 100n })], 32n),
    (e: unknown) => e instanceof RpcDisagreement && /heads too far apart/.test(e.message),
  );
});

test('the default head distance is 8 blocks', async () => {
  assert.equal(DEFAULT_MAX_HEAD_DISTANCE, 8n);
  assert.equal(await agreedBlock([node('a', { head: 108n }), node('b', { head: 100n })]), 100n);
  await assert.rejects(agreedBlock([node('a', { head: 109n }), node('b', { head: 100n })]), RpcDisagreement);
});

test('readAll reads every node at the block and returns the agreed result', async () => {
  const a = node('a', { read: () => [1n, 'x'] });
  const b = node('b', { read: () => [1n, 'x'] });
  const out = await readAll([a, b], 100n, (c, blockNumber) =>
    c.readContract({ address: '0x0', abi: [], functionName: 'f', blockNumber }),
  );
  assert.deepEqual(out, [1n, 'x']);
  assert.deepEqual(
    [a, b].map((n) => n.reads[0].blockNumber),
    [100n, 100n],
  );
});

test('readAll throws RpcDisagreement naming the call when results differ', async () => {
  const a = node('a', { read: () => ({ v: 1n }) });
  const b = node('b', { read: () => ({ v: 2n }) });
  await assert.rejects(
    readAll([a, b], 100n, (c, blockNumber) => c.readContract({ address: '0x0', abi: [], functionName: 'f', blockNumber }), 'getJob'),
    (e: unknown) => e instanceof RpcDisagreement && /getJob/.test(e.message),
  );
});

test('canonicalJson is bigint-safe and key-order independent', () => {
  assert.equal(canonicalJson({ b: 1n, a: [true] }), canonicalJson({ a: [true], b: 1n }));
  assert.notEqual(canonicalJson({ a: 1n }), canonicalJson({ a: 1 }));
  assert.notEqual(canonicalJson({ a: 1n }), canonicalJson({ a: '1' }));
});

// ---- agent reader over fake nodes ----

const AGENT = '0x00000000000000000000000000000000000a71a5' as Address;
const OWNER = '0x00000000000000000000000000000000000000b0' as Address;
const PROFILE = stringToHex('{"description":"d"}');
const liveStruct = (paused = false) => ({
  owner: OWNER,
  guardian: OWNER,
  modelId: `0x${'11'.repeat(32)}` as Hex,
  balance: 0n,
  registryBalance: 1n,
  paused,
  retired: false,
  profileVersion: 1,
  profileHash: `0x${'22'.repeat(32)}` as Hex,
  policy: { dailyCap: 5n, deliveryBounty: 0n, tickInterval: 0, tickBounty: 0n },
  lastTick: 0n,
  spentToday: 0n,
});
const agentChain =
  (paused = false) =>
  (r: Read) =>
    r.functionName === 'resolve' ? [OWNER, AGENT] : [PROFILE, liveStruct(paused)];

test('2-RPC agent reader: every read happens on both nodes at the agreed block', async () => {
  const a = node('a', { head: 105n, read: agentChain() });
  const b = node('b', { head: 100n, read: agentChain() });
  const reader = agentReader(networks.testnet, [a, b]);
  assert.deepEqual(await reader.resolve('atlas'), { owner: OWNER, agent: AGENT });
  const m = await reader.manifest(AGENT);
  assert.equal(m.profile, PROFILE);
  assert.equal(m.live.paused, false);
  assert.equal(await reader.blockNumber(), 100n);
  for (const n of [a, b]) assert.deepEqual(n.reads.map((r) => r.blockNumber), [100n, 100n]);
});

test('2-RPC agent reader: an explicit block is read on every node', async () => {
  const a = node('a', { head: 105n, read: agentChain() });
  const b = node('b', { head: 100n, read: agentChain() });
  await agentReader(networks.testnet, [a, b]).manifest(AGENT, 90n);
  assert.deepEqual([a.reads[0].blockNumber, b.reads[0].blockNumber], [90n, 90n]);
});

test('2-RPC agent reader: differing results are an RpcDisagreement', async () => {
  const a = node('a', { read: agentChain(false) });
  const b = node('b', { read: agentChain(true) });
  await assert.rejects(agentReader(networks.testnet, [a, b]).manifest(AGENT), RpcDisagreement);
});

test('2-RPC agent reader: heads too far apart is an RpcDisagreement', async () => {
  const a = node('a', { head: 200n, read: agentChain() });
  const b = node('b', { head: 100n, read: agentChain() });
  await assert.rejects(agentReader(networks.testnet, [a, b]).resolve('atlas'), RpcDisagreement);
  // configurable
  await agentReader(networks.testnet, [a, b], { maxHeadDistance: 100n }).resolve('atlas');
});

test('2-RPC agent reader: heads() gives the agreed and the highest head', async () => {
  const reader = agentReader(networks.testnet, [node('a', { head: 105n }), node('b', { head: 100n })]);
  assert.deepEqual(await reader.heads!(), { agreed: 100n, highest: 105n });
  const solo = agentReader(networks.testnet, [node('s', { head: 100n })]);
  assert.deepEqual(await solo.heads!(), { agreed: 100n, highest: 100n });
});

test('2-RPC agent reader: a read above the agreed block waits until every node has it', async () => {
  let bHead = 100n;
  const a = node('a', { head: 103n, read: agentChain() });
  const b = node('b', { head: () => bHead, read: agentChain() });
  const reader = agentReader(networks.testnet, [a, b], { pollIntervalMs: 1 });
  assert.equal(await reader.blockNumber(), 100n);
  setTimeout(() => {
    bHead = 103n;
  }, 20);
  await reader.manifest(AGENT, 103n);
  assert.deepEqual([a.reads[0].blockNumber, b.reads[0].blockNumber], [103n, 103n]);
  assert.equal(bHead, 103n, 'read only once b had the block');
});

test('2-RPC agent reader: a node that never reaches the block is an RpcDisagreement', async () => {
  const a = node('a', { head: 103n, read: agentChain() });
  const b = node('b', { head: 100n, read: agentChain() });
  const reader = agentReader(networks.testnet, [a, b], { pollIntervalMs: 1, waitTimeoutMs: 20 });
  await assert.rejects(reader.manifest(AGENT, 103n), (e: unknown) => e instanceof RpcDisagreement && /103/.test(e.message));
  assert.equal(a.reads.length + b.reads.length, 0);
});

test('agent reader: a node on the wrong chain is refused before any read', async () => {
  const a = node('a', { read: agentChain() });
  const b = node('b', { chainId: 1, read: agentChain() });
  await assert.rejects(agentReader(networks.testnet, [a, b]).resolve('atlas'), WrongChain);
  assert.equal(a.reads.length + b.reads.length, 0);
  const solo = node('s', { chainId: 1, read: agentChain() });
  await assert.rejects(agentReader(networks.testnet, [solo]).resolve('atlas'), WrongChain);
});

test('1-RPC agent reader reads at latest', async () => {
  const a = node('a', { head: 100n, read: agentChain() });
  const reader = agentReader(networks.testnet, [a]);
  await reader.resolve('atlas');
  await reader.manifest(AGENT);
  assert.deepEqual(a.reads.map((r) => r.blockNumber), [undefined, undefined]);
  assert.equal(await reader.blockNumber(), 100n);
});

// ---- job facts over fake nodes ----

const job = (worker: Address) => ({
  sessionId: 7n,
  worker,
  state: 2,
  responseCiphertextHash: `0x${'33'.repeat(32)}`,
  submitBlockNumber: 90n,
});
const session = { user: AGENT, modelId: `0x${'11'.repeat(32)}` };

test('2-RPC job facts agree at one block', async () => {
  const read = (r: Read) => (r.functionName === 'getJob' ? job(OWNER) : session);
  const a = node('a', { head: 101n, read });
  const b = node('b', { head: 100n, read });
  const f = await jobFactsReader(networks.testnet, [a, b])('1');
  assert.equal(f.sessionUser, AGENT);
  assert.equal(f.worker, OWNER);
  assert.equal(f.submitBlockNumber, 90n);
  for (const n of [a, b]) assert.deepEqual(n.reads.map((r) => r.blockNumber), [100n, 100n]);
});

test('2-RPC job facts that differ are an RpcDisagreement naming getJob', async () => {
  const a = node('a', { read: (r) => (r.functionName === 'getJob' ? job(OWNER) : session) });
  const b = node('b', { read: (r) => (r.functionName === 'getJob' ? job(AGENT) : session) });
  await assert.rejects(
    jobFactsReader(networks.testnet, [a, b])('1'),
    (e: unknown) => e instanceof RpcDisagreement && /getJob/.test(e.message),
  );
});

test('job facts refuse a node on the wrong chain', async () => {
  const a = node('a', { chainId: 9200 });
  await assert.rejects(jobFactsReader(networks.testnet, [a])('1'), WrongChain);
});
