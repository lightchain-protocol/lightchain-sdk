import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  type Address,
  custom,
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  type Hex,
  keccak256,
  pad,
  parseAbiParameters,
  parseTransaction,
  toFunctionSelector,
  toHex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import {
  agentIdFromLogs,
  agentIdentityTxs,
  agentRegistrationUrl,
  findAgentIdentity,
  identityRegistryAbi,
  Lightchain,
  networks,
  registerAgentIdentity,
} from '../src/index.ts';
import devnet from './fixtures/devnet.json' with { type: 'json' };

const account = privateKeyToAccount(devnet.privateKey as Hex);
const OWNER = account.address;
const network = networks.testnet;
const IDENTITY = '0x90D9CfD4BF79F51a49c52FA5083A655De525cc28' as const;
const FROM_BLOCK = 2002112n;
const AGENT: Address = '0x00000000000000000000000000000000000a6E17';
const OTHER: Address = '0x00000000000000000000000000000000000B0b00';
const ZERO: Address = '0x0000000000000000000000000000000000000000';
const LABEL = 'my-agent';
const URI = 'https://my-agent.agents.testnet.lightchain.ai/.well-known/agent-registration.json';
const agent = { label: LABEL, address: AGENT };

const sel = (sig: string) => toFunctionSelector(sig);
const word = (a: Address) => pad(a.toLowerCase() as Hex).toLowerCase();

type Token = { owner: Address; uri: string };

/**
 * An identity registry, and the agent registry's resolve: tokens with their owner and URI, the
 * Transfer logs that put them there, and the register and transferFrom transactions applied to
 * them as they are sent. `simulatedId` is what a register eth_call answers: deliberately not the
 * id the real transaction gets, as when another registration lands in between.
 */
function fakeRegistry(o: { tokens?: [bigint, Token][]; head?: bigint; resolved?: Address; simulatedId?: bigint; nextId?: bigint } = {}) {
  const tokens = new Map<bigint, Token>(o.tokens ?? []);
  const head = o.head ?? FROM_BLOCK + 100n;
  let nextId = o.nextId ?? BigInt(tokens.size);
  const transfers: { from: Address; to: Address; id: bigint; block: bigint }[] = [...tokens].map(([id, t]) => ({
    from: ZERO,
    to: t.owner,
    id,
    block: FROM_BLOCK + 1n,
  }));
  const raws: Hex[] = [];
  const calls: { to: string; data: Hex }[] = [];
  const getLogs: { fromBlock: bigint; toBlock: bigint; to: string[] }[] = [];
  const receipts = new Map<Hex, object[]>();

  const transport = custom({
    async request({ method, params }: { method: string; params?: any }) {
      switch (method) {
        case 'eth_chainId':
          return toHex(network.chainId);
        case 'eth_blockNumber':
          return toHex(head);
        case 'eth_call': {
          const p = params[0] as { to: string; data: Hex };
          calls.push(p);
          const s = p.data.slice(0, 10);
          if (s === sel('function resolve(string)')) {
            return encodeAbiParameters(parseAbiParameters('address, address'), [OWNER, o.resolved ?? AGENT]);
          }
          const args = p.data.length > 10 ? (decodeFunctionData({ abi: identityRegistryAbi, data: p.data }).args as unknown as any[]) : [];
          if (s === sel('function balanceOf(address)')) {
            const n = [...tokens.values()].filter((t) => t.owner.toLowerCase() === args[0].toLowerCase()).length;
            return encodeAbiParameters(parseAbiParameters('uint256'), [BigInt(n)]);
          }
          if (s === sel('function ownerOf(uint256)') || s === sel('function tokenURI(uint256)')) {
            const t = tokens.get(args[0]);
            if (!t) throw new Error('execution reverted');
            return s === sel('function ownerOf(uint256)')
              ? encodeAbiParameters(parseAbiParameters('address'), [t.owner])
              : encodeAbiParameters(parseAbiParameters('string'), [t.uri]);
          }
          if (s === sel('function register(string)')) return encodeAbiParameters(parseAbiParameters('uint256'), [o.simulatedId ?? nextId]);
          if (s === sel('function transferFrom(address,address,uint256)')) {
            const t = tokens.get(args[2]);
            if (!t || t.owner.toLowerCase() !== args[0].toLowerCase()) throw new Error('execution reverted');
            return '0x';
          }
          throw new Error(`unexpected eth_call ${s}`);
        }
        case 'eth_getLogs': {
          const f = params[0];
          const from = BigInt(f.fromBlock);
          const to = BigInt(f.toBlock);
          const wanted: string[] = (Array.isArray(f.topics[2]) ? f.topics[2] : [f.topics[2]]).map((t: string) => t.toLowerCase());
          getLogs.push({ fromBlock: from, toBlock: to, to: wanted });
          assert.equal(f.address.toLowerCase(), IDENTITY.toLowerCase());
          assert.equal(f.topics[0], encodeEventTopics({ abi: identityRegistryAbi, eventName: 'Transfer' })[0]);
          return transfers
            .filter((t) => t.block >= from && t.block <= to && wanted.includes(word(t.to)))
            .map((t, i) => transferLog(t.from, t.to, t.id, t.block, i));
        }
        case 'eth_fillTransaction': {
          const p = params[0];
          return {
            raw: '0x',
            tx: {
              type: '0x2', chainId: toHex(network.chainId), nonce: '0x0', to: p.to, gas: '0x30000',
              maxPriorityFeePerGas: '0x1', maxFeePerGas: '0xf', value: p.value ?? '0x0', input: p.data, accessList: [],
            },
          };
        }
        case 'eth_getTransactionCount':
          return '0x0';
        case 'eth_estimateGas':
          return '0x30000';
        case 'eth_maxPriorityFeePerGas':
          return '0x1';
        case 'eth_gasPrice':
          return '0xf';
        case 'eth_getBlockByNumber':
          return { baseFeePerGas: '0x7', number: toHex(head), hash: `0x${'11'.repeat(32)}`, timestamp: '0x1', transactions: [] };
        case 'eth_sendRawTransaction': {
          const raw = params[0] as Hex;
          raws.push(raw);
          const hash = keccak256(raw);
          const tx = parseTransaction(raw);
          const call = decodeFunctionData({ abi: identityRegistryAbi, data: tx.data as Hex });
          const logs: object[] = [];
          if (call.functionName === 'register') {
            const id = nextId++;
            tokens.set(id, { owner: OWNER, uri: (call.args as [string])[0] });
            transfers.push({ from: ZERO, to: OWNER, id, block: head });
            logs.push(transferLog(ZERO, OWNER, id, head, 0, hash), registeredLog(id, (call.args as [string])[0], OWNER, hash));
          } else if (call.functionName === 'transferFrom') {
            const [from, to, id] = call.args as [Address, Address, bigint];
            tokens.set(id, { ...tokens.get(id)!, owner: to });
            transfers.push({ from, to, id, block: head });
            logs.push(transferLog(from, to, id, head, 0, hash));
          }
          receipts.set(hash, logs);
          return hash;
        }
        case 'eth_getTransactionReceipt':
          return {
            transactionHash: params[0], blockHash: `0x${'11'.repeat(32)}`, blockNumber: toHex(head), status: '0x1',
            logs: receipts.get(params[0]) ?? [], from: OWNER, to: IDENTITY, gasUsed: '0x1', cumulativeGasUsed: '0x1',
            effectiveGasPrice: '0x1', transactionIndex: '0x0', type: '0x2', logsBloom: `0x${'00'.repeat(256)}`, contractAddress: null,
          };
        default:
          throw new Error(`unexpected RPC call ${method}`);
      }
    },
  });
  return { transport, raws, calls, getLogs, tokens };
}

const logBase = (block: bigint, i: number, hash: Hex = `0x${'22'.repeat(32)}`) => ({
  address: IDENTITY.toLowerCase(), blockHash: `0x${'11'.repeat(32)}`, blockNumber: toHex(block), logIndex: toHex(i),
  transactionHash: hash, transactionIndex: '0x0', removed: false,
});

function transferLog(from: Address, to: Address, id: bigint, block: bigint, i: number, hash?: Hex) {
  return { ...logBase(block, i, hash), topics: encodeEventTopics({ abi: identityRegistryAbi, eventName: 'Transfer', args: { from, to, tokenId: id } }), data: '0x' };
}

function registeredLog(id: bigint, uri: string, owner: Address, hash?: Hex) {
  return {
    ...logBase(0n, 1, hash),
    topics: encodeEventTopics({ abi: identityRegistryAbi, eventName: 'Registered', args: { agentId: id, owner } }),
    data: encodeAbiParameters(parseAbiParameters('string'), [uri]),
  };
}

const client = (transport: ReturnType<typeof fakeRegistry>['transport'], net: any = network) =>
  new Lightchain({ network: net, payment: 'per-call', maxPaymentWei: 1n, account, transport, fetch: () => Promise.reject(new Error('no HTTP')) });

const decoded = (raw: Hex) => {
  const tx = parseTransaction(raw);
  const d = decodeFunctionData({ abi: identityRegistryAbi, data: tx.data as Hex });
  return { to: tx.to, value: tx.value ?? 0n, fn: d.functionName, args: d.args };
};

// ── encoding ──

test('the testnet entry names the ERC-8004 registries and the block they start at; mainnet has none', () => {
  assert.deepEqual(network.erc8004, {
    identityRegistry: '0x90D9CfD4BF79F51a49c52FA5083A655De525cc28',
    reputationRegistry: '0x9de3Ace3C15D8e8b96c21e67693360c55DBe58cF',
    fromBlock: 2002112n,
  });
  assert.equal('erc8004' in networks.mainnet, false);
});

test('agentRegistrationUrl is the file the gateway serves and checks the tokenURI against', () => {
  assert.equal(agentRegistrationUrl(network, LABEL), URI);
  assert.throws(() => agentRegistrationUrl(networks.mainnet as any, LABEL), /agents are not served on chain 9200/);
});

test('agentIdentityTxs: register(uri) on the identity registry, then transferFrom(owner, agent, agentId)', () => {
  const [register] = agentIdentityTxs(network, { owner: OWNER, agent });
  assert.equal(register.name, 'register');
  assert.equal(register.to, IDENTITY);
  assert.equal(register.value, 0n);
  assert.equal(register.data.slice(0, 10), sel('register(string)'));
  assert.deepEqual(decodeFunctionData({ abi: identityRegistryAbi, data: register.data }).args, [URI]);

  const both = agentIdentityTxs(network, { owner: OWNER, agent, agentId: 7n });
  assert.deepEqual(both.map((t) => t.name), ['register', 'transferFrom']);
  assert.equal(both[1].to, IDENTITY);
  assert.equal(both[1].data.slice(0, 10), sel('transferFrom(address,address,uint256)'));
  assert.deepEqual(decodeFunctionData({ abi: identityRegistryAbi, data: both[1].data }).args, [OWNER, AGENT, 7n]);

  // A token the owner already holds needs only the transfer.
  const only = agentIdentityTxs(network, { owner: OWNER, agent, agentId: 3n, registered: true });
  assert.deepEqual(only.map((t) => t.name), ['transferFrom']);
});

test('agentIdentityTxs refuses on a network without an identity registry unless one is given', () => {
  const bare = { ...network, erc8004: undefined };
  assert.throws(() => agentIdentityTxs(bare as any, { owner: OWNER, agent }), /no ERC-8004 identity registry is known on chain 8200/);
  const mine: Address = '0x1111111111111111111111111111111111111111';
  const [tx] = agentIdentityTxs(bare as any, { owner: OWNER, agent, identityRegistry: mine });
  assert.equal(tx.to, mine);
});

// ── agentIdFromLogs ──

test('agentIdFromLogs reads the Registered event of the registry, or the mint Transfer', () => {
  const reg = { ...registeredLog(9n, URI, OWNER), blockNumber: 1n, logIndex: 1 } as any;
  const mint = { ...transferLog(ZERO, OWNER, 9n, 1n, 0), blockNumber: 1n, logIndex: 0 } as any;
  const elsewhere = { ...registeredLog(4n, URI, OWNER), address: OTHER, blockNumber: 1n, logIndex: 2 } as any;
  assert.equal(agentIdFromLogs([elsewhere, reg], IDENTITY), 9n);
  assert.equal(agentIdFromLogs([elsewhere, mint], IDENTITY), 9n);
  assert.throws(() => agentIdFromLogs([elsewhere], IDENTITY), /no Registered event/);
  // Another account's registration in the same logs is not ours.
  const theirs = { ...registeredLog(5n, URI, OTHER), blockNumber: 1n, logIndex: 3 } as any;
  assert.equal(agentIdFromLogs([theirs, reg], IDENTITY, OWNER), 9n);
});

// ── findAgentIdentity ──

test('findAgentIdentity finds a token bound to the URI and owned by the agent, scanning Transfer logs in chunks', async () => {
  const chain = fakeRegistry({
    head: FROM_BLOCK + 25_000n,
    tokens: [
      [0n, { owner: OTHER, uri: 'https://atlas.agents.testnet.lightchain.ai/.well-known/agent-registration.json' }],
      [1n, { owner: AGENT, uri: 'https://elsewhere.example/reg.json' }],
      [2n, { owner: AGENT, uri: URI }],
    ],
  });
  const found = await findAgentIdentity(network, { agent, owner: OWNER, transport: chain.transport, logChunk: 10_000n });
  assert.deepEqual(found, { agentId: 2n, holder: 'agent' });
  assert.deepEqual(
    chain.getLogs.map((g) => [g.fromBlock, g.toBlock]),
    [
      [FROM_BLOCK, FROM_BLOCK + 9_999n],
      [FROM_BLOCK + 10_000n, FROM_BLOCK + 19_999n],
      [FROM_BLOCK + 20_000n, FROM_BLOCK + 25_000n],
    ],
  );
  // Only Transfers to the holders that hold a token are asked for: here the agent.
  assert.deepEqual(chain.getLogs[0].to, [word(AGENT)]);
});

test('findAgentIdentity reports a token the owner registered but did not transfer, and null when nothing holds one', async () => {
  const partial = fakeRegistry({ tokens: [[4n, { owner: OWNER, uri: URI }]] });
  assert.deepEqual(await findAgentIdentity(network, { agent, owner: OWNER, transport: partial.transport }), { agentId: 4n, holder: 'owner' });
  // Neither holds a token: two balanceOf reads, no log scan.
  const none = fakeRegistry({ tokens: [[0n, { owner: OTHER, uri: URI }]] });
  assert.equal(await findAgentIdentity(network, { agent, owner: OWNER, transport: none.transport }), null);
  assert.equal(none.getLogs.length, 0);
});

// ── registerAgentIdentity ──

test('registerAgentIdentity registers, reads the agentId from the receipt, and transfers the token to the agent', async () => {
  // The simulation says 6; another registration lands first, so the real one is 7.
  const chain = fakeRegistry({ tokens: [[0n, { owner: OTHER, uri: 'x' }]], nextId: 7n, simulatedId: 6n });
  const result = await registerAgentIdentity(client(chain.transport), { agent, transport: chain.transport });

  assert.equal(chain.raws.length, 2);
  const [reg, xfer] = chain.raws.map(decoded);
  assert.equal(reg.to?.toLowerCase(), IDENTITY.toLowerCase());
  assert.equal(reg.fn, 'register');
  assert.deepEqual(reg.args, [URI]);
  assert.equal(xfer.fn, 'transferFrom');
  assert.deepEqual(xfer.args, [OWNER, AGENT, 7n]);
  for (const r of [reg, xfer]) assert.equal(r.value, 0n);
  // Each simulated before it was sent.
  for (const raw of chain.raws) assert.ok(chain.calls.some((c) => c.data === parseTransaction(raw).data), 'simulated');
  assert.deepEqual(result, { agentId: 7n, txs: { register: keccak256(chain.raws[0]), transfer: keccak256(chain.raws[1]) } });
  assert.deepEqual(chain.tokens.get(7n), { owner: AGENT, uri: URI });

  // Run again: the agent holds it, so nothing is sent.
  const again = await registerAgentIdentity(client(chain.transport), { agent, transport: chain.transport });
  assert.deepEqual(again, { agentId: 7n, txs: {} });
  assert.equal(chain.raws.length, 2);
});

test('registerAgentIdentity sends nothing when the agent already holds a token bound to its URI', async () => {
  const chain = fakeRegistry({ tokens: [[1n, { owner: AGENT, uri: URI }]] });
  const result = await registerAgentIdentity(client(chain.transport), { agent, transport: chain.transport });
  assert.deepEqual(result, { agentId: 1n, txs: {} });
  assert.equal(chain.raws.length, 0);
  assert.ok(!chain.calls.some((c) => c.data.startsWith(sel('register(string)'))), 'register not even simulated');
});

test('registerAgentIdentity only transfers a token the owner registered on an earlier, unfinished run', async () => {
  const chain = fakeRegistry({ tokens: [[3n, { owner: OWNER, uri: URI }]] });
  const result = await registerAgentIdentity(client(chain.transport), { agent, transport: chain.transport });
  assert.equal(chain.raws.length, 1);
  const x = decoded(chain.raws[0]);
  assert.equal(x.fn, 'transferFrom');
  assert.deepEqual(x.args, [OWNER, AGENT, 3n]);
  assert.deepEqual(result, { agentId: 3n, txs: { transfer: keccak256(chain.raws[0]) } });
});

test('registerAgentIdentity refuses without a registry, without an account, or for a label that is another agent; sends nothing', async () => {
  const chain = fakeRegistry();
  const bare = { ...network, erc8004: undefined };
  await assert.rejects(registerAgentIdentity(client(chain.transport, bare), { agent, transport: chain.transport }), /no ERC-8004 identity registry/);
  const noKey = new Lightchain({ network, apiKey: devnet.apiKey, transport: chain.transport, fetch: () => Promise.reject(new Error('no HTTP')) });
  await assert.rejects(registerAgentIdentity(noKey, { agent, transport: chain.transport }), /needs account/);
  const wrong = fakeRegistry({ resolved: OTHER });
  await assert.rejects(registerAgentIdentity(client(wrong.transport), { agent, transport: wrong.transport }), /my-agent\.lcai resolves to 0x0+B0b00/i);
  assert.equal(chain.raws.length + wrong.raws.length, 0);

  // Given explicitly, a registry works where the network names none.
  const explicit = fakeRegistry({ tokens: [[2n, { owner: AGENT, uri: URI }]] });
  const r = await registerAgentIdentity(client(explicit.transport, bare), { agent, identityRegistry: IDENTITY, transport: explicit.transport });
  assert.equal(r.agentId, 2n);
});

test('registerAgentIdentity sends nothing when the register simulation reverts', async () => {
  const chain = fakeRegistry();
  const reverting = { ...chain, transport: custom({ request: async (a: any) => {
    if (a.method === 'eth_call' && a.params[0].data.startsWith(sel('register(string)'))) throw new Error('execution reverted');
    return chain.transport({}).request(a);
  } }) };
  await assert.rejects(registerAgentIdentity(client(reverting.transport as any), { agent, transport: reverting.transport as any }), /register would revert/);
  assert.equal(chain.raws.length, 0);
});

test('registerAgentIdentity keeps the agentId when the transfer simulation reverts, and says to run again', async () => {
  const chain = fakeRegistry();
  const reverting = custom({ request: async (a: any) => {
    if (a.method === 'eth_call' && a.params[0].data.startsWith(sel('transferFrom(address,address,uint256)'))) throw new Error('execution reverted');
    return chain.transport({}).request(a);
  } });
  await assert.rejects(
    registerAgentIdentity(client(reverting as any), { agent, transport: reverting as any }),
    /agentId \d+ is registered to 0x[0-9a-fA-F]{40}; run again to transfer it/,
  );
  // register went out, transferFrom did not.
  assert.equal(chain.raws.length, 1);
});
