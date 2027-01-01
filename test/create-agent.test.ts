import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  type Address,
  custom,
  decodeFunctionData,
  encodeAbiParameters,
  encodeErrorResult,
  encodeEventTopics,
  parseAbi,
  type Hex,
  hexToString,
  keccak256,
  parseAbiParameters,
  parseEther,
  parseTransaction,
  stringToBytes,
  stringToHex,
  toFunctionSelector,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import {
  agentFactoryAbi,
  agentOwnerAbi,
  agentPolicy,
  agentProfile,
  agentRegistryAbi,
  createAgent,
  revertReason,
  enableGateway,
  Lightchain,
  networks,
  quoteAgent,
} from '../src/index.ts';
import devnet from './fixtures/devnet.json' with { type: 'json' };

const account = privateKeyToAccount(devnet.privateKey as Hex);
const network = networks.testnet;
const FACTORY = network.agentFactory;
const REGISTRY = network.agentRegistry;
const AGENT: Address = '0x00000000000000000000000000000000000a6E17';
const SUBMIT_KEY = network.agentsGateway.submitKey;
const FACILITATOR = network.agentsGateway.facilitator;
const ZERO: Address = '0x0000000000000000000000000000000000000000';

const tools = [
  {
    id: 'summarise',
    name: 'Summarise a document',
    description: 'Summarise the text you are given in one sentence.',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
  },
];

type ChainState = {
  activationFee: bigint;
  minModelTier: number;
  enabled: boolean;
  nameFee: bigint;
  /** resolve(label) before and after creation. */
  resolved: [Address, Address];
  available: boolean;
  modelTier: number;
  agentBalance: bigint;
  /** An eth_call to this selector reverts. */
  revert?: Hex;
  /** The createAgent receipt carries no AgentCreated log. */
  noCreatedLog?: boolean;
  /** resolve(label) after creation, instead of [account, AGENT]. */
  resolvedAfter?: [Address, Address];
};

/**
 * A chain that answers the factory's, the registry's and the agent's reads from `state`,
 * keeps every eth_call (simulations included) and every raw transaction, and gives a
 * createAgent receipt its AgentCreated log.
 */
function fakeChain(overrides: Partial<ChainState> = {}) {
  const state: ChainState = {
    activationFee: parseEther('5000'),
    minModelTier: 0,
    enabled: true,
    nameFee: parseEther('1000'),
    resolved: [ZERO, ZERO],
    available: true,
    modelTier: 0,
    agentBalance: parseEther('1'),
    ...overrides,
  };
  const raws: Hex[] = [];
  const calls: { to: string; data: Hex; value?: Hex }[] = [];
  const sel = (sig: string) => toFunctionSelector(sig);
  const transport = custom({
    async request({ method, params }: { method: string; params?: any }) {
      switch (method) {
        case 'eth_chainId':
          return `0x${network.chainId.toString(16)}`;
        case 'eth_call': {
          const p = params[0] as { to: string; data: Hex; value?: Hex };
          calls.push(p);
          const s = p.data.slice(0, 10) as Hex;
          if (state.revert && s === state.revert) throw new Error('execution reverted');
          if (s === sel('function agentTier(uint8)')) {
            return encodeAbiParameters(parseAbiParameters('(uint128, uint8, bool)'), [[state.activationFee, state.minModelTier, state.enabled]]);
          }
          if (s === sel('function priceOf(string)')) return encodeAbiParameters(parseAbiParameters('uint256'), [state.nameFee]);
          if (s === sel('function available(string)')) return encodeAbiParameters(parseAbiParameters('bool'), [state.available]);
          if (s === sel('function resolve(string)')) {
            const created = raws.some((r) => parseTransaction(r).to?.toLowerCase() === FACTORY.toLowerCase());
            return encodeAbiParameters(parseAbiParameters('address, address'), created ? (state.resolvedAfter ?? [account.address, AGENT]) : state.resolved);
          }
          if (s === sel('function modelTierOf(bytes32)')) return encodeAbiParameters(parseAbiParameters('uint8'), [state.modelTier]);
          // Simulations of the transactions: createAgent returns the agent, the rest nothing.
          if (s === sel(createAgentSig)) return encodeAbiParameters(parseAbiParameters('address'), [AGENT]);
          return '0x';
        }
        case 'eth_getBalance':
          return `0x${state.agentBalance.toString(16)}`;
        case 'eth_fillTransaction': {
          const p = params[0];
          return {
            raw: '0x',
            tx: {
              type: '0x2', chainId: `0x${network.chainId.toString(16)}`, nonce: '0x0', to: p.to, gas: '0x30000',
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
          return { baseFeePerGas: '0x7', number: '0x10', hash: `0x${'11'.repeat(32)}`, timestamp: '0x1', transactions: [] };
        case 'eth_blockNumber':
          return '0x10';
        case 'eth_sendRawTransaction':
          raws.push(params[0]);
          return keccak256(params[0]);
        case 'eth_getTransactionReceipt': {
          const raw = raws.find((r) => keccak256(r) === params[0]);
          const tx = raw && parseTransaction(raw);
          const logs = tx && !state.noCreatedLog && tx.to?.toLowerCase() === FACTORY.toLowerCase() ? [agentCreatedLog(tx.data as Hex, params[0])] : [];
          return {
            transactionHash: params[0], blockHash: `0x${'11'.repeat(32)}`, blockNumber: '0x10', status: '0x1', logs,
            from: account.address, to: tx?.to, gasUsed: '0x1', cumulativeGasUsed: '0x1', effectiveGasPrice: '0x1',
            transactionIndex: '0x0', type: '0x2', logsBloom: `0x${'00'.repeat(256)}`, contractAddress: null,
          };
        }
        default:
          throw new Error(`unexpected RPC call ${method}`);
      }
    },
  });
  return { transport, raws, calls, state };
}

const createAgentSig =
  'function createAgent((address,address,bytes32,(uint128,uint96,uint32,uint96),bytes,string,uint256,uint8),bytes32)';

function agentCreatedLog(data: Hex, hash: Hex) {
  const { args } = decodeFunctionData({ abi: agentFactoryAbi, data });
  const [p, salt] = args as unknown as [{ owner: Address; label: string; tier: number }, Hex];
  const topics = encodeEventTopics({ abi: agentFactoryAbi, eventName: 'AgentCreated', args: { agent: AGENT, owner: p.owner, version: 1n } });
  return {
    address: FACTORY, topics, blockHash: `0x${'11'.repeat(32)}`, blockNumber: '0x10', logIndex: '0x0', transactionHash: hash,
    transactionIndex: '0x0', removed: false,
    data: encodeAbiParameters(parseAbiParameters('bytes32, string, uint256, uint8, uint256'), [salt, p.label, 0n, p.tier, parseEther('5000')]),
  };
}

const client = (transport: ReturnType<typeof fakeChain>['transport'], withAccount = true) =>
  withAccount
    ? new Lightchain({ network, payment: 'per-call', maxPaymentWei: 1n, account, transport, fetch: noFetch })
    : new Lightchain({ network, apiKey: devnet.apiKey, transport, fetch: noFetch });
const noFetch = () => Promise.reject(new Error('no HTTP'));

// ── agentProfile ──

test('agentProfile writes the profile the gateway renders: v1, description, lightchain.tools', () => {
  const bytes = agentProfile({ description: 'Research agent.', tools, image: 'https://example.com/a.png' });
  const p = JSON.parse(hexToString(bytes));
  assert.deepEqual(p, {
    v: 1,
    description: 'Research agent.',
    image: 'https://example.com/a.png',
    lightchain: {
      tools: [
        {
          id: 'summarise',
          name: 'Summarise a document',
          description: 'Summarise the text you are given in one sentence.',
          tags: [],
          model: 'default',
          mode: 'public',
          match: 'similarity',
          inputSchema: tools[0].inputSchema,
        },
      ],
    },
  });
  const withParams = JSON.parse(
    hexToString(agentProfile({ description: 'd', tools: [{ ...tools[0], tags: ['research'], params: { numCtx: 4096, numPredict: 128 } }] })),
  );
  assert.deepEqual(withParams.lightchain.tools[0].params, { numCtx: 4096, numPredict: 128 });
  assert.deepEqual(withParams.lightchain.tools[0].tags, ['research']);
  assert.equal('image' in withParams, false);
});

test('agentProfile refuses tools the gateway would drop', () => {
  const one = (t: Record<string, unknown>) => () => agentProfile({ description: 'd', tools: [{ ...tools[0], ...t }] as any });
  assert.throws(one({ id: 'Summarise' }), /tool id/);
  assert.throws(one({ id: 'a'.repeat(33) }), /tool id/);
  assert.throws(one({ id: '' }), /tool id/);
  assert.throws(one({ inputSchema: { type: 'string' } }), /inputSchema/);
  assert.throws(one({ inputSchema: undefined }), /inputSchema/);
  assert.throws(one({ name: '' }), /name/);
  assert.throws(one({ description: 7 }), /description/);
  assert.throws(one({ params: { numCtx: -1 } }), /numCtx/);
  assert.throws(() => agentProfile({ description: 'd', tools: [] }), /at least one tool/);
  assert.throws(() => agentProfile({ description: 'd', tools: [tools[0], tools[0]] }), /twice/);
  const many = Array.from({ length: 33 }, (_, i) => ({ ...tools[0], id: `t${i}` }));
  assert.throws(() => agentProfile({ description: 'd', tools: many }), /32/);
  assert.doesNotThrow(() => agentProfile({ description: 'd', tools: many.slice(0, 32) }));
  assert.throws(() => agentProfile({ description: '', tools }), /description/);
  assert.throws(() => agentProfile({ description: 'x'.repeat(24_000), tools }), /24000/);
});

// ── quoteAgent ──

test('quoteAgent reads the activation fee and the name fee and adds them', async () => {
  const chain = fakeChain({ activationFee: parseEther('5000'), nameFee: parseEther('1000') });
  const quote = await quoteAgent(network, { label: 'lc-signup-check', tier: 1, transport: chain.transport });
  assert.deepEqual(quote, {
    label: 'lc-signup-check',
    tier: 1,
    activationFee: parseEther('5000'),
    nameFee: parseEther('1000'),
    total: parseEther('6000'),
    minModelTier: 0,
  });
  const targets = chain.calls.map((c) => c.to.toLowerCase());
  assert.ok(targets.includes(FACTORY.toLowerCase()));
  assert.ok(targets.includes(REGISTRY.toLowerCase()));
});

test('quoteAgent refuses an invalid, taken or closed label and a disabled tier', async () => {
  const { transport } = fakeChain();
  for (const label of ['ab', 'Atlas', '-atlas', 'atlas-', 'at--las', 'at_las', 'a'.repeat(33), 'atlas.lcai']) {
    await assert.rejects(quoteAgent(network, { label, tier: 1, transport }), /invalid label/, label);
  }
  const taken = fakeChain({ resolved: ['0x7CC45156eCfdeB78800216E404b9C3b3e6E7d483', ZERO] });
  await assert.rejects(quoteAgent(network, { label: 'atlas', tier: 1, transport: taken.transport }), /atlas\.lcai is taken.*0x7CC45156/);
  const closed = fakeChain({ available: false });
  await assert.rejects(quoteAgent(network, { label: 'abc', tier: 1, transport: closed.transport }), /not open/);
  const off = fakeChain({ enabled: false });
  await assert.rejects(quoteAgent(network, { label: 'my-agent', tier: 4, transport: off.transport }), /tier 4 is not enabled/);
  await assert.rejects(quoteAgent(networks.mainnet as any, { label: 'my-agent', tier: 1 }), /not deployed/);
});

// ── createAgent ──

test('createAgent sends createAgent with the quote plus funding, and returns the agent and its endpoint', async () => {
  const chain = fakeChain();
  const lc = client(chain.transport);
  const profile = agentProfile({ description: 'd', tools });
  const funding = parseEther('2');
  const result = await createAgent(lc, { label: 'my-agent', model: 'llama3-8b', profile, funding, transport: chain.transport });

  assert.equal(chain.raws.length, 1);
  const tx = parseTransaction(chain.raws[0]);
  assert.equal(tx.to?.toLowerCase(), FACTORY.toLowerCase());
  assert.equal(tx.value, parseEther('5000') + parseEther('1000') + funding);
  assert.equal(tx.data?.slice(0, 10), keccak256(stringToBytes('createAgent((address,address,bytes32,(uint128,uint96,uint32,uint96),bytes,string,uint256,uint8),bytes32)')).slice(0, 10));
  const call = decodeFunctionData({ abi: agentFactoryAbi, data: tx.data as Hex });
  assert.equal(call.functionName, 'createAgent');
  const [p, salt] = call.args as any;
  assert.deepEqual(p, {
    owner: account.address,
    guardian: ZERO,
    modelId: keccak256(stringToHex('llama3-8b')),
    policy: { dailyCap: parseEther('500'), deliveryBounty: parseEther('0.01'), tickInterval: 0, tickBounty: parseEther('0.01') },
    profile,
    label: 'my-agent',
    version: 0n,
    tier: 1,
  });
  assert.equal(salt, keccak256(stringToHex('my-agent')));
  // Simulated before it was sent, with the same value.
  const sim = chain.calls.find((c) => c.data === tx.data);
  assert.ok(sim, 'createAgent was simulated');
  assert.equal(BigInt(sim.value ?? '0x0'), tx.value);

  assert.deepEqual(result, {
    agent: AGENT,
    owner: account.address,
    tx: keccak256(chain.raws[0]),
    label: 'my-agent',
    endpoint: 'https://my-agent.agents.testnet.lightchain.ai',
  });
});

test('createAgent takes a modelId, a tier, a policy and a salt as given', async () => {
  const chain = fakeChain({ minModelTier: 0 });
  const policy = { dailyCap: 1n, deliveryBounty: 2n, tickInterval: 3, tickBounty: 4n };
  const modelId = `0x${'ab'.repeat(32)}` as Hex;
  const salt = `0x${'cd'.repeat(32)}` as Hex;
  await createAgent(client(chain.transport), { label: 'my-agent', tier: 2, modelId, policy, salt, profile: '0x7b7d', transport: chain.transport });
  const [p, s] = decodeFunctionData({ abi: agentFactoryAbi, data: parseTransaction(chain.raws[0]).data as Hex }).args as any;
  assert.equal(p.tier, 2);
  assert.equal(p.modelId, modelId);
  assert.deepEqual(p.policy, policy);
  assert.equal(s, salt);
});

test('agentPolicy mirrors AgentDefaults per tier', () => {
  const bounty = parseEther('0.01');
  assert.deepEqual(agentPolicy(1), { dailyCap: parseEther('500'), deliveryBounty: bounty, tickInterval: 0, tickBounty: bounty });
  assert.equal(agentPolicy(2).dailyCap, parseEther('1500'));
  assert.equal(agentPolicy(3).dailyCap, parseEther('5000'));
  assert.throws(() => agentPolicy(4), /tier is 1, 2 or 3/);
});

test('createAgent refuses without an account, a model below the tier, both or neither model, and sends nothing', async () => {
  const chain = fakeChain();
  const profile = agentProfile({ description: 'd', tools });
  await assert.rejects(createAgent(client(chain.transport, false), { label: 'my-agent', model: 'llama3-8b', profile, transport: chain.transport }), /needs account/);
  const lc = client(chain.transport);
  await assert.rejects(createAgent(lc, { label: 'my-agent', profile, transport: chain.transport } as any), /give model .* or modelId/);
  await assert.rejects(
    createAgent(lc, { label: 'my-agent', model: 'x', modelId: `0x${'00'.repeat(32)}`, profile, transport: chain.transport } as any),
    /give model .* or modelId/,
  );
  const big = fakeChain({ minModelTier: 1, modelTier: 0 });
  await assert.rejects(
    createAgent(client(big.transport), { label: 'my-agent', tier: 3, model: 'llama3-8b', profile, transport: big.transport }),
    /model tier 0.*tier 3 needs 1/,
  );
  const reverting = fakeChain({ revert: toFunctionSelector(createAgentSig) });
  await assert.rejects(
    createAgent(client(reverting.transport), { label: 'my-agent', model: 'llama3-8b', profile, transport: reverting.transport }),
    /createAgent would revert/,
  );
  assert.equal(chain.raws.length + big.raws.length + reverting.raws.length, 0);
});

// ── enableGateway ──

test('enableGateway authorizes the submit key, funds the registry, then authorizes the facilitator with allowance 0', async () => {
  const chain = fakeChain({ agentBalance: parseEther('3') });
  const budget = parseEther('1');
  const result = await enableGateway(client(chain.transport), AGENT, { budget, transport: chain.transport });

  assert.equal(chain.raws.length, 3);
  const txs = chain.raws.map((r) => parseTransaction(r));
  for (const tx of txs) {
    assert.equal(tx.to?.toLowerCase(), AGENT.toLowerCase());
    assert.equal(tx.value ?? 0n, 0n);
  }
  const decoded = txs.map((tx) => decodeFunctionData({ abi: agentOwnerAbi, data: tx.data as Hex }));
  assert.deepEqual(
    decoded.map((d) => [d.functionName, d.args]),
    [
      ['setDelegate', [SUBMIT_KEY, true, budget, { perPeriod: 0n, period: 0n, periodStart: 0n }]],
      ['fundRegistry', [budget]],
      ['setDelegate', [FACILITATOR, true, 0n, { perPeriod: 0n, period: 0n, periodStart: 0n }]],
    ],
  );
  assert.equal(txs[0].data?.slice(0, 10), toFunctionSelector('setDelegate(address,bool,uint256,(uint128,uint64,uint64))'));
  assert.equal(txs[1].data?.slice(0, 10), toFunctionSelector('fundRegistry(uint256)'));
  // Each one simulated before it was sent.
  for (const tx of txs) assert.ok(chain.calls.some((c) => c.data === tx.data && c.to.toLowerCase() === AGENT.toLowerCase()));
  assert.deepEqual(result, {
    delegate: keccak256(chain.raws[0]),
    fund: keccak256(chain.raws[1]),
    facilitator: keccak256(chain.raws[2]),
  });
});

test('enableGateway takes other delegate addresses', async () => {
  const chain = fakeChain();
  const submit: Address = '0x1111111111111111111111111111111111111111';
  const fac: Address = '0x2222222222222222222222222222222222222222';
  await enableGateway(client(chain.transport), AGENT, { budget: 5n, gatewaySubmitKey: submit, facilitator: fac, transport: chain.transport });
  const [a, , c] = chain.raws.map((r) => decodeFunctionData({ abi: agentOwnerAbi, data: parseTransaction(r).data as Hex }).args as any);
  assert.equal(a[0], submit);
  assert.equal(c[0], fac);
});

test('enableGateway refuses without an account, with no budget, or an agent too poor to fund it; sends nothing', async () => {
  const chain = fakeChain({ agentBalance: parseEther('0.5') });
  await assert.rejects(enableGateway(client(chain.transport, false), AGENT, { budget: 1n, transport: chain.transport }), /needs account/);
  await assert.rejects(enableGateway(client(chain.transport), AGENT, { budget: 0n, transport: chain.transport }), /budget/);
  await assert.rejects(enableGateway(client(chain.transport), AGENT, { budget: parseEther('1'), transport: chain.transport }), /holds 0\.5 LCAI/);
  const reverting = fakeChain({ revert: toFunctionSelector('fundRegistry(uint256)') });
  await assert.rejects(enableGateway(client(reverting.transport), AGENT, { budget: 1n, transport: reverting.transport }), /fundRegistry would revert/);
  // The first transaction went before the simulation of the second failed; nothing after it.
  assert.equal(reverting.raws.length, 1);
  assert.equal(chain.raws.length, 0);
});

test('the testnet gateway addresses and factory are named in networks', () => {
  assert.equal(network.agentsGateway.submitKey, '0xa2C01b661F9a87e9e270f4ADcF7042A800bcd58d');
  assert.equal(network.agentsGateway.facilitator, '0xa45CdF29b021c6c5687Ef6A15CB4049b550130E1');
  assert.equal(network.agentFactory, '0xC199C2983D8963e9739857658b8680F64dbe7a17');
  assert.equal('agentsGateway' in networks.mainnet, false);
  // The registry ABI exported reads priceOf, resolve and available.
  assert.deepEqual(
    agentRegistryAbi.map((f) => f.name).sort(),
    ['available', 'priceOf', 'resolve'],
  );
});

// ── paths the happy-path tests do not reach ──

test('agentProfile refuses a non-object outputSchema and non-string tags', () => {
  const [t] = tools;
  assert.throws(() => agentProfile({ description: 'd', tools: [{ ...t, outputSchema: 'x' as any }] }), /tool summarise: outputSchema must be an object/);
  assert.throws(() => agentProfile({ description: 'd', tools: [{ ...t, tags: [1] as any }] }), /tool summarise: tags are strings/);
  assert.throws(() => agentProfile({ description: 'd', tools: [{ ...t, tags: 'research' as any }] }), /tags are strings/);
});

test('revertReason decodes the contracts\' custom errors, through nested causes, and falls back to the message', () => {
  const abi = parseAbi(['error NameTaken(uint256 tokenId)', 'error InsufficientPayment(uint256 required, uint256 sent)', 'error Other(uint256)']);
  const taken = encodeErrorResult({ abi, errorName: 'NameTaken', args: [7n] });
  assert.equal(revertReason({ data: taken }), 'NameTaken(7)');
  // viem nests the revert data: error.cause.data.data
  const pay = encodeErrorResult({ abi, errorName: 'InsufficientPayment', args: [10n, 3n] });
  assert.equal(revertReason({ shortMessage: 'reverted', cause: { cause: { data: { data: pay } } } }), 'InsufficientPayment(10, 3)');
  // Not one of ours: the short message, else the message, else the value.
  const other = encodeErrorResult({ abi, errorName: 'Other', args: [1n] });
  assert.equal(revertReason({ data: other, shortMessage: 'execution reverted' }), 'execution reverted');
  assert.equal(revertReason(new Error('boom')), 'boom');
  assert.equal(revertReason('plain'), 'plain');
});

test('createAgent fails loudly when the receipt has no AgentCreated, or the name does not resolve to the new agent', async () => {
  const profile = agentProfile({ description: 'd', tools });
  const noLog = fakeChain({ noCreatedLog: true });
  await assert.rejects(
    createAgent(client(noLog.transport), { label: 'my-agent', model: 'llama3-8b', profile, transport: noLog.transport }),
    /emitted no AgentCreated/,
  );
  const OTHER: Address = '0x0000000000000000000000000000000000000B0b';
  const elsewhere = fakeChain({ resolvedAfter: [account.address, OTHER] });
  await assert.rejects(
    createAgent(client(elsewhere.transport), { label: 'my-agent', model: 'llama3-8b', profile, transport: elsewhere.transport }),
    /my-agent\.lcai resolves to 0x0+B0b owned by .*, not the agent/i,
  );
  const stolen = fakeChain({ resolvedAfter: [OTHER, AGENT] });
  await assert.rejects(
    createAgent(client(stolen.transport), { label: 'my-agent', model: 'llama3-8b', profile, transport: stolen.transport }),
    /not the agent/,
  );
});
