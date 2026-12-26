import { describe, expect, it } from 'vitest';
import {
  applyLlmRequestOptionsMiddlewares,
  isAiHordeUrl,
  type LlmRequestOptionsMiddleware,
} from './llm_request_middleware.js';
import { LLM_DEFAULTS } from './settings/llm_defaults.js';

describe('isAiHordeUrl', () => {
  it('matches AI Horde URLs including subdomains, uppercase, and surrounding whitespace', () => {
    expect(isAiHordeUrl('https://oai.aihorde.net/v1/chat/completions')).toBe(true);
    expect(isAiHordeUrl('https://aihorde.net/v1/chat/completions')).toBe(true);
    expect(isAiHordeUrl('  HTTPS://OAI.AIHORDE.NET/v1/chat/completions  ')).toBe(true);
  });

  it('does not match lookalike domains, other providers, or invalid URLs', () => {
    expect(isAiHordeUrl('https://not-aihorde.net/v1/chat/completions')).toBe(false);
    expect(isAiHordeUrl('https://openrouter.ai/api/v1/chat/completions')).toBe(false);
    expect(isAiHordeUrl('http://127.0.0.1:5001/v1/chat/completions')).toBe(false);
    expect(isAiHordeUrl('not a url')).toBe(false);
    expect(isAiHordeUrl('')).toBe(false);
  });
});

describe('applyLlmRequestOptionsMiddlewares', () => {
  it('strips unsupported fields for AI Horde while preserving supported ones', () => {
    const input: Record<string, unknown> = {
      ...LLM_DEFAULTS,
      model: 'koboldcpp/L3-8B-Stheno-v3.2',
      top_p: 0.9,
      horde: { models: ['koboldcpp/L3-8B-Stheno-v3.2'] },
      reasoning_effort: 'low',
      response_format: { type: 'json_object' },
      service_tier: 'auto',
      unknown_vendor_param: true,
    };
    const snapshot = { ...input };

    const result = applyLlmRequestOptionsMiddlewares(input, {
      targetUrl: 'https://oai.aihorde.net/v1/chat/completions',
    });

    expect(result).toEqual({
      model: 'koboldcpp/L3-8B-Stheno-v3.2',
      temperature: LLM_DEFAULTS.temperature,
      max_tokens: LLM_DEFAULTS.max_tokens,
      top_p: 0.9,
      horde: { models: ['koboldcpp/L3-8B-Stheno-v3.2'] },
      reasoning_effort: 'low',
      response_format: { type: 'json_object' },
      service_tier: 'auto',
    });
    expect(input).toEqual(snapshot);
  });

  it('returns the original options reference for non-AI-Horde URLs', () => {
    const input: Record<string, unknown> = {
      ...LLM_DEFAULTS,
      model: 'deepseek/deepseek-v4.1-flash-1017',
      custom_field: 'keep-me',
    };

    const result = applyLlmRequestOptionsMiddlewares(input, {
      targetUrl: 'https://openrouter.ai/api/v1/chat/completions',
    });

    expect(result).toBe(input);
  });

  it('chains custom middlewares in order', () => {
    const first: LlmRequestOptionsMiddleware = (options) => ({
      ...options,
      step: ['first'],
      temperature: 0.5,
    });
    const second: LlmRequestOptionsMiddleware = (options, context) => ({
      ...options,
      step: [...(Array.isArray(options.step) ? options.step : []), context.targetUrl],
    });

    const result = applyLlmRequestOptionsMiddlewares(
      { temperature: 0.1 },
      { targetUrl: 'https://example.com/v1/chat/completions' },
      [first, second]
    );

    expect(result).toEqual({
      temperature: 0.5,
      step: ['first', 'https://example.com/v1/chat/completions'],
    });
  });
});
