-- Durable AI usage ledger for Justine
-- Run in Supabase SQL Editor before enabling production writes.

create table if not exists public.ai_usage_events (
  id uuid primary key default gen_random_uuid(),
  case_id uuid null references public.cases(id) on delete set null,
  client_reference text null,
  correlation_id text null,
  provider text not null,
  model text not null,
  purpose text not null,
  status text not null default 'success',
  provider_request_id text null,
  started_at timestamptz null,
  completed_at timestamptz null,
  duration_ms bigint null,

  input_tokens bigint not null default 0,
  output_tokens bigint not null default 0,
  cache_creation_input_tokens bigint not null default 0,
  cache_read_input_tokens bigint not null default 0,
  thinking_tokens bigint not null default 0,
  tool_use_tokens bigint not null default 0,
  total_tokens bigint not null default 0,

  estimated_cost_usd numeric(14,8) null,
  pricing_snapshot jsonb null,
  raw_usage jsonb null,
  metadata jsonb null,
  created_at timestamptz not null default now(),

  constraint ai_usage_events_provider_check check (provider in ('anthropic','google','unknown')),
  constraint ai_usage_events_nonnegative_tokens check (
    input_tokens >= 0 and output_tokens >= 0 and
    cache_creation_input_tokens >= 0 and cache_read_input_tokens >= 0 and
    thinking_tokens >= 0 and tool_use_tokens >= 0 and total_tokens >= 0
  )
);

create index if not exists ai_usage_events_case_id_idx on public.ai_usage_events(case_id);
create index if not exists ai_usage_events_client_reference_idx on public.ai_usage_events(client_reference);
create index if not exists ai_usage_events_created_at_idx on public.ai_usage_events(created_at desc);
create index if not exists ai_usage_events_provider_model_idx on public.ai_usage_events(provider, model);
create index if not exists ai_usage_events_purpose_idx on public.ai_usage_events(purpose);
create index if not exists ai_usage_events_correlation_idx on public.ai_usage_events(correlation_id);

alter table public.ai_usage_events enable row level security;

-- No public policies intentionally. Server-side Netlify functions use the service-role key.
-- Authenticated workstation reads are proxied through get_ai_usage.js.

comment on table public.ai_usage_events is
  'Append-only audit ledger of provider-reported Claude/Gemini token usage and cost snapshots.';

create or replace view public.ai_usage_daily_summary as
select
  date_trunc('day', created_at) as usage_day,
  provider,
  model,
  purpose,
  count(*) as calls,
  sum(input_tokens) as input_tokens,
  sum(output_tokens) as output_tokens,
  sum(cache_creation_input_tokens) as cache_creation_input_tokens,
  sum(cache_read_input_tokens) as cache_read_input_tokens,
  sum(thinking_tokens) as thinking_tokens,
  sum(tool_use_tokens) as tool_use_tokens,
  sum(total_tokens) as total_tokens,
  sum(estimated_cost_usd) as estimated_cost_usd
from public.ai_usage_events
group by 1,2,3,4;
