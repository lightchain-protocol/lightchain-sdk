import { type Address, createPublicClient, type Hex, http, keccak256, toBytes, zeroAddress } from 'viem';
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

export type CallResult = { output: unknown; answer?: string; r: string; valid: boolean; job: LightchainJob };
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

  const body = (await res.json()) as {
    output?: unknown;
    answer?: string;
    r: string;
    valid?: boolean;
    receipt: { jobId: string; sessionId: string; txHash: LightchainJob['tx_hash']; worker: LightchainJob['worker'] };
  };
  return {
    output: body.output ?? body.answer,
    answer: body.answer,
    r: body.r,
    valid: !!body.valid,
    job: {
      job_id: body.receipt.jobId,
      session_id: body.receipt.sessionId,
      tx_hash: body.receipt.txHash,
      worker: body.receipt.worker,
    },
  };
}

/** The deps `callAgent` needs, from a client: its paying fetch. */
export function callDeps(lc: Lightchain): CallDeps {
  return { fetch: lc.fetch };
}

export type VerifyResult = { match: boolean; commitment: Hex; computed: Hex; delivered: boolean };

/** The job has no delivered answer yet. */
export class JobNotDelivered extends Error {}

export type VerifyDeps = {
  getCommitment(jobId: string): Promise<{ commitment: Hex; delivered: boolean }>;
  fetchR(jobId: string): Promise<string>;
};

// Matches the gateway's devnet assertion: responseCiphertextHash == keccak256(toHex(r)).
export function hashAnswer(r: string): Hex {
  return keccak256(toBytes(r));
}

/** Convenience: verify against an answer already in hand, e.g. `CallResult.r`. */
export function answerFetcher(r: string): VerifyDeps['fetchR'] {
  return async () => r;
}

export function commitmentOf(job: { responseCiphertextHash: Hex; responseBlobHash: Hex }): {
  commitment: Hex;
  delivered: boolean;
} {
  // responseCiphertextHash commits to keccak256(R) for public-output jobs; responseBlobHash is an EIP-4844 versioned hash.
  const commitment = job.responseCiphertextHash;
  return { commitment, delivered: commitment !== `0x${'0'.repeat(64)}` };
}

export async function verifyJob(jobId: string, deps: VerifyDeps): Promise<VerifyResult> {
  const { commitment, delivered } = await deps.getCommitment(jobId);
  if (!delivered) throw new JobNotDelivered(`job ${jobId} has no delivered answer yet`);
  const r = await deps.fetchR(jobId);
  const computed = hashAnswer(r);
  return {
    match: computed.toLowerCase() === commitment.toLowerCase(),
    commitment,
    computed,
    delivered: true,
  };
}

export function verifyDeps(network: Network, endpoint: string, rpcUrls?: string[]): VerifyDeps {
  const client = createPublicClient({ transport: http(rpcUrls?.[0] ?? network.rpcUrl) });
  return {
    async getCommitment(jobId) {
      const job = await client.readContract({
        address: network.jobRegistry,
        abi: jobRegistryReadAbi,
        functionName: 'getJob',
        args: [BigInt(jobId)],
      });
      return commitmentOf(job);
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
