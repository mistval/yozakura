export type LlmRequestOptionsMiddlewareContext = {
  targetUrl: string;
};

export type LlmRequestOptionsMiddleware = (
  options: Readonly<Record<string, unknown>>,
  context: LlmRequestOptionsMiddlewareContext
) => Readonly<Record<string, unknown>>;

const AI_HORDE_DOMAIN = 'aihorde.net';

const AI_HORDE_SUPPORTED_FIELDS: ReadonlySet<string> = new Set([
  'model',
  'models',
  'messages',
  'stream',
  'stream_options',
  'max_tokens',
  'max_completion_tokens',
  'temperature',
  'top_p',
  'frequency_penalty',
  'presence_penalty',
  'stop',
  'seed',
  'reasoning_effort',
  'n',
  'user',
  'metadata',
  'tools',
  'tool_choice',
  'parallel_tool_calls',
  'response_format',
  'horde',
  'logprobs',
  'top_logprobs',
  'store',
  'service_tier',
]);

export function isAiHordeUrl(url: string): boolean {
  try {
    const host = new URL(url.trim()).hostname.toLowerCase();
    return host === AI_HORDE_DOMAIN || host.endsWith(`.${AI_HORDE_DOMAIN}`);
  } catch {
    return false;
  }
}

export const aiHordeStripUnsupportedOptionsMiddleware: LlmRequestOptionsMiddleware = (options, context) => {
  if (!isAiHordeUrl(context.targetUrl)) {
    return options;
  }

  return Object.fromEntries(Object.entries(options).filter(([key]) => AI_HORDE_SUPPORTED_FIELDS.has(key)));
};

export const DEFAULT_LLM_REQUEST_OPTIONS_MIDDLEWARES: readonly LlmRequestOptionsMiddleware[] = [
  aiHordeStripUnsupportedOptionsMiddleware,
];

export function applyLlmRequestOptionsMiddlewares(
  options: Readonly<Record<string, unknown>>,
  context: LlmRequestOptionsMiddlewareContext,
  middlewares: readonly LlmRequestOptionsMiddleware[] = DEFAULT_LLM_REQUEST_OPTIONS_MIDDLEWARES
): Readonly<Record<string, unknown>> {
  return middlewares.reduce<Readonly<Record<string, unknown>>>(
    (currentOptions, middleware) => middleware(currentOptions, context),
    options
  );
}
