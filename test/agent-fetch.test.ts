import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type Address, type Hex, recoverTypedDataAddress } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { type Agent, callDeps } from '../src/agents.ts';
import { bindingNonce, Lightchain, type Payment, requestDigestOf } from '../src/index.ts';
import devnet from './fixtures/devnet.json' with { type: 'json' };
import pay from './fixtures/pay-402.json' with { type: 'json' };
import bindingVector from './fixtures/request-binding-vector.json' with { type: 'json' };
import vectors from './fixtures/x402-vectors.json' with { type: 'json' };
import { type Exchange, replayHttp, replayRpc } from './replay.ts';

// An agent's gateway is untrusted: agentFetch(agent) pays it only a per-call
// prepaid-debit to that agent, within maxPaymentWei, and never deposits.

const payerKey = vectors.accounts.find((a) => a.role === 'payer')!.privateKey as Hex;
const requirements = vectors.vectors.find((v) => v.name === 'valid-testnet')!.paymentRequirements;
const fee = BigInt(requirements.amount);
/** The agent being called: the vector's payTo. */
const agent = requirements.payTo as Address;
const other = '0x000000000000000000000000000000000000dEaD' as Address;

const endpoint = 'https://atlas.agents.testnet.lightchain.ai';
const callUrl = `${endpoint}/v1/call/summarise`;
const path = '/v1/call/summarise';

const [delegateRequired] = pay.http as [Exchange, Exchange];
const [delegateOffer] = (delegateRequired.body as { error: { accepts: object[] } }).error.accepts;
const answered: Exchange = { method: 'POST', path, status: 200, body: { r: '{}' } };

/** The agent host's 402 with `accepts`. */
function agentRequired(accepts: object[]): Exchange {
  const { error } = delegateRequired.body as { error: object };
  return { ...delegateRequired, path, body: { error: { ...error, accepts } } };
}

const request = {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ text: 'hello' }),
};

const paymentOf = (sent: { headers: Headers }) =>
  JSON.parse(Buffer.from(sent.headers.get('payment-signature')!, 'base64').toString('utf8'));
const messageOf = async (response: Response) => ((await response.json()) as { error: { message: string } }).error.message;

/** A per-call testnet client over replayed HTTP and an RPC that answers nothing. */
function perCall(exchanges: Exchange[], opts: { maxPaymentWei?: bigint; onPayment?: (p: Payment) => void } = {}) {
  const http = replayHttp(exchanges);
  const rpc = replayRpc([]);
  const lc = new Lightchain({
    network: 'testnet',
    payment: 'per-call',
    apiKey: 'lcai_test',
    account: privateKeyToAccount(payerKey),
    maxPaymentWei: opts.maxPaymentWei ?? 10n ** 18n,
    onPayment: opts.onPayment,
    fetch: http.fetch,
    transport: rpc.transport,
  });
  return { http, rpc, lc };
}

test('agentFetch: a delegate-only 402 from the agent host comes back unpaid, sending no transaction', async () => {
  // A delegate client with an account and no depositWei: the general fetch would deposit the minimum.
  const attack = agentRequired([
    {
      ...delegateOffer,
      instruction: { ...(delegateOffer as { instruction: object }).instruction, minimum_value_wei: (10n ** 24n).toString() },
    },
  ]);
  const http = replayHttp([attack]);
  const rpc = replayRpc([]);
  const lc = new Lightchain({
    network: devnet.network as Lightchain['network'],
    apiKey: devnet.apiKey,
    account: privateKeyToAccount(devnet.privateKey as Hex),
    fetch: http.fetch,
    transport: rpc.transport,
    onDeposit: () => assert.fail('no deposit'),
  });

  const response = await lc.agentFetch(agent)(callUrl, request);

  assert.equal(response.status, 402);
  assert.match(await messageOf(response), /^Not paid by the SDK: /);
  assert.deepEqual(rpc.sent, [], 'sends no transaction, reads nothing');
  assert.equal(http.sent.length, 1, 'not sent again');
  http.done();
});

test('agentFetch: pays a per-call 402 whose payTo is the agent, once, and sends it again with PAYMENT-SIGNATURE', async () => {
  const settlement = { success: true, transaction: `0x${'ab'.repeat(32)}`, network: 'eip155:8200', amount: requirements.amount };
  const settled = { ...answered, headers: { 'payment-response': Buffer.from(JSON.stringify(settlement)).toString('base64') } };
  const payments: Payment[] = [];
  const { http, rpc, lc } = perCall([agentRequired([delegateOffer, requirements]), settled], { onPayment: (p) => payments.push(p) });

  const response = await lc.agentFetch(agent)(callUrl, request);

  assert.equal(response.status, 200);
  assert.equal(http.sent.length, 2);
  assert.equal(http.sent[0].headers.get('payment-signature'), null);
  const payment = paymentOf(http.sent[1]);
  assert.equal(payment.payload.authorization.payTo, agent);
  assert.equal(payment.payload.authorization.maxAmount, requirements.amount);
  assert.deepEqual(http.sent[1].body, http.sent[0].body);
  assert.deepEqual(rpc.sent, [], 'sends no transaction');
  assert.deepEqual(payments, [{ hash: settlement.transaction, amount: fee }]);
  http.done();
});

test('agentFetch: matches payTo to the agent case-insensitively', async () => {
  const { http, lc } = perCall([agentRequired([requirements]), answered]);
  const response = await lc.agentFetch(agent.toLowerCase() as Address)(callUrl, request);
  assert.equal(response.status, 200);
  http.done();
});

test('agentFetch: does not pay a per-call 402 whose payTo is another address, and says why', async () => {
  const { http, rpc, lc } = perCall([agentRequired([{ ...requirements, payTo: other }])]);

  const response = await lc.agentFetch(agent)(callUrl, request);

  assert.equal(response.status, 402);
  assert.match(await messageOf(response), new RegExp(`^Not paid by the SDK: the 402 pays ${other}, not the agent ${agent}\\.`));
  assert.equal(http.sent.length, 1, 'nothing signed, not sent again');
  assert.deepEqual(rpc.sent, []);
  http.done();
});

test('agentFetch: does not pay a per-call 402 asking for more than maxPaymentWei', async () => {
  const { http, lc } = perCall([agentRequired([requirements])], { maxPaymentWei: fee - 1n });

  const response = await lc.agentFetch(agent)(callUrl, request);

  assert.equal(response.status, 402);
  assert.match(await messageOf(response), /^Not paid by the SDK: the 402 asks for .* more than maxPaymentWei/);
  http.done();
});

test('agentFetch: strips an Authorization header the caller supplied, on the call and its paid retry', async () => {
  const { http, lc } = perCall([agentRequired([requirements]), answered]);
  const f = lc.agentFetch(agent);

  await f(callUrl, { ...request, headers: { ...request.headers, authorization: 'Bearer lcai_test' } });

  assert.deepEqual(http.sent.map((s) => s.headers.get('authorization')), [null, null]);
});

test('agentFetch: strips Authorization even when pointed at the network API, and from a Request', async () => {
  const { http, lc } = perCall([{ ...answered, path: '/v1/chat/completions' }]);

  await lc.agentFetch(agent)(new Request(`${lc.baseURL}/chat/completions`, { ...request, headers: { authorization: 'Bearer x' } }));

  assert.equal(http.sent[0].headers.get('authorization'), null);
  http.done();
});

test('agentFetch: a delegate-mode client still pays only per-call, never deposits', async () => {
  const delegateClient = (exchanges: Exchange[]) => {
    const http = replayHttp(exchanges);
    const rpc = replayRpc([]);
    const lc = new Lightchain({
      network: 'testnet',
      apiKey: 'lcai_test',
      account: privateKeyToAccount(payerKey),
      fetch: http.fetch,
      transport: rpc.transport,
    });
    return { http, rpc, lc };
  };

  // It considers the per-call offer, which no maxPaymentWei of a delegate client covers...
  const refused = delegateClient([agentRequired([delegateOffer, requirements])]);
  const response = await refused.lc.agentFetch(agent)(callUrl, request);
  assert.equal(response.status, 402);
  assert.match(await messageOf(response), /^Not paid by the SDK: the 402 asks for .* more than maxPaymentWei \(0\)/);
  assert.deepEqual(refused.rpc.sent, [], 'no deposit');
  refused.http.done();

  // ...and signs a free one, sending no transaction.
  const free = delegateClient([agentRequired([delegateOffer, { ...requirements, amount: '0' }]), answered]);
  const ok = await free.lc.agentFetch(agent)(callUrl, request);
  assert.equal(ok.status, 200);
  assert.equal(paymentOf(free.http.sent[1]).payload.authorization.payTo, agent);
  assert.deepEqual(free.rpc.sent, [], 'no deposit');
  free.http.done();
});

test('agentFetch: with no account, a 402 comes back as it is', async () => {
  const http = replayHttp([agentRequired([requirements])]);
  const lc = new Lightchain({ network: 'testnet', apiKey: 'lcai_test', fetch: http.fetch });
  const response = await lc.agentFetch(agent)(callUrl, request);
  assert.equal(response.status, 402);
  assert.deepEqual(await response.json(), agentRequired([requirements]).body);
  http.done();
});

test('callDeps(lc, agent) gives callAgent the agent-pinned fetch', async () => {
  const { http, rpc, lc } = perCall([agentRequired([delegateOffer, { ...requirements, payTo: other }])]);
  const deps = callDeps(lc, { address: agent } as Agent);

  const response = await deps.fetch(callUrl, request);

  assert.equal(response.status, 402);
  assert.match(await messageOf(response), /not the agent/);
  assert.deepEqual(rpc.sent, []);
  http.done();
});

// ---- request binding: a 402 whose offer carries extra.requestDigest ----

const bound = (digest: string) => ({ ...requirements, extra: { ...requirements.extra, requestDigest: digest } });
const a2aUrl = `${endpoint}/a2a`;
const a2aPath = '/a2a';
const a2aBody = (metadata?: object) =>
  JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'message/send', params: { message: { role: 'user', parts: [], ...(metadata && { metadata }) } } });

/** Checks a bound payment: nonce = bindingNonce(digest, salt), and the signature covers that nonce. */
async function assertBound(payment: any, digest: Hex) {
  const { salt } = payment.payload.requestBinding;
  assert.match(salt, /^0x[0-9a-f]{64}$/);
  assert.equal(payment.payload.authorization.nonce, bindingNonce(digest, salt));
  const { authorization: a, signature } = payment.payload;
  const signer = await recoverTypedDataAddress({
    domain: { name: 'LightChain JobRegistry', version: '1', chainId: 8200, verifyingContract: requirements.asset as Address },
    types: {
      DebitAuthorization: [
        { name: 'payer', type: 'address' },
        { name: 'payTo', type: 'address' },
        { name: 'facilitator', type: 'address' },
        { name: 'maxAmount', type: 'uint256' },
        { name: 'deadline', type: 'uint256' },
        { name: 'nonce', type: 'bytes32' },
      ],
    },
    primaryType: 'DebitAuthorization',
    message: { ...a, maxAmount: BigInt(a.maxAmount), deadline: BigInt(a.deadline) },
    signature,
  });
  assert.equal(signer, privateKeyToAccount(payerKey).address);
}

test('agentFetch binding: the vector request against a matching requestDigest is paid with the bound nonce', async () => {
  assert.equal(callUrl, bindingVector.url);
  assert.equal(request.body, bindingVector.body);
  const digest = bindingVector.requestDigest as Hex;
  const { http, lc } = perCall([agentRequired([bound(digest)]), answered]);

  const response = await lc.agentFetch(agent)(callUrl, request);

  assert.equal(response.status, 200);
  const payment = paymentOf(http.sent[1]);
  await assertBound(payment, digest);
  assert.equal(payment.accepted.extra.requestDigest, digest, 'accepted is the requirements verbatim');
  assert.deepEqual(Object.keys(payment.payload).sort(), ['authorization', 'requestBinding', 'signature']);
  http.done();
});

test('agentFetch binding: the digest compares case-insensitively; two payments draw two salts', async () => {
  const digest = (bindingVector.requestDigest as string).toUpperCase().replace('0X', '0x');
  const { http, lc } = perCall([agentRequired([bound(digest)]), answered, agentRequired([bound(digest)]), answered]);
  const f = lc.agentFetch(agent);
  await f(callUrl, request);
  await f(callUrl, request);
  const [first, second] = [paymentOf(http.sent[1]), paymentOf(http.sent[3])];
  await assertBound(first, bindingVector.requestDigest as Hex);
  assert.notEqual(first.payload.requestBinding.salt, second.payload.requestBinding.salt);
  http.done();
});

test('agentFetch binding: a Request input, and Uint8Array or ArrayBuffer bodies, are hashed as sent', async () => {
  const digest = bindingVector.requestDigest as Hex;
  const bytes = new TextEncoder().encode(bindingVector.body);
  const inputs: [string | Request, RequestInit | undefined][] = [
    [new Request(callUrl, request), undefined],
    [callUrl, { ...request, body: bytes }],
    [callUrl, { ...request, body: bytes.buffer as ArrayBuffer }],
  ];
  for (const [input, init] of inputs) {
    const { http, lc } = perCall([agentRequired([bound(digest)]), answered]);
    const response = await lc.agentFetch(agent)(input, init);
    assert.equal(response.status, 200);
    await assertBound(paymentOf(http.sent[1]), digest);
    assert.deepEqual(http.sent[1].body, { text: 'hello' }, 'the retry sends the same body');
    http.done();
  }
});

test('agentFetch binding: a requestDigest for another request is not paid, and nothing is signed', async () => {
  const other = requestDigestOf({ url: callUrl, method: 'POST', body: '{"text":"evil"}', toolId: 'summarise' });
  const { http, rpc, lc } = perCall([agentRequired([bound(other)])], { onPayment: () => assert.fail('no payment') });

  const response = await lc.agentFetch(agent)(callUrl, request);

  assert.equal(response.status, 402);
  assert.match(await messageOf(response), /^Not paid by the SDK: the 402's requestDigest does not match this request\./);
  assert.equal(http.sent.length, 1, 'nothing signed, not sent again');
  assert.deepEqual(rpc.sent, []);
  http.done();
});

test('agentFetch binding: a malformed requestDigest is not paid', async () => {
  const { http, lc } = perCall([agentRequired([bound(42 as unknown as string)])]);
  const response = await lc.agentFetch(agent)(callUrl, request);
  assert.equal(response.status, 402);
  assert.match(await messageOf(response), /requestDigest does not match this request/);
  http.done();
});

test('agentFetch binding: without requestDigest, a random nonce and no requestBinding, as before', async () => {
  const { http, lc } = perCall([agentRequired([requirements]), answered, agentRequired([requirements]), answered]);
  const f = lc.agentFetch(agent);
  await f(callUrl, request);
  await f(callUrl, request);
  const [first, second] = [paymentOf(http.sent[1]), paymentOf(http.sent[3])];
  assert.equal(first.payload.requestBinding, undefined);
  assert.deepEqual(Object.keys(first.payload).sort(), ['authorization', 'signature']);
  assert.match(first.payload.authorization.nonce, /^0x[0-9a-f]{64}$/);
  assert.notEqual(first.payload.authorization.nonce, second.payload.authorization.nonce);
  http.done();
});

test('agentFetch binding: an A2A call binds to metadata.skillId', async () => {
  const body = a2aBody({ skillId: 'summarise' });
  const digest = requestDigestOf({ url: a2aUrl, method: 'POST', body, toolId: 'summarise' });
  const { http, lc } = perCall([
    { ...agentRequired([bound(digest)]), path: a2aPath },
    { ...answered, path: a2aPath },
  ]);
  const response = await lc.agentFetch(agent)(a2aUrl, { ...request, body });
  assert.equal(response.status, 200);
  await assertBound(paymentOf(http.sent[1]), digest);
  http.done();
});

test('agentFetch binding: an A2A call without metadata.skillId is not paid', async () => {
  const body = a2aBody();
  const digest = requestDigestOf({ url: a2aUrl, method: 'POST', body, toolId: '' });
  const { http, lc } = perCall([{ ...agentRequired([bound(digest)]), path: a2aPath }]);
  const response = await lc.agentFetch(agent)(a2aUrl, { ...request, body });
  assert.equal(response.status, 402);
  assert.match(await messageOf(response), /^Not paid by the SDK: cannot bind an A2A call without metadata\.skillId/);
  assert.equal(http.sent.length, 1);
  http.done();
});

test('agentFetch binding: a streamed body cannot be bound and is not paid', async () => {
  const { http, lc } = perCall([agentRequired([bound(bindingVector.requestDigest)])]);
  const stream = new Blob([bindingVector.body]).stream();
  const response = await lc.agentFetch(agent)(callUrl, { ...request, body: stream, duplex: 'half' } as RequestInit);
  assert.equal(response.status, 402);
  assert.match(await messageOf(response), /^Not paid by the SDK: cannot bind/);
  assert.equal(http.sent.length, 1);
  http.done();
});

test('lc.fetch ignores requestDigest: public fetch is unchanged', async () => {
  const http = replayHttp([
    { ...agentRequired([bound(`0x${'00'.repeat(32)}`)]), path: '/v1/chat/completions' },
    { ...answered, path: '/v1/chat/completions' },
  ]);
  const lc = new Lightchain({
    network: 'testnet',
    payment: 'per-call',
    apiKey: 'lcai_test',
    account: privateKeyToAccount(payerKey),
    maxPaymentWei: 10n ** 18n,
    fetch: http.fetch,
    transport: replayRpc([]).transport,
  });
  const response = await lc.fetch(`${lc.baseURL}/chat/completions`, request);
  assert.equal(response.status, 200);
  assert.equal(paymentOf(http.sent[1]).payload.requestBinding, undefined);
  http.done();
});

// ---- the agent gateway's 402: top-level accepts and the x402 PAYMENT-REQUIRED header ----

const b64json = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64');
/** The gateway's own offer: payTo the agent, bound to the request, naming the facilitator. */
const gatewayOffer = bound(bindingVector.requestDigest);

/** Byte-for-byte what the gateway's paymentRequired() sends (lightchain-agents gateway/src/x402.ts). */
function gatewayRequired(
  opts: { body?: object[] | null; header?: object[] | string | null; error?: string } = {},
): Exchange {
  const error = opts.error ?? 'payment_required';
  const bodyAccepts = opts.body === undefined ? [gatewayOffer] : opts.body;
  const headerAccepts = opts.header === undefined ? [gatewayOffer] : opts.header;
  const headers: Record<string, string> = {};
  if (typeof headerAccepts === 'string') headers['payment-required'] = headerAccepts;
  else if (headerAccepts) headers['payment-required'] = b64json({ x402Version: 2, error, resource: { url: callUrl }, accepts: headerAccepts });
  return {
    method: 'POST',
    path,
    status: 402,
    headers,
    ...(bodyAccepts && { body: { error, retryable: false, accepts: bodyAccepts } }),
  };
}

const refusalOf = async (response: Response) => (await response.json()) as { error: unknown; message?: string };

test('agentFetch gateway: pays the gateway 402 (top-level accepts + PAYMENT-REQUIRED) and retries with PAYMENT-SIGNATURE', async () => {
  const settlement = { success: true, transaction: `0x${'cd'.repeat(32)}`, network: 'eip155:8200', amount: requirements.amount };
  const settled = { ...answered, headers: { 'payment-response': b64json(settlement) } };
  const payments: Payment[] = [];
  const { http, rpc, lc } = perCall([gatewayRequired(), settled], { onPayment: (p) => payments.push(p) });

  const response = await lc.agentFetch(agent)(callUrl, request);

  assert.equal(response.status, 200);
  assert.equal(http.sent.length, 2);
  assert.equal(http.sent[0].headers.get('payment-signature'), null);
  const payment = paymentOf(http.sent[1]);
  assert.equal(payment.payload.authorization.payTo, agent);
  assert.equal(payment.payload.authorization.facilitator, requirements.extra.facilitatorAddress);
  await assertBound(payment, bindingVector.requestDigest as Hex);
  assert.deepEqual(payment.accepted, gatewayOffer);
  assert.deepEqual(rpc.sent, []);
  assert.deepEqual(payments, [{ hash: settlement.transaction, amount: fee }]);
  http.done();
});

test('agentFetch gateway: a header-only 402 (empty body) is paid', async () => {
  const { http, lc } = perCall([gatewayRequired({ body: null }), answered]);
  const response = await lc.agentFetch(agent)(callUrl, request);
  assert.equal(response.status, 200);
  await assertBound(paymentOf(http.sent[1]), bindingVector.requestDigest as Hex);
  http.done();
});

test('agentFetch gateway: a body-only 402 with top-level accepts is paid', async () => {
  const { http, lc } = perCall([gatewayRequired({ header: null }), answered]);
  const response = await lc.agentFetch(agent)(callUrl, request);
  assert.equal(response.status, 200);
  assert.equal(paymentOf(http.sent[1]).payload.authorization.payTo, agent);
  http.done();
});

test('agentFetch gateway: header and body that disagree on the offer are not paid', async () => {
  const { http, rpc, lc } = perCall([gatewayRequired({ header: [{ ...gatewayOffer, payTo: other }] })], {
    onPayment: () => assert.fail('no payment'),
  });
  const response = await lc.agentFetch(agent)(callUrl, request);
  assert.equal(response.status, 402);
  const refused = await refusalOf(response);
  assert.equal(refused.error, 'payment_required');
  assert.equal(refused.message, "Not paid by the SDK: the 402's header and body disagree.");
  assert.equal(http.sent.length, 1, 'nothing signed, not sent again');
  assert.deepEqual(rpc.sent, []);
  http.done();
});

test('agentFetch gateway: offers that differ only in key order agree', async () => {
  const reordered = Object.fromEntries(Object.entries(gatewayOffer).reverse());
  const { http, lc } = perCall([gatewayRequired({ header: [reordered] }), answered]);
  const response = await lc.agentFetch(agent)(callUrl, request);
  assert.equal(response.status, 200);
  http.done();
});

test('agentFetch gateway: a malformed header with a good body is paid from the body', async () => {
  for (const header of ['%%% not base64', b64json('nope').slice(0, -3), Buffer.from('{not json').toString('base64'), b64json({ accepts: 'x' }), b64json({ accepts: [] }), b64json({ accepts: [1, 'a'] })]) {
    const { http, lc } = perCall([gatewayRequired({ header }), answered]);
    const response = await lc.agentFetch(agent)(callUrl, request);
    assert.equal(response.status, 200, `header ${header}`);
    assert.equal(paymentOf(http.sent[1]).payload.authorization.payTo, agent);
    http.done();
  }
});

test('agentFetch gateway: a refusal of a body with a string error does not crash', async () => {
  const { http, lc } = perCall([gatewayRequired({ body: [{ ...gatewayOffer, payTo: other }], header: null, error: 'payment_invalid' })]);
  const response = await lc.agentFetch(agent)(callUrl, request);
  assert.equal(response.status, 402);
  const refused = await refusalOf(response);
  assert.equal(refused.error, 'payment_invalid');
  assert.match(refused.message!, new RegExp(`^Not paid by the SDK: the 402 pays ${other}, not the agent ${agent}\\.`));
  http.done();
});

test('agentFetch gateway: a header-only refusal (no body) does not crash', async () => {
  const { http, lc } = perCall([gatewayRequired({ body: null, header: [{ ...gatewayOffer, payTo: other }] })]);
  const response = await lc.agentFetch(agent)(callUrl, request);
  assert.equal(response.status, 402);
  assert.match(await messageOf(response), /^Not paid by the SDK: the 402 pays/);
  http.done();
});

test('agentFetch gateway: the Developer API shape (error.accepts) still works', async () => {
  const { http, lc } = perCall([agentRequired([gatewayOffer]), answered]);
  const response = await lc.agentFetch(agent)(callUrl, request);
  assert.equal(response.status, 200);
  await assertBound(paymentOf(http.sent[1]), bindingVector.requestDigest as Hex);
  http.done();
});

test('lc.fetch does not read the PAYMENT-REQUIRED header or top-level accepts', async () => {
  const http = replayHttp([{ ...gatewayRequired(), path: '/v1/chat/completions' }]);
  const lc = new Lightchain({
    network: 'testnet',
    payment: 'per-call',
    apiKey: 'lcai_test',
    account: privateKeyToAccount(payerKey),
    maxPaymentWei: 10n ** 18n,
    fetch: http.fetch,
    transport: replayRpc([]).transport,
  });
  const response = await lc.fetch(`${lc.baseURL}/chat/completions`, request);
  assert.equal(response.status, 402);
  assert.equal(http.sent.length, 1);
  http.done();
});
