// Create your own agent: its profile, what it costs, the factory transaction, and the owner
// transactions that let the agent gateway serve it (MCP from its prepaid balance, x402 per call).
import {
  type Address,
  createPublicClient,
  decodeErrorResult,
  encodeFunctionData,
  formatEther,
  type Hex,
  http,
  isAddressEqual,
  keccak256,
  type Log,
  parseAbi,
  parseEther,
  parseEventLogs,
  type PublicClient,
  stringToHex,
  type Transport,
  zeroAddress,
} from 'viem';
import { agentFactoryAbi, agentOwnerAbi, agentRegistryAbi } from './agent-abi.ts';
import type { Lightchain } from './client.ts';
import { identityRegistryAbi } from './erc8004.ts';
import type { Network } from './networks.ts';

/** A tool of an agent's profile: what the gateway lists over MCP, A2A and `/v1/call/<id>`. */
export type AgentToolSpec = {
  /** `^[a-z0-9_-]{1,32}$`: the gateway skips any other id. */
  id: string;
  name: string;
  /** Also the system prompt the model answers the tool's calls under. */
  description: string;
  /** A JSON Schema of `type: "object"`: MCP takes object arguments only. */
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  tags?: string[];
  /** Inference sizes; the gateway defaults to numCtx 8192, numPredict 512. */
  params?: { numCtx?: number; numPredict?: number };
};

export type AgentProfileInput = {
  description: string;
  tools: AgentToolSpec[];
  /** An image URL, kept in the profile for clients that show one; the card does not carry it. */
  image?: string;
};

/** The agent policy (IAgent.Policy). */
export type AgentPolicy = { dailyCap: bigint; deliveryBounty: bigint; tickInterval: number; tickBounty: bigint };

export type AgentQuote = {
  label: string;
  tier: number;
  /** The tier's activation fee, `AgentFactory.agentTier(tier).activationFee`. */
  activationFee: bigint;
  /** The `.lcai` name's price, `AgentRegistry.priceOf(label)`. */
  nameFee: bigint;
  /** What `createAgent` must send at least: activationFee + nameFee. */
  total: bigint;
  /** The lowest model tier this agent tier accepts. */
  minModelTier: number;
};

export type CreateAgentOptions = {
  /** The `.lcai` label, without `.lcai`. */
  label: string;
  /** The agent tier (1, 2 or 3; class A, B, C). Default 1. */
  tier?: number;
  /** The profile bytes, from `agentProfile`. */
  profile: Hex;
  /** Default: the tier's policy in AgentDefaults.sol (`agentPolicy(tier)`). */
  policy?: AgentPolicy;
  /** LCAI wei sent on to the agent past the fees: its starting balance. Default 0. */
  funding?: bigint;
  /** CREATE2 salt. Default keccak256 of the label. */
  salt?: Hex;
  /** May pause the agent alongside its owner. Default none. */
  guardian?: Address;
  /** A transport for the chain reads and the receipt; default HTTP to the network's RPC. */
  transport?: Transport;
} & ({ model: string; modelId?: never } | { modelId: Hex; model?: never });

export type CreatedAgent = { agent: Address; owner: Address; tx: Hex; label: string; endpoint: string };

export type EnableGatewayOptions = {
  /** LCAI wei moved from the agent's balance into its JobRegistry balance, and the submit key's allowance over it. */
  budget: bigint;
  gatewaySubmitKey?: Address;
  facilitator?: Address;
  transport?: Transport;
};

export type GatewayTxs = { delegate: Hex; fund: Hex; facilitator: Hex };

/** A transaction, encoded: what `sendContract` sends and a simulation calls. */
export type EncodedTx = { name: string; to: Address; data: Hex; value: bigint };

const MAX_TOOLS = 32;
const MAX_PROFILE_BYTES = 24_000;
const TOOL_ID = /^[a-z0-9_-]{1,32}$/;
const LABEL = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const NO_BUDGET = { perPeriod: 0n, period: 0n, periodStart: 0n } as const;

/** Custom errors the factory, the registry and the agent revert with, to name a failed simulation. */
const revertAbi = parseAbi([
  'error ZeroAddress()',
  'error NoImplementation()',
  'error UnknownVersion(uint256 version)',
  'error InsufficientPayment(uint256 required, uint256 sent)',
  'error AgentTierNotEnabled(uint8 tier)',
  'error FeeTransferFailed()',
  'error ModelBelowAgentTier(bytes32 modelId, uint8 modelTier, uint8 minModelTier)',
  'error InvalidLabel(string label)',
  'error NameTaken(uint256 tokenId)',
  'error NameReserved(uint256 tokenId, address claimant, uint64 until)',
  'error LabelTooShort(string label, uint256 minOpenLength)',
  'error ProfileTooLarge(uint256 length, uint256 max)',
  'error NotOwner(address caller)',
  'error IsPaused()',
  'error IsRetired()',
  'error InsufficientBalance(uint256 requested, uint256 available)',
  'error ERC721InvalidReceiver(address receiver)',
  'error ERC721IncorrectOwner(address sender, uint256 tokenId, address owner)',
  'error ERC721InsufficientApproval(address operator, uint256 tokenId)',
  'error ERC721NonexistentToken(uint256 tokenId)',
]);

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;

/**
 * The profile bytes of an agent, in the shape the gateway renders its card and tools from
 * (`{"v":1,"description":…,"lightchain":{"tools":[…]}}`, as atlas.lcai's). Every tool is public
 * with similarity match, the only kind the gateway serves; a tool it would skip is refused here.
 */
export function agentProfile(input: AgentProfileInput): Hex {
  if (!nonEmpty(input.description)) throw new Error('the profile needs a description.');
  if (!Array.isArray(input.tools) || input.tools.length === 0) throw new Error('the profile needs at least one tool.');
  if (input.tools.length > MAX_TOOLS) throw new Error(`at most ${MAX_TOOLS} tools: the gateway serves the first ${MAX_TOOLS}.`);
  const seen = new Set<string>();
  const tools = input.tools.map((t, i) => {
    const at = `tool ${i}`;
    if (typeof t?.id !== 'string' || !TOOL_ID.test(t.id)) throw new Error(`${at}: tool id ${JSON.stringify(t?.id)} is not ^[a-z0-9_-]{1,32}$.`);
    if (seen.has(t.id)) throw new Error(`tool id ${t.id} is there twice.`);
    seen.add(t.id);
    if (!nonEmpty(t.name)) throw new Error(`tool ${t.id}: needs a name.`);
    if (!nonEmpty(t.description)) throw new Error(`tool ${t.id}: needs a description (it is the tool's system prompt).`);
    if (!isObject(t.inputSchema) || t.inputSchema.type !== 'object') {
      throw new Error(`tool ${t.id}: inputSchema must be a JSON Schema with type "object".`);
    }
    if (t.outputSchema !== undefined && !isObject(t.outputSchema)) throw new Error(`tool ${t.id}: outputSchema must be an object.`);
    if (t.tags !== undefined && !(Array.isArray(t.tags) && t.tags.every((s) => typeof s === 'string'))) {
      throw new Error(`tool ${t.id}: tags are strings.`);
    }
    if (t.params !== undefined) {
      if (!isObject(t.params)) throw new Error(`tool ${t.id}: params is { numCtx?, numPredict? }.`);
      for (const k of ['numCtx', 'numPredict'] as const) {
        const v = t.params[k];
        if (v !== undefined && !(Number.isInteger(v) && v > 0)) throw new Error(`tool ${t.id}: ${k} is a positive integer.`);
      }
    }
    return {
      id: t.id,
      name: t.name,
      description: t.description,
      tags: t.tags ?? [],
      model: 'default',
      mode: 'public',
      match: 'similarity',
      inputSchema: t.inputSchema,
      ...(t.outputSchema && { outputSchema: t.outputSchema }),
      ...(t.params && { params: t.params }),
    };
  });
  if (input.image !== undefined && !nonEmpty(input.image)) throw new Error('image is a URL.');
  const profile = {
    v: 1,
    description: input.description,
    ...(input.image !== undefined && { image: input.image }),
    lightchain: { tools },
  };
  const bytes = stringToHex(JSON.stringify(profile));
  const length = (bytes.length - 2) / 2;
  if (length > MAX_PROFILE_BYTES) throw new Error(`the profile is ${length} bytes; an agent holds at most ${MAX_PROFILE_BYTES}.`);
  return bytes;
}

/** The policy AgentDefaults.sol gives each tier: a daily cap, 0.01 LCAI bounties, no heartbeat. */
export function agentPolicy(tier: number): AgentPolicy {
  const dailyCap = ({ 1: '500', 2: '1500', 3: '5000' } as Record<number, string>)[tier];
  if (!dailyCap) throw new Error(`AgentDefaults: tier is 1, 2 or 3, not ${tier}.`);
  const bounty = parseEther('0.01');
  return { dailyCap: parseEther(dailyCap), deliveryBounty: bounty, tickInterval: 0, tickBounty: bounty };
}

function agentContracts(network: Network): { factory: Address; registry: Address; domain: string } {
  const { agentFactory: factory, agentRegistry: registry, agentsDomain: domain } = network;
  if (!factory || !registry || !domain) throw new Error(`agents are not deployed on chain ${network.chainId}.`);
  return { factory, registry, domain };
}

const publicClient = (network: Network, transport?: Transport): PublicClient =>
  createPublicClient({ transport: transport ?? http(network.rpcUrl), cacheTime: 0 });

/**
 * What creating the agent `label` in `tier` costs, read from the chain now: the tier's activation
 * fee and the name's price. Refuses a label the registry would refuse (3 to 32 of `[a-z0-9-]`, no
 * leading, trailing or doubled hyphen), one already taken or not open to the public (reserved, or
 * shorter than the registry's open length), and a tier that is not enabled.
 */
export async function quoteAgent(network: Network, q: { label: string; tier?: number; transport?: Transport }): Promise<AgentQuote> {
  const { factory, registry } = agentContracts(network);
  const { label } = q;
  const tier = q.tier ?? 1;
  if (typeof label !== 'string' || label.length < 3 || label.length > 32 || !LABEL.test(label)) {
    throw new Error(
      `invalid label ${JSON.stringify(label)}: 3 to 32 of a-z, 0-9 and "-", no leading, trailing or doubled "-", without ".lcai".`,
    );
  }
  if (!Number.isInteger(tier) || tier < 0 || tier > 255) throw new Error(`tier is an integer in [0, 255], not ${tier}.`);
  const c = publicClient(network, q.transport);
  const [[owner], open, t, nameFee] = await Promise.all([
    c.readContract({ address: registry, abi: agentRegistryAbi, functionName: 'resolve', args: [label] }),
    c.readContract({ address: registry, abi: agentRegistryAbi, functionName: 'available', args: [label] }),
    c.readContract({ address: factory, abi: agentFactoryAbi, functionName: 'agentTier', args: [tier] }),
    c.readContract({ address: registry, abi: agentRegistryAbi, functionName: 'priceOf', args: [label] }),
  ]);
  if (owner !== zeroAddress) throw new Error(`${label}.lcai is taken: it belongs to ${owner}.`);
  if (!open) throw new Error(`${label}.lcai is not open to register: it is reserved, or shorter than the registry allows.`);
  if (!t.enabled) throw new Error(`agent tier ${tier} is not enabled on the factory.`);
  return { label, tier, activationFee: t.activationFee, nameFee, total: t.activationFee + nameFee, minModelTier: t.minModelTier };
}

/** The model id: keccak256 of the model's name, or the id as given. */
function modelIdOf(o: { model?: string; modelId?: Hex }): Hex {
  const byName = o.model !== undefined;
  const byId = o.modelId !== undefined;
  if (byName === byId) throw new Error('give model (a name, such as "llama3-8b") or modelId (its keccak256), not both or neither.');
  if (byName) {
    if (!nonEmpty(o.model)) throw new Error('model is a model name, such as "llama3-8b".');
    return keccak256(stringToHex(o.model));
  }
  if (!/^0x[0-9a-fA-F]{64}$/.test(o.modelId as string)) throw new Error('modelId is 32 bytes of hex.');
  return o.modelId as Hex;
}

/** The default CREATE2 salt of an agent: keccak256 of its label. */
export const agentSalt = (label: string): Hex => keccak256(stringToHex(label));

/** The createAgent transaction for `owner`, paying `quote.total + funding`. */
export function createAgentTx(network: Network, owner: Address, o: CreateAgentOptions, quote: AgentQuote): EncodedTx {
  const { factory } = agentContracts(network);
  const tier = o.tier ?? 1;
  const funding = o.funding ?? 0n;
  if (funding < 0n) throw new Error('funding is LCAI wei, at least 0.');
  const params = {
    owner,
    guardian: o.guardian ?? zeroAddress,
    modelId: modelIdOf(o),
    policy: o.policy ?? agentPolicy(tier),
    profile: o.profile,
    label: o.label,
    version: 0n,
    tier,
  };
  return {
    name: 'createAgent',
    to: factory,
    data: encodeFunctionData({ abi: agentFactoryAbi, functionName: 'createAgent', args: [params, o.salt ?? agentSalt(o.label)] }),
    value: quote.total + funding,
  };
}

/**
 * The three owner transactions that let the gateway serve `agent`, in the order they go:
 * authorize the gateway's submit key with `budget` as its allowance (it submits the agent's MCP
 * jobs), move `budget` from the agent's balance into its JobRegistry balance, and authorize the
 * x402 facilitator with allowance 0 (it settles callers' payments and never spends the agent's).
 */
export function enableGatewayTxs(network: Network, agent: Address, o: EnableGatewayOptions): EncodedTx[] {
  const { submitKey, facilitator } = gatewayOf(network, o);
  if (typeof o.budget !== 'bigint' || o.budget <= 0n) throw new Error('enableGateway needs budget: LCAI wei for the agent\'s MCP calls, more than 0.');
  const call = (name: string, data: Hex): EncodedTx => ({ name, to: agent, data, value: 0n });
  return [
    call('setDelegate(submit key)', encodeFunctionData({ abi: agentOwnerAbi, functionName: 'setDelegate', args: [submitKey, true, o.budget, NO_BUDGET] })),
    call('fundRegistry', encodeFunctionData({ abi: agentOwnerAbi, functionName: 'fundRegistry', args: [o.budget] })),
    call('setDelegate(facilitator)', encodeFunctionData({ abi: agentOwnerAbi, functionName: 'setDelegate', args: [facilitator, true, 0n, NO_BUDGET] })),
  ];
}

function gatewayOf(network: Network, o: { gatewaySubmitKey?: Address; facilitator?: Address }) {
  const submitKey = o.gatewaySubmitKey ?? network.agentsGateway?.submitKey;
  const facilitator = o.facilitator ?? network.agentsGateway?.facilitator;
  if (!submitKey || !facilitator) throw new Error(`no agent gateway is known on chain ${network.chainId}: give gatewaySubmitKey and facilitator.`);
  return { submitKey, facilitator };
}

/** Why a simulation reverted, with the contract's custom error decoded where it is one we know. */
export function revertReason(e: unknown): string {
  let data: unknown;
  for (let x: any = e; x && data === undefined; x = x.cause) data = typeof x.data === 'string' ? x.data : x.data?.data;
  if (typeof data === 'string' && data.length >= 10) {
    try {
      const d = decodeErrorResult({ abi: revertAbi, data: data as Hex });
      return `${d.errorName}(${(d.args ?? []).map((a) => (typeof a === 'bigint' ? a.toString() : String(a))).join(', ')})`;
    } catch {
      // Not one of ours: fall through to the message.
    }
  }
  return (e as { shortMessage?: string; message?: string })?.shortMessage ?? (e as Error)?.message ?? String(e);
}

/** eth_call of `tx` from `from`; throws "<name> would revert: <reason>". */
async function simulate(c: PublicClient, from: Address, tx: EncodedTx): Promise<void> {
  try {
    await c.call({ account: from, to: tx.to, data: tx.data, value: tx.value });
  } catch (e) {
    throw new Error(`${tx.name} would revert: ${revertReason(e)}`);
  }
}

/**
 * Creates an agent from `lc`'s account, which becomes its owner and its `.lcai` name's owner:
 * quotes it on chain, checks the model's tier, simulates `createAgent` and sends it with the quote
 * plus `funding`, then reads the agent from its AgentCreated event and checks the name resolves
 * to it. Resolves once it succeeded.
 */
export async function createAgent(lc: Lightchain, o: CreateAgentOptions): Promise<CreatedAgent> {
  const owner = lc.address;
  if (!owner) throw new Error('createAgent needs account: the wallet that pays for and owns the agent.');
  const network = lc.network;
  const { factory, registry, domain } = agentContracts(network);
  const modelId = modelIdOf(o);
  const c = publicClient(network, o.transport);
  const quote = await quoteAgent(network, { label: o.label, tier: o.tier ?? 1, transport: o.transport });
  const modelTier = await c.readContract({ address: factory, abi: agentFactoryAbi, functionName: 'modelTierOf', args: [modelId] });
  if (modelTier < quote.minModelTier) {
    throw new Error(`the model is of model tier ${modelTier}; agent tier ${quote.tier} needs ${quote.minModelTier} or more.`);
  }
  const tx = createAgentTx(network, owner, o, quote);
  await simulate(c, owner, tx);
  const hash = await lc.sendContract('createAgent', tx);

  const receipt = await c.getTransactionReceipt({ hash });
  const created = parseEventLogs({ abi: agentFactoryAbi, eventName: 'AgentCreated', logs: receipt.logs }).find((l) =>
    isAddressEqual(l.address, factory),
  );
  if (!created) throw new Error(`createAgent ${hash} emitted no AgentCreated.`);
  const { agent } = created.args;
  const [nameOwner, resolved] = await c.readContract({ address: registry, abi: agentRegistryAbi, functionName: 'resolve', args: [o.label] });
  if (!isAddressEqual(resolved, agent) || !isAddressEqual(nameOwner, owner)) {
    throw new Error(`${o.label}.lcai resolves to ${resolved} owned by ${nameOwner}, not the agent ${agent} of ${owner}.`);
  }
  return { agent, owner, tx: hash, label: o.label, endpoint: `https://${o.label}.${domain}` };
}

/**
 * Sends the owner transactions of `enableGatewayTxs` from `lc`'s account (the agent's owner), each
 * simulated first, one after the other. The agent must hold `budget` already (`funding` at
 * creation, or LCAI sent to it): `fundRegistry` moves it from the agent's balance.
 */
export async function enableGateway(lc: Lightchain, agent: Address, o: EnableGatewayOptions): Promise<GatewayTxs> {
  const owner = lc.address;
  if (!owner) throw new Error('enableGateway needs account: the wallet that owns the agent.');
  const txs = enableGatewayTxs(lc.network, agent, o);
  const c = publicClient(lc.network, o.transport);
  const held = await c.getBalance({ address: agent });
  if (held < o.budget) {
    throw new Error(
      `the agent holds ${formatEther(held)} LCAI; fundRegistry needs ${formatEther(o.budget)}. Send it LCAI, or create it with funding ≥ budget.`,
    );
  }
  const hashes: Hex[] = [];
  for (const tx of txs) {
    await simulate(c, owner, tx);
    hashes.push(await lc.sendContract(tx.name, tx));
  }
  return { delegate: hashes[0], fund: hashes[1], facilitator: hashes[2] };
}

// ── ERC-8004 identity ──

/** An agent by its `.lcai` label and its contract. */
export type AgentRef = { label: string; address: Address };

/** Where an agent's ERC-8004 token is: held by the agent (bound), or still by the owner that registered it. */
export type FoundIdentity = { agentId: bigint; holder: 'agent' | 'owner' };

export type AgentIdentityOptions = {
  agent: AgentRef;
  /** Default: the network's `erc8004.identityRegistry`; required where the network names none. */
  identityRegistry?: Address;
  /** Where the log scan starts. Default: the network's `erc8004.fromBlock`, else 0. */
  fromBlock?: bigint;
  /** Most blocks one `eth_getLogs` asks for. Default 10 000. */
  logChunk?: bigint;
  transport?: Transport;
};

export type AgentIdentity = { agentId: bigint; txs: { register?: Hex; transfer?: Hex } };

const DEFAULT_LOG_CHUNK = 10_000n;

function identityOf(network: Network, o: { identityRegistry?: Address; fromBlock?: bigint }): { registry: Address; fromBlock: bigint } {
  const registry = o.identityRegistry ?? network.erc8004?.identityRegistry;
  if (!registry) throw new Error(`no ERC-8004 identity registry is known on chain ${network.chainId}: give identityRegistry.`);
  return { registry, fromBlock: o.fromBlock ?? network.erc8004?.fromBlock ?? 0n };
}

/**
 * The URL of an agent's ERC-8004 registration file, which the gateway serves: its token's
 * tokenURI must be exactly this for the gateway to list the token as the agent's binding.
 */
export function agentRegistrationUrl(network: Network, label: string): string {
  if (!network.agentsDomain) throw new Error(`agents are not served on chain ${network.chainId}.`);
  return `https://${label}.${network.agentsDomain}/.well-known/agent-registration.json`;
}

/**
 * The owner transactions that give `agent` an ERC-8004 identity, in order: `register(uri)`, which
 * mints the token to the sender (every register of the registry does), and, once `agentId` is
 * known, `transferFrom(owner, agent, agentId)`. With `registered`, the token is already the
 * owner's and only the transfer is left. One transaction cannot do both: the agent contract is no
 * ERC721Receiver, so a register sent through its `execute` reverts in `_safeMint`.
 */
export function agentIdentityTxs(
  network: Network,
  o: { owner: Address; agent: AgentRef; agentId?: bigint; registered?: boolean; identityRegistry?: Address },
): EncodedTx[] {
  const { registry } = identityOf(network, o);
  const uri = agentRegistrationUrl(network, o.agent.label);
  if (o.registered && o.agentId === undefined) throw new Error('a registered token needs its agentId.');
  const txs: EncodedTx[] = [];
  if (!o.registered) {
    txs.push({ name: 'register', to: registry, data: encodeFunctionData({ abi: identityRegistryAbi, functionName: 'register', args: [uri] }), value: 0n });
  }
  if (o.agentId !== undefined) {
    txs.push({
      name: 'transferFrom',
      to: registry,
      data: encodeFunctionData({ abi: identityRegistryAbi, functionName: 'transferFrom', args: [o.owner, o.agent.address, o.agentId] }),
      value: 0n,
    });
  }
  return txs;
}

/**
 * The agentId a register transaction got, from its receipt's logs: the registry's `Registered`
 * event (by `owner` when given), else its ERC-721 mint `Transfer`. Not predicted from an eth_call
 * beforehand: another registration may land first.
 */
export function agentIdFromLogs(logs: readonly Log[], identityRegistry: Address, owner?: Address): bigint {
  const ours = logs.filter((l) => isAddressEqual(l.address, identityRegistry));
  const events = parseEventLogs({ abi: identityRegistryAbi, logs: ours as Log[] });
  for (const e of events) {
    if (e.eventName === 'Registered' && (!owner || isAddressEqual(e.args.owner, owner))) return e.args.agentId;
  }
  for (const e of events) {
    if (e.eventName === 'Transfer' && e.args.from === zeroAddress && (!owner || isAddressEqual(e.args.to, owner))) return e.args.tokenId;
  }
  throw new Error(`no Registered event of ${identityRegistry} in the logs.`);
}

/**
 * The ERC-8004 token bound to `agent`: one whose tokenURI is the agent's registration file, held
 * by the agent ("agent"), or else still by `owner` ("owner", a register whose transfer did not
 * happen), lowest agentId first; null when there is none. Holders with no token at all are not
 * scanned for; the others' incoming Transfer logs are, from `fromBlock` in `logChunk` steps, and
 * every candidate is then checked against the chain now.
 */
export async function findAgentIdentity(
  network: Network,
  o: Omit<AgentIdentityOptions, 'agent'> & { agent: AgentRef; owner?: Address },
): Promise<FoundIdentity | null> {
  const { registry, fromBlock } = identityOf(network, o);
  const uri = agentRegistrationUrl(network, o.agent.label);
  const c = publicClient(network, o.transport);
  const holders = [o.agent.address, ...(o.owner ? [o.owner] : [])];
  const balances = await Promise.all(
    holders.map((h) => c.readContract({ address: registry, abi: identityRegistryAbi, functionName: 'balanceOf', args: [h] })),
  );
  const holding = holders.filter((_, i) => balances[i] > 0n);
  if (holding.length === 0) return null;

  const chunk = o.logChunk ?? DEFAULT_LOG_CHUNK;
  if (chunk <= 0n) throw new Error('logChunk is a number of blocks, more than 0.');
  const head = await c.getBlockNumber();
  const transfer = identityRegistryAbi.find((x) => x.type === 'event' && x.name === 'Transfer')!;
  const ids = new Set<bigint>();
  for (let from = fromBlock; from <= head; from += chunk) {
    const to = from + chunk - 1n < head ? from + chunk - 1n : head;
    const logs = await c.getLogs({ address: registry, event: transfer, args: { to: holding }, fromBlock: from, toBlock: to });
    for (const l of logs) if (l.args.tokenId !== undefined) ids.add(l.args.tokenId);
  }

  const found: Record<'agent' | 'owner', bigint | undefined> = { agent: undefined, owner: undefined };
  for (const id of [...ids].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    const [owner, tokenURI] = await Promise.all([
      c.readContract({ address: registry, abi: identityRegistryAbi, functionName: 'ownerOf', args: [id] }),
      c.readContract({ address: registry, abi: identityRegistryAbi, functionName: 'tokenURI', args: [id] }),
    ]);
    if (tokenURI !== uri) continue;
    if (isAddressEqual(owner, o.agent.address)) return { agentId: id, holder: 'agent' };
    if (o.owner && isAddressEqual(owner, o.owner)) found.owner ??= id;
  }
  return found.owner === undefined ? null : { agentId: found.owner, holder: 'owner' };
}

/**
 * Gives `agent` its ERC-8004 identity from `lc`'s account (the agent's owner), so the gateway
 * lists the token in the agent's registration file: `register(<registration file URL>)`, the
 * agentId read from the receipt, then `transferFrom(owner, agent, agentId)`, each simulated
 * before it is sent. Idempotent: a token the agent already holds is returned with no
 * transaction; one the owner registered on an unfinished run is only transferred. Refuses where
 * the network names no identity registry and none is given, and when the label is another agent.
 */
export async function registerAgentIdentity(lc: Lightchain, o: AgentIdentityOptions): Promise<AgentIdentity> {
  const owner = lc.address;
  if (!owner) throw new Error('registerAgentIdentity needs account: the wallet that owns the agent.');
  const network = lc.network;
  const { registry } = identityOf(network, o);
  const { label, address: agent } = o.agent;
  const c = publicClient(network, o.transport);
  if (network.agentRegistry) {
    const [, resolved] = await c.readContract({ address: network.agentRegistry, abi: agentRegistryAbi, functionName: 'resolve', args: [label] });
    if (!isAddressEqual(resolved, agent)) throw new Error(`${label}.lcai resolves to ${resolved}, not ${agent}.`);
  }

  const found = await findAgentIdentity(network, { ...o, owner });
  if (found?.holder === 'agent') return { agentId: found.agentId, txs: {} };

  const txs: AgentIdentity['txs'] = {};
  let agentId: bigint;
  if (found) {
    agentId = found.agentId;
  } else {
    const [register] = agentIdentityTxs(network, { owner, agent: o.agent, identityRegistry: registry });
    await simulate(c, owner, register);
    txs.register = await lc.sendContract('register', register);
    const receipt = await c.getTransactionReceipt({ hash: txs.register });
    agentId = agentIdFromLogs(receipt.logs, registry, owner);
  }
  const [transfer] = agentIdentityTxs(network, { owner, agent: o.agent, agentId, registered: true, identityRegistry: registry });
  try {
    await simulate(c, owner, transfer);
  } catch (e) {
    throw new Error(`${(e as Error).message} (agentId ${agentId} is registered to ${owner}; run again to transfer it)`);
  }
  txs.transfer = await lc.sendContract('transferFrom', transfer);
  return { agentId, txs };
}
