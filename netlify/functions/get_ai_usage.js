const { createClient } = require('@supabase/supabase-js');
const { summariseUsageRows } = require('./lib/aiUsage');

const SUPABASE_URL = process.env.SUPABASE_URL;
const ANON_KEY = process.env.SUPABASE_KEY;
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_KEY;

function json(statusCode, body) {
  return { statusCode, headers:{'Content-Type':'application/json','Cache-Control':'no-store'}, body:JSON.stringify(body) };
}

exports.handler = async (event) => {
  if (event.httpMethod !== 'GET') return json(405,{error:'Method Not Allowed'});
  const authHeader = event.headers.authorization || '';
  if (!authHeader.startsWith('Bearer ')) return json(401,{error:'Unauthorized'});
  const token = authHeader.slice(7);

  const authClient = createClient(SUPABASE_URL, ANON_KEY, {
    global:{headers:{Authorization:`Bearer ${token}`}}
  });
  const { data:{user}, error:authError } = await authClient.auth.getUser();
  if (authError || !user) return json(401,{error:'Unauthorized'});

  const db = createClient(SUPABASE_URL, SERVICE_KEY);
  const params = event.queryStringParameters || {};
  const caseId = String(params.caseId || '').trim() || null;
  const days = Math.max(1, Math.min(3650, Number(params.days || 30)));
  const limit = Math.max(1, Math.min(1000, Number(params.limit || 250)));

  try {
    let correlationId = null;
    let clientReference = null;

    if (caseId) {
      const { data:caseRow, error:caseError } = await db
        .from('cases')
        .select('id,client_reference,case_facts')
        .eq('id',caseId)
        .maybeSingle();
      if (caseError) throw caseError;
      if (!caseRow) return json(404,{error:'Case not found'});
      correlationId = caseRow.case_facts?._usage_correlation_id || null;
      clientReference = caseRow.client_reference || caseRow.case_facts?.case_reference || null;
    }

    const since = new Date(Date.now() - days*86400000).toISOString();
    let query = db.from('ai_usage_events')
      .select('*')
      .gte('created_at',since)
      .order('created_at',{ascending:false})
      .limit(limit);

    if (caseId) {
      const filters=[`case_id.eq.${caseId}`];
      if (correlationId) filters.push(`correlation_id.eq.${correlationId}`);
      query=query.or(filters.join(','));
    }

    const { data, error } = await query;
    if (error) throw error;
    const rows=data||[];
    return json(200,{
      case_id:caseId,
      client_reference:clientReference,
      correlation_id:correlationId,
      period_days:days,
      summary:summariseUsageRows(rows),
      events:rows.map(row=>({
        id:row.id,
        created_at:row.created_at,
        provider:row.provider,
        model:row.model,
        purpose:row.purpose,
        status:row.status,
        input_tokens:row.input_tokens,
        output_tokens:row.output_tokens,
        cache_creation_input_tokens:row.cache_creation_input_tokens,
        cache_read_input_tokens:row.cache_read_input_tokens,
        thinking_tokens:row.thinking_tokens,
        tool_use_tokens:row.tool_use_tokens,
        total_tokens:row.total_tokens,
        estimated_cost_usd:row.estimated_cost_usd,
        duration_ms:row.duration_ms,
        provider_request_id:row.provider_request_id,
        pricing_snapshot:row.pricing_snapshot
      }))
    });
  } catch(error) {
    console.error('AI usage query failed:',error);
    return json(500,{error:'Could not load AI usage audit'});
  }
};
