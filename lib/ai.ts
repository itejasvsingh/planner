import Anthropic from '@anthropic-ai/sdk';
import { GoogleGenAI, ThinkingLevel } from '@google/genai';
import { PARSE_GENERATION_CONFIG, PARSE_MODELS } from './parsePrompt';

/**
 * One door to the AI for structured answers, so a route doesn't care which provider answers.
 * Env: AI_PROVIDER = `gemini` (default), `anthropic` or `nvidia`; GEMINI_API_KEY, ANTHROPIC_API_KEY, NVIDIA_API_KEY. If the
 * chosen provider fails or has no key, the others (when their keys exist) answer instead. Emails and Gmail data never come
 * here, and bank SMS never go to NVIDIA (`only`).
 */
export type Provider = 'gemini' | 'anthropic' | 'nvidia';
const PROVIDERS: Provider[] = ['gemini', 'anthropic', 'nvidia'];
/** The model the WhatsApp bot uses too (app/api/webhook/route.ts). */
export const NVIDIA_MODEL = 'nvidia/nemotron-3.5-lightning-30b-a3b';
export const ANTHROPIC_MODEL = 'claude-haiku-5-5';

export function providerOrder(env: Record<string, string | undefined>): Provider[] {
  const hasKey: Record<Provider, boolean> = {
    gemini: !!(env.GEMINI_API_KEY || env.GOOGLE_API_KEY || env.GOOGLE_GENAI_API_KEY),
    anthropic: !!env.ANTHROPIC_API_KEY,
    nvidia: !!env.NVIDIA_API_KEY,
  };
  const chosen = (env.AI_PROVIDER || '').trim().toLowerCase() as Provider;
  const first = PROVIDERS.includes(chosen) ? chosen : 'gemini';
  return [first, ...PROVIDERS.filter(p => p !== first)].filter(p => hasKey[p]);
}

/** The JSON object in a model's reply, even when it wraps it in prose or a code fence. */
export function extractJson(text: string): any | null {
  const m = text.replace(/<think>[\s\S]*?<\/think>/gi, '').match(/\{[\s\S]*\}/);
  if (!m) return null;
  try { return JSON.parse(m[0]); } catch { return null; }
}

/**
 * Claude through the official SDK. Haiku 5.5 rejects non-default sampling values, so no temperature; effort "low"
 * keeps a categorising call quick (thinking tokens count against max_tokens, hence the room).
 */
export async function callAnthropic(prompt: string, model = ANTHROPIC_MODEL, apiKey = process.env.ANTHROPIC_API_KEY || '') {
  const client = new Anthropic({ apiKey, timeout: 8_000, maxRetries: 1 });
  const msg = await client.messages.create({
    model,
    max_tokens: 4096,
    output_config: { effort: 'low' },
    messages: [{ role: 'user', content: prompt }],
  });
  if (msg.stop_reason === 'refusal') throw new Error('Claude declined this request');
  const text = msg.content.filter(b => b.type === 'text').map(b => (b as { text: string }).text).join('');
  return { text, inputTokens: msg.usage.input_tokens, outputTokens: msg.usage.output_tokens };
}

async function callNvidia(prompt: string) {
  const res = await fetch('https://integrate.api.nvidia.com/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.NVIDIA_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: NVIDIA_MODEL, messages: [{ role: 'user', content: prompt }], temperature: 0.2, max_tokens: 2048, stream: false,
      response_format: { type: 'json_object' }, chat_template_kwargs: { enable_thinking: false },
    }),
    signal: AbortSignal.timeout(12_000),
  });
  if (!res.ok) throw new Error(`NVIDIA ${res.status}: ${(await res.text().catch(() => '')).slice(0, 120)}`);
  const data = await res.json();
  return { text: String(data.choices?.[0]?.message?.content || ''), model: NVIDIA_MODEL };
}

async function callGemini(prompt: string) {
  const apiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || process.env.GOOGLE_GENAI_API_KEY || '';
  const ai = new GoogleGenAI({ apiKey });
  let last: unknown;
  for (const model of PARSE_MODELS) {
    try {
      const r = await ai.models.generateContent({
        model,
        contents: prompt,
        config: {
          ...PARSE_GENERATION_CONFIG,
          abortSignal: AbortSignal.timeout(10_000),
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
        },
      });
      const u = r.usageMetadata;
      return { text: r.text || '', model, inputTokens: u?.promptTokenCount || 0, outputTokens: u?.candidatesTokenCount || 0 };
    } catch (e) {
      console.warn(`gemini (${model}) failed:`, (e as Error)?.message?.slice(0, 160));
      last = e;
      // A rejected key is rejected for every model: let the next provider answer at once
      if (/API[ _]key/i.test(String((e as Error)?.message))) break;
    }
  }
  throw last;
}

/**
 * Asks for a JSON object. `usable` decides whether an answer counts (an empty list from one provider should still let the
 * other try). `only`: the providers this text may go to. Returns it with who answered, or null if nobody could.
 */
export async function generateJson(prompt: string, usable: (json: any) => boolean = () => true, only: Provider[] = PROVIDERS): Promise<{ json: any; provider: Provider; model: string } | null> {
  for (const provider of providerOrder(process.env).filter(p => only.includes(p))) {
    try {
      const r = provider === 'anthropic' ? { ...(await callAnthropic(prompt)), model: ANTHROPIC_MODEL } : provider === 'nvidia' ? await callNvidia(prompt) : await callGemini(prompt);
      const json = extractJson(r.text);
      if (json && usable(json)) return { json, provider, model: r.model };
      console.warn(`${provider} (${r.model}) returned unusable JSON:`, r.text.slice(0, 160));
    } catch (e) {
      console.warn(`${provider} failed:`, (e as Error)?.message?.slice(0, 160));
    }
  }
  return null;
}
