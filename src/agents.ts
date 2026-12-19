import { type Address, createPublicClient, type Hex, http, zeroAddress } from 'viem';
import { agentContractAbi, agentRegistryAbi } from './agent-abi.ts';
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
