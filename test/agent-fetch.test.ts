import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Address, Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { type Agent, callDeps } from '../src/agents.ts';
import { Lightchain, type Payment } from '../src/index.ts';
import devnet from './fixtures/devnet.json' with { type: 'json' };
import pay from './fixtures/pay-402.json' with { type: 'json' };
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
