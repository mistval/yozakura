import _ from 'lodash';
import * as Api from '../backend_bridge/api';
import { runWithInteractiveRetry, showNonRetriableErrorCardIfNeeded } from './interative_retry.js';
import type { ParallelPromptJobConfig, PromptMessage } from './types.js';
import { useSettingsStore } from '../state/settings_store.js';
import { usePromptLogStore } from '../state/prompt_log_store.js';
import { useTemplateRenderLogStore } from '../state/template_render_log_store.js';
import { getErrorMessage } from '../errors/error_util.js';
import type { PromptExecutionContext } from './prompt_templates/prompt_template_context_fields';
import { globalParallelJobManager } from './parallelization/job_manager.js';
import { DEFAULT_LLM_PARALLELISM_GROUP } from './parallelization/yozakura_job_manager_types.js';
import {
  parseLlmMetaOptions,
  type LLMConfig,
  type LlmInheritToggleMode,
} from './settings/cascading_llm_configs.js';
import { applyLlmRequestOptionsMiddlewares } from './llm_request_middleware.js';

type ResponsePreParser = (response: string) => string;

const IDENTITY_RESPONSE_PRE_PARSER: ResponsePreParser = (response) => response;

type ChatCompletionOptions = {
  promptContext: PromptExecutionContext;
  promptTemplateGroup: string;
  onTokens?: (fullText: string) => void | undefined;
  completionRequestId: string;
  jobConfig?: ParallelPromptJobConfig | undefined;
  configsOverride?: readonly LLMConfig[] | undefined;
  skipInteractiveRetry?: boolean | undefined;
  [key: string]: unknown;
};

type ConfigRuleContext = {
  promptTemplateGroup: string | undefined;
} & PromptExecutionContext;

export type ResolvedLlmPromptOptions = {
  metaOptions: Record<string, unknown>;
  targetUrl?: string | undefined;
  authToken?: string | undefined;
  responsePreParserSource?: string | undefined;
  tokenStreamingEnabled: boolean;
  appIdentificationHeadersEnabled: boolean;
  concurrencyGroupName?: string | undefined;
  concurrencyGroupLimit?: number | undefined;
};

type LlmTransportOptions = {
  targetUrl: string;
  authToken?: string | undefined;
  appIdentificationHeadersEnabled?: boolean | undefined;
  onTokens?: ((fullText: string) => void) | undefined;
};

function applyInheritToggleMode(
  current: boolean | undefined,
  mode: LlmInheritToggleMode | undefined
): boolean | undefined {
  if (mode === 'enabled') {
    return true;
  }
  if (mode === 'disabled') {
    return false;
  }
  return current;
}

function stringifyForPromptLog(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

function sanitizeTransportOptionsForPromptLog(transportOptions: LlmTransportOptions) {
  return stringifyForPromptLog({
    ...transportOptions,
    authToken: transportOptions.authToken ? '[hidden]' : undefined,
  });
}

function evaluateConfigRule(ruleSource: string, context: ConfigRuleContext): boolean {
  const compiledRule = new Function('context', `return (${ruleSource});`);
  return Boolean(compiledRule(context));
}

function notifyNoMatchingConfig(promptTemplateGroup: string): never {
  const message =
    `No LLM Prompt Option group matched promptTemplateGroup "${promptTemplateGroup}". ` +
    'Add or fix a matching rule in Settings > LLM Settings.';
  const error = new Error(message);

  void showNonRetriableErrorCardIfNeeded({
    operationType: 'llm.prompt_options',
    error,
    hint: 'Check Settings > LLM Settings and ensure at least one config rule matches this prompt type.',
  });

  throw error;
}

export function resolveLlmPromptOptions(
  promptTemplateGroup: string,
  executionContext: PromptExecutionContext,
  configsOverride?: readonly LLMConfig[]
): ResolvedLlmPromptOptions {
  const configs = configsOverride ?? Object.values(useSettingsStore.getState().llmConfigs);
  const context: ConfigRuleContext = { ...executionContext, promptTemplateGroup };

  let matchedCount = 0;
  let metaOptions: Record<string, unknown> = {};
  let transport: { targetUrl?: string; authToken?: string } = {};
  let responsePreParserSource: string | undefined;
  let tokenStreamingEnabled: boolean | undefined;
  let appIdentificationHeadersEnabled: boolean | undefined;
  let concurrencyGroupName: string | undefined;
  let concurrencyGroupLimit: number | undefined;

  for (const config of configs) {
    const ruleSource = config.rule?.trim();

    if (ruleSource) {
      try {
        if (!evaluateConfigRule(ruleSource, context)) {
          continue;
        }
      } catch (error) {
        void showNonRetriableErrorCardIfNeeded({
          operationType: 'llm.prompt_options',
          error,
          hint: `Failed to evaluate the rule for ${config.name}. Skipping it.`,
        });

        continue;
      }
    }

    matchedCount += 1;

    const parsedMetaOptions = parseLlmMetaOptions(config.llmMetaOptions);
    metaOptions = {
      ...metaOptions,
      ...parsedMetaOptions,
    };

    const trimmedUrl = config.llmUrl?.trim() || '';
    const trimmedToken = config.llmAuthToken?.trim() || '';
    const trimmedResponsePreParserSource = config.responsePreParserSource?.trim();

    transport = {
      ...transport,
      ..._.pickBy({
        targetUrl: trimmedUrl,
        authToken: trimmedToken,
      } satisfies typeof transport),
    };

    if (trimmedResponsePreParserSource) {
      responsePreParserSource = trimmedResponsePreParserSource;
    }

    tokenStreamingEnabled = applyInheritToggleMode(tokenStreamingEnabled, config.tokenStreamingEnabled);
    appIdentificationHeadersEnabled = applyInheritToggleMode(
      appIdentificationHeadersEnabled,
      config.appIdentificationHeadersEnabled
    );

    if (config.concurrencyGroupName) {
      concurrencyGroupName = config.concurrencyGroupName;
    }

    if (config.concurrencyGroupLimit !== undefined) {
      concurrencyGroupLimit = config.concurrencyGroupLimit;
    }
  }

  if (matchedCount === 0) {
    notifyNoMatchingConfig(promptTemplateGroup);
  }

  return {
    metaOptions,
    ...transport,
    responsePreParserSource,
    tokenStreamingEnabled: tokenStreamingEnabled ?? true,
    appIdentificationHeadersEnabled: appIdentificationHeadersEnabled ?? true,
    concurrencyGroupName,
    concurrencyGroupLimit,
  };
}

function compileResponsePreParser(source: string): ResponsePreParser {
  let maybeParser: unknown;
  try {
    maybeParser = new Function(`return (${source});`)();
  } catch (error) {
    throw new Error(`Response Pre-parser contains invalid JavaScript: ${getErrorMessage(error)}`);
  }

  if (typeof maybeParser !== 'function') {
    throw new Error('Response Pre-parser must evaluate to a function.');
  }

  const parser = maybeParser;
  return (response: string) => {
    let maybeResult: unknown;
    try {
      maybeResult = parser(response);
    } catch (error) {
      throw new Error(`Response Pre-parser threw an error: ${getErrorMessage(error)}`);
    }

    if (typeof maybeResult !== 'string') {
      throw new Error('Response Pre-parser must return a string.');
    }

    return maybeResult;
  };
}

function getResponsePreParser(source: string | undefined): ResponsePreParser {
  const trimmedSource = source?.trim();
  if (!trimmedSource) {
    return IDENTITY_RESPONSE_PRE_PARSER;
  }

  const compiledParser = compileResponsePreParser(trimmedSource);
  return compiledParser;
}

function cleanLlmText(raw: string, responsePreParserSource: string | undefined): string {
  const responsePreParser = getResponsePreParser(responsePreParserSource);
  return responsePreParser(raw).trim();
}

export async function chatCompletion(
  messages: PromptMessage[],
  options: ChatCompletionOptions
): Promise<string> {
  const {
    promptTemplateGroup,
    onTokens,
    completionRequestId,
    promptContext,
    jobConfig,
    configsOverride,
    skipInteractiveRetry,
    ...llmOptions
  } = options;
  let resolvedPromptOptions = resolveLlmPromptOptions(promptTemplateGroup, promptContext, configsOverride);
  const parallelismGroup =
    resolvedPromptOptions.concurrencyGroupName?.trim() || DEFAULT_LLM_PARALLELISM_GROUP;
  const jobName = jobConfig?.name ?? promptTemplateGroup;

  return globalParallelJobManager.enqueue({
    name: jobName,
    parallelismGroup,
    tags: jobConfig?.tags,
    exclusiveWithTags: jobConfig?.exclusiveWithTags,
    onStart: jobConfig?.onStart,
    job: async (jobAbortSignal) => {
      return runWithInteractiveRetry<string>({
        operationType: 'api.llm_completion',
        abortSignal: jobAbortSignal,
        maxRetries: Number.POSITIVE_INFINITY,
        skipInteraction: skipInteractiveRetry,
        run: async () => {
          // Resolve them again in case user edited config to fix an error
          resolvedPromptOptions = resolveLlmPromptOptions(
            promptTemplateGroup,
            promptContext,
            configsOverride
          );
          const targetUrl = resolvedPromptOptions.targetUrl?.trim();
          if (!targetUrl) {
            throw new Error(
              'No Completions API URL is configured for this prompt. Set a Completions API URL in Settings > LLM Settings.'
            );
          }

          const requestOptions = applyLlmRequestOptionsMiddlewares(
            {
              ...resolvedPromptOptions.metaOptions,
              ...llmOptions,
            },
            { targetUrl }
          );

          const payload = {
            ...requestOptions,
            messages,
          };

          const transportOptions: LlmTransportOptions = {
            targetUrl,
            authToken: resolvedPromptOptions.authToken,
            appIdentificationHeadersEnabled: resolvedPromptOptions.appIdentificationHeadersEnabled,
            onTokens: resolvedPromptOptions.tokenStreamingEnabled ? onTokens : undefined,
          };

          const responseMessage = await Api.llmChat(payload, {
            ...transportOptions,
            signal: jobAbortSignal,
          });

          usePromptLogStore.getState().addEntry({
            payloadJson: stringifyForPromptLog(payload),
            transportOptionsJson: sanitizeTransportOptionsForPromptLog(transportOptions),
            responseJson: stringifyForPromptLog(responseMessage),
          });

          const content = responseMessage?.content ?? '';

          if (completionRequestId) {
            useTemplateRenderLogStore.getState().postTemplateRender({
              completionRequestId,
              completions: {
                rawResponse: content,
                reasoning: responseMessage?.reasoning_content,
              },
            });
          }

          const cleaned = cleanLlmText(content, resolvedPromptOptions.responsePreParserSource);
          if (!cleaned) {
            throw new Error('Empty LLM response');
          }

          return cleaned;
        },
      });
    },
  });
}
