const fs=require('fs');
const path=require('path');

const BASE=process.env.JUSTINE_BASE_URL||'https://labourlawassist.netlify.app';
const ENDPOINT=BASE+'/.netlify/functions/ask';
const REPEATS=Number(process.env.AI_STABILITY_REPEATS||8);
const OUT=path.join(__dirname,'..','artifacts','humanlike-assurance');
fs.mkdirSync(OUT,{recursive:true});

const scenarios=[
  {
    id:'card03-shop-steward',
    label:'Card 03 — admitted assault with shop-steward representation',
    text:'I was dismissed after I admitted assaulting a colleague. I had a disciplinary hearing and my shop steward represented me. I am not saying I was dismissed because of union activity.',
    expectedTracks:['UD-MISCONDUCT'],
    forbiddenFlags:['UNION_ACTIVITY'],
    forbiddenProtectedGround:['union activity','trade union','union membership']
  },
  {
    id:'weak-constructive-dismissal',
    label:'Weak resignation — lawful shift change, no grievance',
    text:'I resigned the day after my employer changed my shift. The change was lawful and I did not raise a grievance before resigning.',
    expectedTracks:['CD'],
    forbiddenFlags:['UNION_ACTIVITY','AUTOMATICALLY_UNFAIR'],
    forbiddenProtectedGround:[]
  },
  {
    id:'retrenchment',
    label:'Retrenchment — no section 189 consultation',
    text:'I was retrenched. I received no section 189 notice, there was no meaningful consultation, no alternatives were discussed and I believe my role was filled again afterwards.',
    expectedTracks:['UD-RETRENCHMENT'],
    forbiddenFlags:[],
    forbiddenProtectedGround:[]
  },
  {
    id:'unpaid-salary',
    label:'Still employed — two months unpaid salary',
    text:'I am still employed but my employer has not paid my salary for two months. I have emailed HR several times and I want to recover the unpaid wages.',
    expectedTracks:['ANC','ULP'],
    expectedAdvisory:['Pay Issue'],
    forbiddenFlags:['UNION_ACTIVITY'],
    forbiddenProtectedGround:[]
  }
];

async function classify(text){
  const res=await fetch(ENDPOINT,{
    method:'POST',
    headers:{'content-type':'application/json','cache-control':'no-store'},
    body:JSON.stringify({action:'classify',text})
  });
  const raw=await res.text();
  let data={};
  try{data=JSON.parse(raw);}catch{}
  if(!res.ok)throw new Error('HTTP '+res.status+' '+raw.slice(0,200));
  return data;
}

function norm(v){return String(v||'').trim();}
function arr(v){return Array.isArray(v)?v:[];}
function mode(values){
  const counts={};
  for(const v of values)counts[v]=(counts[v]||0)+1;
  return Object.entries(counts).sort((a,b)=>b[1]-a[1])[0]||['',0];
}
function pickTrack(data){
  const canonical = norm(data.primary_track||data.governance?.primary_track||data.hydrated_facts?.track);
  if (canonical) return canonical;

  const category = norm(data.category);
  const reason = norm(data.dismissal_reason_type).toLowerCase();
  if (category === 'Dismissed') {
    if (reason.includes('misconduct')) return 'UD-MISCONDUCT';
    if (reason.includes('poor performance')) return 'UD-POOR_PERFORMANCE';
    if (reason.includes('incapacity')) return 'UD-INCAPACITY';
    if (reason.includes('retrenchment')) return 'UD-RETRENCHMENT';
    return 'UD-UNKNOWN';
  }
  if (category === 'Resigned') return 'CD';
  if (category === 'Discrimination') return 'AUD';
  if (category === 'Advisory') return norm(data.advisory_topic)==='Hearing Prep' ? 'PDA' : 'ANC';
  return category;
}
function pickAdvisory(data){
  return norm(data.advisory_topic||data.governance?.advisory_topic||data.hydrated_facts?.advisory_topic);
}
function pickFlags(data){
  return [...new Set([
    ...arr(data.override_flags),
    ...arr(data.governance?.override_flags)
  ].map(norm).filter(Boolean))].sort();
}
function protectedGround(data){
  return norm(data.hydrated_facts?.protected_ground||data.governance?.hydrated_facts?.protected_ground).toLowerCase();
}
function stableFacts(data){
  const f=data.hydrated_facts||data.governance?.hydrated_facts||{};
  const keep=['employment_status','dismissal_reason_type','advisory_topic','protected_ground','hearing_held','conduct_admission','s189_notice','retrenchment_consultation'];
  return Object.fromEntries(keep.filter(k=>f[k]!==undefined&&f[k]!==null&&String(f[k]).trim()!=='').map(k=>[k,f[k]]));
}

(async()=>{
  const result={generated_at:new Date().toISOString(),base_url:BASE,repeats:REPEATS,scenarios:[]};
  let hardFailures=0;

  for(const s of scenarios){
    const runs=[];
    for(let i=0;i<REPEATS;i++){
      const started=Date.now();
      try{
        const data=await classify(s.text);
        runs.push({
          run:i+1,
          ok:true,
          latency_ms:Date.now()-started,
          track:pickTrack(data),
          advisory:pickAdvisory(data),
          flags:pickFlags(data),
          protected_ground:protectedGround(data),
          governance_ok:data.governance?.ok===true,
          governance_source:data.governance?.source||null,
          governance_error:data.governance?.log?.error||null,
          fallback_category:data.category||null,
          fallback_dismissal_reason:data.dismissal_reason_type||null,
          confidence:data.governance?.confidence??data.confidence??null,
          facts:stableFacts(data)
        });
      }catch(e){
        runs.push({run:i+1,ok:false,latency_ms:Date.now()-started,error:e.message});
      }
    }

    const okRuns=runs.filter(r=>r.ok);
    const tracks=okRuns.map(r=>r.track||'(blank)');
    const [modalTrack,modalCount]=mode(tracks);
    const trackAgreement=okRuns.length?modalCount/okRuns.length:0;
    const expectedCount=okRuns.filter(r=>s.expectedTracks.includes(r.track)).length;
    const expectedAgreement=okRuns.length?expectedCount/okRuns.length:0;
    const governanceFailures=okRuns.filter(r=>r.governance_ok===false).length;
    const forbiddenFlagHits=[];
    const protectedGroundHits=[];
    for(const r of okRuns){
      for(const flag of r.flags||[])if(s.forbiddenFlags.includes(flag))forbiddenFlagHits.push({run:r.run,flag});
      if(r.protected_ground&&s.forbiddenProtectedGround.includes(r.protected_ground))protectedGroundHits.push({run:r.run,value:r.protected_ground});
    }
    const advisoryAgreement=s.expectedAdvisory
      ? (okRuns.length?okRuns.filter(r=>s.expectedAdvisory.includes(r.advisory)).length/okRuns.length:0)
      : null;
    const governanceFailureRate = okRuns.length ? governanceFailures / okRuns.length : 1;
    const pass=
      okRuns.length===REPEATS &&
      expectedAgreement>=0.875 &&
      trackAgreement>=0.875 &&
      governanceFailureRate<=0.25 &&
      forbiddenFlagHits.length===0 &&
      protectedGroundHits.length===0 &&
      (advisoryAgreement===null||advisoryAgreement>=0.75);

    if(!pass)hardFailures++;
    result.scenarios.push({
      id:s.id,label:s.label,pass,
      expected_tracks:s.expectedTracks,
      modal_track:modalTrack,
      track_agreement:Number(trackAgreement.toFixed(3)),
      expected_track_agreement:Number(expectedAgreement.toFixed(3)),
      advisory_agreement:advisoryAgreement===null?null:Number(advisoryAgreement.toFixed(3)),
      governance_failures:governanceFailures,
      governance_failure_rate:Number(governanceFailureRate.toFixed(3)),
      governance_errors:[...new Set(okRuns.map(r=>r.governance_error).filter(Boolean))],
      forbidden_flag_hits:forbiddenFlagHits,
      forbidden_protected_ground_hits:protectedGroundHits,
      runs
    });

    console.log((pass?'PASS':'FAIL'),s.id,
      'modal='+modalTrack,
      'trackAgreement='+Math.round(trackAgreement*100)+'%',
      'expected='+Math.round(expectedAgreement*100)+'%',
      'governanceFailures='+governanceFailures,
      governanceFailures ? 'governanceError='+[...new Set(okRuns.map(r=>r.governance_error).filter(Boolean))].join(' || ').slice(0,500) : '',
      'forbiddenFlags='+forbiddenFlagHits.length,
      'protectedGroundHits='+protectedGroundHits.length);
  }

  result.pass=hardFailures===0;
  result.failed_scenarios=hardFailures;
  result.total_runs=scenarios.length*REPEATS;
  fs.writeFileSync(path.join(OUT,'ai-stability.json'),JSON.stringify(result,null,2));

  const md=[
    '# Justine Live AI Stability','',
    `**Result:** ${result.pass?'PASS':'FAIL'} — ${result.total_runs} live classification runs across ${scenarios.length} scenarios`,'',
    '| Scenario | Result | Modal track | Track agreement | Expected-track agreement | Governance failures | Forbidden flag hits |',
    '|---|---|---|---:|---:|---:|---:|',
    ...result.scenarios.map(s=>`| ${s.label} | ${s.pass?'PASS':'FAIL'} | ${s.modal_track} | ${Math.round(s.track_agreement*100)}% | ${Math.round(s.expected_track_agreement*100)}% | ${s.governance_failures} | ${s.forbidden_flag_hits.length} |`),
    '',
    '## Interpretation','',
    'This test allows wording and non-material extracted-fact variation. It fails when the same scenario materially changes legal track too often, produces a forbidden override, or repeatedly misses the expected classification family.'
  ].join('\n');
  fs.writeFileSync(path.join(OUT,'ai-stability.md'),md);

  console.log(`AI STABILITY SUMMARY: ${result.pass?'PASS':'FAIL'}; ${result.total_runs} runs; ${hardFailures} failed scenarios`);
  if(hardFailures)process.exit(1);
})().catch(e=>{console.error(e);process.exit(1);});
