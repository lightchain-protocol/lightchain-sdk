// Create your own agent on Testnet, and let the agent gateway serve it, in one command:
// quote, check the wallet can pay, createAgent, enableGateway, give it an ERC-8004 identity,
// then wait for its card and its registration file.
//
//   WALLET_PRIVATE_KEY=0x... LABEL=my-agent npm run create-agent
//   DRY_RUN=1 LABEL=my-agent npm run create-agent       (quotes and simulates; sends nothing)
//
// LABEL         the .lcai label, without .lcai (required)
// TIER          agent tier, default 1
// MODEL         model name, default llama3-8b
// PROFILE_FILE  JSON { description, tools, image? }; default a summarise + echo example
// BUDGET        LCAI the agent prepays for its MCP calls, default 1
// FUNDING       LCAI left in the agent's own balance past BUDGET, default 0
// GAS_MARGIN    LCAI kept for gas on top of the rest, default 0.05
// ERC8004=0     skip the ERC-8004 identity (on by default where the network has a registry):
//               register(<registration file URL>) mints the token to the owner, then
//               transferFrom(owner, agent, agentId) gives it to the agent contract.
// RPC_URL       the JSON-RPC endpoint, default the network's public one
// DRY_RUN=1     quote and simulate every transaction in one eth_simulateV1 block. Without
//               WALLET_PRIVATE_KEY it simulates from OWNER, or from a fresh address; a sender
//               without the LCAI is simulated with its balance overridden, and says so. The
//               agentId is read from the simulated register's Registered log, and the block is
//               simulated again with the transferFrom of that agentId.
//
// Re-running after a partial run skips what is done: an agent LABEL already resolves to for
// this wallet is not created again, gateway transactions already in effect are not sent again,
// and a token already bound to the agent (or registered but not yet transferred) is reused.
import { readFileSync } from 'node:fs';
import { type Address, createPublicClient, formatEther, type Hex, http, isAddressEqual, parseEther, type PublicClient, zeroAddress } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import {
  type AgentProfileInput,
  agentFactoryAbi,
  agentProfile,
  agentRegistryAbi,
  agentSalt,
  createAgent,
  createAgentTx,
  enableGateway,
  type EncodedTx,
  findAgentIdentity,
  Lightchain,
  networks,
  quoteAgent,
  registerAgentIdentity,
  revertReason,
} from '../src/index.ts';
import { erc8004Enabled, type PlanInput, planTxs, readGatewayState, simulatedAgentId } from './create-agent-plan.ts';

const env = process.env;
const net = { ...networks.testnet, rpcUrl: env.RPC_URL || networks.testnet.rpcUrl };
const withIdentity = erc8004Enabled(net, env);
const fail = (msg: string): never => {
  console.error(`create-agent: ${msg}`);
  process.exit(1);
};
const lcai = (v: bigint) => `${formatEther(v)} LCAI`;
const amount = (name: string, fallback: string) => {
  const raw = env[name] ?? fallback;
  try {
    const v = parseEther(raw);
    if (v < 0n) throw new Error();
    return v;
  } catch {
    return fail(`${name} is an amount of LCAI, such as 1 or 0.5; got ${JSON.stringify(raw)}.`);
  }
};

const EXAMPLE: AgentProfileInput = {
  description: 'An example agent: summarises or repeats the text it is given.',
  tools: [
    {
      id: 'summarise',
      name: 'Summarise a text',
      description: 'Summarise the text you are given in one sentence.',
      inputSchema: {
        type: 'object',
        properties: { text: { type: 'string', maxLength: 20000 } },
        required: ['text'],
        additionalProperties: false,
      },
      params: { numCtx: 4096, numPredict: 128 },
    },
    {
      id: 'echo',
      name: 'Echo',
      description: 'Repeat the text you are given, word for word, and nothing else.',
      inputSchema: {
        type: 'object',
        properties: { text: { type: 'string', maxLength: 2000 } },
        required: ['text'],
        additionalProperties: false,
      },
      params: { numCtx: 2048, numPredict: 256 },
    },
  ],
};

const label = env.LABEL ?? fail('set LABEL: the .lcai label of your agent, without .lcai.');
const tier = Number(env.TIER ?? 1);
const model = env.MODEL ?? 'llama3-8b';
const budget = amount('BUDGET', '1');
const funding = amount('FUNDING', '0');
const gasMargin = amount('GAS_MARGIN', '0.05');
const dryRun = env.DRY_RUN === '1';
if (budget === 0n) fail('BUDGET is more than 0: it pays for the agent\'s MCP calls.');

const readProfileFile = (file: string): AgentProfileInput => {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (e) {
    return fail(`PROFILE_FILE ${file}: ${(e as Error).message}`);
  }
};
const profileInput = env.PROFILE_FILE ? readProfileFile(env.PROFILE_FILE) : EXAMPLE;
const encodeProfile = (): Hex => {
  try {
    return agentProfile(profileInput);
  } catch (e) {
    return fail(`the profile: ${(e as Error).message}`);
  }
};
const profile = encodeProfile();

const key = env.WALLET_PRIVATE_KEY as Hex | undefined;
if (!key && !dryRun) fail('set WALLET_PRIVATE_KEY: the wallet that pays for and owns the agent (or DRY_RUN=1).');
const account = key ? privateKeyToAccount(key) : undefined;
const owner: Address = account?.address ?? (env.OWNER as Address | undefined) ?? privateKeyToAccount(generatePrivateKey()).address;
const rpc: PublicClient = createPublicClient({ transport: http(net.rpcUrl), cacheTime: 0 });
const endpoint = `https://${label}.${net.agentsDomain}`;

console.log(`${dryRun ? 'DRY RUN — nothing is sent.\n' : ''}network   testnet (chain ${net.chainId})`);
console.log(`owner     ${owner}${account ? '' : env.OWNER ? ' (OWNER)' : ' (a fresh address: no key given)'}`);
console.log(`agent     ${label}.lcai, tier ${tier}, model ${model}`);
console.log(`tools     ${profileInput.tools.map((t) => t.id).join(', ')}  (profile ${(profile.length - 2) / 2} bytes)`);
console.log(`ERC-8004  ${withIdentity ? `identity registry ${net.erc8004.identityRegistry}` : 'skipped (ERC8004=0)'}`);
if (net.rpcUrl !== networks.testnet.rpcUrl) console.log(`rpc       ${net.rpcUrl}`);

/**
 * Simulates the plan in one eth_simulateV1 block, in order, and exits. The agentId is not known
 * before register runs: a first pass reads it from the simulated Registered log, and the block
 * is simulated again with transferFrom of that agentId.
 */
async function simulatePlan(p: PlanInput, overrides?: { address: Address; balance: bigint }[]): Promise<never> {
  const sim = (txs: EncodedTx[]) =>
    rpc.simulateCalls({
      account: owner,
      calls: txs.map((t) => ({ to: t.to, data: t.data, value: t.value })),
      ...(overrides && { stateOverrides: overrides }),
    });
  let txs = planTxs(p);
  if (txs.length === 0) {
    console.log('\nnothing left to do: the agent, its gateway step and its identity are in place.');
    process.exit(0);
  }
  let { results } = await sim(txs);
  let agentId: bigint | undefined;
  if (p.identity === null) {
    agentId = simulatedAgentId(txs, results, net.erc8004.identityRegistry, owner);
    if (agentId !== undefined) ({ results } = await sim((txs = planTxs({ ...p, agentId }))));
  } else if (p.identity) {
    agentId = p.identity.agentId;
  }
  console.log(`\nsimulation (eth_simulateV1, one block, in order) — agent ${p.agent}`);
  let ok = true;
  results.forEach((r, i) => {
    const t = txs[i];
    // After a failed call the rest may run against state that is not there: they say nothing.
    if (!ok) return console.log(`  --    ${t.name.padEnd(26)} not simulated: an earlier call failed`);
    const good = r.status === 'success';
    ok &&= good;
    let extra = '';
    if (good && t.name === 'createAgent') extra = `  → ${r.data.length >= 66 ? `0x${r.data.slice(26, 66)}` : r.data}`;
    if (good && t.name === 'register') extra = `  → agentId ${agentId} (simulated)`;
    if (good && t.name === 'transferFrom') extra = `  → agentId ${agentId} to the agent`;
    console.log(`  ${good ? 'ok  ' : 'FAIL'}  ${t.name.padEnd(26)} to ${t.to}  value ${lcai(t.value)}  gas ${r.gasUsed}${good ? extra : `  ${revertReason(r.error)}`}`);
  });
  if (ok && p.identity === null && agentId === undefined) {
    ok = false;
    console.log('  the simulated register emitted no Registered log: transferFrom could not be simulated.');
  }
  if (ok && p.identity === null) {
    console.log(`\n  The real agentId is read from the register receipt; ${agentId} is what it would be if nothing else registers first.`);
  }
  console.log(ok ? '\nDRY RUN ok: every transaction simulates. Nothing was sent.' : '\nDRY RUN: a transaction would revert. Nothing was sent.');
  process.exit(ok ? 0 : 1);
}

// A label this wallet already owns: a run that created the agent but did not finish.
const [nameOwner, existing] = await rpc.readContract({ address: net.agentRegistry, abi: agentRegistryAbi, functionName: 'resolve', args: [label] });
const resume = nameOwner !== zeroAddress && isAddressEqual(nameOwner, owner) && existing !== zeroAddress;

let agent: Address;
if (resume) {
  agent = existing;
  console.log(`\n${label}.lcai already resolves to ${agent}, owned by this wallet: skipping creation.`);
} else {
  const quote = await quoteAgent(net, { label, tier }).catch((e: Error) => fail(e.message));
  const toAgent = budget + funding;
  const needed = quote.total + toAgent + gasMargin;
  const balance = await rpc.getBalance({ address: owner });
  console.log('\ncosts (read from chain now; Testnet fees may change)');
  console.log(`  activation fee (tier ${tier})  ${lcai(quote.activationFee)}`);
  console.log(`  name fee (${label}.lcai)  ${lcai(quote.nameFee)}`);
  console.log(`  to the agent: budget ${lcai(budget)} + funding ${lcai(funding)}`);
  console.log(`  gas margin  ${lcai(gasMargin)}`);
  console.log(`  needed  ${lcai(needed)}; wallet holds ${lcai(balance)}`);
  const short = balance < needed;

  if (dryRun) {
    const salt = agentSalt(label);
    const predicted = await rpc.readContract({
      address: net.agentFactory,
      abi: agentFactoryAbi,
      functionName: 'predictAgentAddress',
      args: [owner, salt, 0n],
    });
    const create = createAgentTx(net, owner, { label, tier, model, profile, funding: toAgent, salt }, quote);
    if (short) console.log(`  the wallet is short by ${lcai(needed - balance)}: a real run would refuse. Simulating with its balance overridden.`);
    await simulatePlan(
      { net, owner, agent: predicted, label, budget, create, identity: withIdentity ? null : false },
      short ? [{ address: owner, balance: needed }] : undefined,
    );
  }

  if (short) fail(`the wallet holds ${lcai(balance)}, needs ${lcai(needed)}. Get testnet LCAI from https://lightfaucet.ai/.`);
  const lc = new Lightchain({ network: net, payment: 'per-call', maxPaymentWei: 1n, account: account! });
  console.log('\ncreating…');
  const created = await createAgent(lc, { label, tier, model, profile, funding: toAgent }).catch((e: Error) => fail(e.message));
  agent = created.agent;
  console.log(`  createAgent  ${created.tx}\n  agent        ${agent}`);
}

const identityNow = () =>
  withIdentity ? findAgentIdentity(net, { agent: { label, address: agent }, owner }).catch((e: Error) => fail(`the identity lookup: ${e.message}`)) : false;

if (dryRun) {
  // Resuming in a dry run: simulate what is left against the existing agent.
  const gateway = await readGatewayState(rpc, net, agent);
  await simulatePlan({ net, owner, agent, label, budget, gateway, identity: await identityNow() });
}

const lc = new Lightchain({ network: net, payment: 'per-call', maxPaymentWei: 1n, account: account! });
const gateway = resume ? await readGatewayState(rpc, net, agent) : undefined;
const gatewayLeft = planTxs({ net, owner, agent, label, budget, gateway, identity: false });
if (gatewayLeft.length === 0) {
  console.log('\nthe gateway step is done already: skipping it.');
} else if (gatewayLeft.length === 3) {
  console.log('\nenabling the gateway…');
  const gw = await enableGateway(lc, agent, { budget }).catch((e: Error) => fail(e.message));
  console.log(`  setDelegate(submit key)    ${gw.delegate}\n  fundRegistry(${formatEther(budget)})  ${gw.fund}\n  setDelegate(facilitator)   ${gw.facilitator}`);
} else {
  console.log('\nfinishing the gateway step…');
  for (const tx of gatewayLeft) {
    await rpc.call({ account: owner, to: tx.to, data: tx.data, value: tx.value }).catch((e) => fail(`${tx.name} would revert: ${revertReason(e)}`));
    console.log(`  ${tx.name.padEnd(26)} ${await lc.sendContract(tx.name, tx).catch((e: Error) => fail(e.message))}`);
  }
}

let agentId: bigint | undefined;
if (withIdentity) {
  console.log('\ngiving the agent its ERC-8004 identity…');
  const id = await registerAgentIdentity(lc, { agent: { label, address: agent } }).catch((e: Error) => fail(e.message));
  agentId = id.agentId;
  if (!id.txs.register && !id.txs.transfer) console.log(`  agentId ${agentId} is the agent's already: skipping.`);
  if (id.txs.register) console.log(`  register      ${id.txs.register}`);
  if (id.txs.transfer) console.log(`  transferFrom  ${id.txs.transfer}`);
  console.log(`  agentId       ${agentId}`);
}

console.log(`\nwaiting for ${endpoint}/.well-known/agent-card.json …`);
type Card = { name: string; skills: { id: string; name: string }[] };
let card: Card | undefined;
for (const until = Date.now() + 60_000; Date.now() < until; await new Promise((r) => setTimeout(r, 3_000))) {
  const r = await fetch(`${endpoint}/.well-known/agent-card.json`).catch(() => undefined);
  if (r?.status === 200) {
    card = (await r.json()) as Card;
    break;
  }
}
if (!card) {
  fail(`the card did not answer 200 within 60 s. The agent exists (${agent}); try ${endpoint}/.well-known/agent-card.json again shortly.`);
  process.exit(1);
}

const first = card.skills[0]?.id ?? '<tool>';
console.log(`\n${card.name} is live`);
console.log(`  agent     ${agent}`);
console.log(`  tools     ${card.skills.map((s) => `${s.id} (${s.name})`).join(', ')}`);
console.log(`  MCP       ${endpoint}/mcp`);
console.log(`  x402      ${endpoint}/v1/call/${first}`);
console.log(`  A2A       ${endpoint}/a2a`);
console.log(`\n  claude mcp add --transport http ${label} ${endpoint}/mcp`);

if (agentId !== undefined) {
  // The gateway scans the identity registry every 30 s; then the file lists the agentId.
  const regUrl = `${endpoint}/.well-known/agent-registration.json`;
  console.log(`\nwaiting for ${regUrl} to list agentId ${agentId} …`);
  type Registration = { registrations?: { agentId: number; agentRegistry: string }[] };
  let listed: { agentId: number; agentRegistry: string } | undefined;
  for (const until = Date.now() + 150_000; Date.now() < until && !listed; ) {
    const r = await fetch(regUrl).catch(() => undefined);
    if (r?.status === 200) listed = ((await r.json().catch(() => ({}))) as Registration).registrations?.find((x) => BigInt(x.agentId) === agentId);
    if (!listed) await new Promise((r) => setTimeout(r, 5_000));
  }
  if (!listed) fail(`${regUrl} did not list agentId ${agentId} within 150 s. The token is the agent's; look again shortly.`);
  console.log(`  ERC-8004  agentId ${listed!.agentId} on ${listed!.agentRegistry}`);
}
