// The transactions scripts/create-agent.ts sends or simulates, in order, with the steps a
// previous run already did left out. Kept apart from the script so the assembly is tested.
import { type Address, isAddressEqual, type PublicClient } from 'viem';
import {
  agentIdFromLogs,
  agentIdentityTxs,
  type EncodedTx,
  enableGatewayTxs,
  type FoundIdentity,
  jobRegistryAbi,
  type Network,
} from '../src/index.ts';

/** Which gateway transactions are done: the submit key authorized, the registry funded, the facilitator authorized. */
export type GatewayState = { submitKey: boolean; funded: boolean; facilitator: boolean };

export type PlanInput = {
  net: Network;
  owner: Address;
  agent: Address;
  label: string;
  budget: bigint;
  /** createAgent, when the agent does not exist yet. */
  create?: EncodedTx;
  /** What of the gateway step is done; absent: none of it. */
  gateway?: GatewayState;
  /** false: the identity step is off (ERC8004=0); null: no token yet; else the token found. */
  identity: false | null | FoundIdentity;
  /** The agentId register gets, once known (read from a simulation's logs): adds transferFrom. */
  agentId?: bigint;
};

/** createAgent, the gateway transactions not done yet, then register and transferFrom as needed. */
export function planTxs(p: PlanInput): EncodedTx[] {
  const txs: EncodedTx[] = p.create ? [p.create] : [];
  const g = p.gateway ?? { submitKey: false, funded: false, facilitator: false };
  const [submitKey, fund, facilitator] = enableGatewayTxs(p.net, p.agent, { budget: p.budget });
  if (!g.submitKey) txs.push(submitKey);
  if (!g.funded) txs.push(fund);
  if (!g.facilitator) txs.push(facilitator);
  if (p.identity === false || p.identity?.holder === 'agent') return txs;
  const agent = { label: p.label, address: p.agent };
  if (p.identity === null) return [...txs, ...agentIdentityTxs(p.net, { owner: p.owner, agent, agentId: p.agentId })];
  return [...txs, ...agentIdentityTxs(p.net, { owner: p.owner, agent, agentId: p.identity.agentId, registered: true })];
}

/** On by default where the network names an identity registry; ERC8004=0 turns it off. */
export const erc8004Enabled = (net: Network, env: Record<string, string | undefined>) => Boolean(net.erc8004) && env.ERC8004 !== '0';

type SimResult = { status: 'success' | 'failure'; logs?: readonly any[] };

/** The agentId the simulated register got, from its Registered log; undefined if it was not simulated or failed. */
export function simulatedAgentId(txs: EncodedTx[], results: readonly SimResult[], registry: Address, owner: Address): bigint | undefined {
  const i = txs.findIndex((t) => t.name === 'register' && isAddressEqual(t.to, registry));
  const r = results[i];
  if (i < 0 || !r || r.status !== 'success' || !r.logs) return undefined;
  try {
    return agentIdFromLogs(r.logs, registry, owner);
  } catch {
    return undefined;
  }
}

/** What of the gateway step `agent` has: its JobRegistry delegate authorizations and prepaid balance. */
export async function readGatewayState(rpc: PublicClient, net: Network, agent: Address): Promise<GatewayState> {
  const { submitKey, facilitator } = net.agentsGateway ?? {};
  if (!submitKey || !facilitator) throw new Error(`no agent gateway is known on chain ${net.chainId}.`);
  const reg = { address: net.jobRegistry, abi: jobRegistryAbi } as const;
  const [s, f, balance] = await Promise.all([
    rpc.readContract({ ...reg, functionName: 'isDelegateAuthorized', args: [agent, submitKey] }),
    rpc.readContract({ ...reg, functionName: 'isDelegateAuthorized', args: [agent, facilitator] }),
    rpc.readContract({ ...reg, functionName: 'prepaidBalanceOf', args: [agent] }),
  ]);
  return { submitKey: s, funded: balance > 0n, facilitator: f };
}
