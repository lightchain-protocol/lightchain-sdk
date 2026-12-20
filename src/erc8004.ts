import {
  type Address,
  createPublicClient,
  encodeFunctionData,
  getAddress,
  type Hex,
  http,
  isAddress,
  isAddressEqual,
  keccak256,
  parseAbi,
  stringToBytes,
  type Transport,
} from 'viem';
import type { CallResult } from './agents.ts';
import type { Lightchain, Payment } from './client.ts';
import type { Network } from './networks.ts';

// ERC-8004 (Trustless Agents) registries: the identity registry (an ERC-721 whose tokens are
// agents) and the reputation registry. Only the functions the SDK uses, with the signatures of
// the reference IdentityRegistryUpgradeable / ReputationRegistryUpgradeable.

export const identityRegistryAbi = parseAbi([
  'function register(string agentURI) returns (uint256 agentId)',
  'function transferFrom(address from, address to, uint256 tokenId)',
  'function balanceOf(address owner) view returns (uint256)',
  'function ownerOf(uint256 tokenId) view returns (address)',
  'function tokenURI(uint256 tokenId) view returns (string)',
  'function isAuthorizedOrOwner(address spender, uint256 agentId) view returns (bool)',
  'event Registered(uint256 indexed agentId, string agentURI, address indexed owner)',
  'event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)',
]);

export const reputationRegistryAbi = parseAbi([
  'function giveFeedback(uint256 agentId, int128 value, uint8 valueDecimals, string tag1, string tag2, string endpoint, string feedbackURI, bytes32 feedbackHash)',
  'function getSummary(uint256 agentId, address[] clientAddresses, string tag1, string tag2) view returns (uint64 count, int128 summaryValue, uint8 summaryValueDecimals)',
  'function getIdentityRegistry() view returns (address)',
  'event NewFeedback(uint256 indexed agentId, address indexed clientAddress, uint64 feedbackIndex, int128 value, uint8 valueDecimals, string indexed indexedTag1, string tag1, string tag2, string endpoint, string feedbackURI, bytes32 feedbackHash)',
]);

/** An x402 settlement the feedback is backed by: `payer` paid `agent` in transaction `txHash`. */
export type FeedbackPayment = { txHash: Hex; payer: Address; agent: Address; chainId: number };

export type FeedbackFileInput = {
  agentId: bigint | number;
  /** `eip155:<chainId>:<identityRegistry>`. */
  agentRegistry: string;
  clientAddress: Address;
  value: bigint | number;
  valueDecimals: number;
  tag1?: string;
  tag2?: string;
  endpoint?: string;
  proofOfPayment: { fromAddress: Address; toAddress: Address; chainId: number | string; txHash: Hex };
  /** ISO 8601; now by default. */
  createdAt?: string;
};

/** A JSON number where it is exact, a decimal string beyond 2^53. */
const jsonInt = (n: bigint | number) => (Number.isSafeInteger(Number(n)) ? Number(n) : BigInt(n).toString());

/**
 * The off-chain feedback file of ERC-8004: its required fields (agentRegistry, agentId,
 * clientAddress as CAIP-10, createdAt, value, valueDecimals), the optional tags and endpoint
 * when given, and `proofOfPayment` with the x402 settlement. `chainId` there is a string, as
 * the spec shows it.
 */
export function feedbackFile(f: FeedbackFileInput) {
  const caip2 = /^(eip155:[0-9]+):0x[0-9a-fA-F]{40}$/.exec(f.agentRegistry);
  if (!caip2) throw new Error(`agentRegistry must be eip155:<chainId>:<address>, not ${JSON.stringify(f.agentRegistry)}.`);
  return {
    agentRegistry: f.agentRegistry,
    agentId: jsonInt(f.agentId),
    clientAddress: `${caip2[1]}:${getAddress(f.clientAddress)}`,
    createdAt: f.createdAt ?? new Date().toISOString(),
    value: jsonInt(f.value),
    valueDecimals: f.valueDecimals,
    ...(f.tag1 && { tag1: f.tag1 }),
    ...(f.tag2 && { tag2: f.tag2 }),
    ...(f.endpoint && { endpoint: f.endpoint }),
    proofOfPayment: {
      fromAddress: getAddress(f.proofOfPayment.fromAddress),
      toAddress: getAddress(f.proofOfPayment.toAddress),
      chainId: String(f.proofOfPayment.chainId),
      txHash: f.proofOfPayment.txHash,
    },
  };
}

const toBase64 = (text: string) => btoa(String.fromCharCode(...new TextEncoder().encode(text)));

/** The feedback file's JSON as `feedbackURI` (a base64 data URI) and `feedbackHash` (keccak256 of that JSON). */
export function feedbackUri(file: object): { json: string; feedbackURI: string; feedbackHash: Hex } {
  const json = JSON.stringify(file);
  return { json, feedbackURI: `data:application/json;base64,${toBase64(json)}`, feedbackHash: keccak256(stringToBytes(json)) };
}

/** The feedback file a `data:application/json;base64,` URI carries. */
export function parseFeedbackUri(uri: string): unknown {
  const prefix = 'data:application/json;base64,';
  if (!uri.startsWith(prefix)) throw new Error('not a data:application/json;base64, URI.');
  return JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(uri.slice(prefix.length)), (c) => c.charCodeAt(0))));
}

export type GiveFeedback = {
  reputationRegistry: Address;
  identityRegistry: Address;
  agentId: bigint | number;
  /** int128, scaled by 10^valueDecimals. */
  value: bigint | number;
  valueDecimals?: number;
  tag1?: string;
  tag2?: string;
  endpoint?: string;
  payment: FeedbackPayment;
  /** ISO 8601 creation time of the file; now by default. */
  createdAt?: string;
};

/**
 * Sends ReputationRegistry.giveFeedback from `lc`'s account, with a `data:` feedback file
 * carrying the x402 payment as `proofOfPayment` and its keccak256 as `feedbackHash`. The
 * account must be the payment's payer: feedback counts only from a paying client. Resolves
 * with the transaction hash once it succeeded.
 */
export async function giveFeedback(lc: Lightchain, g: GiveFeedback): Promise<Hex> {
  const client = lc.address;
  if (!client) throw new Error('giveFeedback needs account: the wallet that paid the agent.');
  if (!isAddressEqual(client, g.payment.payer)) {
    throw new Error(`giveFeedback is sent by the payer ${g.payment.payer}, not ${client}.`);
  }
  if (g.payment.chainId !== lc.network.chainId) {
    throw new Error(`the payment is on chain ${g.payment.chainId}, the client on ${lc.network.chainId}.`);
  }
  const valueDecimals = g.valueDecimals ?? 0;
  if (!Number.isInteger(valueDecimals) || valueDecimals < 0 || valueDecimals > 18) throw new Error('valueDecimals is an integer in [0, 18].');
  const tag1 = g.tag1 ?? '';
  const tag2 = g.tag2 ?? '';
  const endpoint = g.endpoint ?? '';
  const file = feedbackFile({
    agentId: g.agentId,
    agentRegistry: `eip155:${lc.network.chainId}:${getAddress(g.identityRegistry)}`,
    clientAddress: client,
    value: g.value,
    valueDecimals,
    tag1,
    tag2,
    endpoint,
    proofOfPayment: { fromAddress: g.payment.payer, toAddress: g.payment.agent, chainId: g.payment.chainId, txHash: g.payment.txHash },
    createdAt: g.createdAt,
  });
  const { feedbackURI, feedbackHash } = feedbackUri(file);
  const data = encodeFunctionData({
    abi: reputationRegistryAbi,
    functionName: 'giveFeedback',
    args: [BigInt(g.agentId), BigInt(g.value), valueDecimals, tag1, tag2, endpoint, feedbackURI, feedbackHash],
  });
  return lc.sendContract('giveFeedback', { to: g.reputationRegistry, data });
}

export type ReputationSummary = { count: bigint; summaryValue: bigint; summaryValueDecimals: number };

/**
 * ReputationRegistry.getSummary over the feedback of `clients` (required by the registry: name
 * the clients you trust, such as those whose proofOfPayment is a real settlement to the agent).
 */
export async function readReputation(
  network: Network,
  r: { reputationRegistry: Address; agentId: bigint | number; clients: Address[]; tag1?: string; tag2?: string; transport?: Transport },
): Promise<ReputationSummary> {
  if (r.clients.length === 0) throw new Error('readReputation needs clients: the registry sums only named clients.');
  const client = createPublicClient({ transport: r.transport ?? http(network.rpcUrl) });
  const [count, summaryValue, summaryValueDecimals] = await client.readContract({
    address: r.reputationRegistry,
    abi: reputationRegistryAbi,
    functionName: 'getSummary',
    args: [BigInt(r.agentId), r.clients, r.tag1 ?? '', r.tag2 ?? ''],
  });
  return { count, summaryValue, summaryValueDecimals };
}

/**
 * The `payment` of `giveFeedback` for a paid agent call: the settlement `onPayment` reported for
 * it, the agent and chain of its `CallResult`, and the payer (the paying account's address).
 */
export function paymentOf(result: CallResult, settlement: Payment, payer: Address): FeedbackPayment {
  if (!isAddress(payer)) throw new Error('payer is not an address.');
  return { txHash: settlement.hash, payer, agent: result.agent, chainId: result.chainId };
}
