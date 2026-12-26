import { describe, expect, it } from 'vitest';
import type { ProxiedFetch, ProxiedFetchInit, SettingsScriptHelpers } from '../../settings_script.js';
import { createAiHordeImageScript } from './ai_horde.js';

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02, 0x03]);

type RecordedCall = {
  url: string;
  init: ProxiedFetchInit | undefined;
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function binaryResponse(bytes: Uint8Array, contentType = 'image/png'): Response {
  return new Response(bytes.slice(), {
    status: 200,
    headers: { 'Content-Type': contentType },
  });
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

function makeHelpers(
  handler: (url: string, init: ProxiedFetchInit | undefined) => Promise<Response> | Response,
  abortSignal?: AbortSignal
): { helpers: SettingsScriptHelpers; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const proxiedFetch: ProxiedFetch = async (url, init) => {
    calls.push({ url, init });
    return handler(url, init);
  };

  return {
    calls,
    helpers: {
      proxiedFetch,
      abortSignal,
      loadUserTextFile: async () => undefined,
      createSeededRandom: () => () => 0.5,
    },
  };
}

function getHeader(init: ProxiedFetchInit | undefined, name: string): string | undefined {
  const headers = init?.headers;
  if (!headers) return undefined;
  if (Array.isArray(headers)) {
    return headers.find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1];
  }
  const entry = Object.entries(headers).find(([key]) => key.toLowerCase() === name.toLowerCase());
  return entry?.[1];
}

async function streamToBytes(stream: ReadableStream<Uint8Array> | undefined): Promise<Uint8Array> {
  if (!stream) {
    throw new Error('Expected readableStream to be defined');
  }
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

describe('aiHordeImageScript', () => {
  it('loads active models anonymously, sorts by worker count descending, and preserves saved model selections', async () => {
    const script = createAiHordeImageScript({ pollIntervalMs: 1 });
    const { helpers, calls } = makeHelpers((url) => {
      if (url === 'https://aihorde.net/api/v2/status/models?type=image') {
        return jsonResponse([
          { name: 'Offline Model', count: 0 },
          { name: 'Model B', count: 2 },
          { name: 'Model A', count: 5 },
          { name: 'Model C', count: 2 },
        ]);
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const result = await script.buttonHandler!(
      'connect',
      { apiBaseUrl: 'https://aihorde.net/api/', apiKey: '0000000000' },
      helpers
    );

    expect(result.result).toBe('success');
    expect(result.resultDescription).toContain('anonymously');
    expect(result.resultDescription).toContain('3 active image models');
    expect(calls).toHaveLength(1);
    expect(getHeader(calls[0]!.init, 'Client-Agent')).toBeTruthy();

    const controls = script.controls!({
      controlValues: { model: 'Saved Offline Model' },
      buttonData: { connect: result.data },
    });
    const modelControl = controls.find((control) => control.id === 'model');
    expect(modelControl?.type).toBe('dropdown_select');
    if (modelControl?.type !== 'dropdown_select') {
      throw new Error('Expected model control to be dropdown_select');
    }

    expect(modelControl.options).toEqual([
      { name: 'Auto (any available model)', value: '' },
      { name: 'Saved Offline Model', value: 'Saved Offline Model' },
      { name: 'Model A (5 workers)', value: 'Model A' },
      { name: 'Model B (2 workers)', value: 'Model B' },
      { name: 'Model C (2 workers)', value: 'Model C' },
    ]);
  });

  it('verifies custom API keys via /v2/find_user and surfaces failures', async () => {
    const script = createAiHordeImageScript({ pollIntervalMs: 1 });
    const { helpers: okHelpers } = makeHelpers((url, init) => {
      if (url.endsWith('/v2/status/models?type=image')) {
        return jsonResponse([{ name: 'Deliberate', count: 1 }]);
      }
      if (url.endsWith('/v2/find_user')) {
        expect(getHeader(init, 'apikey')).toBe('my-secret-key');
        return jsonResponse({ username: 'Alice', kudos: 1234.6 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const okResult = await script.buttonHandler!(
      'connect',
      { apiBaseUrl: 'https://aihorde.net/api', apiKey: 'my-secret-key' },
      okHelpers
    );
    expect(okResult.result).toBe('success');
    expect(okResult.resultDescription).toContain('Alice');
    expect(okResult.resultDescription).toContain('1235 kudos');
    expect(okResult.resultDescription).toContain('1 active image models');

    const { helpers: failHelpers } = makeHelpers((url) => {
      if (url.endsWith('/v2/status/models?type=image')) {
        return jsonResponse([{ name: 'Deliberate', count: 1 }]);
      }
      if (url.endsWith('/v2/find_user')) {
        return jsonResponse({ message: 'Invalid key' }, 404);
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const failResult = await script.buttonHandler!(
      'connect',
      { apiBaseUrl: 'https://aihorde.net/api', apiKey: 'bad-key' },
      failHelpers
    );
    expect(failResult.result).toBe('failure');
    expect(failResult.resultDescription).toContain('HTTP 404');
  });

  it('submits async job, polls until done, downloads R2 image, and returns PNG bytes', async () => {
    const script = createAiHordeImageScript({ pollIntervalMs: 1 });
    let checkCount = 0;

    const { helpers, calls } = makeHelpers((url, init) => {
      if (url === 'https://aihorde.net/api/v2/generate/async') {
        expect(init?.method).toBe('POST');
        expect(getHeader(init, 'apikey')).toBe('custom-key');
        expect(getHeader(init, 'Client-Agent')).toBeTruthy();
        return jsonResponse({ id: 'job-123' }, 202);
      }
      if (url === 'https://aihorde.net/api/v2/generate/check/job-123') {
        checkCount += 1;
        return jsonResponse({ done: checkCount >= 2, is_possible: true, faulted: false });
      }
      if (url === 'https://aihorde.net/api/v2/generate/status/job-123') {
        return jsonResponse({
          done: true,
          generations: [{ img: 'https://r2.aihorde.net/images/result.png' }],
        });
      }
      if (url === 'https://r2.aihorde.net/images/result.png') {
        return binaryResponse(PNG_BYTES, 'image/png');
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const results = await script.generateImages(
      {
        apiBaseUrl: 'https://aihorde.net/api/',
        apiKey: 'custom-key',
        model: 'Deliberate',
        sampler: 'k_euler_a',
        karras: 'false',
        steps: '30',
        cfgScale: '6.5',
        sceneWidth: '500',
        sceneHeight: '550',
        cardWidth: '510',
        cardHeight: '700',
        negativePrompt: 'blurry, watermark',
        extraParams: JSON.stringify({
          trusted_workers: true,
          params: { seed: '42', clip_skip: 2 },
        }),
      },
      { prompt: 'a moonlit shrine', context: { promptType: 'character_card' } },
      helpers
    );

    const submittedBody = JSON.parse(calls[0]!.init?.body ?? '{}');
    expect(submittedBody).toEqual({
      prompt: 'a moonlit shrine ### blurry, watermark',
      models: ['Deliberate'],
      r2: true,
      trusted_workers: true,
      params: {
        sampler_name: 'k_euler_a',
        karras: false,
        steps: 30,
        cfg_scale: 6.5,
        width: 512,
        height: 704,
        n: 1,
        seed: '42',
        clip_skip: 2,
      },
    });
    expect(checkCount).toBe(2);
    expect(await streamToBytes(results[0]?.readableStream)).toEqual(PNG_BYTES);
  });

  it('rounds scene dimensions to multiples of 64 and decodes base64 output when r2 is false', async () => {
    const script = createAiHordeImageScript({ pollIntervalMs: 1 });
    const base64Png = bytesToBase64(PNG_BYTES);

    const { helpers, calls } = makeHelpers((url) => {
      if (url.endsWith('/v2/generate/async')) {
        return jsonResponse({ id: 'job-b64' }, 202);
      }
      if (url.endsWith('/v2/generate/check/job-b64')) {
        return jsonResponse({ done: true, is_possible: true });
      }
      if (url.endsWith('/v2/generate/status/job-b64')) {
        return jsonResponse({
          done: true,
          generations: [{ img: base64Png }],
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const results = await script.generateImages(
      {
        apiBaseUrl: 'https://aihorde.net/api',
        apiKey: '',
        sceneWidth: '600',
        sceneHeight: '400',
        extraParams: JSON.stringify({ r2: false }),
      },
      { prompt: 'existing ### neg', context: { promptType: 'scene' } },
      helpers
    );

    const submittedBody = JSON.parse(calls[0]!.init?.body ?? '{}');
    expect(submittedBody.prompt).toBe('existing ### neg');
    expect(submittedBody.r2).toBe(false);
    expect(submittedBody.params.sampler_name).toBe('k_euler_a');
    expect(submittedBody.params.width).toBe(576);
    expect(submittedBody.params.height).toBe(384);
    expect(submittedBody.models).toBeUndefined();
    expect(await streamToBytes(results[0]?.readableStream)).toEqual(PNG_BYTES);
  });

  it('throws on faulted jobs and cancels/throws when is_possible is false', async () => {
    const script = createAiHordeImageScript({ pollIntervalMs: 1 });

    const { helpers: faultedHelpers } = makeHelpers((url) => {
      if (url.endsWith('/v2/generate/async')) return jsonResponse({ id: 'job-fault' }, 202);
      if (url.endsWith('/v2/generate/check/job-fault')) return jsonResponse({ faulted: true });
      throw new Error(`Unexpected URL: ${url}`);
    });

    await expect(
      script.generateImages(
        { apiBaseUrl: 'https://aihorde.net/api' },
        { prompt: 'test', context: { promptType: 'scene' } },
        faultedHelpers
      )
    ).rejects.toThrow('faulted');

    const { helpers: impossibleHelpers, calls } = makeHelpers((url, init) => {
      if (url.endsWith('/v2/generate/async')) return jsonResponse({ id: 'job-nope' }, 202);
      if (url.endsWith('/v2/generate/check/job-nope')) return jsonResponse({ is_possible: false });
      if (url.endsWith('/v2/generate/status/job-nope') && init?.method === 'DELETE') {
        return jsonResponse({ done: false });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    await expect(
      script.generateImages(
        { apiBaseUrl: 'https://aihorde.net/api' },
        { prompt: 'test', context: { promptType: 'scene' } },
        impossibleHelpers
      )
    ).rejects.toThrow('no online workers');

    expect(
      calls.some(
        (call) => call.url.endsWith('/v2/generate/status/job-nope') && call.init?.method === 'DELETE'
      )
    ).toBe(true);
  });

  it('aborts cleanly and sends DELETE cancellation with an unaborted signal when abortSignal fires during polling', async () => {
    const script = createAiHordeImageScript({ pollIntervalMs: 5000 });
    const controller = new AbortController();

    const { helpers, calls } = makeHelpers((url, init) => {
      if (url.endsWith('/v2/generate/async')) return jsonResponse({ id: 'job-abort' }, 202);
      if (url.endsWith('/v2/generate/check/job-abort')) {
        setTimeout(() => controller.abort(), 5);
        return jsonResponse({ done: false, is_possible: true });
      }
      if (url.endsWith('/v2/generate/status/job-abort') && init?.method === 'DELETE') {
        return jsonResponse({ done: false });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }, controller.signal);

    await expect(
      script.generateImages(
        { apiBaseUrl: 'https://aihorde.net/api' },
        { prompt: 'test', context: { promptType: 'scene' } },
        helpers
      )
    ).rejects.toThrow('aborted');

    const deleteCall = calls.find(
      (call) => call.url.endsWith('/v2/generate/status/job-abort') && call.init?.method === 'DELETE'
    );
    expect(deleteCall).toBeDefined();
    expect(deleteCall?.init?.signal).toBeDefined();
    expect(deleteCall?.init?.signal?.aborted).toBe(false);
  });
});
