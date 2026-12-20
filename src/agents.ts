import { type Address, type Hex, keccak256, stringToBytes, zeroAddress } from 'viem';
import { agentContractAbi, agentRegistryAbi, jobRegistryReadAbi } from './agent-abi.ts';
import type { Lightchain, LightchainJob } from './client.ts';
import type { Network } from './networks.ts';
import {
  assertChain,
  type ChainClient,
  type ChainNode,
  connectNodes,
  headRange,
  readAll,
  waitForBlock,
} from './quorum.ts';
import { cardsEqual, type LiveState, renderCard, type Tool, toolsOf } from './render-card.ts';

export type AgentTool = Tool;
export type Agent = {
  address: Address;
  name: string;
  endpoint: string;
  tools: AgentTool[];
  live: LiveState;
};

/** The agent is paused or retired. */
export class AgentUnavailable extends Error {}
/** The served card disagrees with the card rendered from chain. */
export class CardMismatch extends Error {}
/** The agent's card could not be fetched (non-2xx). */
export class CardFetchError extends Error {
  readonly status: number;
  constructor(status: number) {
    super(`agent card fetch failed: ${status}`);
    this.status = status;
  }
}
/** The network has no AgentRegistry (or agents domain) configured. */
export class AgentsNotDeployed extends Error {
  readonly chainId: string;
  constructor(chainId: string) {
    super(`agents are not deployed on chain ${chainId}: the network has no agentRegistry or agentsDomain`);
    this.chainId = chainId;
  }
}

/** Low-level chain reads, injectable so resolveAgent is testable without RPC. */
export type AgentReader = {
  /** The label's registration at `blockNumber`, or at the reader's current block. */
  resolve(label: string, blockNumber?: bigint): Promise<{ owner: Address; agent: Address }>;
  /** The agent's manifest at `blockNumber`, or at the reader's current block. */
  manifest(agent: Address, blockNumber?: bigint): Promise<{ profile: Hex; live: LiveState }>;
  /** The reader's current block: latest with one RPC, the agreed block with several. */
  blockNumber(): Promise<bigint>;
  /**
   * The agreed block (as `blockNumber`) and the highest head of the reader's RPCs, from one look
   * at their heads. Without it, the highest head is taken to be the agreed block.
   */
  heads?(): Promise<{ agreed: bigint; highest: bigint }>;
};

export type ResolveDeps = {
  reader: AgentReader;
  fetchCard: (endpoint: string) => Promise<unknown>;
  endpointFor: (label: string) => string;
  /** The network's agents domain: the rendered card lists `https://<label>.<agentsDomain>/a2a`. */
  agentsDomain: string;
  /** The chain the reader reads; a served card's `_meta` must name it. */
  chainId: number;
  /** How many blocks behind chain a served card may be and still be accepted (default 64n). */
  maxCardStaleBlocks?: bigint;
};

export const DEFAULT_MAX_CARD_STALE_BLOCKS = 64n;

/** Resolve `name` (with or without `.lcai`) on chain, and verify the served card against chain. */
export async function resolveAgent(name: string, deps: ResolveDeps): Promise<Agent> {
  const lower = name.toLowerCase();
  const label = lower.endsWith('.lcai') ? lower.slice(0, -'.lcai'.length) : lower;
  if (!/^[a-z0-9-]{1,63}$/.test(label)) throw new Error(`invalid agent name: ${name}`);

  // One block for every read: the registration and the manifest describe the same chain state.
  const { reader } = deps;
  const heads = reader.heads
    ? await reader.heads()
    : await reader.blockNumber().then((agreed) => ({ agreed, highest: agreed }));
  const { agent } = await reader.resolve(label, heads.agreed);
  if (agent === zeroAddress) throw new Error(`agent not found: ${name}`);

  const { profile, live } = await reader.manifest(agent, heads.agreed);
  if (live.retired) throw new AgentUnavailable('retired');
  if (live.paused) throw new AgentUnavailable('paused');

  const endpoint = deps.endpointFor(label);
  const { agentsDomain } = deps;
  const rendered = renderCard({ label, profile, liveState: live, agentsDomain });
  const served = await deps.fetchCard(endpoint);
  if (typeof served !== 'object' || served === null) {
    throw new CardMismatch(`served card for ${name} is not an object`);
  }
  const meta = metaOf(served);
  if (meta !== undefined) {
    const claimed = meta['ai.lightchain/agent'];
    if (typeof claimed !== 'string' || !same(claimed, agent)) {
      throw new CardMismatch(`served card for ${name} names agent ${String(claimed)}, not ${agent}`);
    }
    if (Number(meta['ai.lightchain/chainId']) !== deps.chainId) {
      throw new CardMismatch(`served card for ${name} names chain ${String(meta['ai.lightchain/chainId'])}`);
    }
  }
  if (!cardsEqual(rendered, served) && !(await staleButTrue(label, agent, served, meta, heads, deps))) {
    throw new CardMismatch(`served card disagrees with chain for ${name}`);
  }
  // Always the latest chain state, even when the served card was rendered at an older block.
  return { address: agent, name: `${label}.lcai`, endpoint, tools: toolsOf(profile), live };
}

/** The served card's `_meta`; throws `CardMismatch` if present but not an object. */
function metaOf(served: object): Record<string, unknown> | undefined {
  if (!('_meta' in served) || served._meta === undefined) return undefined;
  const m = served._meta;
  if (typeof m !== 'object' || m === null || Array.isArray(m)) throw new CardMismatch('served card _meta is not an object');
  return m as Record<string, unknown>;
}

/**
 * A gateway may serve a card rendered at another block than the one read. Accept it when it names
 * a block B at most `maxCardStaleBlocks` below the agreed block and not above the highest head
 * (with several RPCs, the gateway's node may be ahead of the slowest), and equals the card
 * rendered from chain at B.
 */
async function staleButTrue(
  label: string,
  agent: Address,
  served: object,
  meta: Record<string, unknown> | undefined,
  heads: { agreed: bigint; highest: bigint },
  deps: ResolveDeps,
): Promise<boolean> {
  const b = meta?.['ai.lightchain/block'];
  if (typeof b !== 'string' || !/^\d+$/.test(b)) return false;
  const block = BigInt(b);
  if (block > heads.highest) return false;
  if (heads.agreed - block > (deps.maxCardStaleBlocks ?? DEFAULT_MAX_CARD_STALE_BLOCKS)) return false;
  const old = await deps.reader.manifest(agent, block);
  return cardsEqual(renderCard({ label, profile: old.profile, liveState: old.live, agentsDomain: deps.agentsDomain }), served);
}

/** Options for chain reads. */
export type ChainReadOptions = {
  /** With several RPCs: the most their heads may differ, in blocks (default 8n). */
  maxHeadDistance?: bigint;
  /** With several RPCs, a read above the agreed block waits for every node to reach it: how often to look, in ms (default 1000). */
  pollIntervalMs?: number;
  /** ...and for how long, in ms, before an `RpcDisagreement` (default 30000). */
  waitTimeoutMs?: number;
};

/**
 * Checks the nodes' chain once, then picks the block to read at: none (latest) for one node, the
 * agreed block for several. A read at a block some node may not have yet waits for every node.
 */
function quorumSession(chainId: number, nodes: ChainNode[], opts: ChainReadOptions) {
  let ready: Promise<void> | undefined;
  /** A block every node is known to have. */
  let reached = -1n;
  const range = async () => {
    const r = await headRange(nodes, opts.maxHeadDistance);
    if (r.agreed > reached) reached = r.agreed;
    return r;
  };
  const checked = () => {
    ready ??= assertChain(nodes, chainId).catch((e) => {
      ready = undefined;
      throw e;
    });
    return ready;
  };
  return {
    /** The block to read at when none is given; undefined means latest. */
    async block(): Promise<bigint | undefined> {
      await checked();
      return nodes.length > 1 ? (await range()).agreed : undefined;
    },
    async heads(): Promise<{ agreed: bigint; highest: bigint }> {
      await checked();
      if (nodes.length > 1) return range();
      const head = await nodes[0].client.getBlockNumber();
      return { agreed: head, highest: head };
    },
    async read<T>(
      label: string,
      block: bigint | undefined,
      call: (c: ChainClient, b: bigint | undefined) => Promise<T>,
    ): Promise<T> {
      await checked();
      if (nodes.length > 1 && block !== undefined && block > reached) {
        await waitForBlock(nodes, block, { intervalMs: opts.pollIntervalMs, timeoutMs: opts.waitTimeoutMs });
        reached = block;
      }
      return readAll(nodes, block, call, label);
    },
  };
}

function assertAgentsDeployed(network: Network): { agentRegistry: Address; agentsDomain: string } {
  const { agentRegistry, agentsDomain } = network;
  if (!agentRegistry || agentRegistry === zeroAddress || !agentsDomain) {
    throw new AgentsNotDeployed(String(network.chainId));
  }
  return { agentRegistry, agentsDomain };
}

type ManifestResult = readonly [
  Hex,
  {
    owner: Address;
    modelId: Hex;
    registryBalance: bigint;
    paused: boolean;
    retired: boolean;
    profileVersion: number;
    profileHash: Hex;
    policy: { dailyCap: bigint };
    spentToday: bigint;
  },
];

/** Agent reads over the given nodes: one node is trusted; several must agree at one block. */
export function agentReader(network: Network, nodes: ChainNode[], opts: ChainReadOptions = {}): AgentReader {
  const { agentRegistry } = assertAgentsDeployed(network);
  const q = quorumSession(network.chainId, nodes, opts);
  return {
    async resolve(label, at) {
      const [owner, agent] = await q.read('AgentRegistry.resolve', at ?? (await q.block()), (c, blockNumber) =>
        c.readContract({ address: agentRegistry, abi: agentRegistryAbi, functionName: 'resolve', args: [label], blockNumber }),
      ) as readonly [Address, Address];
      return { owner, agent };
    },
    async manifest(agent, blockNumber) {
      const at = blockNumber ?? (await q.block());
      const [profile, live] = (await q.read('Agent.manifest', at, (c, b) =>
        c.readContract({ address: agent, abi: agentContractAbi, functionName: 'manifest', blockNumber: b }),
      )) as ManifestResult;
      return {
        profile,
        live: {
          owner: live.owner,
          modelId: live.modelId,
          registryBalance: live.registryBalance,
          paused: live.paused,
          retired: live.retired,
          profileVersion: live.profileVersion,
          profileHash: live.profileHash,
          policy: { dailyCap: live.policy.dailyCap },
          spentToday: live.spentToday,
        },
      };
    },
    blockNumber: async () => (await q.heads()).agreed,
    heads: () => q.heads(),
  };
}

/** Chain reads over viem, from `rpcUrls` (default: the network's RPC). */
export function chainReader(network: Network, rpcUrls?: string[], opts: ChainReadOptions = {}): AgentReader {
  assertAgentsDeployed(network);
  return agentReader(network, connectNodes(rpcUrls ?? [network.rpcUrl]), opts);
}

export type ResolveOptions = ChainReadOptions & {
  /** See `ResolveDeps.maxCardStaleBlocks`. */
  maxCardStaleBlocks?: bigint;
  /** The fetch used for the agent card (default: global fetch). */
  fetch?: typeof fetch;
};

/**
 * Production wiring for `resolveAgent`: chain reads from `rpcUrls` (default `[network.rpcUrl]`),
 * the card from the agent's endpoint, uncached.
 *
 * With a single RPC (the default) that RPC is trusted. Pass two or more independently operated
 * RPCs, ideally including your own node, to verify without trusting any one of them.
 */
export function defaultResolveDeps(network: Network, rpcUrls?: string[], opts: ResolveOptions = {}): ResolveDeps {
  const { agentsDomain } = assertAgentsDeployed(network);
  const doFetch = opts.fetch ?? fetch;
  return {
    reader: chainReader(network, rpcUrls, opts),
    fetchCard: async (ep) => {
      const res = await doFetch(`${ep}/.well-known/agent-card.json?t=${Date.now()}`, { cache: 'no-store' });
      if (!res.ok) throw new CardFetchError(res.status);
      return res.json();
    },
    endpointFor: (label) => `https://${label}.${agentsDomain}`,
    agentsDomain,
    chainId: network.chainId,
    ...(opts.maxCardStaleBlocks !== undefined && { maxCardStaleBlocks: opts.maxCardStaleBlocks }),
  };
}

export type CallResult = {
  output?: unknown;
  answer?: string;
  valid: boolean;
  /** R exactly as the worker committed it; `output`, `answer` and `valid` are derived from it. */
  r: string;
  job: LightchainJob;
  /** The receipt's claims, untrusted until `verifyCall` checks them against chain. */
  agent: Address;
  tool: string;
  chainId: number;
  /** The block just before the call was sent, when `CallDeps.blockNumber` was given: the job must be submitted at or after it. */
  startBlock?: bigint;
};
export type CallDeps = {
  fetch: typeof fetch;
  /** The chain's current block; given, it is read before the call and kept as `CallResult.startBlock`, bounding replay. */
  blockNumber?: () => Promise<bigint>;
};

/** The arguments do not match the tool's input schema. */
export class InvalidArguments extends Error {
  readonly details?: unknown;
  constructor(details?: unknown) {
    super('arguments do not match the tool input schema');
    this.details = details;
  }
}
/** The agent's gateway answered with an error. */
export class AgentCallError extends Error {
  readonly status: number;
  readonly body: unknown;
  constructor(status: number, body: unknown) {
    super('agent call failed');
    this.status = status;
    this.body = body;
  }
}

/**
 * Call a tool on an agent through its endpoint; a 402 is paid by `deps.fetch`.
 * Pass `callDeps(lc, agent)`: its fetch pays only a per-call x402 debit to this
 * agent, within maxPaymentWei, and never sends the API key. The agent's gateway
 * is untrusted: giving it a general-purpose paying fetch (such as `lc.fetch`)
 * lets it ask for a delegate deposit, or a payment to anyone, and be paid.
 */
export async function callAgent(agent: Agent, toolId: string, args: unknown, deps: CallDeps): Promise<CallResult> {
  const tool = agent.tools.find((t) => t.id === toolId);
  if (!tool) throw new Error(`unknown tool: ${toolId}`);

  const schema = tool.inputSchema as { type?: unknown; required?: unknown } | undefined;
  if (schema && typeof schema === 'object' && schema.type === 'object' && Array.isArray(schema.required)) {
    if (typeof args !== 'object' || args === null) throw new InvalidArguments({ required: schema.required });
    const missing = schema.required.filter((k) => !(k in args));
    if (missing.length > 0) throw new InvalidArguments({ missing });
  }

  const startBlock = deps.blockNumber ? await deps.blockNumber() : undefined;
  const res = await deps.fetch(`${agent.endpoint}/v1/call/${encodeURIComponent(toolId)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(args ?? {}),
  });
  if (!res.ok) throw new AgentCallError(res.status, await res.json().catch(() => undefined));

  const body = (await res.json().catch(() => undefined)) as Record<string, unknown> | undefined;
  const bad = (error: string) => new AgentCallError(res.status, { error });
  if (typeof body !== 'object' || body === null) throw bad('gateway_bad_body');
  if (typeof body.r !== 'string') throw bad('gateway_bad_r');
  const receipt = receiptOf(body.receipt);
  if (!receipt) throw bad('gateway_bad_receipt');

  let derived: Answer;
  try {
    derived = answerOf(body.r);
  } catch {
    throw bad('gateway_bad_r');
  }
  // The gateway sends output/answer beside r; they must be exactly what r says.
  if ('output' in body && !deepEqual(body.output, derived.output)) throw bad('gateway_output_mismatch');
  if ('answer' in body && !deepEqual(body.answer, derived.answer)) throw bad('gateway_output_mismatch');

  return {
    ...derived,
    r: body.r,
    agent: receipt.agent,
    tool: receipt.tool,
    chainId: receipt.chainId,
    job: {
      job_id: receipt.jobId,
      session_id: receipt.sessionId,
      tx_hash: receipt.txHash,
      worker: receipt.worker,
    },
    ...(startBlock !== undefined && { startBlock }),
  };
}

type Receipt = {
  agent: Address;
  tool: string;
  chainId: number;
  jobId: string;
  sessionId: string;
  txHash: Hex;
  worker: Address;
};

function receiptOf(v: unknown): Receipt | undefined {
  if (typeof v !== 'object' || v === null) return undefined;
  const o = v as Record<string, unknown>;
  const strings = ['agent', 'tool', 'jobId', 'sessionId', 'txHash', 'worker'] as const;
  if (!strings.every((k) => typeof o[k] === 'string')) return undefined;
  if (typeof o.chainId !== 'number' || !Number.isInteger(o.chainId)) return undefined;
  if (!/^\d+$/.test(o.jobId as string) || !/^\d+$/.test(o.sessionId as string)) return undefined;
  return o as unknown as Receipt;
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  return ka.every(
    (k) => Object.hasOwn(b, k) && deepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]),
  );
}

/**
 * R as the worker committed it (draft 04): the structured output, or the text answer. `valid` is
 * true only for output that fits the format; a job without a format always has it false.
 * Ported verbatim from the gateway's `answerOf` (lightchain-agents gateway/src/tools.ts).
 */
export type Answer = { output?: unknown; answer?: string; valid: boolean };

export function answerOf(r: string): Answer {
  const parsed = JSON.parse(r) as Record<string, unknown>;
  return {
    ...(parsed.output !== undefined && { output: parsed.output }),
    ...(typeof parsed.answer === 'string' && { answer: parsed.answer }),
    valid: parsed.valid === true,
  };
}

/** The deps `callAgent` needs to call `agent`, from a client: its fetch pinned to that agent (`lc.agentFetch`). */
export function callDeps(lc: Lightchain, agent: Agent): CallDeps {
  return { fetch: lc.agentFetch(agent.address) };
}

/** What chain says about a job and the session it ran in. */
export type JobFacts = {
  commitment: Hex;
  state: number;
  sessionId: bigint;
  worker: Address;
  /** For agent calls, the agent contract that owns the session. */
  sessionUser: Address;
  sessionModelId: Hex;
  /** The block the job was submitted in. */
  submitBlockNumber: bigint;
};
export type VerifyDeps = {
  getJobFacts(jobId: string): Promise<JobFacts>;
  fetchR(jobId: string): Promise<string>;
};
/** What the job must be bound to; every given field is checked against chain. */
export type VerifyExpect = {
  agent?: Address;
  modelId?: Hex;
  sessionId?: string;
  worker?: Address;
  /** The job must have been submitted at or after this block: an older job cannot answer this call. */
  submittedAtOrAfterBlock?: bigint;
};
/** `match` is true only when `reasons` is empty. */
export type VerifyResult = { match: boolean; commitment: Hex; computed: Hex; state: number; reasons: string[] };

/** The job has no delivered answer yet; the caller may retry. */
export class JobNotDelivered extends Error {}

/** JobState: Submitted=0, Acknowledged=1, Completed=2, TimedOut=3, Disputed=4, Resolved=5, Released=6. */
const COMPLETED = 2;
const TIMED_OUT = 3;
const RELEASED = 6;
const ZERO_HASH: Hex = `0x${'0'.repeat(64)}`;

/** The commitment the gateway checks: keccak256 of R's UTF-8 bytes, i.e. keccak256(toHex(r)). */
export function hashAnswer(r: string): Hex {
  return keccak256(stringToBytes(r));
}

/** Convenience: verify against an answer already in hand, e.g. `CallResult.r`. */
export function answerFetcher(r: string): VerifyDeps['fetchR'] {
  return async () => r;
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * Check, against chain, that job `jobId` committed the answer `deps.fetchR` returns, cleanly, and
 * (for each field of `expect`) in the agent's session, model and worker. Fails closed.
 *
 * A timed-out job never delivers: it does not match (reason `job timed out`), and its answer is
 * not fetched (`computed` is the zero hash). A job not delivered yet throws `JobNotDelivered`.
 */
export async function verifyJob(jobId: string, deps: VerifyDeps, expect: VerifyExpect = {}): Promise<VerifyResult> {
  const f = await deps.getJobFacts(jobId);
  if (f.state === TIMED_OUT) {
    return { match: false, commitment: f.commitment, computed: ZERO_HASH, state: f.state, reasons: ['job timed out'] };
  }
  if (f.state === 0 || f.state === 1 || /^0x0*$/i.test(f.commitment)) {
    throw new JobNotDelivered(`job ${jobId} has no delivered answer yet`);
  }
  const reasons: string[] = [];
  if (f.state !== COMPLETED && f.state !== RELEASED) reasons.push(`job state ${f.state} is not a clean delivery`);

  const r = await deps.fetchR(jobId);
  const computed = hashAnswer(r);
  if (!same(computed, f.commitment)) reasons.push('answer hash mismatch');

  if (expect.agent !== undefined && !same(f.sessionUser, expect.agent)) {
    reasons.push(`job session belongs to ${f.sessionUser}, not ${expect.agent}`);
  }
  if (expect.modelId !== undefined && !same(f.sessionModelId, expect.modelId)) {
    reasons.push(`job session model ${f.sessionModelId} is not ${expect.modelId}`);
  }
  if (expect.sessionId !== undefined && f.sessionId !== BigInt(expect.sessionId)) {
    reasons.push(`job session id ${f.sessionId} is not ${expect.sessionId}`);
  }
  if (expect.worker !== undefined && !same(f.worker, expect.worker)) {
    reasons.push(`job worker ${f.worker} is not ${expect.worker}`);
  }
  if (expect.submittedAtOrAfterBlock !== undefined && f.submitBlockNumber < expect.submittedAtOrAfterBlock) {
    reasons.push('job was submitted before this call');
  }
  return { match: reasons.length === 0, commitment: f.commitment, computed, state: f.state, reasons };
}

type JobResult = { sessionId: bigint; worker: Address; state: number; responseCiphertextHash: Hex; submitBlockNumber: bigint };
type SessionResult = { user: Address; modelId: Hex };

/** Job and session facts over the given nodes: one node is trusted; several must agree at one block. */
export function jobFactsReader(
  network: Network,
  nodes: ChainNode[],
  opts: ChainReadOptions = {},
): VerifyDeps['getJobFacts'] {
  const q = quorumSession(network.chainId, nodes, opts);
  return async (jobId) => {
    const block = await q.block();
    const job = (await q.read('JobRegistry.getJob', block, (c, blockNumber) =>
      c.readContract({
        address: network.jobRegistry,
        abi: jobRegistryReadAbi,
        functionName: 'getJob',
        args: [BigInt(jobId)],
        blockNumber,
      }),
    )) as JobResult;
    const session = (await q.read('JobRegistry.getSession', block, (c, blockNumber) =>
      c.readContract({
        address: network.jobRegistry,
        abi: jobRegistryReadAbi,
        functionName: 'getSession',
        args: [job.sessionId],
        blockNumber,
      }),
    )) as SessionResult;
    // responseCiphertextHash commits to keccak256(R) for public-output jobs; responseBlobHash is an EIP-4844 versioned hash.
    return {
      commitment: job.responseCiphertextHash,
      state: job.state,
      sessionId: job.sessionId,
      worker: job.worker,
      sessionUser: session.user,
      sessionModelId: session.modelId,
      submitBlockNumber: job.submitBlockNumber,
    };
  };
}

/**
 * Production wiring: job and session facts read from JobRegistry over `rpcUrls` (default
 * `[network.rpcUrl]`), R from the agent's endpoint.
 *
 * With a single RPC (the default) that RPC is trusted. Pass two or more independently operated
 * RPCs, ideally including your own node, to verify without trusting any one of them.
 */
export function verifyDeps(
  network: Network,
  endpoint: string,
  rpcUrls?: string[],
  opts: ChainReadOptions = {},
): VerifyDeps {
  return {
    getJobFacts: jobFactsReader(network, connectNodes(rpcUrls ?? [network.rpcUrl]), opts),
    // NOTE: depends on the gateway /v1/jobs endpoint (not yet deployed) — see plan Task 9
    async fetchR(jobId) {
      const res = await fetch(`${endpoint}/v1/jobs/${jobId}`);
      if (!res.ok) throw new Error(`jobs endpoint ${res.status}`);
      const b = (await res.json()) as { r: string };
      return b.r;
    },
  };
}

/** Test seams and chain-read options for `verifyCall`. */
export type VerifyCallOverrides = ChainReadOptions & {
  getJobFacts?: VerifyDeps['getJobFacts'];
  sleep?: (ms: number) => Promise<void>;
};

/**
 * The safe path: verify a `callAgent` result against chain — the committed answer is `result.r`,
 * the job ran in `agent`'s session on its model, with the receipt's session and worker, on `network`,
 * and, when the result has a `startBlock`, was submitted at or after it.
 * Waits for delivery (12 tries, 5s apart), then rethrows `JobNotDelivered`; a timed-out job is not
 * waited for.
 *
 * With a single RPC (the default) that RPC is trusted. Pass two or more independently operated
 * RPCs, ideally including your own node, to verify without trusting any one of them.
 */
export async function verifyCall(
  agent: Agent,
  result: CallResult,
  network: Network,
  rpcUrls?: string[],
  overrides: VerifyCallOverrides = {},
): Promise<VerifyResult> {
  const deps: VerifyDeps = {
    getJobFacts: overrides.getJobFacts ?? verifyDeps(network, agent.endpoint, rpcUrls, overrides).getJobFacts,
    fetchR: answerFetcher(result.r),
  };
  const expect: VerifyExpect = {
    agent: agent.address,
    modelId: agent.live.modelId,
    sessionId: result.job.session_id,
    worker: result.job.worker,
    ...(result.startBlock !== undefined && { submittedAtOrAfterBlock: result.startBlock }),
  };
  const sleep = overrides.sleep ?? ((ms: number) => new Promise<void>((ok) => setTimeout(ok, ms)));
  let v: VerifyResult | undefined;
  for (let i = 1; ; i++) {
    try {
      v = await verifyJob(result.job.job_id, deps, expect);
      break;
    } catch (e) {
      if (!(e instanceof JobNotDelivered) || i >= 12) throw e;
      await sleep(5000);
    }
  }
  const reasons = [...v.reasons];
  if (!same(result.agent, agent.address)) reasons.push(`receipt names agent ${result.agent}, not ${agent.address}`);
  if (result.chainId !== network.chainId) {
    reasons.push(`receipt names chain ${result.chainId}, not ${network.chainId}`);
  }
  return { ...v, match: reasons.length === 0, reasons };
}
