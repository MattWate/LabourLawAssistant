// Provider-agnostic AI token usage normalisation + durable audit persistence.
// Provider-reported usage is always retained verbatim in raw_usage.

const DEFAULT_PRICING = Object.freeze({
  'anthropic:claude-sonnet-5': {
    currency: 'USD',
    effective_date: '2026-08-10',
    input_per_million: 2,
    output_per_million: 10,
    cache_read_per_million: 0.20,
    cache_creation_per_million: 2.50,
    source: 'Anthropic public pricing'
  },
  'google:gemini-3.8-flash': {
    currency: 'USD',
    effective_date: '2026-12-01',
    input_per_million: 0.75,
    output_per_million: 3.75,
    cache_read_per_million: 0.075,
    source: 'Gemini API public introductory pricing through 2026-12-31'
  }
});

function n(value) {
  const x = Number(value || 0);
  return Number.isFinite(x) && x > 0 ? Math.round(x) : 0;
}

function durationMs(startedAt, completedAt) {
  const a = Date.parse(startedAt || '');
  const b = Date.parse(completedAt || '');
  return Number.isFinite(a) && Number.isFinite(b) && b >= a ? b - a : null;
}

function normaliseAnthropicUsage(usage = {}) {
  const input = n(usage.input_tokens);
  const output = n(usage.output_tokens);
  const cacheCreate = n(
    usage.cache_creation_input_tokens ??
    usage.cache_creation?.ephemeral_5m_input_tokens ??
    usage.cache_creation?.ephemeral_1h_input_tokens
  );
  const cacheRead = n(usage.cache_read_input_tokens);
  return {
    input_tokens: input,
    output_tokens: output,
    cache_creation_input_tokens: cacheCreate,
    cache_read_input_tokens: cacheRead,
    thinking_tokens: 0,
    tool_use_tokens: 0,
    total_tokens: input + output + cacheCreate + cacheRead
  };
}

function normaliseGeminiUsage(usage = {}) {
  const input = n(usage.promptTokenCount ?? usage.prompt_token_count);
  const output = n(usage.candidatesTokenCount ?? usage.candidates_token_count);
  const thoughts = n(usage.thoughtsTokenCount ?? usage.thoughts_token_count);
  const cached = n(usage.cachedContentTokenCount ?? usage.cached_content_token_count);
  const toolUse = n(usage.toolUsePromptTokenCount ?? usage.tool_use_prompt_token_count);
  const providerTotal = n(usage.totalTokenCount ?? usage.total_token_count);
  return {
    input_tokens: input,
    output_tokens: output,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: cached,
    thinking_tokens: thoughts,
    tool_use_tokens: toolUse,
    // Preserve Google's reported total where supplied. Thinking is also stored
    // separately because some Gemini APIs exclude it from totalTokenCount.
    total_tokens: providerTotal || (input + output + thoughts + toolUse)
  };
}

function normaliseUsage(provider, usage = {}) {
  if (provider === 'anthropic') return normaliseAnthropicUsage(usage);
  if (provider === 'google') return normaliseGeminiUsage(usage);
  return {
    input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0, thinking_tokens: 0, tool_use_tokens: 0,
    total_tokens: 0
  };
}

function pricingFor(provider, model) {
  const envKey = `AI_PRICE_${String(provider).toUpperCase()}_${String(model).toUpperCase().replace(/[^A-Z0-9]+/g,'_')}`;
  if (process.env[envKey]) {
    try { return JSON.parse(process.env[envKey]); } catch (_) {}
  }
  return DEFAULT_PRICING[`${provider}:${model}`] || null;
}

function estimateCost(provider, model, usage) {
  const price = pricingFor(provider, model);
  if (!price) return { estimated_cost_usd: null, pricing_snapshot: null };

  let cost = 0;
  if (provider === 'anthropic') {
    // Anthropic reports cache read/write tokens separately from base input.
    cost += usage.input_tokens * Number(price.input_per_million || 0) / 1e6;
    cost += usage.output_tokens * Number(price.output_per_million || 0) / 1e6;
    cost += usage.cache_read_input_tokens * Number(price.cache_read_per_million ?? price.input_per_million ?? 0) / 1e6;
    cost += usage.cache_creation_input_tokens * Number(price.cache_creation_per_million ?? price.input_per_million ?? 0) / 1e6;
  } else if (provider === 'google') {
    // Gemini thinking tokens are billed at output rate. Cached input uses its
    // own rate when reported.
    const uncachedInput = Math.max(0, usage.input_tokens - usage.cache_read_input_tokens);
    cost += uncachedInput * Number(price.input_per_million || 0) / 1e6;
    cost += usage.cache_read_input_tokens * Number(price.cache_read_per_million ?? price.input_per_million ?? 0) / 1e6;
    cost += (usage.output_tokens + usage.thinking_tokens) * Number(price.output_per_million || 0) / 1e6;
  }

  return {
    estimated_cost_usd: Number(cost.toFixed(8)),
    pricing_snapshot: price
  };
}

function buildUsageEvent({
  provider,
  model,
  purpose,
  usage,
  caseId = null,
  clientReference = null,
  correlationId = null,
  status = 'success',
  providerRequestId = null,
  startedAt = null,
  completedAt = null,
  metadata = null
}) {
  const normalised = normaliseUsage(provider, usage || {});
  const cost = estimateCost(provider, model, normalised);
  return {
    case_id: caseId || null,
    client_reference: clientReference || null,
    correlation_id: correlationId || null,
    provider: provider || 'unknown',
    model: model || 'unknown',
    purpose: purpose || 'unknown',
    status: status || 'unknown',
    provider_request_id: providerRequestId || null,
    started_at: startedAt || null,
    completed_at: completedAt || null,
    duration_ms: durationMs(startedAt, completedAt),
    ...normalised,
    ...cost,
    raw_usage: usage || {},
    metadata: metadata || {}
  };
}

async function recordAiUsage(supabase, event = {}) {
  if (!supabase || !event.provider || !event.model || !event.purpose) {
    return { ok: false, skipped: true, error: 'Usage ledger context incomplete' };
  }
  const row = buildUsageEvent(event);
  try {
    const { data, error } = await supabase.from('ai_usage_events').insert(row).select('id').maybeSingle();
    if (error) throw error;
    return { ok: true, id: data?.id || null, row };
  } catch (error) {
    // Usage persistence must never break a client matter. Raw usage remains in
    // existing case logs as a secondary audit path.
    console.error('AI usage ledger write failed:', {
      provider: row.provider, model: row.model, purpose: row.purpose,
      case_id: row.case_id, correlation_id: row.correlation_id,
      message: error.message
    });
    return { ok: false, error: error.message, row };
  }
}

async function linkUsageToCase(supabase, { caseId, correlationId, clientReference = null } = {}) {
  if (!supabase || !caseId || !correlationId) return { ok:false, skipped:true };
  try {
    const patch = { case_id: caseId };
    if (clientReference) patch.client_reference = clientReference;
    const { error } = await supabase
      .from('ai_usage_events')
      .update(patch)
      .eq('correlation_id', correlationId)
      .is('case_id', null);
    if (error) throw error;
    return { ok:true };
  } catch (error) {
    console.error('AI usage case-link failed:', { caseId, correlationId, message:error.message });
    return { ok:false, error:error.message };
  }
}

function summariseUsageRows(rows = []) {
  const summary = {
    calls: 0, input_tokens: 0, output_tokens: 0,
    cache_creation_input_tokens: 0, cache_read_input_tokens: 0,
    thinking_tokens: 0, tool_use_tokens: 0, total_tokens: 0,
    estimated_cost_usd: 0, by_provider: {}, by_purpose: {}
  };
  for (const row of rows || []) {
    summary.calls += 1;
    for (const key of ['input_tokens','output_tokens','cache_creation_input_tokens','cache_read_input_tokens','thinking_tokens','tool_use_tokens','total_tokens']) {
      summary[key] += n(row[key]);
    }
    summary.estimated_cost_usd += Number(row.estimated_cost_usd || 0);
    const provider = row.provider || 'unknown';
    summary.by_provider[provider] ||= { calls:0,input_tokens:0,output_tokens:0,total_tokens:0,estimated_cost_usd:0 };
    summary.by_provider[provider].calls++;
    summary.by_provider[provider].input_tokens += n(row.input_tokens);
    summary.by_provider[provider].output_tokens += n(row.output_tokens);
    summary.by_provider[provider].total_tokens += n(row.total_tokens);
    summary.by_provider[provider].estimated_cost_usd += Number(row.estimated_cost_usd || 0);
    const purpose = row.purpose || 'unknown';
    summary.by_purpose[purpose] ||= { calls:0,total_tokens:0,estimated_cost_usd:0 };
    summary.by_purpose[purpose].calls++;
    summary.by_purpose[purpose].total_tokens += n(row.total_tokens);
    summary.by_purpose[purpose].estimated_cost_usd += Number(row.estimated_cost_usd || 0);
  }
  summary.estimated_cost_usd = Number(summary.estimated_cost_usd.toFixed(6));
  for (const group of [...Object.values(summary.by_provider),...Object.values(summary.by_purpose)]) {
    group.estimated_cost_usd = Number(group.estimated_cost_usd.toFixed(6));
  }
  return summary;
}

module.exports = {
  DEFAULT_PRICING,
  normaliseAnthropicUsage,
  normaliseGeminiUsage,
  normaliseUsage,
  estimateCost,
  buildUsageEvent,
  recordAiUsage,
  linkUsageToCase,
  summariseUsageRows
};
