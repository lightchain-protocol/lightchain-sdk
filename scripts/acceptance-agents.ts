// End to end against a live agent gateway, paid per call with x402 and bound to
// the request: resolve the agent and check its card against chain, call a tool
// paying per call, verify the answer against chain, read /v1/jobs and /v1/verify,
// then try to spend the same signed payment on a different request (must be
// refused) and again on the same request (must be refused as replayed), and
// finally call the same tool over A2A and read the task back.
//
//   WALLET_PRIVATE_KEY=0x... node scripts/acceptance-agents.ts
//
// Optional: AGENT (default atlas.lcai), TOOL (default summarise),
// LIGHTCHAIN_MAX_PAYMENT_WEI (default 0.05 LCAI), CAPTURE_FILE (writes the paid
// request's PAYMENT-SIGNATURE and digest for a facilitator-level check).
// The wallet needs a prepaid balance in the JobRegistry (Lightchain.deposit).
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import type { Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import {
  callAgent,
  callDeps,
  defaultResolveDeps,
  Lightchain,
  networks,
  type Payment,
  resolveAgent,
  verifyCall,
} from '../src/index.ts';

const env = process.env;
const net = networks.testnet;
const name = env.AGENT ?? 'atlas.lcai';
const tool = env.TOOL ?? 'summarise';
const account = privateKeyToAccount(env.WALLET_PRIVATE_KEY as Hex);

// Records every outgoing request so the paid retry's PAYMENT-SIGNATURE can be replayed.
type Sent = { url: string; signature: string | null; body: string | undefined };
const sent: Sent[] = [];
const recording: typeof fetch = async (input, init) => {
  const url = input instanceof Request ? input.url : String(input);
  const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
  sent.push({ url, signature: headers.get('payment-signature'), body: typeof init?.body === 'string' ? init.body : undefined });
  return fetch(input, init);
};
const payments: Payment[] = [];
const lc = new Lightchain({
  network: net,
  payment: 'per-call',
  account,
  maxPaymentWei: BigInt(env.LIGHTCHAIN_MAX_PAYMENT_WEI ?? 5n * 10n ** 16n),
  fetch: recording,
  onPayment: (p) => payments.push(p),
});

const step = (s: string) => console.log(`\n== ${s} ==`);
const before = (await lc.getBalance()).balance;
console.log(`payer ${lc.address}, prepaid ${before} wei`);

step('1. resolve the agent; its served card (incl. /a2a) must equal the chain render');
const agent = await resolveAgent(name, defaultResolveDeps(net));
console.log(`${agent.name} ${agent.address} endpoint ${agent.endpoint} tools ${agent.tools.map((t) => t.id)}`);

step('2. paid call, bound to its request');
const res = await callAgent(agent, tool, { text: 'Acceptance: agents on Lightchain are paid per call and every answer is committed on chain.' }, callDeps(lc, agent));
const paid = sent.find((s) => s.signature && s.url.endsWith(`/v1/call/${tool}`));
assert.ok(paid, 'the paid retry carried a PAYMENT-SIGNATURE');
assert.equal(payments.length, 1, 'onPayment reported one settlement');
console.log(`answer: ${String(JSON.stringify(res.output ?? res.answer)).slice(0, 160)}`);
console.log(`job ${res.job.job_id} session ${res.job.session_id} worker ${res.job.worker}`);
console.log(`settlement ${payments[0]!.hash}, ${payments[0]!.amount} wei`);
const payload = JSON.parse(Buffer.from(paid.signature!, 'base64').toString());
assert.ok(payload.payload?.requestBinding?.salt, 'payment carries requestBinding.salt');
console.log(`bound: requestDigest ${payload.accepted.extra.requestDigest}, nonce ${payload.payload.authorization.nonce}`);
if (env.CAPTURE_FILE) writeFileSync(env.CAPTURE_FILE, JSON.stringify({ paymentPayload: payload, url: paid.url, body: paid.body }));

step('3. verify the answer against chain (verifyCall)');
const v = await verifyCall(agent, res, net);
console.log(v);
assert.equal(v.match, true, `verifyCall reasons: ${v.reasons.join('; ')}`);

step('4. /v1/jobs and /v1/verify');
const jobs = await (await fetch(`${agent.endpoint}/v1/jobs/${res.job.job_id}`)).json();
assert.equal(jobs.r, res.r, '/v1/jobs serves the same r');
const gv = await (await fetch(`${agent.endpoint}/v1/verify/${res.job.job_id}`)).json();
console.log(`/v1/verify: match ${gv.match} reasons ${JSON.stringify(gv.reasons)}`);
assert.equal(gv.match, true);

step('5. the same signed payment on a DIFFERENT request must be refused');
const other = await fetch(paid.url, {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'payment-signature': paid.signature! },
  body: JSON.stringify({ text: 'a different request trying to reuse the payment' }),
});
const otherBody = await other.json();
console.log(`${other.status} ${JSON.stringify(otherBody).slice(0, 160)}`);
assert.equal(other.status, 402);
assert.match(JSON.stringify(otherBody), /request_mismatch/);

step('6. the same signed payment on the SAME request again must be refused (single use)');
const again = await fetch(paid.url, { method: 'POST', headers: { 'content-type': 'application/json', 'payment-signature': paid.signature! }, body: paid.body });
const againBody = await again.json();
console.log(`${again.status} ${JSON.stringify(againBody).slice(0, 160)}`);
assert.equal(again.status, 402);
assert.match(JSON.stringify(againBody), /nonce_used/);

step('7. A2A SendMessage (paid) and GetTask');
const a2aFetch = lc.agentFetch(agent.address);
const rpc = async (body: unknown) => (await a2aFetch(`${agent.endpoint}/a2a`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json();
const sendRes = await rpc({ jsonrpc: '2.0', id: 1, method: 'SendMessage', params: { message: { role: 'user', parts: [{ kind: 'text', text: 'A2A acceptance: summarise this sentence.' }], metadata: { skillId: tool } } } });
assert.equal(sendRes.result?.status?.state, 'completed', JSON.stringify(sendRes).slice(0, 300));
const taskId = sendRes.result.id;
console.log(`task ${taskId}: ${sendRes.result.status.state}, output ${String(JSON.stringify(sendRes.result.artifacts?.[0]?.parts?.[0]?.data?.output ?? sendRes.result.artifacts?.[0]?.parts?.[0]?.data?.answer)).slice(0, 120)}`);
const got = await (await fetch(`${agent.endpoint}/a2a`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'GetTask', params: { id: taskId } }) })).json();
console.log(`GetTask ${taskId}: ${got.result?.status?.state}`);
assert.ok(got.result?.status?.state, 'GetTask returns the task');
assert.equal(payments.length, 2, 'exactly two settlements: the call and the A2A message');

step('8. the payer was charged exactly twice the fee, nothing else');
const after = (await lc.getBalance()).balance;
const charged = before - after;
console.log(`charged ${charged} wei = ${payments.map((p) => p.amount).join(' + ')}`);
assert.equal(charged, payments[0]!.amount + payments[1]!.amount);

console.log(`\nPASS: ${agent.name} paid call job ${res.job.job_id}, A2A task ${taskId}; request-bound payment refused on another request and on replay`);
