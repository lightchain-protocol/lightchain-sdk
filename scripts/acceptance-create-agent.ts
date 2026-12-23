// End to end on Testnet, as a newcomer who follows the Create an Agent guide: create an agent with
// its own .lcai name, enable the gateway, give it an ERC-8004 identity, then check every effect on
// chain and on the gateway, call it over MCP (paid from its budget) and with x402 (paid by the
// caller), and verify the answer against chain. Re-running each step must be refused or send nothing.
//
//   WALLET_PRIVATE_KEY=0x... npm run acceptance:create-agent
//   FUNDER_PRIVATE_KEY=0x... npm run acceptance:create-agent:fresh      (a wallet made for this run)
//
// The wallet needs about 2.3 LCAI: 1 in fees (read on chain), the 1 LCAI budget, a 0.1 LCAI
// prepaid deposit for the x402 call, and gas. The fees and the budget stay with the agent.
// Optional: LABEL (default ci-<time>), MODEL (default llama3-8b), RPC_URL (default the public one),
// WAIT_SECONDS (default 300: how long the gateway may take to serve the card and the identity).
import assert from 'node:assert/strict';
import { createPublicClient, formatEther, type Hex, http, isAddressEqual, parseAbi, parseEther } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import {
  agentProfile,
  agentRegistrationUrl,
  callAgent,
  callDeps,
  createAgent,
  defaultResolveDeps,
  enableGateway,
  jobRegistryAbi,
  Lightchain,
  networks,
  type Payment,
  quoteAgent,
  registerAgentIdentity,
  resolveAgent,
  verifyCall,
} from '../src/index.ts';
import { readGatewayState } from './create-agent-plan.ts';

const env = process.env;
if (!env.WALLET_PRIVATE_KEY) throw new Error('usage: WALLET_PRIVATE_KEY=0x... npm run acceptance:create-agent');
const net = { ...networks.testnet, rpcUrl: env.RPC_URL || networks.testnet.rpcUrl };
const label = env.LABEL ?? `ci-${Date.now().toString(36)}`;
const model = env.MODEL ?? 'llama3-8b';
const waitMs = Number(env.WAIT_SECONDS ?? 300) * 1000;
const budget = parseEther('1');
const account = privateKeyToAccount(env.WALLET_PRIVATE_KEY as Hex);
const rpc = createPublicClient({ transport: http(net.rpcUrl) });
const payments: Payment[] = [];
const lc = new Lightchain({ network: net, payment: 'per-call', account, maxPaymentWei: parseEther('0.05'), onPayment: (p) => payments.push(p) });

const step = (s: string) => console.log(`\n== ${s} ==`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const nonce = () => rpc.getTransactionCount({ address: account.address, blockTag: 'pending' });
async function until<T>(what: string, probe: () => Promise<T | undefined>): Promise<T> {
  const start = Date.now();
  let last: unknown;
  while (Date.now() - start < waitMs) {
    try {
      const got = await probe();
      if (got !== undefined) {
        console.log(`  ${what}: after ${Math.round((Date.now() - start) / 1000)} s`);
        return got;
      }
    } catch (e) {
      last = e;
    }
    await sleep(5_000);
  }
  throw new Error(`${what}: not within ${waitMs / 1000} s${last ? ` (last error: ${(last as Error).message})` : ''}`);
}
const profile = agentProfile({
  description: 'Acceptance agent: summarises the text it is given.',
  tools: [
    {
      id: 'summarise',
      name: 'Summarise a text',
      description: 'Summarise the text you are given in one sentence.',
      inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    },
  ],
});
const text = 'Lightchain is an EVM chain where staked workers claim AI inference jobs through sortition and commit every answer on chain.';

console.log(`wallet ${account.address}, ${formatEther(await rpc.getBalance({ address: account.address }))} LCAI; label ${label}.lcai; model ${model}`);

step('1. quote: the fees are read from chain');
const quote = await quoteAgent(net, { label, tier: 1 });
console.log(`  activation ${formatEther(quote.activationFee)} + name ${formatEther(quote.nameFee)} = ${formatEther(quote.total)} LCAI`);
assert.equal(quote.total, quote.activationFee + quote.nameFee);

step('2. createAgent: the agent, owned by the wallet, and its name resolving to it');
const walletBefore = await rpc.getBalance({ address: account.address });
const created = await createAgent(lc, { label, tier: 1, model, profile, funding: budget });
const { agent } = created;
console.log(`  agent ${agent} tx ${created.tx}`);
assert.equal(created.endpoint, `https://${label}.${net.agentsDomain}`);
const [nameOwner, resolved] = await rpc.readContract({ address: net.agentRegistry, abi: parseAbi(['function resolve(string) view returns (address, address)']), functionName: 'resolve', args: [label] });
assert.ok(isAddressEqual(resolved, agent) && isAddressEqual(nameOwner, account.address), `${label}.lcai resolves to the agent, owned by the wallet`);
assert.equal(await rpc.getBalance({ address: agent }), budget, 'the agent holds exactly the funding');
const spent = walletBefore - (await rpc.getBalance({ address: account.address }));
assert.ok(spent >= quote.total + budget && spent < quote.total + budget + parseEther('0.05'), `the wallet paid the fees plus the funding (and gas): ${formatEther(spent)}`);

step('3. createAgent again with the same label: refused, nothing sent');
const n3 = await nonce();
await assert.rejects(createAgent(lc, { label, tier: 1, model, profile, funding: budget }), (e: Error) => {
  console.log(`  refused: ${e.message.slice(0, 120)}`);
  return true;
});
assert.equal(await nonce(), n3, 'no transaction was sent');

step('4. enableGateway: submit key with the budget, registry funded, facilitator with allowance 0');
const gw = await enableGateway(lc, agent, { budget });
console.log(`  setDelegate ${gw.delegate}\n  fundRegistry ${gw.fund}\n  facilitator ${gw.facilitator}`);
assert.deepEqual(await readGatewayState(rpc, net, agent), { submitKey: true, funded: true, facilitator: true });
const agentPrepaid = () => rpc.readContract({ address: net.jobRegistry, abi: jobRegistryAbi, functionName: 'prepaidBalanceOf', args: [agent] });
assert.equal(await agentPrepaid(), budget, 'the agent prepaid exactly the budget');
assert.equal(await rpc.getBalance({ address: agent }), 0n, 'the budget left the agent contract');

step('5. registerAgentIdentity: the token is the agent\'s and points at its registration file');
const id = await registerAgentIdentity(lc, { agent: { label, address: agent } });
const { agentId } = id;
console.log(`  agentId ${agentId} register ${id.txs.register} transfer ${id.txs.transfer}`);
const identityAbi = parseAbi(['function ownerOf(uint256) view returns (address)', 'function tokenURI(uint256) view returns (string)']);
const registry = net.erc8004.identityRegistry;
assert.ok(isAddressEqual(await rpc.readContract({ address: registry, abi: identityAbi, functionName: 'ownerOf', args: [agentId] }), agent), 'the agent owns the token');
assert.equal(await rpc.readContract({ address: registry, abi: identityAbi, functionName: 'tokenURI', args: [agentId] }), agentRegistrationUrl(net, label));

step('6. registerAgentIdentity again: the same agentId, nothing sent');
const n6 = await nonce();
const again = await registerAgentIdentity(lc, { agent: { label, address: agent } });
assert.equal(again.agentId, agentId);
assert.equal(await nonce(), n6, 'no transaction was sent');

step('7. the gateway serves the agent: its card equals the chain render');
const served = await until('card served and checked against chain', async () => {
  try {
    return await resolveAgent(`${label}.lcai`, defaultResolveDeps(net));
  } catch {
    return undefined;
  }
});
assert.deepEqual(served.tools.map((t) => t.id), ['summarise']);
assert.ok(isAddressEqual(served.address, agent));

step('8. the registration file lists the agentId');
await until('registration file lists the agentId', async () => {
  const r = await fetch(agentRegistrationUrl(net, label));
  if (r.status !== 200) return undefined;
  const file = (await r.json()) as { registrations?: { agentId: number; agentRegistry: string }[] };
  return file.registrations?.find((x) => BigInt(x.agentId) === agentId && x.agentRegistry === `eip155:${net.chainId}:${registry}`);
});

step('9. MCP: tools/list, then tools/call paid from the agent\'s budget');
const mcp = async (method: string, params: object) => {
  const r = await fetch(`${created.endpoint}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  assert.equal(r.status, 200, `MCP ${method}: HTTP ${r.status}`);
  return ((await r.json()) as { result: any }).result;
};
const listed = await mcp('tools/list', {});
assert.deepEqual(listed.tools.map((t: { name: string }) => t.name), ['summarise']);
const mcpOut = await mcp('tools/call', { name: 'summarise', arguments: { text } });
assert.ok(!mcpOut.isError, `MCP call failed: ${JSON.stringify(mcpOut.content)}`);
const mcpReceipt = mcpOut._meta?.['ai.lightchain/receipt'];
console.log(`  answer: ${String(mcpOut.content?.[0]?.text).slice(0, 160)}`);
console.log(`  job ${mcpReceipt?.jobId ?? JSON.stringify(mcpReceipt).slice(0, 120)}`);
const afterMcp = await agentPrepaid();
assert.ok(afterMcp < budget, `the MCP call was paid from the agent's budget (${formatEther(budget)} → ${formatEther(afterMcp)})`);

step('10. x402: a caller pays per call, the answer verifies against chain, the agent\'s budget is untouched');
const { balance } = await lc.getBalance();
if (balance < parseEther('0.05')) console.log(`  deposit ${await lc.deposit(parseEther('0.1'))}`);
const payerBefore = (await lc.getBalance()).balance;
const result = await callAgent(served, 'summarise', { text }, callDeps(lc, served));
console.log(`  answer: ${String(result.answer ?? JSON.stringify(result.output)).slice(0, 160)}`);
console.log(`  job ${result.job.job_id} session ${result.job.session_id} worker ${result.job.worker}`);
assert.equal(payments.length, 1, 'one x402 settlement');
const payerAfter = (await lc.getBalance()).balance;
assert.equal(payerBefore - payerAfter, payments[0]!.amount, 'the caller was charged exactly the settled amount');
assert.equal(await agentPrepaid(), afterMcp, 'the x402 call did not spend the agent\'s budget');
const check = await verifyCall(served, result, net);
console.log(`  verifyCall match ${check.match} ${JSON.stringify(check.reasons)}`);
assert.equal(check.match, true, `verifyCall: ${check.reasons.join('; ')}`);

console.log(`\nacceptance:create-agent ok: ${label}.lcai ${agent}, agentId ${agentId}`);
