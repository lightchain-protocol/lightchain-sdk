import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type Hex, keccak256, stringToBytes } from 'viem';
import { bindingNonce, requestDigestOf } from '../src/index.ts';
import vector from './fixtures/request-binding-vector.json' with { type: 'json' };

test('request binding: the shared vector', () => {
  const { url, method, body, toolId } = vector;
  assert.equal(keccak256(stringToBytes(body)), vector.bodyHash);
  const digest = requestDigestOf({ url, method, body, toolId });
  assert.equal(digest, vector.requestDigest);
  assert.equal(bindingNonce(digest, vector.salt as Hex), vector.nonce);
});

test('request binding: body as bytes, method in lower case and an upper-case host give the same digest', () => {
  const digest = requestDigestOf({
    url: 'https://ATLAS.agents.testnet.lightchain.ai/v1/call/summarise',
    method: 'post',
    body: new TextEncoder().encode(vector.body),
    toolId: vector.toolId,
  });
  assert.equal(digest, vector.requestDigest);
});

test('request binding: an absent body hashes zero bytes; any change of a field changes the digest', () => {
  const base = { url: vector.url, method: 'POST', toolId: vector.toolId };
  assert.equal(requestDigestOf({ ...base }), requestDigestOf({ ...base, body: '' }));
  assert.equal(requestDigestOf({ ...base, body: new Uint8Array() }), requestDigestOf({ ...base, body: '' }));
  const digests = new Set([
    requestDigestOf({ ...base, body: vector.body }),
    requestDigestOf({ ...base, body: '{"text":"hellO"}' }),
    requestDigestOf({ ...base, body: vector.body, method: 'PUT' }),
    requestDigestOf({ ...base, body: vector.body, toolId: 'other' }),
    requestDigestOf({ ...base, body: vector.body, url: `${vector.url}?x=1` }),
  ]);
  assert.equal(digests.size, 5);
});
