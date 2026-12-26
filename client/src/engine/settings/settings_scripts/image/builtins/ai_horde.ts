import z from 'zod';
import { getErrorMessage } from '../../../../../errors/error_util.js';
import type { ControlsContext, SettingsScriptControl, SettingsScriptHelpers } from '../../settings_script.js';
import type { ImageGenerationResult, ImageGenerationSettingsScript } from '../image_script_types.js';
import { base64ToBytes, bytesToStream, readErrorText, stripBase64Prefix } from './shared.js';

const DEFAULT_API_BASE_URL = 'https://aihorde.net/api';
const ANONYMOUS_API_KEY = '0000000000';
const CLIENT_AGENT = 'Yozakura:1.0.1:https://github.com/mistval/yozakura';
const POLL_INTERVAL_MS = 2000;

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

const SAMPLER_OPTIONS = [
  { name: 'k_euler_a', value: 'k_euler_a' },
  { name: 'k_dpmpp_2m', value: 'k_dpmpp_2m' },
  { name: 'k_euler', value: 'k_euler' },
  { name: 'k_dpmpp_sde', value: 'k_dpmpp_sde' },
  { name: 'k_dpmpp_2s_a', value: 'k_dpmpp_2s_a' },
  { name: 'k_dpm_2_a', value: 'k_dpm_2_a' },
  { name: 'k_dpm_2', value: 'k_dpm_2' },
  { name: 'k_heun', value: 'k_heun' },
  { name: 'k_lms', value: 'k_lms' },
  { name: 'DDIM', value: 'DDIM' },
  { name: 'dpmsolver', value: 'dpmsolver' },
  { name: 'lcm', value: 'lcm' },
];

const hordeModelStatusSchema = z.object({
  name: z.string().min(1),
  count: z.number(),
});

const hordeUserSchema = z.object({
  username: z.string().optional(),
  kudos: z.number().optional(),
});

const hordeAsyncSubmitSchema = z.object({
  id: z.string().min(1),
});

const hordeCheckSchema = z.object({
  done: z.boolean().optional(),
  faulted: z.boolean().optional(),
  is_possible: z.boolean().optional(),
});

const hordeStatusSchema = z.object({
  done: z.boolean().optional(),
  faulted: z.boolean().optional(),
  generations: z
    .array(
      z.object({
        img: z.string().min(1),
        censored: z.boolean().optional(),
      })
    )
    .optional(),
});

const extraParamsSchema = z.record(z.string(), z.unknown());

const connectDataSchema = z.object({
  models: z.array(
    z.object({
      name: z.string(),
      value: z.string(),
    })
  ),
});

function normalizeApiBaseUrl(raw: string | undefined): string {
  const base = (raw ?? '').trim().replace(/\/+$/, '');
  if (!base) {
    throw new Error('Set the AI Horde API Base URL first.');
  }
  new URL(base);
  return base;
}

function resolveApiKey(raw: string | undefined): string {
  return raw?.trim() || ANONYMOUS_API_KEY;
}

function hordeHeaders(apiKey?: string): Record<string, string> {
  const headers: Record<string, string> = {
    'Client-Agent': CLIENT_AGENT,
  };
  if (apiKey !== undefined) {
    headers.apikey = apiKey;
  }
  return headers;
}

function roundDimension(raw: string | undefined, fallback: number): number {
  const parsed = Number(raw);
  const value = Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
  const rounded = Math.round(value / 64) * 64;
  return Math.min(3072, Math.max(64, rounded));
}

function positiveInt(raw: string | undefined, fallback: number): number {
  const parsed = Math.trunc(Number(raw));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function nonNegativeFloat(raw: string | undefined, fallback: number): number {
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function delay(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('Image generation aborted.'));
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        reject(new Error('Image generation aborted.'));
      },
      { once: true }
    );
  });
}

function hasPngSignature(bytes: Uint8Array): boolean {
  if (bytes.length < PNG_SIGNATURE.length) {
    return false;
  }
  return PNG_SIGNATURE.every((expected, index) => bytes[index] === expected);
}

async function ensurePngBytes(bytes: Uint8Array, mimeType: string): Promise<Uint8Array> {
  if (hasPngSignature(bytes)) {
    return bytes;
  }

  if (typeof createImageBitmap !== 'function') {
    throw new Error('Cannot transcode non-PNG image from AI Horde in this environment.');
  }

  const bitmap = await createImageBitmap(new Blob([bytes.slice()], { type: mimeType || 'image/webp' }));
  try {
    if (typeof OffscreenCanvas !== 'undefined') {
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        throw new Error('Failed to create 2D canvas context for PNG conversion.');
      }
      ctx.drawImage(bitmap, 0, 0);
      const pngBlob = await canvas.convertToBlob({ type: 'image/png' });
      return new Uint8Array(await pngBlob.arrayBuffer());
    }

    if (typeof document !== 'undefined') {
      const canvas = document.createElement('canvas');
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        throw new Error('Failed to create 2D canvas context for PNG conversion.');
      }
      ctx.drawImage(bitmap, 0, 0);
      const pngBlob = await new Promise<Blob>((resolve, reject) => {
        canvas.toBlob((blob) => {
          if (blob) {
            resolve(blob);
          } else {
            reject(new Error('Failed to encode generated image as PNG.'));
          }
        }, 'image/png');
      });
      return new Uint8Array(await pngBlob.arrayBuffer());
    }

    throw new Error('No canvas API available to transcode AI Horde image to PNG.');
  } finally {
    bitmap.close();
  }
}

function buildModelOptions(
  controlValues: ControlsContext['controlValues'],
  buttonData: ControlsContext['buttonData']
): Array<{ name: string; value: string }> {
  const parsedConnect = connectDataSchema.safeParse(buttonData.connect);
  const loadedModels = parsedConnect.success ? parsedConnect.data.models : [];
  const options: Array<{ name: string; value: string }> = [{ name: 'Auto (any available model)', value: '' }];

  const savedModel = controlValues.model?.trim() ?? '';
  if (savedModel && !loadedModels.some((option) => option.value === savedModel)) {
    options.push({ name: savedModel, value: savedModel });
  }

  options.push(...loadedModels);
  return options;
}

function aiHordeControls({ controlValues, buttonData }: ControlsContext): SettingsScriptControl[] {
  return [
    {
      id: 'apiBaseUrl',
      type: 'string',
      label: 'API Base URL',
      width: 'full',
      default: DEFAULT_API_BASE_URL,
      tooltipHtml: 'Base URL for the AI Horde REST API (default: <code>https://aihorde.net/api</code>).',
    },
    {
      id: 'apiKey',
      type: 'password',
      label: 'API Key',
      width: 'full',
      default: ANONYMOUS_API_KEY,
      tooltipHtml:
        'Use <code>0000000000</code> for free anonymous access (lowest queue priority), or enter your personal API key from <a href="https://aihorde.net/">aihorde.net</a> for higher priority and kudos.',
    },
    {
      id: 'connect',
      type: 'button',
      title: 'Test Connection & Load Models',
      tooltipHtml: 'Verifies your API key (when non-anonymous) and loads currently online image models.',
    },
    {
      id: 'model',
      type: 'dropdown_select',
      label: 'Model',
      width: 'full',
      default: '',
      options: buildModelOptions(controlValues, buttonData),
      tooltipHtml: 'Click <b>Test Connection &amp; Load Models</b> above to populate active image models.',
    },
    {
      id: 'sampler',
      type: 'dropdown_select',
      label: 'Sampler',
      default: 'k_euler_a',
      options: SAMPLER_OPTIONS,
    },
    {
      id: 'karras',
      type: 'dropdown_select',
      label: 'Karras Noise Schedule',
      default: 'true',
      options: [
        { name: 'Enabled', value: 'true' },
        { name: 'Disabled', value: 'false' },
      ],
    },
    {
      id: 'steps',
      type: 'number',
      label: 'Steps',
      default: '25',
      min: 1,
      max: 150,
      step: 1,
    },
    {
      id: 'cfgScale',
      type: 'number',
      label: 'CFG Scale',
      default: '7',
      min: 0,
      max: 30,
      step: 0.5,
    },
    {
      id: 'sceneWidth',
      type: 'number',
      label: 'Chat image width (px)',
      default: '512',
      min: 64,
      max: 2048,
      step: 64,
      tooltipHtml:
        'AI Horde requires dimensions in multiples of 64. Anonymous keys without kudos are typically limited to smaller resolutions.',
    },
    {
      id: 'sceneHeight',
      type: 'number',
      label: 'Chat image height (px)',
      default: '512',
      min: 64,
      max: 2048,
      step: 64,
    },
    {
      id: 'cardWidth',
      type: 'number',
      label: 'Character card width (px)',
      default: '512',
      min: 64,
      max: 2048,
      step: 64,
    },
    {
      id: 'cardHeight',
      type: 'number',
      label: 'Character card height (px)',
      default: '576',
      min: 64,
      max: 2048,
      step: 64,
    },
    {
      id: 'negativePrompt',
      type: 'string',
      label: 'Negative prompt (optional)',
      width: 'full',
      placeholder: 'low quality, blurry, bad anatomy, watermark',
      tooltipHtml: 'Appended to the prompt after <code>###</code> unless the prompt already contains it.',
    },
    {
      id: 'extraParams',
      type: 'json',
      label: 'Extra request fields (JSON)',
      width: 'full',
      default: '{}',
      tooltipHtml:
        'Top-level fields merge into the <code>/v2/generate/async</code> request body. Any nested <code>params</code> object merges into <code>params</code>.',
    },
  ];
}

async function cancelHordeJob(base: string, jobId: string, apiKey: string, helpers: SettingsScriptHelpers) {
  try {
    await helpers.proxiedFetch(`${base}/v2/generate/status/${encodeURIComponent(jobId)}`, {
      method: 'DELETE',
      headers: hordeHeaders(apiKey),
      signal: AbortSignal.timeout(5000),
    });
  } catch {
    // Best-effort cancellation only.
  }
}

async function pollUntilDone(
  base: string,
  jobId: string,
  apiKey: string,
  helpers: SettingsScriptHelpers,
  pollIntervalMs: number
): Promise<void> {
  while (true) {
    if (helpers.abortSignal?.aborted) {
      throw new Error('Image generation aborted.');
    }

    const checkResponse = await helpers.proxiedFetch(
      `${base}/v2/generate/check/${encodeURIComponent(jobId)}`,
      {
        method: 'GET',
        headers: hordeHeaders(apiKey),
      }
    );

    if (!checkResponse.ok) {
      throw new Error(await readErrorText(checkResponse, 'AI Horde'));
    }

    const check = hordeCheckSchema.parse(await checkResponse.json());

    if (check.faulted) {
      throw new Error('AI Horde reported that the image generation job faulted.');
    }

    if (check.is_possible === false) {
      await cancelHordeJob(base, jobId, apiKey, helpers);
      throw new Error(
        'AI Horde reports no online workers can fulfill this request (check the selected model or resolution).'
      );
    }

    if (check.done) {
      return;
    }

    await delay(pollIntervalMs, helpers.abortSignal);
  }
}

export function createAiHordeImageScript(options?: {
  pollIntervalMs?: number | undefined;
}): ImageGenerationSettingsScript {
  const pollIntervalMs = options?.pollIntervalMs ?? POLL_INTERVAL_MS;

  return {
    id: 'ai-horde',
    name: 'AI Horde',
    ftueControlIds: ['apiKey', 'connect', 'model'],
    controls: aiHordeControls,

    async buttonHandler(buttonId, controlValues, helpers) {
      if (buttonId !== 'connect') {
        return { result: 'failure', resultDescription: `Unknown button: ${buttonId}` };
      }

      let base: string;
      try {
        base = normalizeApiBaseUrl(controlValues.apiBaseUrl);
      } catch (error) {
        return { result: 'failure', resultDescription: getErrorMessage(error) };
      }

      try {
        const modelsResponse = await helpers.proxiedFetch(`${base}/v2/status/models?type=image`, {
          method: 'GET',
          headers: hordeHeaders(),
        });

        if (!modelsResponse.ok) {
          return { result: 'failure', resultDescription: await readErrorText(modelsResponse, 'AI Horde') };
        }

        const rawModels = z.array(hordeModelStatusSchema).parse(await modelsResponse.json());
        const models = rawModels
          .filter((model) => model.count > 0)
          .toSorted((a, b) => b.count - a.count || a.name.localeCompare(b.name))
          .map((model) => ({
            name: `${model.name} (${model.count} ${model.count === 1 ? 'worker' : 'workers'})`,
            value: model.name,
          }));

        const apiKey = resolveApiKey(controlValues.apiKey);
        if (apiKey === ANONYMOUS_API_KEY) {
          return {
            result: 'success',
            resultDescription: `Connected anonymously (${ANONYMOUS_API_KEY}). Loaded ${models.length} active image models.`,
            data: { models },
          };
        }

        const userResponse = await helpers.proxiedFetch(`${base}/v2/find_user`, {
          method: 'GET',
          headers: hordeHeaders(apiKey),
        });

        if (!userResponse.ok) {
          return {
            result: 'failure',
            resultDescription: `API key check failed (HTTP ${userResponse.status}).`,
          };
        }

        const user = hordeUserSchema.parse(await userResponse.json());
        return {
          result: 'success',
          resultDescription: `Connected as ${user.username ?? 'user'} (${Math.round(user.kudos ?? 0)} kudos). Loaded ${models.length} active image models.`,
          data: { models },
        };
      } catch (error) {
        return { result: 'failure', resultDescription: `Connection failed: ${getErrorMessage(error)}` };
      }
    },

    async generateImages(controlValues, { prompt, context }, helpers): Promise<ImageGenerationResult[]> {
      const base = normalizeApiBaseUrl(controlValues.apiBaseUrl);
      const apiKey = resolveApiKey(controlValues.apiKey);
      const extraParams = extraParamsSchema.parse(JSON.parse(controlValues.extraParams || '{}'));
      const { params: extraNestedParamsRaw, ...extraTopLevel } = extraParams;
      const extraNestedParams =
        extraNestedParamsRaw !== undefined ? extraParamsSchema.parse(extraNestedParamsRaw) : {};

      const negativePrompt = controlValues.negativePrompt?.trim() ?? '';
      const fullPrompt =
        negativePrompt && !prompt.includes('###') ? `${prompt} ### ${negativePrompt}` : prompt;

      const isCard = context.promptType === 'character_card';
      const selectedModel = controlValues.model?.trim() ?? '';

      const params: Record<string, unknown> = {
        sampler_name: controlValues.sampler?.trim() || 'k_euler_a',
        karras: controlValues.karras !== 'false',
        steps: positiveInt(controlValues.steps, 25),
        cfg_scale: nonNegativeFloat(controlValues.cfgScale, 7),
        width: roundDimension(isCard ? controlValues.cardWidth : controlValues.sceneWidth, 512),
        height: roundDimension(
          isCard ? controlValues.cardHeight : controlValues.sceneHeight,
          isCard ? 576 : 512
        ),
        n: 1,
        ...extraNestedParams,
      };

      const body: Record<string, unknown> = {
        prompt: fullPrompt,
        params,
        r2: true,
        models: selectedModel ? [selectedModel] : undefined,
        ...extraTopLevel,
      };

      const submitResponse = await helpers.proxiedFetch(`${base}/v2/generate/async`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...hordeHeaders(apiKey),
        },
        body: JSON.stringify(body),
      });

      if (!submitResponse.ok) {
        throw new Error(await readErrorText(submitResponse, 'AI Horde'));
      }

      const { id: jobId } = hordeAsyncSubmitSchema.parse(await submitResponse.json());

      let cancelSent = false;
      const cancelOnce = () => {
        if (cancelSent) {
          return;
        }
        cancelSent = true;
        void cancelHordeJob(base, jobId, apiKey, helpers);
      };

      if (helpers.abortSignal?.aborted) {
        cancelOnce();
        throw new Error('Image generation aborted.');
      }

      helpers.abortSignal?.addEventListener('abort', cancelOnce, { once: true });
      try {
        await pollUntilDone(base, jobId, apiKey, helpers, pollIntervalMs);
      } finally {
        helpers.abortSignal?.removeEventListener('abort', cancelOnce);
      }

      const statusResponse = await helpers.proxiedFetch(
        `${base}/v2/generate/status/${encodeURIComponent(jobId)}`,
        {
          method: 'GET',
          headers: hordeHeaders(apiKey),
        }
      );

      if (!statusResponse.ok) {
        throw new Error(await readErrorText(statusResponse, 'AI Horde'));
      }

      const status = hordeStatusSchema.parse(await statusResponse.json());
      if (status.faulted) {
        throw new Error('AI Horde reported that the image generation job faulted.');
      }

      const generations = status.generations ?? [];
      if (generations.length === 0) {
        throw new Error('AI Horde finished but returned no generated images.');
      }

      return Promise.all(
        generations.map(async (generation) => {
          const img = generation.img;
          let rawBytes: Uint8Array;
          let mimeType = 'image/webp';

          if (img.startsWith('http://') || img.startsWith('https://')) {
            const imgResponse = await helpers.proxiedFetch(img, { method: 'GET' });
            if (!imgResponse.ok) {
              throw new Error(
                `Failed to download generated image from AI Horde (${imgResponse.status} ${imgResponse.statusText}).`
              );
            }
            mimeType = imgResponse.headers.get('content-type') ?? mimeType;
            rawBytes = new Uint8Array(await imgResponse.arrayBuffer());
          } else {
            if (img.startsWith('data:')) {
              const header = img.slice(5, img.indexOf(';'));
              if (header) {
                mimeType = header;
              }
            }
            rawBytes = base64ToBytes(stripBase64Prefix(img));
          }

          const pngBytes = await ensurePngBytes(rawBytes, mimeType);
          return { readableStream: bytesToStream(pngBytes) };
        })
      );
    },
  };
}

export const aiHordeImageScript = createAiHordeImageScript();
