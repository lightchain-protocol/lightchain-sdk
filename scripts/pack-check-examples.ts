// The README's and the docs guides' agent examples, as written there, type-checked by scripts/pack-check.ts
// against the installed package (not against src/). Never run: it only has to compile.
// Keep it in step with README.md "Agents", "Create an agent", "ERC-8004 reputation" and
// docs.lightchain.ai agents/create-an-agent and agents/call-an-agent.
import { formatEther, parseEther } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import {
  agentProfile,
  callAgent,
  callDeps,
  createAgent,
  defaultResolveDeps,
  enableGateway,
  giveFeedback,
  Lightchain,
  networks,
  paymentOf,
  quoteAgent,
  readReputation,
  registerAgentIdentity,
  resolveAgent,
  verifyCall,
} from '@lightchainai/sdk';

declare const process: { env: Record<string, string | undefined> };

export async function readmeAgents() {
  const lc = new Lightchain({
    network: 'testnet',
    payment: 'per-call',
    account: privateKeyToAccount(process.env.WALLET_PRIVATE_KEY as `0x${string}`),
    maxPaymentWei: 5n * 10n ** 16n,
  });
  await lc.deposit(10n ** 18n);
  const agent = await resolveAgent('atlas.lcai', defaultResolveDeps(networks.testnet));
  const result = await callAgent(agent, 'summarise', { text: '…' }, callDeps(lc, agent));
  console.log(result.answer ?? result.output);
  const check = await verifyCall(agent, result, networks.testnet);
  console.log(check.match, check.reasons);
  return { lc, agent, result };
}

export async function guideQuote() {
  const quote = await quoteAgent(networks.testnet, { label: 'my-agent', tier: 1 });
  console.log(formatEther(quote.activationFee), formatEther(quote.nameFee), formatEther(quote.total));
}

export async function guideCreate() {
  const lc = new Lightchain({
    network: networks.testnet,
    payment: 'per-call',
    maxPaymentWei: parseEther('0.05'),
    account: privateKeyToAccount(process.env.WALLET_PRIVATE_KEY as `0x${string}`),
  });
  const profile = agentProfile({
    description: 'Summarises what you give it.',
    tools: [
      {
        id: 'summarise',
        name: 'Summarise a text',
        description: 'Summarise the text you are given in one sentence.',
        inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
      },
    ],
  });
  const budget = parseEther('1');
  const { agent, endpoint } = await createAgent(lc, { label: 'my-agent', tier: 1, model: 'llama3-8b', profile, funding: budget });
  await enableGateway(lc, agent, { budget });
  const { agentId } = await registerAgentIdentity(lc, { agent: { label: 'my-agent', address: agent } });
  console.log(endpoint, agentId);
}

export async function readmeReputation() {
  const { identityRegistry, reputationRegistry } = networks.testnet.erc8004;
  let settlement: Parameters<typeof paymentOf>[1] | undefined;
  const lc = new Lightchain({
    network: 'testnet',
    payment: 'per-call',
    account: privateKeyToAccount(process.env.WALLET_PRIVATE_KEY as `0x${string}`),
    maxPaymentWei: 5n * 10n ** 16n,
    onPayment: (p) => {
      settlement = p;
    },
  });
  const agent = await resolveAgent('atlas.lcai', defaultResolveDeps(networks.testnet));
  const result = await callAgent(agent, 'summarise', { text: '…' }, callDeps(lc, agent));
  await giveFeedback(lc, {
    reputationRegistry, identityRegistry, agentId: 22n,
    value: 90, valueDecimals: 0, tag1: 'starred',
    payment: paymentOf(result, settlement!, lc.address!),
  });
  const { count, summaryValue, summaryValueDecimals } = await readReputation(networks.testnet, {
    reputationRegistry, agentId: 22n, clients: [lc.address!],
  });
  console.log(count, summaryValue, summaryValueDecimals);
}
