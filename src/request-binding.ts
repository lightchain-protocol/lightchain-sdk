import { bytesToHex, encodeAbiParameters, type Hex, keccak256, stringToBytes } from 'viem';

// Binding a payment to its request: the gateway puts the digest of the request it was sent in the
// 402's `extra.requestDigest`; the payer checks it against the request it actually sends and signs
// a nonce derived from it, so a signed payment cannot be replayed to pay for another request.
// The contract is shared, byte for byte, by the SDK, the gateway and the facilitator.

/** What a request digest covers. `body`: the raw bytes sent (a string is its UTF-8); absent is zero bytes. */
export type BoundRequest = { url: string; method: string; body?: string | Uint8Array; toolId: string };

/** The URL as bound: `https://` + lower-case host + path + query, exactly as requested. */
function boundUrl(url: string): string {
  const u = new URL(url);
  return `https://${u.host.toLowerCase()}${u.pathname}${u.search}`;
}

/**
 * keccak256 of `{"bodyHash","method","toolId","url"}`, in that key order, as JSON with no
 * whitespace; bodyHash is keccak256 of the body's bytes, method is upper case.
 */
export function requestDigestOf({ url, method, body, toolId }: BoundRequest): Hex {
  const bytes = typeof body === 'string' ? stringToBytes(body) : (body ?? new Uint8Array());
  const canon = JSON.stringify({
    bodyHash: keccak256(bytes).toLowerCase(),
    method: method.toUpperCase(),
    toolId,
    url: boundUrl(url),
  });
  return keccak256(stringToBytes(canon));
}

/** The DebitAuthorization nonce bound to a request: keccak256(abi.encode(bytes32 requestDigest, bytes32 salt)). */
export function bindingNonce(requestDigest: Hex, salt: Hex): Hex {
  return keccak256(encodeAbiParameters([{ type: 'bytes32' }, { type: 'bytes32' }], [requestDigest, salt]));
}

/** 32 random bytes, for a binding's salt. */
export function randomSalt(): Hex {
  return bytesToHex(crypto.getRandomValues(new Uint8Array(32)));
}

/**
 * The tool a gateway request calls: for `/v1/call/<toolId>` the decoded last path segment, for
 * `/a2a` the JSON-RPC `params.message.metadata.skillId`. Throws, with the reason, when there is none.
 */
export function boundToolId(url: string, body: Uint8Array): string {
  const { pathname } = new URL(url);
  const call = /^\/v1\/call\/([^/]+)$/.exec(pathname);
  if (call) return decodeURIComponent(call[1]);
  if (pathname === '/a2a') {
    let skillId: unknown;
    try {
      skillId = JSON.parse(new TextDecoder().decode(body))?.params?.message?.metadata?.skillId;
    } catch {
      // An unreadable body has no skillId.
    }
    if (typeof skillId !== 'string' || !skillId) throw new Error('cannot bind an A2A call without metadata.skillId.');
    return skillId;
  }
  throw new Error(`cannot bind a request to ${pathname}: not a /v1/call/<tool> or /a2a call.`);
}
