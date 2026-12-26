import { describe, expect, it } from 'vitest';
import type { ProxiedFetch, ProxiedFetchInit, SettingsScriptHelpers } from '../../settings_script.js';
import { comfyuiScript } from './comfyui.js';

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
      loadUserTextFile: async () => JSON.stringify({ '1': { class_type: 'TestNode', inputs: {} } }),
      createSeededRandom: () => () => 0.5,
    },
  };
}

describe('comfyuiScript abort cancellation', () => {
  it('deletes a queued prompt on abort without calling /interrupt when it is not running', async () => {
    const controller = new AbortController();
    const { helpers, calls } = makeHelpers((url, init) => {
      if (url === 'http://127.0.0.1:8188/prompt') {
        return jsonResponse({ prompt_id: 'prompt-queued' });
      }
      if (url === 'http://127.0.0.1:8188/history/prompt-queued') {
        setTimeout(() => controller.abort(), 5);
        return jsonResponse({});
      }
      if (url === 'http://127.0.0.1:8188/queue' && init?.method === 'POST') {
        return jsonResponse({});
      }
      if (url === 'http://127.0.0.1:8188/queue' && init?.method === 'GET') {
        return jsonResponse({ queue_running: [[0, 'some-other-prompt']] });
      }
      throw new Error(`Unexpected request: ${init?.method ?? 'GET'} ${url}`);
    }, controller.signal);

    await expect(
      comfyuiScript.generateImages(
        { url: 'http://127.0.0.1:8188', workflow: 'wf-1' },
        { prompt: 'hello', context: { promptType: 'scene' } },
        helpers
      )
    ).rejects.toThrow('aborted');

    // Allow the second async step in cancelComfyJob to finish.
    await new Promise((resolve) => setTimeout(resolve, 10));

    const deleteCall = calls.find(
      (call) => call.url === 'http://127.0.0.1:8188/queue' && call.init?.method === 'POST'
    );
    expect(deleteCall).toBeDefined();
    expect(JSON.parse(deleteCall?.init?.body ?? '{}')).toEqual({ delete: ['prompt-queued'] });
    expect(deleteCall?.init?.signal).toBeDefined();
    expect(deleteCall?.init?.signal?.aborted).toBe(false);

    const queueGetCall = calls.find(
      (call) => call.url === 'http://127.0.0.1:8188/queue' && call.init?.method === 'GET'
    );
    expect(queueGetCall).toBeDefined();
    expect(queueGetCall?.init?.signal?.aborted).toBe(false);

    const interruptCall = calls.find((call) => call.url === 'http://127.0.0.1:8188/interrupt');
    expect(interruptCall).toBeUndefined();
  });

  it('calls /interrupt when the aborted prompt is currently running', async () => {
    const controller = new AbortController();
    const { helpers, calls } = makeHelpers((url, init) => {
      if (url === 'http://127.0.0.1:8188/prompt') {
        return jsonResponse({ prompt_id: 'prompt-running' });
      }
      if (url === 'http://127.0.0.1:8188/history/prompt-running') {
        setTimeout(() => controller.abort(), 5);
        return jsonResponse({});
      }
      if (url === 'http://127.0.0.1:8188/queue' && init?.method === 'POST') {
        return jsonResponse({});
      }
      if (url === 'http://127.0.0.1:8188/queue' && init?.method === 'GET') {
        return jsonResponse({ queue_running: [[0, 'prompt-running']] });
      }
      if (url === 'http://127.0.0.1:8188/interrupt' && init?.method === 'POST') {
        return jsonResponse({});
      }
      throw new Error(`Unexpected request: ${init?.method ?? 'GET'} ${url}`);
    }, controller.signal);

    await expect(
      comfyuiScript.generateImages(
        { url: 'http://127.0.0.1:8188', workflow: 'wf-1' },
        { prompt: 'hello', context: { promptType: 'scene' } },
        helpers
      )
    ).rejects.toThrow('aborted');

    await new Promise((resolve) => setTimeout(resolve, 10));

    const deleteCall = calls.find(
      (call) => call.url === 'http://127.0.0.1:8188/queue' && call.init?.method === 'POST'
    );
    expect(deleteCall).toBeDefined();
    expect(JSON.parse(deleteCall?.init?.body ?? '{}')).toEqual({ delete: ['prompt-running'] });

    const interruptCall = calls.find(
      (call) => call.url === 'http://127.0.0.1:8188/interrupt' && call.init?.method === 'POST'
    );
    expect(interruptCall).toBeDefined();
    expect(JSON.parse(interruptCall?.init?.body ?? '{}')).toEqual({ prompt_id: 'prompt-running' });
    expect(interruptCall?.init?.signal).toBeDefined();
    expect(interruptCall?.init?.signal?.aborted).toBe(false);
  });
});
