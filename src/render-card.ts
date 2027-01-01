import type { Address, Hex } from 'viem';
import { hexToString } from 'viem';

// Ported from the gateway (lightchain-agents/gateway/src/card.ts and tools.ts). The render must
// stay byte-identical so a served card can be verified against chain.

export type LiveState = {
  owner: Address;
  modelId: Hex;
  registryBalance: bigint;
  paused: boolean;
  retired: boolean;
  profileVersion: number;
  profileHash: Hex;
  policy: { dailyCap: bigint };
  spentToday: bigint;
};

/** A tool of an agent's profile, as the gateway serves it. */
export type Tool = {
  id: string;
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  params: { numCtx: number; numPredict: number };
};

const MODES = ['application/json'];

/** What a tool takes when its profile declares no input schema: one text. */
const DEFAULT_INPUT = {
  type: 'object',
  properties: { text: { type: 'string', maxLength: 20_000 } },
  required: ['text'],
  additionalProperties: false,
};
/** Inference sizes when the profile gives none (draft 03 section 3). */
const DEFAULT_PARAMS = { numCtx: 8192, numPredict: 512 };

const positiveInt = (v: unknown, fallback: number) =>
  Number.isInteger(v) && (v as number) > 0 ? (v as number) : fallback;
const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** Strip control characters other than newline and cap the length. */
export function clean(v: unknown, max = 2_048): string | undefined {
  if (typeof v !== 'string') return undefined;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control characters is the point
  return v.replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, '').slice(0, max);
}

export function parseProfile(bytes: Hex): Record<string, any> {
  try {
    const p = JSON.parse(hexToString(bytes));
    return p !== null && typeof p === 'object' && !Array.isArray(p) ? p : {};
  } catch {
    return {};
  }
}

/** The tools of a profile the gateway serves: public tools with similarity match, at most 32. */
export function toolsOf(profile: Hex): Tool[] {
  const p = parseProfile(profile);
  const raw: unknown[] = Array.isArray(p.lightchain?.tools) ? p.lightchain.tools.slice(0, 32) : [];
  const tools: Tool[] = [];
  for (const t of raw) {
    if (!isObject(t) || typeof t.id !== 'string' || !/^[a-z0-9_-]{1,32}$/.test(t.id)) continue;
    if ((t.mode ?? 'public') !== 'public' || (t.match ?? 'similarity') !== 'similarity') continue;
    const inputSchema = isObject(t.inputSchema) ? t.inputSchema : DEFAULT_INPUT;
    if (inputSchema.type !== 'object') continue;
    // NOTE: the gateway also skips a tool whose inputSchema fails ajv.compile. ajv is not an SDK
    // dependency, so that step is omitted here.
    const params = isObject(t.params) ? t.params : {};
    tools.push({
      id: t.id,
      name: clean(t.name, 256) ?? t.id,
      description: clean(t.description) ?? '',
      inputSchema,
      ...(isObject(t.outputSchema) && { outputSchema: t.outputSchema }),
      params: {
        numCtx: positiveInt(params.numCtx, DEFAULT_PARAMS.numCtx),
        numPredict: positiveInt(params.numPredict, DEFAULT_PARAMS.numPredict),
      },
    });
  }
  return tools;
}

/**
 * The A2A agent card from the agent's manifest profile and live state. `agentsDomain` is the
 * network's agents domain: the card lists the agent's A2A endpoint, `https://<label>.<agentsDomain>/a2a`.
 */
export function renderCard(a: { label: string; profile: Hex; liveState: LiveState; agentsDomain: string }) {
  const p = parseProfile(a.profile);
  const tools: any[] = Array.isArray(p.lightchain?.tools) ? p.lightchain.tools.slice(0, 32) : [];
  return {
    name: `${a.label}.lcai`,
    description: clean(p.description) ?? '',
    version: String(a.liveState.profileVersion),
    supportedInterfaces: [
      { url: `https://${a.label}.${a.agentsDomain}/a2a`, protocolBinding: 'JSONRPC', protocolVersion: '1.0' },
    ],
    capabilities: { streaming: false, pushNotifications: false, extendedAgentCard: false },
    defaultInputModes: ['text/plain', 'application/json'],
    defaultOutputModes: ['text/plain', 'application/json'],
    skills: tools
      .filter((t) => typeof t?.id === 'string' && /^[a-z0-9_-]{1,32}$/.test(t.id))
      .map((t) => ({
        id: t.id as string,
        name: clean(t.name, 256) ?? (t.id as string),
        description: clean(t.description) ?? '',
        tags: Array.isArray(t.tags) ? t.tags.map((s: unknown) => clean(s, 64)).filter(Boolean) : [],
        inputModes: MODES,
        outputModes: MODES,
      })),
    securitySchemes: { apiKey: { httpAuthSecurityScheme: { scheme: 'Bearer' } } },
  };
}

/** JSON with recursively sorted object keys (JCS-style). */
function canonicalize(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((v) => canonicalize(v === undefined ? null : v)).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const o = value as Record<string, unknown>;
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalize(o[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/** Compare two cards for A2A-body equality, ignoring `signatures` and `_meta`. */
export function cardsEqual(a: object, b: object): boolean {
  const strip = (c: object) => {
    const copy = JSON.parse(JSON.stringify(c)) as Record<string, unknown>;
    delete copy.signatures;
    delete copy._meta;
    return canonicalize(copy);
  };
  return strip(a) === strip(b);
}
