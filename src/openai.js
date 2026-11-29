export function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => {
      if (typeof part === 'string') return part;
      if ((part?.type === 'text' || part?.type === 'input_text') && typeof part.text === 'string') return part.text;
      return '';
    })
    .join('');
}

function responsesUserContent(content) {
  if (typeof content === 'string') return content === '' ? [] : [{ type: 'input_text', text: content }];
  if (!Array.isArray(content)) return [];
  const parts = [];
  for (const part of content) {
    if (typeof part === 'string') {
      if (part !== '') parts.push({ type: 'input_text', text: part });
      continue;
    }
    if ((part?.type === 'text' || part?.type === 'input_text') && typeof part.text === 'string' && part.text !== '') {
      parts.push({ type: 'input_text', text: part.text });
      continue;
    }
    if (part?.type === 'image_url' && typeof part.image_url?.url === 'string' && part.image_url.url !== '') {
      parts.push({ type: 'input_image', image_url: part.image_url.url });
    }
  }
  return parts;
}

export function openAIToResponsesInput(messages) {
  const input = [];
  for (const message of Array.isArray(messages) ? messages : []) {
    if (message === null || typeof message !== 'object') continue;
    if (message.role === 'system' || message.role === 'developer') {
      const text = contentText(message.content);
      if (text !== '') input.push({ role: 'system', content: [{ type: 'input_text', text }] });
      continue;
    }
    if (message.role === 'user') {
      const content = responsesUserContent(message.content);
      if (content.length > 0) input.push({ role: 'user', content });
      continue;
    }
    if (message.role === 'tool') {
      input.push({
        type: 'function_call_output',
        call_id: String(message.tool_call_id ?? ''),
        output: contentText(message.content),
      });
      continue;
    }
    if (message.role === 'assistant') {
      const text = contentText(message.content);
      if (text !== '') {
        input.push({ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text }] });
      }
      for (const call of Array.isArray(message.tool_calls) ? message.tool_calls : []) {
        if (call === null || typeof call !== 'object') continue;
        input.push({
          type: 'function_call',
          call_id: String(call.id ?? ''),
          name: String(call.function?.name ?? ''),
          arguments: typeof call.function?.arguments === 'string' ? call.function.arguments : '{}',
        });
      }
    }
  }
  return input;
}

export function openAIToResponsesTools(tools) {
  if (!Array.isArray(tools)) return [];
  return tools
    .filter((tool) => tool !== null && typeof tool === 'object' && tool?.function?.name)
    .map((tool) => ({
      type: 'function',
      name: tool.function.name,
      description: String(tool.function.description ?? ''),
      parameters: tool.function.parameters !== null && typeof tool.function.parameters === 'object'
        ? tool.function.parameters
        : { type: 'object', properties: {} },
    }));
}

export function stopSequences(stop) {
  if (typeof stop === 'string' && stop !== '') return [stop];
  if (Array.isArray(stop)) return stop.filter((item) => typeof item === 'string' && item !== '').slice(0, 4);
  return [];
}

export function requestedEffort(body) {
  if (body === null || typeof body !== 'object') return undefined;
  for (const candidate of [body.reasoning_effort, body.thinking_level, body.reasoning?.effort, body.thinking?.effort]) {
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate;
  }
  return undefined;
}

export function effortOf(value) {
  if (typeof value !== 'string') return undefined;
  switch (value.trim().toLowerCase()) {
    case 'none':
    case 'off':
      return 'none';
    case 'minimal':
    case 'low':
      return 'low';
    case 'medium':
      return 'medium';
    case 'high':
    case 'xhigh':
    case 'max':
      return 'high';
    default:
      return undefined;
  }
}

export function chunk({ id, model, created, delta, finishReason = null }) {
  return {
    id,
    object: 'chat.completion.chunk',
    created,
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  };
}

export function completion({ id, model, created, message, finishReason, usage }) {
  return {
    id,
    object: 'chat.completion',
    created,
    model,
    choices: [{ index: 0, message, finish_reason: finishReason }],
    usage,
  };
}

export function openAIFinish(reason) {
  switch (reason) {
    case 'tool_calls': return 'tool_calls';
    case 'length': return 'length';
    case 'content_filter': return 'content_filter';
    default: return 'stop';
  }
}

export function openAIUsage(usage) {
  if (usage === undefined) return undefined;
  return {
    prompt_tokens: usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens,
    completion_tokens: usage.outputTokens,
    total_tokens: usage.totalTokens,
    prompt_tokens_details: {
      cached_tokens: usage.cacheReadTokens,
      cache_write_tokens: usage.cacheWriteTokens,
    },
    completion_tokens_details: { reasoning_tokens: usage.reasoningTokens },
  };
}
