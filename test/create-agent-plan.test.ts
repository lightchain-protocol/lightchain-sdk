import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type Address, decodeFunctionData, encodeAbiParameters, encodeEventTopics, type Hex, parseAbiParameters, parseEther, toFunctionSelector } from 'viem';
import { erc8004Enabled, planTxs, readGatewayState, simulatedAgentId } from '../scripts/create-agent-plan.ts';
import { agentOwnerAbi, type EncodedTx, identityRegistryAbi, networks } from '../src/index.ts';

const net = networks.testnet;
const OWNER: Address = '0x5B38Da6a701c568545dCfcB03FcB875f56beddC4';
const AGENT: Address = '0x00000000000000000000000000000000000a6E17';
const IDENTITY = net.erc8004.identityRegistry;
const budget = parseEther('1');
const create: EncodedTx = { name: 'createAgent', to: net.agentFactory, data: '0xdeadbeef', value: parseEther('6001') };
const base = { net, owner: OWNER, agent: AGENT, label: 'my-agent', budget };
const names = (txs: EncodedTx[]) => txs.map((t) => t.name);

test('a fresh run: createAgent, the three gateway transactions, register, then transferFrom of the simulated agentId', () => {
  const txs = planTxs({ ...base, create, identity: null, agentId: 12n });
  assert.deepEqual(names(txs), ['createAgent', 'setDelegate(submit key)', 'fundRegistry', 'setDelegate(facilitator)', 'register', 'transferFrom']);
  assert.equal(txs[0], create);
  for (const t of txs.slice(1, 4)) assert.equal(t.to, AGENT);
  for (const t of txs.slice(4)) assert.equal(t.to, IDENTITY);
  assert.equal(txs[2].data, (() => {
    const d = decodeFunctionData({ abi: agentOwnerAbi, data: txs[2].data });
    assert.deepEqual(d.args, [budget]);
    return txs[2].data;
  })());
  assert.deepEqual(decodeFunctionData({ abi: identityRegistryAbi, data: txs[4].data }).args, [
    'https://my-agent.agents.testnet.lightchain.ai/.well-known/agent-registration.json',
  ]);
  assert.equal(txs[5].data.slice(0, 10), toFunctionSelector('transferFrom(address,address,uint256)'));
  assert.deepEqual(decodeFunctionData({ abi: identityRegistryAbi, data: txs[5].data }).args, [OWNER, AGENT, 12n]);

  // Before the agentId is known (the first simulation pass), it ends at register.
  assert.deepEqual(names(planTxs({ ...base, create, identity: null })).slice(-2), ['setDelegate(facilitator)', 'register']);
});

test('ERC8004=0 leaves the identity out; it is on by default where the network has a registry', () => {
  assert.deepEqual(names(planTxs({ ...base, create, identity: false })), ['createAgent', 'setDelegate(submit key)', 'fundRegistry', 'setDelegate(facilitator)']);
  assert.equal(erc8004Enabled(net, {}), true);
  assert.equal(erc8004Enabled(net, { ERC8004: '1' }), true);
  assert.equal(erc8004Enabled(net, { ERC8004: '0' }), false);
  assert.equal(erc8004Enabled(networks.mainnet as any, {}), false);
});

test('a re-run skips what is done: the agent, the gateway steps, and the identity', () => {
  const allDone = { submitKey: true, funded: true, facilitator: true };
  assert.deepEqual(names(planTxs({ ...base, gateway: allDone, identity: { agentId: 3n, holder: 'agent' } })), []);
  assert.deepEqual(names(planTxs({ ...base, gateway: allDone, identity: null, agentId: 4n })), ['register', 'transferFrom']);
  // Registered on an earlier run, not transferred yet.
  const t = planTxs({ ...base, gateway: allDone, identity: { agentId: 3n, holder: 'owner' } });
  assert.deepEqual(names(t), ['transferFrom']);
  assert.deepEqual(decodeFunctionData({ abi: identityRegistryAbi, data: t[0].data }).args, [OWNER, AGENT, 3n]);
  // The gateway half done: only what is left, in order.
  assert.deepEqual(names(planTxs({ ...base, gateway: { submitKey: true, funded: false, facilitator: false }, identity: false })), [
    'fundRegistry',
    'setDelegate(facilitator)',
  ]);
  assert.deepEqual(names(planTxs({ ...base, gateway: { submitKey: true, funded: true, facilitator: false }, identity: false })), [
    'setDelegate(facilitator)',
  ]);
});

test('simulatedAgentId reads the agentId from the Registered log of the simulated register call', () => {
  const txs = planTxs({ ...base, create, identity: null });
  const registered = {
    address: IDENTITY,
    topics: encodeEventTopics({ abi: identityRegistryAbi, eventName: 'Registered', args: { agentId: 42n, owner: OWNER } }) as Hex[],
    data: encodeAbiParameters(parseAbiParameters('string'), ['u']),
    blockNumber: 1n, logIndex: 0, transactionHash: null, transactionIndex: 0, blockHash: null, removed: false,
  };
  const ok = { status: 'success' as const, logs: [], gasUsed: 1n, data: '0x' as Hex, result: undefined };
  const results = txs.map((t) => (t.name === 'register' ? { ...ok, logs: [registered] } : ok));
  assert.equal(simulatedAgentId(txs, results as any, IDENTITY, OWNER), 42n);
  // No register in the plan, or it failed: unknown.
  assert.equal(simulatedAgentId(txs.slice(0, 4), results.slice(0, 4) as any, IDENTITY, OWNER), undefined);
  const failed = results.map((r, i) => (i === 4 ? { ...r, status: 'failure', logs: undefined } : r));
  assert.equal(simulatedAgentId(txs, failed as any, IDENTITY, OWNER), undefined);
});

test('simulatedAgentId is undefined when register was not simulated, failed, or logged nothing it can read', () => {
  const register: EncodedTx = { name: 'register', to: IDENTITY, data: '0x', value: 0n };
  assert.equal(simulatedAgentId([create], [{ status: 'success', logs: [] }], IDENTITY, OWNER), undefined);
  assert.equal(simulatedAgentId([create, register], [{ status: 'success' }, { status: 'failure' }], IDENTITY, OWNER), undefined);
  assert.equal(simulatedAgentId([create, register], [{ status: 'success' }, { status: 'success', logs: [] }], IDENTITY, OWNER), undefined);
  assert.equal(simulatedAgentId([create, register], [{ status: 'success' }], IDENTITY, OWNER), undefined);
});

test('readGatewayState reads both delegate authorizations and the prepaid balance; refuses a network with no gateway', async () => {
  const sel = (sig: string) => toFunctionSelector(sig);
  const reads: Hex[] = [];
  const rpc = {
    readContract: async ({ functionName, args }: any) => {
      reads.push(functionName);
      if (functionName === 'isDelegateAuthorized') return args[1] === net.agentsGateway.submitKey;
      if (functionName === 'prepaidBalanceOf') return args[0] === AGENT ? budget : 0n;
      throw new Error(`unexpected ${functionName} ${sel('x()')}`);
    },
  } as any;
  assert.deepEqual(await readGatewayState(rpc, net, AGENT), { submitKey: true, funded: true, facilitator: false });
  assert.deepEqual(await readGatewayState(rpc, net, OWNER), { submitKey: true, funded: false, facilitator: false });
  await assert.rejects(readGatewayState(rpc, { ...net, agentsGateway: undefined } as any, AGENT), /no agent gateway is known on chain 8200/);
});
