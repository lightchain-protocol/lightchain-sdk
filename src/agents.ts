import { type Address, createPublicClient, type Hex, http, keccak256, stringToBytes, zeroAddress } from 'viem';
import { agentContractAbi, agentRegistryAbi, jobRegistryReadAbi } from './agent-abi.ts';
import type { Lightchain, LightchainJob } from './client.ts';
import type { Network } from './networks.ts';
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

/** Low-level chain reads, injectable so resolveAgent is testable without RPC. */
export type AgentReader = {
  resolve(label: string): Promise<{ owner: Address; agent: Address }>;
  manifest(agent: Address): Promise<{ profile: Hex; live: LiveState }>;
};

export type ResolveDeps = {
  reader: AgentReader;
  fetchCard: (endpoint: string) => Promise<unknown>;
  endpointFor: (label: string) => string;
};

/** Resolve `name` (with or without `.lcai`) on chain, and verify the served card against chain. */
export async function resolveAgent(name: string, deps: ResolveDeps): Promise<Agent> {
  const label = name.endsWith('.lcai') ? name.slice(0, -'.lcai'.length) : name;
  if (!/^[a-z0-9-]{1,63}$/.test(label)) throw new Error(`invalid agent name: ${name}`);

  const { agent } = await deps.reader.resolve(label);
  if (agent === zeroAddress) throw new Error(`agent not found: ${name}`);

  const { profile, live } = await deps.reader.manifest(agent);
  if (live.retired) throw new AgentUnavailable('retired');
  if (live.paused) throw new AgentUnavailable('paused');

  const endpoint = deps.endpointFor(label);
  const rendered = renderCard({ label, profile, liveState: live });
  const served = await deps.fetchCard(endpoint);
  if (typeof served !== 'object' || served === null || !cardsEqual(rendered, served)) {
    throw new CardMismatch(`served card disagrees with chain for ${name}`);
  }
  return { address: agent, name: `${label}.lcai`, endpoint, tools: toolsOf(profile), live };
}

/** Chain reads over viem. */
export function chainReader(network: Network, rpcUrls?: string[]): AgentReader {
  const client = createPublicClient({ transport: http(rpcUrls?.[0] ?? network.rpcUrl) });
  return {
    async resolve(label) {
      const [owner, agent] = await client.readContract({
        address: network.agentRegistry,
        abi: agentRegistryAbi,
        functionName: 'resolve',
        args: [label],
      });
      return { owner, agent };
    },
    async manifest(agent) {
      const [profile, live] = await client.readContract({
        address: agent,
        abi: agentContractAbi,
        functionName: 'manifest',
      });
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
  };
}

export function defaultResolveDeps(network: Network, rpcUrls?: string[]): ResolveDeps {
  return {
    reader: chainReader(network, rpcUrls),
    fetchCard: async (ep) => (await fetch(`${ep}/.well-known/agent-card.json`)).json(),
    endpointFor: (label) => `https://${label}.${network.agentsDomain}`,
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
};
export type CallDeps = { fetch: typeof fetch };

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

/** Call a tool on an agent through its endpoint; a 402 is paid by `deps.fetch`. */
export async function callAgent(agent: Agent, toolId: string, args: unknown, deps: CallDeps): Promise<CallResult> {
  const tool = agent.tools.find((t) => t.id === toolId);
  if (!tool) throw new Error(`unknown tool: ${toolId}`);

  const schema = tool.inputSchema as { type?: unknown; required?: unknown } | undefined;
  if (schema && typeof schema === 'object' && schema.type === 'object' && Array.isArray(schema.required)) {
    if (typeof args !== 'object' || args === null) throw new InvalidArguments({ required: schema.required });
    const missing = schema.required.filter((k) => !(k in args));
    if (missing.length > 0) throw new InvalidArguments({ missing });
  }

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

/** The deps `callAgent` needs, from a client: its paying fetch. */
export function callDeps(lc: Lightchain): CallDeps {
  return { fetch: lc.fetch };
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
};
export type VerifyDeps = {
  getJobFacts(jobId: string): Promise<JobFacts>;
  fetchR(jobId: string): Promise<string>;
};
/** What the job must be bound to; every given field is checked against chain. */
export type VerifyExpect = { agent?: Address; modelId?: Hex; sessionId?: string; worker?: Address };
/** `match` is true only when `reasons` is empty. */
export type VerifyResult = { match: boolean; commitment: Hex; computed: Hex; state: number; reasons: string[] };

/** The job has no delivered answer yet; the caller may retry. */
export class JobNotDelivered extends Error {}

/** JobState: Submitted=0, Acknowledged=1, Completed=2, TimedOut=3, Disputed=4, Resolved=5, Released=6. */
const COMPLETED = 2;
const RELEASED = 6;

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
 */
export async function verifyJob(jobId: string, deps: VerifyDeps, expect: VerifyExpect = {}): Promise<VerifyResult> {
  const f = await deps.getJobFacts(jobId);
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
  return { match: reasons.length === 0, commitment: f.commitment, computed, state: f.state, reasons };
}

/** Production wiring: job and session facts read from JobRegistry, R from the agent's endpoint. */
export function verifyDeps(network: Network, endpoint: string, rpcUrls?: string[]): VerifyDeps {
  const client = createPublicClient({ transport: http(rpcUrls?.[0] ?? network.rpcUrl) });
  return {
    async getJobFacts(jobId) {
      const job = await client.readContract({
        address: network.jobRegistry,
        abi: jobRegistryReadAbi,
        functionName: 'getJob',
        args: [BigInt(jobId)],
      });
      const session = await client.readContract({
        address: network.jobRegistry,
        abi: jobRegistryReadAbi,
        functionName: 'getSession',
        args: [job.sessionId],
      });
      // responseCiphertextHash commits to keccak256(R) for public-output jobs; responseBlobHash is an EIP-4844 versioned hash.
      return {
        commitment: job.responseCiphertextHash,
        state: job.state,
        sessionId: job.sessionId,
        worker: job.worker,
        sessionUser: session.user,
        sessionModelId: session.modelId,
      };
    },
    // NOTE: depends on the gateway /v1/jobs endpoint (not yet deployed) — see plan Task 9
    async fetchR(jobId) {
      const res = await fetch(`${endpoint}/v1/jobs/${jobId}`);
      if (!res.ok) throw new Error(`jobs endpoint ${res.status}`);
      const b = (await res.json()) as { r: string };
      return b.r;
    },
  };
}

/** Test seams for `verifyCall`. */
export type VerifyCallOverrides = {
  getJobFacts?: VerifyDeps['getJobFacts'];
  sleep?: (ms: number) => Promise<void>;
};

/**
 * The safe path: verify a `callAgent` result against chain — the committed answer is `result.r`,
 * the job ran in `agent`'s session on its model, with the receipt's session and worker, on `network`.
 * Waits for delivery (12 tries, 5s apart), then rethrows `JobNotDelivered`.
 */
export async function verifyCall(
  agent: Agent,
  result: CallResult,
  network: Network,
  rpcUrls?: string[],
  overrides: VerifyCallOverrides = {},
): Promise<VerifyResult> {
  const deps: VerifyDeps = {
    getJobFacts: overrides.getJobFacts ?? verifyDeps(network, agent.endpoint, rpcUrls).getJobFacts,
    fetchR: answerFetcher(result.r),
  };
  const expect: VerifyExpect = {
    agent: agent.address,
    modelId: agent.live.modelId,
    sessionId: result.job.session_id,
    worker: result.job.worker,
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
