// The M1 demo as one command: an agent called over MCP and over x402, each answer
// checked against chain, and the keeper's on-chain delivery (after the dispute window).
//
//   WALLET_PRIVATE_KEY=0x... REPORT=report.md node scripts/m1-demo.ts run
//   REPORT=report.md node scripts/m1-demo.ts check <jobId...>     (no key needed)
//
// Optional: AGENT (default atlas.lcai), TOOL (default summarise), WINDOW_SECS (dispute
// window, default 86400), LIGHTCHAIN_MAX_PAYMENT_WEI (default 0.05 LCAI). REPORT is appended to.
// `run` needs a prepaid balance in the JobRegistry for the x402 call.
import { appendFileSync } from 'node:fs';
import { createPublicClient, http, parseAbi, parseAbiItem, type Address, type Hex } from 'viem';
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
const windowSecs = Number(env.WINDOW_SECS ?? 86_400);
const JOB_REGISTRY: Address = '0xD09482621a7D7df81E69fDB8F14961c0BfbaF63D';
const rpc = createPublicClient({ transport: http(net.rpcUrl), cacheTime: 0 });
const deliverableAbi = parseAbi(['function deliverable(uint256 jobId) view returns (bool, bytes32, string)']);
const jobAbi = parseAbi([
  'function getJob(uint256 jobId) view returns ((uint256 sessionId, address worker, uint8 state, uint256 escrowedFee, bytes32 promptBlobHash, bytes32 responseBlobHash, uint256 submittedAt, uint256 ackTimestamp, uint256 completedAt, uint256 deadline, address disputeFiler, uint256 disputeBond, bytes32 reExecutionBlobHash, uint256 similarityScore, uint256 disputeCreatedAt, bytes32 responseCiphertextHash, uint256 submitBlockNumber, uint256 completionBlockNumber) job)',
]);
const deliveredEvent = parseAbiItem(
  'event AnswerDelivered(uint256 indexed jobId, uint256 indexed sessionId, bytes32 indexed answerHash, uint256 length, bool afterDispute)',
);

const utc = (d = new Date()) => d.toISOString().replace(/\.\d+Z$/, 'Z');
const endpoint = async (): Promise<string> => `https://${name.replace(/\.lcai$/, '')}.${net.agentsDomain}`;
const getJson = async (url: string) => {
  const r = await fetch(url);
  const text = await r.text();
  try { return { status: r.status, body: JSON.parse(text) }; } catch { return { status: r.status, body: { raw: text.slice(0, 200) } }; }
};

type Status = {
  jobId: string;
  completedAt?: number;
  expectedDelivery?: string;
  deliverable?: string;
  delivery: string;
  deliveredTx?: string;
  deliveredBlock?: string;
  verify: string;
};

async function status(base: string, jobId: string, agentHint?: Address): Promise<Status> {
  const jobs = await getJson(`${base}/v1/jobs/${jobId}`);
  const out: Status = { jobId, delivery: 'unknown', verify: 'unknown' };
  const d = jobs.body.delivery as { state?: string; tx?: string; reason?: string } | undefined;
  out.delivery = d ? `${d.state}${d.tx ? ` tx ${d.tx}` : ''}${d.reason ? ` (${d.reason})` : ''}` : `HTTP ${jobs.status} ${JSON.stringify(jobs.body).slice(0, 100)}`;
  const v = await getJson(`${base}/v1/verify/${jobId}`);
  out.verify = `match ${v.body.match}${v.body.reasons?.length ? ` reasons ${JSON.stringify(v.body.reasons)}` : ''}`;
  const agent = (jobs.body.agent ?? agentHint) as Address | undefined;

  const job = await rpc.readContract({ address: JOB_REGISTRY, abi: jobAbi, functionName: 'getJob', args: [BigInt(jobId)] });
  const completedAt = Number(job.completedAt);
  if (completedAt) {
    out.completedAt = completedAt;
    out.expectedDelivery = utc(new Date((completedAt + windowSecs) * 1000));
  }
  if (agent) {
    const [ok, hash, ans] = await rpc.readContract({ address: agent, abi: deliverableAbi, functionName: 'deliverable', args: [BigInt(jobId)] });
    out.deliverable = `(${ok}, ${hash}, ${JSON.stringify(ans.slice(0, 60))}${ans.length > 60 ? '...' : ''})`;
    if (d?.state === 'delivered' || d?.tx) {
      // The keeper's tx names the block; otherwise search forward in small ranges.
      const hint = d.tx ? (await rpc.getTransactionReceipt({ hash: d.tx as Hex }).catch(() => null))?.blockNumber : undefined;
      const head = await rpc.getBlockNumber();
      const step = 2_000n;
      let from = hint ?? job.completionBlockNumber;
      const limit = hint ? from : head;
      for (let i = 0; i < 400 && from <= limit; i++, from += step) {
        const to = hint ? hint : from + step - 1n > head ? head : from + step - 1n;
        const logs = await rpc.getLogs({ address: agent, event: deliveredEvent, args: { jobId: BigInt(jobId) }, fromBlock: from, toBlock: to });
        if (logs[0]) {
          out.deliveredTx = logs[0].transactionHash;
          out.deliveredBlock = String(logs[0].blockNumber);
          out.deliveredTx += ` (afterDispute ${logs[0].args.afterDispute}, length ${logs[0].args.length})`;
          break;
        }
        if (hint) break;
      }
    }
  }
  return out;
}

const fmt = (s: Status) =>
  [
    `- job ${s.jobId}`,
    `  - completedAt: ${s.completedAt ? utc(new Date(s.completedAt * 1000)) : 'not completed'}; expected delivery: ${s.expectedDelivery ?? 'n/a'}`,
    `  - deliverable(): ${s.deliverable ?? 'n/a'}`,
    `  - /v1/jobs delivery: ${s.delivery}`,
    `  - AnswerDelivered: ${s.deliveredTx ? `tx ${s.deliveredTx}, block ${s.deliveredBlock}` : 'not found'}`,
    `  - /v1/verify: ${s.verify}`,
  ].join('\n');

const report = (md: string) => {
  console.log(md);
  if (env.REPORT) appendFileSync(env.REPORT, md + '\n');
};

const mode = process.argv[2];
const base = await endpoint();

if (mode === 'check') {
  const ids = process.argv.slice(3);
  if (!ids.length) throw new Error('usage: m1-demo.ts check <jobId...>');
  const lines = [`\n### Delivery check, ${utc()}\n`];
  for (const id of ids) lines.push(fmt(await status(base, id)));
  report(lines.join('\n'));
} else if (mode === 'run') {
  const account = privateKeyToAccount(env.WALLET_PRIVATE_KEY as Hex);
  const payments: Payment[] = [];
  const lc = new Lightchain({
    network: net,
    payment: 'per-call',
    account,
    maxPaymentWei: BigInt(env.LIGHTCHAIN_MAX_PAYMENT_WEI ?? 5n * 10n ** 16n),
    onPayment: (p) => payments.push(p),
  });
  const agent = await resolveAgent(name, defaultResolveDeps(net));
  console.log(`${agent.name} ${agent.address} endpoint ${agent.endpoint}`);

  // 1. MCP over streamable HTTP; the gateway is stateless, so no initialize is needed, but send one anyway.
  const mcpT0 = utc();
  const mcp = async (id: number, method: string, params: unknown) => {
    const r = await fetch(`${agent.endpoint}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    });
    const j = await r.json();
    if (j.error) throw new Error(`${method}: ${JSON.stringify(j.error)}`);
    return j.result;
  };
  const init = await mcp(1, 'initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'm1-demo', version: '1' } });
  const listed = await mcp(2, 'tools/list', {});
  const mcpText = 'M1 demo over MCP: agents on Lightchain are called by any MCP client, paid by the agent, and every answer is committed on chain.';
  const called = await mcp(3, 'tools/call', { name: tool, arguments: { text: mcpText } });
  const mcpReceipt = called._meta?.['ai.lightchain/receipt'];
  if (!mcpReceipt?.jobId) throw new Error(`no receipt in MCP result: ${JSON.stringify(called).slice(0, 300)}`);
  const mcpAnswer = String(called.content?.[0]?.text ?? '').slice(0, 160);

  // 2. x402 paid call with the SDK
  const x402T0 = utc();
  const res = await callAgent(agent, tool, { text: 'M1 demo over x402: a script pays per call and verifies the answer against chain.' }, callDeps(lc, agent));
  const v = await verifyCall(agent, res, net);
  const pay = payments[0];

  // 3-4. verify, deliverable, delivery state for both
  const jobIds = [String(mcpReceipt.jobId), String(res.job.job_id)];
  const sts = [];
  for (const id of jobIds) sts.push(await status(agent.endpoint, id, agent.address));

  report(
    [
      `\n## Run ${utc()}\n`,
      `Agent ${agent.name} ${agent.address} at ${agent.endpoint}; payer ${lc.address}.\n`,
      `### 1. MCP (${mcpT0})\n`,
      `- server ${init.serverInfo?.name} ${init.serverInfo?.version}; tools/list: ${listed.tools.map((t: { name: string }) => t.name).join(', ')}`,
      `- tools/call ${tool}: job ${mcpReceipt.jobId}, session ${mcpReceipt.sessionId}, worker ${mcpReceipt.worker}, submit tx ${mcpReceipt.txHash}`,
      `- answer: ${JSON.stringify(mcpAnswer)}`,
      `- paid by the agent (no payer settlement)\n`,
      `### 2. x402 via SDK (${x402T0})\n`,
      `- job ${res.job.job_id}, session ${res.job.session_id}, worker ${res.job.worker}`,
      `- settlement tx ${pay?.hash ?? 'n/a'}, amount ${pay?.amount ?? 'n/a'} wei`,
      `- verifyCall: match ${v.match}${v.reasons.length ? ` reasons ${v.reasons.join('; ')}` : ''}\n`,
      `### 3-5. Verify and on-chain delivery (${utc()})\n`,
      ...sts.map(fmt),
      `\nThe keeper delivers after the ${windowSecs / 3600} h dispute window; re-check with \`node scripts/m1-demo.ts check ${jobIds.join(' ')}\`.`,
    ].join('\n'),
  );
  if (!v.match || sts.some((s) => !s.verify.startsWith('match true'))) {
    console.error('FAIL: a verification did not match');
    process.exitCode = 1;
  }
} else {
  throw new Error('usage: m1-demo.ts run | check <jobId...>');
}
