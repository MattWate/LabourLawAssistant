const fs=require('fs');
const path=require('path');
const {
  normaliseAnthropicUsage,normaliseGeminiUsage,estimateCost,
  buildUsageEvent,recordAiUsage,summariseUsageRows
}=require('../netlify/functions/lib/aiUsage');

const ROOT=path.join(__dirname,'..');
const results=[];
function assert(v,m){if(!v)throw new Error(m);}
async function check(name,fn){
  try{const d=await fn();results.push({name,ok:true,detail:String(d||'')});console.log('PASS',name,'—',d||'');}
  catch(e){results.push({name,ok:false,detail:e.message});console.log('FAIL',name,'—',e.message);}
}
function read(p){return fs.readFileSync(path.join(ROOT,p),'utf8');}

(async()=>{
  await check('Anthropic usage fields normalise without losing cache tokens',()=>{
    const u=normaliseAnthropicUsage({
      input_tokens:1000,output_tokens:100,
      cache_creation_input_tokens:200,cache_read_input_tokens:500
    });
    assert(u.input_tokens===1000,'input mismatch');
    assert(u.output_tokens===100,'output mismatch');
    assert(u.cache_creation_input_tokens===200,'cache create mismatch');
    assert(u.cache_read_input_tokens===500,'cache read mismatch');
    assert(u.total_tokens===1800,'total mismatch '+u.total_tokens);
    return JSON.stringify(u);
  });

  await check('Gemini usage preserves prompt/output/thinking/cache/tool fields',()=>{
    const u=normaliseGeminiUsage({
      promptTokenCount:1000,candidatesTokenCount:100,thoughtsTokenCount:50,
      cachedContentTokenCount:200,toolUsePromptTokenCount:30,totalTokenCount:1130
    });
    assert(u.input_tokens===1000,'prompt mismatch');
    assert(u.output_tokens===100,'candidate mismatch');
    assert(u.thinking_tokens===50,'thinking mismatch');
    assert(u.cache_read_input_tokens===200,'cached mismatch');
    assert(u.tool_use_tokens===30,'tool use mismatch');
    assert(u.total_tokens===1130,'provider total must be preserved');
    return JSON.stringify(u);
  });

  await check('Claude Sonnet 5 pricing snapshot calculates deterministic cost',()=>{
    const u=normaliseAnthropicUsage({input_tokens:1000,output_tokens:100,cache_creation_input_tokens:200,cache_read_input_tokens:500});
    const c=estimateCost('anthropic','claude-sonnet-5',u);
    assert(Math.abs(c.estimated_cost_usd-0.0036)<0.0000001,'unexpected cost '+c.estimated_cost_usd);
    return '$'+c.estimated_cost_usd;
  });

  await check('Gemini 3.8 Flash pricing counts thinking as output and cached input separately',()=>{
    const u=normaliseGeminiUsage({promptTokenCount:1000,candidatesTokenCount:100,thoughtsTokenCount:50,cachedContentTokenCount:200,totalTokenCount:1100});
    const c=estimateCost('google','gemini-3.8-flash',u);
    assert(Math.abs(c.estimated_cost_usd-0.0011775)<0.0000001,'unexpected cost '+c.estimated_cost_usd);
    return '$'+c.estimated_cost_usd;
  });

  await check('Ledger insert stores raw and normalised provider usage',async()=>{
    let inserted=null;
    const fake={
      from(table){
        assert(table==='ai_usage_events','wrong table '+table);
        return {
          insert(row){
            inserted=row;
            return {select(){return {maybeSingle:async()=>({data:{id:'usage-1'},error:null})}}};
          }
        };
      }
    };
    const result=await recordAiUsage(fake,{
      provider:'anthropic',model:'claude-sonnet-5',purpose:'draft',
      usage:{input_tokens:52901,output_tokens:2546},
      caseId:'11111111-1111-4111-8111-111111111111',
      correlationId:'corr-1',status:'success'
    });
    assert(result.ok,'insert failed');
    assert(inserted.input_tokens===52901&&inserted.output_tokens===2546,'normalised counts not inserted');
    assert(inserted.raw_usage.input_tokens===52901,'raw usage not retained');
    assert(inserted.case_id,'case id missing');
    return inserted.input_tokens+' input / '+inserted.output_tokens+' output';
  });

  await check('Aggregation separates provider totals and preserves costs',()=>{
    const rows=[
      buildUsageEvent({provider:'anthropic',model:'claude-sonnet-5',purpose:'governance',usage:{input_tokens:1000,output_tokens:100}}),
      buildUsageEvent({provider:'google',model:'gemini-3.8-flash',purpose:'governance',usage:{promptTokenCount:500,candidatesTokenCount:50,totalTokenCount:550}})
    ];
    const s=summariseUsageRows(rows);
    assert(s.calls===2,'call count');
    assert(s.by_provider.anthropic.calls===1&&s.by_provider.google.calls===1,'provider split');
    assert(s.total_tokens===1650,'total tokens '+s.total_tokens);
    return JSON.stringify(s.by_provider);
  });

  await check('SQL ledger is append-only/RLS protected and indexed by case/provider/date',()=>{
    const sql=read('supabase/ai_usage_events.sql');
    for(const x of ['create table if not exists public.ai_usage_events','enable row level security','ai_usage_events_case_id_idx','ai_usage_events_provider_model_idx','ai_usage_events_created_at_idx'])assert(sql.includes(x),x+' missing');
    return 'schema, RLS and audit indexes present';
  });

  await check('Every major Claude/Gemini lifecycle stage is wired to usage audit',()=>{
    const governance=read('netlify/functions/lib/llmGovernance.js');
    const intake=read('netlify/functions/lib/intakeConversation.js');
    const drafting=read('netlify/functions/generate_letter-background.js');
    const ask=read('netlify/functions/ask.js');
    assert(governance.includes("purpose: 'classification_governance'")||ask.includes("purpose: 'classification_governance'"),'classification governance missing');
    assert(governance.includes('recordAiUsage'),'governance ledger missing');
    assert(intake.includes("purpose: 'intake_turn'"),'intake ledger missing');
    assert(ask.includes("purpose: 'determination_explanation'")||read('netlify/functions/lib/determinationExplanation.js').includes("purpose: 'determination_explanation'"),'determination ledger missing');
    assert(drafting.includes('for (const call of (Array.isArray(log.calls) ? log.calls : []))'),'draft/supervision ledger missing');
    assert(ask.includes("purpose: 'classification_fallback'"),'Gemini compatibility fallback ledger missing');
    return 'intake, governance, determination, draft, supervision/redraft and Gemini fallback covered';
  });

  await check('Workstation exposes per-case and 30-day usage views',()=>{
    const ui=read('admin-workstation.html');
    assert(ui.includes('AI Usage Audit'),'per-case card missing');
    assert(ui.includes('AI Usage — Last 30 Days'),'overview missing');
    assert(ui.includes('get_ai_usage?caseId='),'per-case endpoint missing');
    assert(ui.includes('get_ai_usage?days=30'),'overview endpoint missing');
    return 'case audit + 30-day overview';
  });

  const failed=results.filter(r=>!r.ok);
  console.log('\nAI USAGE AUDIT SUMMARY:',results.length-failed.length+'/'+results.length,'passed;',failed.length,'failed');
  if(failed.length)process.exit(1);
})().catch(e=>{console.error(e);process.exit(1);});
