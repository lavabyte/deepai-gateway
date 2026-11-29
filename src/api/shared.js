import { stmt } from '../db.js';
import { emailAllowed } from '../config.js';
import { hashKey, keyAllowsModel, keyLimitState, keyStatus, publicKey } from '../keys.js';
import { sessionCookieName, sessionFromRequest } from '../auth/session.js';
import { isPlainObject, integerInRange } from '../util.js';
import { effortOf, requestedEffort, stopSequences } from '../openai.js';
import { isCrossOrigin } from '../http/origin.js';
import { ApiError, apiError } from './errors.js';

const MAX_MESSAGES = 400;
const MAX_TOOLS = 128;
const MAX_TOOL_CALLS = 64;
const MAX_TOKENS = 131_072;

export const MAX_BUFFERED_OUTPUT = 4 * 1024 * 1024;
const TOOL_NAME = /^[a-zA-Z0-9_-]{1,64}$/;

export function assertAccountAllowed(config, user) {
  const verified = user.email_verified === 1 || user.email_verified === true;
  if (!emailAllowed(config, user.email, verified)) {
    throw apiError(403, 'account_not_allowed', 'This account is not allowed to use this gateway.');
  }
}

export function authenticateKey(req, db, config, dialect = 'openai') {
  const token = readToken(req, dialect);
  if (token === null) {
    throw apiError(401, 'invalid_api_key', 'No API key was provided. Send it in the Authorization header.', {
      type: 'authentication_error',
    });
  }
  if (!token.startsWith('sk-') || token.length < 20 || token.length > 120) {
    throw apiError(401, 'invalid_api_key', 'The API key is not valid.', { type: 'authentication_error' });
  }
  const row = stmt(db, `SELECT k.*, u.email AS user_email, u.email_verified AS user_email_verified,
    u.name AS user_name, u.provider AS user_provider, u.created_at AS user_created_at,
    u.last_seen_at AS user_last_seen_at
    FROM api_keys k JOIN users u ON u.id = k.user_id WHERE k.key_hash = ?`).get(hashKey(token));
  if (row === undefined) {
    throw apiError(401, 'invalid_api_key', 'The API key is not valid.', { type: 'authentication_error' });
  }
  if (keyStatus(row) !== 'active') {
    throw apiError(401, 'invalid_api_key', 'The API key has expired.', { type: 'authentication_error' });
  }
  const user = {
    id: row.user_id,
    email: row.user_email,
    email_verified: row.user_email_verified,
    name: row.user_name,
    provider: row.user_provider,
    created_at: row.user_created_at,
    last_seen_at: row.user_last_seen_at,
  };
  assertAccountAllowed(config, user);
  const state = keyLimitState(db, row);
  if (state.blocked) {
    throw apiError(429, 'quota_exceeded', 'This API key has reached its usage limit.', {
      type: 'rate_limit_error',
      retryAfter: 60,
    });
  }
  const now = Date.now();
  if (row.last_used_at === null || now - Number(row.last_used_at) > 60_000) {
    stmt(db, 'UPDATE api_keys SET last_used_at = ? WHERE id = ?').run(now, row.id);
  }
  return { row, user };
}

function readToken(req, dialect) {
  const apiKey = req.headers['x-api-key'];
  const key = Array.isArray(apiKey) ? apiKey[0] : apiKey;
  if (typeof key === 'string' && key.trim() !== '') return key.trim();
  const authorization = req.headers.authorization;
  if (typeof authorization !== 'string') return null;
  const match = /^Bearer\s+(\S+)$/i.exec(authorization.trim());
  if (match === null) return null;
  void dialect;
  return match[1];
}

export function requireSession(req, db, config) {
  const session = sessionFromRequest(db, req, Date.now(), sessionCookieName(config.cookieSecure));
  if (session === null) {
    throw apiError(401, 'not_signed_in', 'Sign in to use the dashboard.');
  }
  assertAccountAllowed(config, session.user);
  return session;
}

export function assertSameOrigin(req, config) {
  if (isCrossOrigin(req, config)) {
    throw apiError(403, 'cross_origin', 'Cross-origin requests are not accepted.');
  }
}

export async function resolveModel(catalog, id, keyRow) {
  let models;
  try {
    models = await catalog.ensure();
  } catch {
    throw apiError(503, 'catalog_unavailable', 'The model catalog is unavailable.');
  }
  const model = models.find((candidate) => candidate.id === id);
  if (model === undefined) {
    throw apiError(404, 'model_not_found', `The model \`${id}\` does not exist.`, { param: 'model' });
  }
  if (!keyAllowsModel(keyRow, id)) {
    throw apiError(403, 'model_not_allowed', `This API key may not use \`${id}\`.`, { param: 'model' });
  }
  return model;
}

export function validateOpenAIBody(body) {
  const model = requireString(body.model, 'model', 200);
  const messages = normalizeMessages(body.messages);
  const tools = normalizeTools(body.tools);
  const toolChoice = normalizeOpenAIToolChoice(body.tool_choice, tools.length > 0);
  const maxTokens = tokenLimit(body.max_completion_tokens ?? body.max_tokens);
  const temperature = optionalNumber(body.temperature, 'temperature', -2, 2);
  const topP = optionalNumber(body.top_p, 'top_p', 0, 1);
  const stop = stopSequences(body.stop);
  const stream = optionalBoolean(body.stream, 'stream') ?? false;
  const includeUsage = optionalBoolean(body.stream_options?.include_usage, 'stream_options.include_usage') ?? false;
  const reasoningEffort = effortOf(requestedEffort(body));
  return { model, messages, tools, toolChoice, maxTokens, temperature, topP, stop, stream, includeUsage, reasoningEffort };
}

export function validateAnthropicBody(body) {
  const model = requireString(body.model, 'model', 200);
  if (!Array.isArray(body.messages) || body.messages.length === 0 || body.messages.length > MAX_MESSAGES) {
    throw apiError(400, 'invalid_request', `\`messages\` must contain between 1 and ${MAX_MESSAGES} entries.`, { param: 'messages' });
  }
  const maxTokens = tokenLimit(body.max_tokens, true);
  const stream = optionalBoolean(body.stream, 'stream') ?? false;
  const temperature = optionalNumber(body.temperature, 'temperature', 0, 2);
  const topP = optionalNumber(body.top_p, 'top_p', 0, 1);
  const stop = stopSequences(body.stop_sequences);
  const system = normalizeSystem(body.system);
  const tools = normalizeAnthropicTools(body.tools);
  const toolChoice = normalizeToolChoice(body.tool_choice);
  return { model, messages: body.messages, maxTokens, stream, temperature, topP, stop, system, tools, toolChoice };
}

export function requireString(value, name, max) {
  if (typeof value !== 'string' || value.trim() === '' || value.length > max) {
    throw apiError(400, 'invalid_request', `\`${name}\` must be a non-empty string.`, { param: name });
  }
  return value.trim();
}

function optionalNumber(value, name, min, max) {
  if (value === undefined || value === null) return undefined;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
    throw apiError(400, 'invalid_request', `\`${name}\` must be a number between ${min} and ${max}.`, { param: name });
  }
  return parsed;
}

function optionalBoolean(value, name) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'boolean') {
    throw apiError(400, 'invalid_request', `\`${name}\` must be a boolean.`, { param: name });
  }
  return value;
}

function tokenLimit(value, required = false) {
  if (value === undefined || value === null) {
    if (required) throw apiError(400, 'invalid_request', '`max_tokens` is required.', { param: 'max_tokens' });
    return undefined;
  }
  const parsed = integerInRange(Number(value), 1, MAX_TOKENS);
  if (parsed === undefined) {
    throw apiError(400, 'invalid_request', `Token limits must be integers between 1 and ${MAX_TOKENS}.`, { param: 'max_tokens' });
  }
  return parsed;
}

export function normalizeMessages(messages) {
  if (!Array.isArray(messages) || messages.length === 0 || messages.length > MAX_MESSAGES) {
    throw apiError(400, 'invalid_request', `\`messages\` must contain between 1 and ${MAX_MESSAGES} messages.`, { param: 'messages' });
  }
  const normalizedMessages = [];
  for (const message of messages) {
    if (!isPlainObject(message)) throw apiError(400, 'invalid_request', 'Every message must be an object.', { param: 'messages' });
    const role = message.role;
    if (role !== 'system' && role !== 'developer' && role !== 'user' && role !== 'assistant' && role !== 'tool') {
      throw apiError(400, 'invalid_request', 'A message has an unsupported role.', { param: 'messages' });
    }
    const normalizedMessage = { role, content: normalizeContent(message.content) };
    if (typeof message.name === 'string') normalizedMessage.name = message.name.slice(0, 64);
    if (role === 'tool') {
      normalizedMessage.tool_call_id = requireString(message.tool_call_id, 'tool_call_id', 200);
      if (normalizedMessage.content === null) normalizedMessage.content = '';
    }
    if (role === 'assistant' && Array.isArray(message.tool_calls)) {
      normalizedMessage.tool_calls = normalizeToolCalls(message.tool_calls);
    }
    normalizedMessages.push(normalizedMessage);
  }
  return normalizedMessages;
}

function normalizeContent(content) {
  if (content === null || content === undefined) return null;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content) || content.length > 200) {
    throw apiError(400, 'invalid_request', 'Message content must be a string or an array of parts.', { param: 'messages' });
  }
  return content.map((part) => {
    if (typeof part === 'string') return { type: 'text', text: part };
    if (!isPlainObject(part)) throw apiError(400, 'invalid_request', 'Content parts must be objects.', { param: 'messages' });
    if (part.type === 'text' || part.type === 'input_text') {
      if (typeof part.text !== 'string') throw apiError(400, 'invalid_request', 'A text part needs a string `text`.', { param: 'messages' });
      return { type: 'text', text: part.text };
    }
    if (part.type === 'image_url') {
      const url = part.image_url?.url;
      if (typeof url !== 'string' || url.length > 2_000_000) {
        throw apiError(400, 'invalid_request', 'An image part needs a URL.', { param: 'messages' });
      }
      return { type: 'image_url', image_url: { url } };
    }
    throw apiError(400, 'unsupported_content', `Content type \`${String(part.type)}\` is not supported.`, { param: 'messages' });
  });
}

export function normalizeTools(tools) {
  if (tools === undefined || tools === null) return [];
  if (!Array.isArray(tools) || tools.length > MAX_TOOLS) {
    throw apiError(400, 'invalid_request', `\`tools\` must be an array of at most ${MAX_TOOLS} entries.`, { param: 'tools' });
  }
  return tools.map((tool) => {
    if (!isPlainObject(tool) || tool.type !== 'function' || !isPlainObject(tool.function)) {
      throw apiError(400, 'invalid_request', 'Only function tools are supported.', { param: 'tools' });
    }
    const name = requireString(tool.function.name, 'tools[].function.name', 64);
    if (!TOOL_NAME.test(name)) {
      throw apiError(400, 'invalid_request', 'Tool names may contain letters, digits, underscores and hyphens only.', { param: 'tools' });
    }
    const toolDefinition = { name };
    if (typeof tool.function.description === 'string') toolDefinition.description = tool.function.description.slice(0, 4_000);
    toolDefinition.parameters = isPlainObject(tool.function.parameters) ? tool.function.parameters : { type: 'object', properties: {} };
    return { type: 'function', function: toolDefinition };
  });
}

function normalizeOpenAIToolChoice(value, hasToolDefinitions) {
  if (value === undefined || value === null) return undefined;
  if (!hasToolDefinitions) {
    throw apiError(400, 'invalid_request', '`tool_choice` needs at least one tool.', { param: 'tool_choice' });
  }
  if (value === 'auto' || value === 'none' || value === 'required') return value;
  if (isPlainObject(value) && value.type === 'function' && isPlainObject(value.function)) {
    const name = requireString(value.function.name, 'tool_choice.function.name', 64);
    if (!TOOL_NAME.test(name)) throw apiError(400, 'invalid_request', 'Invalid tool name in `tool_choice`.', { param: 'tool_choice' });
    return { type: 'function', function: { name } };
  }
  throw apiError(400, 'invalid_request', 'Unsupported `tool_choice`.', { param: 'tool_choice' });
}

function normalizeToolCalls(calls) {
  if (!Array.isArray(calls) || calls.length > MAX_TOOL_CALLS) {
    throw apiError(400, 'invalid_request', 'Too many tool calls in one message.', { param: 'messages' });
  }
  return calls.map((call) => {
    if (!isPlainObject(call) || !isPlainObject(call.function)) {
      throw apiError(400, 'invalid_request', 'A tool call must have a `function` object.', { param: 'messages' });
    }
    const name = requireString(call.function.name, 'tool_calls[].function.name', 64);
    if (!TOOL_NAME.test(name)) throw apiError(400, 'invalid_request', 'A tool call has an invalid name.', { param: 'messages' });
    if (typeof call.function.arguments !== 'string' || call.function.arguments.length > 1_000_000) {
      throw apiError(400, 'invalid_request', 'A tool call needs string arguments.', { param: 'messages' });
    }
    return {
      id: typeof call.id === 'string' ? call.id.slice(0, 200) : '',
      type: 'function',
      function: { name, arguments: call.function.arguments },
    };
  });
}

function normalizeSystem(system) {
  if (system === undefined || system === null) return '';
  if (typeof system === 'string') return system;
  if (Array.isArray(system)) {
    return system.map((part) => {
      if (!isPlainObject(part) || part.type !== 'text' || typeof part.text !== 'string') {
        throw apiError(400, 'invalid_request', '`system` may contain text blocks only.', { param: 'system' });
      }
      return part.text;
    }).join('\n\n');
  }
  throw apiError(400, 'invalid_request', '`system` must be a string or an array of text blocks.', { param: 'system' });
}

function normalizeAnthropicTools(tools) {
  if (tools === undefined || tools === null) return [];
  if (!Array.isArray(tools) || tools.length > MAX_TOOLS) {
    throw apiError(400, 'invalid_request', `\`tools\` must be an array of at most ${MAX_TOOLS} entries.`, { param: 'tools' });
  }
  return tools.map((tool) => {
    if (!isPlainObject(tool)) throw apiError(400, 'invalid_request', 'Every tool must be an object.', { param: 'tools' });
    const name = requireString(tool.name, 'tools[].name', 64);
    if (!TOOL_NAME.test(name)) throw apiError(400, 'invalid_request', 'A tool has an invalid name.', { param: 'tools' });
    return {
      name,
      description: typeof tool.description === 'string' ? tool.description.slice(0, 4_000) : '',
      input_schema: isPlainObject(tool.input_schema) ? tool.input_schema : { type: 'object', properties: {} },
    };
  });
}

function normalizeToolChoice(choice) {
  if (choice === undefined || choice === null) return null;
  if (!isPlainObject(choice)) throw apiError(400, 'invalid_request', '`tool_choice` must be an object.', { param: 'tool_choice' });
  if (choice.type === 'auto' || choice.type === 'any') return { type: choice.type };
  if (choice.type === 'tool' && typeof choice.name === 'string' && choice.name !== '') return { type: 'tool', name: choice.name.slice(0, 64) };
  throw apiError(400, 'invalid_request', 'Unsupported `tool_choice`.', { param: 'tool_choice' });
}

const IMAGE_CHARACTER_ESTIMATE = 6_000;

export function estimatePromptTokens(messages, tools = []) {
  let characters = 0;
  for (const message of Array.isArray(messages) ? messages : []) {
    if (message === null || typeof message !== 'object') continue;
    const content = message.content;
    if (typeof content === 'string') {
      characters += content.length;
    } else if (Array.isArray(content)) {
      for (const part of content) {
        if (typeof part === 'string') {
          characters += part.length;
        } else if (part?.type === 'image_url' || part?.type === 'image') {
          characters += IMAGE_CHARACTER_ESTIMATE;
        } else if (typeof part?.text === 'string') {
          characters += part.text.length;
        }
      }
    }
    if (typeof message.name === 'string') characters += message.name.length;
    if (typeof message.tool_call_id === 'string') characters += message.tool_call_id.length;
    for (const call of Array.isArray(message.tool_calls) ? message.tool_calls : []) {
      characters += String(call?.id ?? '').length;
      characters += String(call?.function?.name ?? '').length;
      characters += String(call?.function?.arguments ?? '').length;
    }
  }
  for (const tool of Array.isArray(tools) ? tools : []) {
    const toolDefinition = tool?.function ?? tool;
    characters += String(toolDefinition?.name ?? '').length;
    characters += String(toolDefinition?.description ?? '').length;
    const schema = tool?.function?.parameters ?? tool?.input_schema;
    if (schema !== undefined && schema !== null) {
      try {
        characters += JSON.stringify(schema).length;
      } catch {
        characters += 1_000;
      }
    }
  }
  return Math.max(1, Math.ceil(characters / 3));
}

export function estimateOutputTokens(characters) {
  return characters <= 0 ? 0 : Math.ceil(characters / 3);
}

export function recordUsage(db, logger, row) {
  try {
    stmt(db, `INSERT INTO usage
      (user_id, key_id, key_name, endpoint, model, streamed, status, ok, error_code,
       input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens,
       total_tokens, credits_milli, duration_ms, first_token_ms, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      row.userId,
      row.keyId,
      row.keyName,
      row.endpoint,
      row.model,
      row.streamed ? 1 : 0,
      row.status,
      row.ok ? 1 : 0,
      row.errorCode ?? null,
      row.usage?.inputTokens ?? 0,
      row.usage?.outputTokens ?? 0,
      row.usage?.cacheReadTokens ?? 0,
      row.usage?.cacheWriteTokens ?? 0,
      row.usage?.reasoningTokens ?? 0,
      row.usage?.totalTokens ?? 0,
      0,
      row.durationMs ?? 0,
      row.firstTokenMs ?? null,
      row.createdAt ?? Date.now(),
    );
  } catch (error) {
    logger.warn(`usage insert failed: ${error.message}`);
  }
}

export function panelKey(db, row) {
  return publicKey(row, keyLimitState(db, row));
}
