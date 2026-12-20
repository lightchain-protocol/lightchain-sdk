// ERC-8004 on testnet, end to end: the agent's registration file and its verified binding,
// the card's _meta, the identity NFT on chain, then a paid call whose x402 settlement backs a
// reputation feedback, read back through getSummary.
//
//   WALLET_PRIVATE_KEY=0x... node scripts/acceptance-erc8004.ts
//
// Optional: AGENT (default atlas.lcai), AGENT_ID (default 0), IDENTITY, REPUTATION.
// The wallet pays one call (deposits 0.025 LCAI if its prepaid balance is short).
import assert from 'node:assert/strict';
import { createPublicClient, type Hex, http, isAddressEqual, parseAbi } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import {
  callAgent,
  callDeps,
  defaultResolveDeps,
  giveFeedback,
  Lightchain,
  networks,
  type Payment,
  paymentOf,
  readReputation,
  resolveAgent,
  verifyCall,
} from '../src/index.ts';

const env = process.env;
const net = networks.testnet;
const IDENTITY = (env.IDENTITY ?? '0x90D9CfD4BF79F51a49c52FA5083A655De525cc28') as Hex;
const REPUTATION = (env.REPUTATION ?? '0x9de3Ace3C15D8e8b96c21e67693360c55DBe58cF') as Hex;
const agentId = BigInt(env.AGENT_ID ?? 0);
const name = env.AGENT ?? 'atlas.lcai';
const chain = createPublicClient({ transport: http(net.rpcUrl) });
const step = (s: string) => console.log(`\n== ${s} ==`);

const payments: Payment[] = [];
const lc = new Lightchain({
  network: net,
  payment: 'per-call',
  account: privateKeyToAccount(env.WALLET_PRIVATE_KEY as Hex),
  maxPaymentWei: 5n * 10n ** 16n,
  onPayment: (p) => payments.push(p),
});

step('1. resolve the agent (card body must still equal the chain render)');
const agent = await resolveAgent(name, defaultResolveDeps(net));
console.log(agent.name, agent.address);
const regUrl = `${agent.endpoint}/.well-known/agent-registration.json`;

step('2. identity NFT on chain');
const idAbi = parseAbi(['function ownerOf(uint256) view returns (address)', 'function tokenURI(uint256) view returns (string)']);
const owner = await chain.readContract({ address: IDENTITY, abi: idAbi, functionName: 'ownerOf', args: [agentId] });
const uri = await chain.readContract({ address: IDENTITY, abi: idAbi, functionName: 'tokenURI', args: [agentId] });
console.log(`agentId ${agentId}: owner ${owner}, tokenURI ${uri}`);
assert.ok(isAddressEqual(owner, agent.address), 'the identity NFT belongs to the agent contract');
assert.equal(uri, regUrl);

step('3. registration file served by the gateway');
const reg = await (await fetch(regUrl)).json();
console.log(JSON.stringify(reg, null, 1).slice(0, 900));
assert.equal(reg.type, 'https://eips.ethereum.org/EIPS/eip-8004#registration-v1');
assert.equal(reg.x402Support, true);
assert.equal(reg.active, true);
assert.equal(String(reg.registrations?.[0]?.agentId), String(agentId));
assert.equal(reg.registrations?.[0]?.agentRegistry.toLowerCase(), `eip155:${net.chainId}:${IDENTITY}`.toLowerCase());
assert.ok(reg.services.some((s: { name: string }) => s.name === 'A2A'));
assert.ok(reg.services.some((s: { name: string }) => s.name === 'MCP'));

step('4. agent card _meta names the binding');
const card = await (await fetch(`${agent.endpoint}/.well-known/agent-card.json?t=${Date.now()}`, { cache: 'no-store' })).json();
const meta = card._meta?.['ai.lightchain/erc8004'];
console.log(meta);
assert.equal(String(meta?.agentId), String(agentId));

step('5. paid call (x402), verified against chain');
const { balance } = await lc.getBalance();
if (balance < 3n * 10n ** 16n) console.log(`deposit tx ${await lc.deposit(25n * 10n ** 15n)}`);
const result = await callAgent(agent, 'summarise', { text: 'ERC-8004 acceptance: feedback on Lightchain is backed by an x402 payment settled on chain.' }, callDeps(lc, agent));
assert.equal(payments.length, 1, 'one settlement');
console.log(`job ${result.job.job_id}, settlement ${payments[0]!.hash}`);
const v = await verifyCall(agent, result, net);
assert.equal(v.match, true, v.reasons.join('; '));

step('6. feedback backed by that payment');
const payment = paymentOf(result, payments[0]!, lc.address!);
const tx = await giveFeedback(lc, { reputationRegistry: REPUTATION, identityRegistry: IDENTITY, agentId, value: 90, valueDecimals: 0, tag1: 'quality', endpoint: `${agent.endpoint}/v1/call/summarise`, payment });
console.log(`giveFeedback tx ${tx}`);

step('7. reputation read back');
const rep = await readReputation(net, { reputationRegistry: REPUTATION, agentId, clients: [lc.address!] });
console.log(rep);
assert.ok(rep.count >= 1n, 'getSummary counts the feedback');

step('8. the proof of payment is a real settlement to the agent');
const rcpt = await chain.getTransactionReceipt({ hash: payments[0]!.hash });
const used = parseAbi(['event DebitAuthorizationUsed(address indexed payer, bytes32 indexed nonce, uint256 indexed jobId, uint256 amount)']);
const { decodeEventLog } = await import('viem');
const debit = rcpt.logs.map((l) => { try { return decodeEventLog({ abi: used, ...l }); } catch { return null; } }).find((d) => d?.eventName === 'DebitAuthorizationUsed');
assert.ok(debit && isAddressEqual(debit.args.payer, lc.address!), 'DebitAuthorizationUsed by this payer');
assert.equal(String(debit.args.jobId), result.job.job_id);
console.log(`DebitAuthorizationUsed: payer ${debit.args.payer}, job ${debit.args.jobId}, amount ${debit.args.amount}`);

console.log(`\nPASS: ${name} is ERC-8004 agent ${agentId} on chain ${net.chainId}; payment-backed feedback ${tx}`);
