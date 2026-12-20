// Create your own agent on Testnet, and let the agent gateway serve it, in one command:
// quote, check the wallet can pay, createAgent, enableGateway, then wait for its card.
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
// DRY_RUN=1     quote and simulate every transaction in one eth_simulateV1 block. Without
//               WALLET_PRIVATE_KEY it simulates from OWNER, or from a fresh address; a sender
//               without the LCAI is simulated with its balance overridden, and says so.
//
// Re-running after a partial run: if LABEL already resolves to an agent this wallet owns, the
// creation is skipped and only the gateway step runs.
import { readFileSync } from 'node:fs';
import { type Address, createPublicClient, formatEther, type Hex, http, isAddressEqual, parseEther, zeroAddress } from 'viem';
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
  enableGatewayTxs,
  Lightchain,
  networks,
  quoteAgent,
  revertReason,
} from '../src/index.ts';

const env = process.env;
const net = networks.testnet;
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
const rpc = createPublicClient({ transport: http(net.rpcUrl), cacheTime: 0 });
const endpoint = `https://${label}.${net.agentsDomain}`;

console.log(`${dryRun ? 'DRY RUN — nothing is sent.\n' : ''}network   testnet (chain ${net.chainId})`);
console.log(`owner     ${owner}${account ? '' : env.OWNER ? ' (OWNER)' : ' (a fresh address: no key given)'}`);
console.log(`agent     ${label}.lcai, tier ${tier}, model ${model}`);
console.log(`tools     ${profileInput.tools.map((t) => t.id).join(', ')}  (profile ${(profile.length - 2) / 2} bytes)`);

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
    const txs = [create, ...enableGatewayTxs(net, predicted, { budget })];
    if (short) console.log(`  the wallet is short by ${lcai(needed - balance)}: a real run would refuse. Simulating with its balance overridden.`);
    console.log(`\nsimulation (eth_simulateV1, one block, in order) — agent will be ${predicted}`);
    const { results } = await rpc.simulateCalls({
      account: owner,
      calls: txs.map((t) => ({ to: t.to, data: t.data, value: t.value })),
      ...(short && { stateOverrides: [{ address: owner, balance: needed }] }),
    });
    let ok = true;
    results.forEach((r, i) => {
      const t = txs[i];
      // After a failed createAgent the rest run against an empty address: they say nothing.
      if (!ok) return console.log(`  --    ${t.name.padEnd(26)} not simulated: an earlier call failed`);
      const good = r.status === 'success';
      ok &&= good;
      const extra = i === 0 && good ? `  → ${r.data.length >= 66 ? `0x${r.data.slice(26, 66)}` : r.data}` : '';
      console.log(`  ${good ? 'ok  ' : 'FAIL'}  ${t.name.padEnd(26)} to ${t.to}  value ${lcai(t.value)}  gas ${r.gasUsed}${good ? extra : `  ${revertReason(r.error)}`}`);
    });
    console.log(ok ? '\nDRY RUN ok: every transaction simulates. Nothing was sent.' : '\nDRY RUN: a transaction would revert. Nothing was sent.');
    process.exit(ok ? 0 : 1);
  }

  if (short) fail(`the wallet holds ${lcai(balance)}, needs ${lcai(needed)}. Get testnet LCAI from https://lightfaucet.ai/.`);
  const lc = new Lightchain({ network: net, payment: 'per-call', maxPaymentWei: 1n, account: account! });
  console.log('\ncreating…');
  const created = await createAgent(lc, { label, tier, model, profile, funding: toAgent }).catch((e: Error) => fail(e.message));
  agent = created.agent;
  console.log(`  createAgent  ${created.tx}\n  agent        ${agent}`);
}

if (dryRun) {
  // Resuming in a dry run: simulate the gateway step against the existing agent.
  const txs = enableGatewayTxs(net, agent, { budget });
  const { results } = await rpc.simulateCalls({ account: owner, calls: txs.map((t) => ({ to: t.to, data: t.data })) });
  results.forEach((r, i) => console.log(`  ${r.status === 'success' ? 'ok  ' : 'FAIL'}  ${txs[i].name}${r.status === 'success' ? '' : `  ${revertReason(r.error)}`}`));
  process.exit(results.every((r) => r.status === 'success') ? 0 : 1);
}

const lc = new Lightchain({ network: net, payment: 'per-call', maxPaymentWei: 1n, account: account! });
console.log('\nenabling the gateway…');
const gw = await enableGateway(lc, agent, { budget }).catch((e: Error) => fail(e.message));
console.log(`  setDelegate(submit key)    ${gw.delegate}\n  fundRegistry(${formatEther(budget)})  ${gw.fund}\n  setDelegate(facilitator)   ${gw.facilitator}`);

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
