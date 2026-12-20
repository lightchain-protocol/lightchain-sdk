import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  type Address,
  custom,
  decodeFunctionData,
  encodeFunctionResult,
  type Hex,
  keccak256,
  parseTransaction,
  stringToBytes,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import {
  type CallResult,
  feedbackFile,
  feedbackUri,
  giveFeedback,
  Lightchain,
  parseFeedbackUri,
  paymentOf,
  readReputation,
  reputationRegistryAbi,
} from '../src/index.ts';
import devnet from './fixtures/devnet.json' with { type: 'json' };

const account = privateKeyToAccount(devnet.privateKey as Hex);
const network = devnet.network as Lightchain['network'];
const IDENTITY = '0x8004a169fb4a3325136eb29fa0ceb6d2e539a432' as Address;
const IDENTITY_CS = '0x8004A169FB4a3325136EB29fA0ceB6D2e539a432';
const REPUTATION = '0x8004BAa17C55a88189AE136b182e5fdA19dE9b63' as Address;
const AGENT = '0x1111111111111111111111111111111111111111' as Address;
const TX = `0x${'ab'.repeat(32)}` as Hex;
const createdAt = '2026-12-20T12:00:00.000Z';
const payment = { txHash: TX, payer: account.address, agent: AGENT, chainId: network.chainId };

test('feedbackFile has the ERC-8004 fields and the x402 proof of payment', () => {
  const file = feedbackFile({
    agentId: 22n,
    agentRegistry: `eip155:8200:${IDENTITY_CS}`,
    clientAddress: account.address,
    value: 95,
    valueDecimals: 0,
    tag1: 'starred',
    endpoint: 'https://atlas.agents.testnet.lightchain.ai/v1/call/summarise',
    proofOfPayment: { fromAddress: account.address, toAddress: AGENT, chainId: 8200, txHash: TX },
    createdAt,
  });
  assert.deepEqual(file, {
    agentRegistry: `eip155:8200:${IDENTITY_CS}`,
    agentId: 22,
    clientAddress: `eip155:8200:${account.address}`,
    createdAt,
    value: 95,
    valueDecimals: 0,
    tag1: 'starred',
    endpoint: 'https://atlas.agents.testnet.lightchain.ai/v1/call/summarise',
    proofOfPayment: { fromAddress: account.address, toAddress: AGENT, chainId: '8200', txHash: TX },
  });
  // Empty optional fields are left out; ids past 2^53 stay exact as strings.
  const big = feedbackFile({ ...baseInput(), agentId: 2n ** 60n, value: -(2n ** 70n), tag1: '', tag2: '' });
  assert.equal(big.agentId, (2n ** 60n).toString());
  assert.equal(big.value, (-(2n ** 70n)).toString());
  assert.ok(!('tag1' in big) && !('tag2' in big) && !('endpoint' in big));
  assert.throws(() => feedbackFile({ ...baseInput(), agentRegistry: IDENTITY }), /eip155/);
});

function baseInput() {
  return {
    agentId: 1n,
    agentRegistry: `eip155:8200:${IDENTITY_CS}`,
    clientAddress: account.address,
    value: 1,
    valueDecimals: 0,
    proofOfPayment: { fromAddress: account.address, toAddress: AGENT, chainId: 8200, txHash: TX },
    createdAt,
  };
}

test('the data URI round-trips and the hash is keccak256 of the JSON it carries', () => {
  const file = feedbackFile({ ...baseInput(), tag2: 'naïve – ✓' });
  const { json, feedbackURI, feedbackHash } = feedbackUri(file);
  assert.ok(feedbackURI.startsWith('data:application/json;base64,'));
  assert.deepEqual(parseFeedbackUri(feedbackURI), file);
  assert.equal(Buffer.from(feedbackURI.split(',')[1], 'base64').toString('utf8'), json);
  assert.equal(feedbackHash, keccak256(stringToBytes(json)));
});

/** A chain that takes one transaction: fills, accepts and confirms it. `sent` keeps the raw transactions. */
function fakeChain() {
  const raws: Hex[] = [];
  const transport = custom({
    async request({ method, params }: { method: string; params?: any }) {
      switch (method) {
        case 'eth_chainId':
          return `0x${network.chainId.toString(16)}`;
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
        case 'eth_getTransactionReceipt':
          return {
            transactionHash: params[0], blockHash: `0x${'11'.repeat(32)}`, blockNumber: '0x10', status: '0x1', logs: [],
            from: account.address, to: REPUTATION, gasUsed: '0x1', cumulativeGasUsed: '0x1', effectiveGasPrice: '0x1',
            transactionIndex: '0x0', type: '0x2', logsBloom: `0x${'00'.repeat(256)}`, contractAddress: null,
          };
        default:
          throw new Error(`unexpected RPC call ${method}`);
      }
    },
  });
  return { transport, raws };
}

test('giveFeedback sends ReputationRegistry.giveFeedback with the feedback file and its hash', async () => {
  const chain = fakeChain();
  const lc = new Lightchain({ network, apiKey: devnet.apiKey, account, transport: chain.transport, fetch: () => Promise.reject(new Error('no HTTP')) });
  const hash = await giveFeedback(lc, {
    reputationRegistry: REPUTATION,
    identityRegistry: IDENTITY,
    agentId: 22n,
    value: 87,
    valueDecimals: 1,
    tag1: 'starred',
    endpoint: 'https://atlas.agents.test/v1/call/summarise',
    payment,
    createdAt,
  });
  assert.equal(chain.raws.length, 1);
  assert.equal(hash, keccak256(chain.raws[0]));
  const tx = parseTransaction(chain.raws[0]);
  assert.equal(tx.to?.toLowerCase(), REPUTATION.toLowerCase());
  assert.equal(tx.value ?? 0n, 0n);

  const expectedFile = feedbackFile({
    agentId: 22n,
    agentRegistry: `eip155:${network.chainId}:${IDENTITY_CS}`,
    clientAddress: account.address,
    value: 87,
    valueDecimals: 1,
    tag1: 'starred',
    endpoint: 'https://atlas.agents.test/v1/call/summarise',
    proofOfPayment: { fromAddress: account.address, toAddress: AGENT, chainId: network.chainId, txHash: TX },
    createdAt,
  });
  const { feedbackURI, feedbackHash } = feedbackUri(expectedFile);
  const call = decodeFunctionData({ abi: reputationRegistryAbi, data: tx.data as Hex });
  assert.equal(call.functionName, 'giveFeedback');
  assert.deepEqual(call.args, [22n, 87n, 1, 'starred', '', 'https://atlas.agents.test/v1/call/summarise', feedbackURI, feedbackHash]);
  // The exact calldata: selector of giveFeedback(uint256,int128,uint8,string,string,string,string,bytes32).
  assert.equal(tx.data?.slice(0, 10), keccak256(stringToBytes('giveFeedback(uint256,int128,uint8,string,string,string,string,bytes32)')).slice(0, 10));
});

test('giveFeedback refuses without an account, from a wallet that did not pay, or on another chain', async () => {
  const chain = fakeChain();
  const noFetch = () => Promise.reject(new Error('no HTTP'));
  const args = { reputationRegistry: REPUTATION, identityRegistry: IDENTITY, agentId: 22n, value: 1, payment };
  const keyOnly = new Lightchain({ network, apiKey: devnet.apiKey, transport: chain.transport, fetch: noFetch });
  await assert.rejects(giveFeedback(keyOnly, args), /needs account/);
  await assert.rejects(keyOnly.sendContract('giveFeedback', { to: REPUTATION, data: '0x' }), /giveFeedback needs account/);
  const lc = new Lightchain({ network, apiKey: devnet.apiKey, account, transport: chain.transport, fetch: noFetch });
  await assert.rejects(giveFeedback(lc, { ...args, payment: { ...payment, payer: AGENT } }), /payer/);
  await assert.rejects(giveFeedback(lc, { ...args, payment: { ...payment, chainId: 1 } }), /chain/);
  await assert.rejects(giveFeedback(lc, { ...args, valueDecimals: 19 }), /valueDecimals/);
  assert.equal(chain.raws.length, 0);
});

test('readReputation decodes getSummary', async () => {
  const calls: { to: string; data: Hex }[] = [];
  const transport = custom({
    async request({ method, params }: { method: string; params?: any }) {
      assert.equal(method, 'eth_call');
      calls.push(params[0]);
      return encodeFunctionResult({ abi: reputationRegistryAbi, functionName: 'getSummary', result: [3n, -150n, 2] });
    },
  });
  const clients = [account.address, AGENT];
  const summary = await readReputation(network, { reputationRegistry: REPUTATION, agentId: 22, clients, tag1: 'starred', transport });
  assert.deepEqual(summary, { count: 3n, summaryValue: -150n, summaryValueDecimals: 2 });
  assert.equal(calls[0].to.toLowerCase(), REPUTATION.toLowerCase());
  assert.deepEqual(decodeFunctionData({ abi: reputationRegistryAbi, data: calls[0].data }).args, [22n, clients, 'starred', '']);
  await assert.rejects(readReputation(network, { reputationRegistry: REPUTATION, agentId: 22, clients: [], transport }), /clients/);
});

test('paymentOf turns a call result and its settlement into the feedback payment', () => {
  const result = { agent: AGENT, chainId: 8200, tool: 'summarise' } as CallResult;
  assert.deepEqual(paymentOf(result, { hash: TX, amount: 5n }, account.address), {
    txHash: TX,
    payer: account.address,
    agent: AGENT,
    chainId: 8200,
  });
});
