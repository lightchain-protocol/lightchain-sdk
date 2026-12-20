import { type Address, createPublicClient, http } from 'viem';

// An RPC endpoint is a trust point: with one node, "verified against chain" means "verified
// against that node". With two or more, every read happens at one agreed block on every node and
// must come back identical, so no single node can lie on its own.

/** The few RPC calls the SDK needs; a viem PublicClient fits, and so does a test fake. */
export type ChainClient = {
  getChainId(): Promise<number>;
  getBlockNumber(): Promise<bigint>;
  readContract(args: {
    address: Address | string;
    abi: readonly unknown[];
    functionName: string;
    args?: readonly unknown[];
    blockNumber?: bigint;
  }): Promise<unknown>;
};
export type ChainNode = { url: string; client: ChainClient };

/** An RPC endpoint serves a different chain than the network expects. */
export class WrongChain extends Error {}
/** The RPC endpoints disagree (heads too far apart, or different results for one read). */
export class RpcDisagreement extends Error {}

/** Heads further apart than this many blocks mean the nodes cannot be read at one block. */
export const DEFAULT_MAX_HEAD_DISTANCE = 8n;

export function connectNodes(rpcUrls: string[]): ChainNode[] {
  if (rpcUrls.length === 0) throw new Error('no RPC endpoints');
  return rpcUrls.map((url) => ({
    url,
    // cacheTime 0: viem otherwise reuses a block number for 4 s, which would hide a lagging node.
    client: createPublicClient({ transport: http(url), cacheTime: 0 }) as unknown as ChainClient,
  }));
}

/** Throws `WrongChain` unless every node reports `chainId`. */
export async function assertChain(nodes: ChainNode[], chainId: number): Promise<void> {
  const ids = await Promise.all(nodes.map((n) => n.client.getChainId()));
  ids.forEach((id, i) => {
    if (Number(id) !== chainId) throw new WrongChain(`RPC ${nodes[i].url} is on chain ${id}, not ${chainId}`);
  });
}

/** The lowest head of all nodes; throws `RpcDisagreement` if the heads are more than `maxDistance` apart. */
export async function agreedBlock(nodes: ChainNode[], maxDistance = DEFAULT_MAX_HEAD_DISTANCE): Promise<bigint> {
  return (await headRange(nodes, maxDistance)).agreed;
}

/**
 * The lowest head of all nodes (`agreed`, where every node can be read) and the highest; throws
 * `RpcDisagreement` if they are more than `maxDistance` apart.
 */
export async function headRange(
  nodes: ChainNode[],
  maxDistance = DEFAULT_MAX_HEAD_DISTANCE,
): Promise<{ agreed: bigint; highest: bigint }> {
  const heads = await Promise.all(nodes.map((n) => n.client.getBlockNumber()));
  let min = heads[0];
  let max = heads[0];
  for (const h of heads) {
    if (h < min) min = h;
    if (h > max) max = h;
  }
  if (max - min > maxDistance) {
    throw new RpcDisagreement(
      `RPC heads too far apart: ${nodes.map((n, i) => `${n.url}@${heads[i]}`).join(', ')} (max ${maxDistance})`,
    );
  }
  return { agreed: min, highest: max };
}

/**
 * Waits until every node's head is at least `block`, polling every `intervalMs`; throws
 * `RpcDisagreement` naming the laggards if that takes longer than `timeoutMs`.
 */
export async function waitForBlock(
  nodes: ChainNode[],
  block: bigint,
  { intervalMs = 1_000, timeoutMs = 30_000 }: { intervalMs?: number; timeoutMs?: number } = {},
): Promise<void> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const heads = await Promise.all(nodes.map((n) => n.client.getBlockNumber()));
    const behind = nodes.filter((_, i) => heads[i] < block);
    if (behind.length === 0) return;
    if (Date.now() >= until) {
      throw new RpcDisagreement(`RPC ${behind.map((n) => n.url).join(', ')} has not reached block ${block}`);
    }
    await new Promise((ok) => setTimeout(ok, intervalMs));
  }
}

/**
 * Run `call` on every node at `block` (undefined: latest) and return the result, which must be
 * identical on all of them; otherwise throws `RpcDisagreement` naming `label`.
 */
export async function readAll<T>(
  nodes: ChainNode[],
  block: bigint | undefined,
  call: (client: ChainClient, blockNumber: bigint | undefined) => Promise<T>,
  label = 'read',
): Promise<T> {
  const results = await Promise.all(nodes.map((n) => call(n.client, block)));
  const first = canonicalJson(results[0]);
  for (let i = 1; i < results.length; i++) {
    if (canonicalJson(results[i]) !== first) {
      throw new RpcDisagreement(`RPCs disagree on ${label} at block ${block}: ${nodes[0].url} vs ${nodes[i].url}`);
    }
  }
  return results[0];
}

/** JSON with sorted keys; a bigint is written as `<digits>n`, so it never equals a number or a string. */
export function canonicalJson(value: unknown): string {
  if (typeof value === 'bigint') return `${value}n`;
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v === undefined ? null : v)).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const o = value as Record<string, unknown>;
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}
