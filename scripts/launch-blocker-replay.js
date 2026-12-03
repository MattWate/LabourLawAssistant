const fs=require('fs');
const path=require('path');
const {scoreCase}=require('../netlify/functions/lib/scoringEngine');
const {applyOverridePostProcessing}=require('../netlify/functions/lib/overridePostProcessor');
const {buildLetterPolicy,validateLetterPolicy}=require('../netlify/functions/lib/letterPolicy');
const {validateRevisionIntegrity,sha256}=require('../netlify/functions/lib/revisionIntegrity');
const {extractExplicitClientCorrections}=require('../netlify/functions/lib/clientRevisionCorrections');
const {normaliseGovernance,mergeGovernanceFacts}=require('../netlify/functions/lib/llmGovernance');
const {validateLegalAuthorities,verifiedAuthoritySummary}=require('../netlify/functions/lib/legalAuthorityRegistry');
const {mandatoryDraftingDefects}=require('../netlify/functions/lib/claudeDrafting');
const {publicServiceRoute,publicServiceClientMessage}=require('../netlify/functions/lib/publicServiceRouting');
const {encodePayfastValue,buildRawItnSignatureString,verifyRawItnSignature,providerAuthenticationResult}=require('../netlify/functions/lib/payfast');
const crypto=require('crypto');
const {factsForDeterministicDecision}=require('../netlify/functions/lib/factProvenance');

const ROOT=path.join(__dirname,'..');
const results=[];
function assert(v,m){if(!v)throw new Error(m);}
function read(p){return fs.readFileSync(path.join(ROOT,p),'utf8');}
async function check(id,name,fn){
  try{const detail=await fn();results.push({id,name,ok:true,detail:String(detail||'')});console.log('PASS',id,'-',name,detail?'— '+detail:'');}
  catch(e){results.push({id,name,ok:false,detail:e.message||String(e)});console.log('FAIL',id,'-',name,'—',e.message||String(e));}
}

(async()=>{
console.log('JUSTINE LAUNCH-BLOCKER PRODUCTION REPLAY');

await check('CARD03','Shop-steward representation cannot create UNION_ACTIVITY/HIGH',()=>{
  const facts={
    track:'UD-MISCONDUCT',
    employment_status:'Dismissed',
    dismissal_reason_type:'Misconduct',
    misconduct_category:'assault',
    conduct_admission:'Admit',
    hearing_held:true,
    proc_notice:true,
    proc_rep:true,
    proc_chair:true,
    prior_warnings:'Final warning in force',
    length_of_service:'7 years',
    initial_query:'I admitted assault. I had a fair disciplinary hearing. My shop steward represented me.',
    incident_description:'I admitted assault. My shop steward represented me at the hearing.',
    protected_ground:'union activity',
    _fact_metadata:{
      protected_ground:{source:'initial_narrative_ai',confirmed:false,confidence:.91}
    }
  };
  const base=scoreCase(facts);
  const final=applyOverridePostProcessing(facts,facts.incident_description,base);
  assert(!final.override_flags?.includes('UNION_ACTIVITY'),'shop steward still created UNION_ACTIVITY');
  assert(!final.merit_bonus_trigger,'shop steward still created protected-activity merit bonus');
  assert(final.merit_band!=='HIGH','Card 03 still scores HIGH');
  assert(final.wp_eligible!==true,'Card 03 still offers WP letter');
  return `band ${final.merit_band}; scores ${final.substantive_score}/${final.procedural_score}; flags ${(final.override_flags||[]).join(',')||'none'}`;
});

await check('CARD03+','Explicit union retaliation still triggers protected activity',()=>{
  const facts={
    track:'AUD',
    employment_status:'Dismissed',
    initial_query:'I was dismissed because of my union activity after organising members.',
    incident_description:'I was dismissed because of my union activity.',
    protected_ground:'union activity',
    _fact_metadata:{protected_ground:{source:'client_confirmed',confirmed:true,confidence:1}}
  };
  const final=applyOverridePostProcessing(facts,facts.incident_description,scoreCase(facts));
  assert(final.override_flags.includes('UNION_ACTIVITY'),'true union retaliation no longer triggers');
  assert(final.merit_band==='HIGH','true union retaliation not escalated');
  return 'confirmed causal union activity remains HIGH';
});

await check('P1-GOVERNANCE','Failed Claude governance is visible and deterministic fallback remains safe',()=>{
  const merged=mergeGovernanceFacts(
    {initial_query:'I admitted assault after a fair hearing. My shop steward represented me.'},
    {
      source:'fallback',
      ok:false,
      primary_track:null,
      secondary_track:null,
      advisory_topic:null,
      override_flags:[],
      hydrated_facts:{},
      confidence:0,
      confidence_per_field:{},
      log:{status:'failed_or_not_configured',error:'truncated JSON'}
    }
  );
  assert(merged.governance_degraded===true,'failed governance was not marked degraded');
  assert(merged.governance_status==='fallback','failed governance status is not explicit');
  assert(/truncated JSON/i.test(merged.governance_error),'governance failure reason was not retained for VRS');
  const admin=read('admin-workstation.html');
  assert(admin.includes('Governance degraded'),'workstation does not surface degraded governance');
  return 'failed governance is marked fallback/degraded and shown to VRS rather than silently hidden';
});

await check('GOVERNANCE','Claude override flags remain candidates, not decision facts',()=>{
  const governance=normaliseGovernance({
    primary_track:'UD-MISCONDUCT',
    override_flags:['UNION_ACTIVITY'],
    hydrated_facts:{protected_ground:'union activity'},
    confidence:.9,
    confidence_per_field:{protected_ground:.9}
  });
  const merged=mergeGovernanceFacts({
    initial_query:'My shop steward represented me at the hearing.',
    _fact_metadata:{}
  },governance);
  const decision=factsForDeterministicDecision(merged);
  assert(Array.isArray(merged._candidate_override_flags),'candidate override flags not retained for review');
  assert(!Array.isArray(decision.override_flags)||!decision.override_flags.includes('UNION_ACTIVITY'),'Claude override flag leaked into deterministic decision');
  return 'UNION_ACTIVITY retained only as unconfirmed candidate';
});

await check('CARD01-P35','Minor admitted attendance misconduct is not blanket-capped at 5',()=>{
  const facts={
    track:'UD-MISCONDUCT',
    employment_status:'Dismissed',
    dismissal_reason_type:'Misconduct',
    misconduct_category:'late-coming',
    conduct_admission:'Admit',
    hearing_held:false,
    prior_warnings:'None',
    length_of_service:'4 years',
    initial_query:'I was late three times during a taxi strike and was dismissed without a hearing.',
    incident_description:'Three late arrivals during a taxi strike. No warnings. No hearing.'
  };
  const r=scoreCase(facts);
  assert(r.substantive_score>5,'non-gross admitted misconduct remains capped at 5');
  assert(!r.scoring_breakdown.some(x=>/caps substantive merit at 5/i.test(x.label)),'old blanket-cap rule still present');
  return `scores ${r.substantive_score}/${r.procedural_score}; band ${r.merit_band}`;
});

await check('CARD08-F25','No grievance means no positive no-action/corroboration score',()=>{
  const facts={
    track:'CD',
    employment_status:'Resigned',
    intolerable_conduct:'lawful shift change',
    grievance_raised:'No',
    employer_response:'No action',
    colleagues_witnessed:'Yes',
    initial_query:'I resigned the day after a lawful shift change. I did not raise a grievance.',
    incident_description:'I did not complain before resigning.',
    _fact_metadata:{colleagues_witnessed:{source:'claude_inference',confirmed:false,confidence:.8}}
  };
  const r=scoreCase(facts);
  assert(!r.scoring_breakdown.some(x=>/Employer took no action/i.test(x.label)),'no-action bonus applied despite no grievance');
  assert(!r.scoring_breakdown.some(x=>/colleague corroboration/i.test(x.label)),'unconfirmed colleague inference added merit');
  assert(r.substantive_score<=4,'weak resignation still scores too highly on substance');
  return `scores ${r.substantive_score}/${r.procedural_score}; band ${r.merit_band}`;
});

await check('CARD07-L20','Seven business days is the one response-period rule',()=>{
  for(const brief of [
    {track:'UD-MISCONDUCT',ccma_deadline_status:{status:'WITHIN_WINDOW',daysRemaining:25}},
    {track:'UD-MISCONDUCT',ccma_deadline_status:{status:'WITHIN_WINDOW',daysRemaining:4}},
    {track:'UD-MISCONDUCT',ccma_deadline_status:{status:'LAPSED-CONDONATION',daysOverdue:5}},
    {track:'UD-MISCONDUCT'}
  ]) assert(buildLetterPolicy(brief).response.business_days===7,'response policy varied from seven business days');

  const mk=text=>({part_a_letter:{opening_paragraphs:[text],legal_claims:[],settlement_intro:'',settlement_terms:[],conclusion_paragraphs:[]}});
  assert(validateLetterPolicy({caseBrief:{track:'UD-MISCONDUCT'},draft:mk('We invite a response within 7 business days.')}).ok,'7 business days did not pass');
  assert(validateLetterPolicy({caseBrief:{track:'UD-MISCONDUCT'},draft:mk('We invite a response within seven business days.')}).ok,'seven business days did not pass');
  assert(!validateLetterPolicy({caseBrief:{track:'UD-MISCONDUCT'},draft:mk('We invite a response within 5 calendar days.')}).ok,'5 calendar days incorrectly passed');
  assert(!validateLetterPolicy({caseBrief:{track:'UD-MISCONDUCT'},draft:mk('We invite a response within five calendar days.')}).ok,'five calendar days incorrectly passed');
  assert(!validateLetterPolicy({caseBrief:{track:'UD-MISCONDUCT'},draft:mk('We invite a response within 5 business days.')}).ok,'5 business days incorrectly passed');
  return '7/seven business days pass; 5/five calendar days and 5 business days fail';
});

await check('CARD05-L17','Client service correction updates canonical facts',()=>{
  const patch=extractExplicitClientCorrections(
    'Please correct my length of service. I worked for the employer for just over seven years.',
    {length_of_service:'5 years',tenure:'5 years',_fact_metadata:{}}
  );
  assert(/seven years/i.test(patch.length_of_service),'service correction not extracted');
  assert(patch.length_of_service===patch.tenure,'tenure alias not synchronised');
  assert(patch._fact_metadata?.length_of_service?.confirmed===true,'corrected service fact not marked confirmed');
  return `canonical service becomes "${patch.length_of_service}"`;
});

await check('CARD05-L11/L12','Targeted revision cannot reword >30% of source paragraphs',()=>{
  const source=Array.from({length:27},(_,i)=>`Paragraph ${i+1}: stable approved wording for the employment matter.`).join('\n');
  const revised=Array.from({length:27},(_,i)=>i<10
    ? `Paragraph ${i+1}: substantially reworded content not requested by the client.`
    : `Paragraph ${i+1}: stable approved wording for the employment matter.`
  ).join('\n');
  const r=validateRevisionIntegrity({
    caseBrief:{
      revision_round:2,
      revision_source_letter:source,
      revision_source_hash:sha256(source),
      client_requested_changes:'Please add the doctor note only.',
      structured_case_facts:{}
    },
    draft:revised
  });
  assert(!r.ok,'10-of-27 paragraph rewrite still passed integrity');
  assert(r.metrics.changed_line_ratio>.30,'line-change detector did not see broad rewrite');
  return `changed-line ratio ${r.metrics.changed_line_ratio}; rejected`;
});

await check('CARD17-F23','Public-service web intake branches to dedicated jurisdiction triage',()=>{
  const web=read('index.html');
  assert(/JUR_PUBLIC_SERVICE:[\s\S]{0,1200}label:\s*"Yes",\s*next:\s*"PUBLIC_SERVICE_SECTOR"/.test(web),'public-service Yes still enters ordinary START flow');
  assert(!/JUR_PUBLIC_SERVICE:[\s\S]{0,900}label:\s*"Yes",\s*next:\s*"START"/.test(web),'public-service Yes still points to START');
  for(const state of ['PUBLIC_SERVICE_SECTOR','PUBLIC_SERVICE_STATUS','PUBLIC_SERVICE_DISMISSAL_DATE','PUBLIC_SERVICE_INTERNAL_APPEAL','PUBLIC_SERVICE_NARRATIVE','PUBLIC_SERVICE_TRIAGE_END']) {
    assert(web.includes(state+':'),state+' is missing from public-service triage flow');
  }
  assert(web.includes('public_service_internal_appeal'),'internal appeal status is not captured');
  return 'public-service clients bypass ordinary private-sector classification and capture sector/status/date/appeal/context';
});

await check('CARD17-F23-ROUTE','Public-service sector maps to the correct bargaining-council family',()=>{
  const now=new Date('2026-12-03T10:00:00Z');
  const general=publicServiceRoute({public_service_sector:'GENERAL_GOVERNMENT',employment_status:'Dismissed',incident_date:'2026-11-20',public_service_internal_appeal:'Pending'},now);
  const education=publicServiceRoute({public_service_sector:'PUBLIC_EDUCATION',employment_status:'Dismissed',incident_date:'2026-11-20'},now);
  const health=publicServiceRoute({public_service_sector:'PUBLIC_HEALTH_SOCIAL'},now);
  const safety=publicServiceRoute({public_service_sector:'SAFETY_SECURITY'},now);
  const military=publicServiceRoute({public_service_sector:'SANDF',employment_status:'Dismissed',incident_date:'2026-11-20'},now);
  assert(general.route_code==='GPSSBC','general public service did not route to GPSSBC');
  assert(education.route_code==='ELRC','public education did not route to ELRC');
  assert(health.route_code==='PHSDSBC','public health/social development did not route to PHSDSBC');
  assert(safety.route_code==='SSSBC','safety/security did not route to SSSBC');
  assert(military.route_code==='SANDF_SPECIAL','SANDF was incorrectly routed through an LRA bargaining council');
  assert(general.referral?.ordinary_days===30 && general.referral.status.status==='WITHIN_WINDOW','dismissal 30-day route/deadline missing');
  assert(/internal appeal/i.test(publicServiceClientMessage(general)),'pending internal appeal warning missing');
  return 'GPSSBC / ELRC / PHSDSBC / SSSBC / SANDF special routing is deterministic; dismissal route carries 30-day warning';
});

await check('CARD17-F24/P30','Public-service evaluation cannot use undefined UUID and persists triage state',()=>{
  const ask=read('netlify/functions/ask.js');
  assert(ask.includes('function validUuid(value)'),'UUID validation missing');
  assert(ask.includes('const checkpointId = validUuid(originalFacts._checkpoint_case_id)'),'evaluation does not validate checkpoint UUID');
  assert(ask.includes("scorecard.serviceability_status === 'OUT_OF_SCOPE' ? 'jurisdiction_triage' : 'new'"),'out-of-scope cases do not persist jurisdiction_triage state');
  assert(ask.includes("scorecard.merit_band = 'NOT_ASSESSED'"),'public-service route still stores legal merit result');
  return 'invalid checkpoint IDs are ignored; OUT_OF_SCOPE/NOT_ASSESSED persisted as jurisdiction triage';
});

await check('P31','Backend failures never expose raw provider/database errors to clients',()=>{
  const ask=read('netlify/functions/ask.js');
  const web=read('index.html');
  assert(ask.includes("code: 'SERVICE_UNAVAILABLE'"),'backend does not return a structured service-unavailable code');
  assert(ask.includes('support_reference: supportReference'),'backend service error has no support reference');
  assert(!ask.includes("body: JSON.stringify({ error: error.message })"),'raw backend exception is still returned to clients');
  assert(web.includes('Justine is temporarily unable to complete your assessment'),'evaluation UI does not use safe outage wording');
  assert(!web.includes('appendMessage("An error occurred: " + data.error'),'web intake still displays raw backend errors');
  return 'raw provider/database errors stay in server logs; clients receive neutral message plus VRS support reference';
});

await check('P4-SIGNATURE','PayFast ITN signing matches PHP urlencode semantics',()=>{
  assert(encodePayfastValue("O'Neil ~ Test!") === 'O%27Neil+%7E+Test%21','PayFast encoding does not match PHP urlencode semantics');
  const passphrase='secret pass!';
  const raw='m_payment_id=JUSTINE-123&amount_gross=10.00&name_first=O%27Neil&item_name=VRS+WP+Letter&signature=placeholder';
  const signatureString=buildRawItnSignatureString(raw,passphrase);
  const expected=crypto.createHash('md5').update(signatureString).digest('hex');
  const signed=raw.replace('signature=placeholder','signature='+expected);
  assert(verifyRawItnSignature(signed,passphrase),'locally generated PayFast ITN signature did not verify');
  return 'PHP-compatible urlencode and raw-order ITN signature round-trip pass';
});

await check('P4-AUTH','PayFast callback cannot unlock without provider authentication',()=>{
  const none=providerAuthenticationResult({signatureValid:false,payfastValidationStatus:'invalid',merchantValid:true});
  const unavailable=providerAuthenticationResult({signatureValid:false,payfastValidationStatus:'error',merchantValid:true});
  const server=providerAuthenticationResult({signatureValid:false,payfastValidationStatus:'valid',merchantValid:true});
  const signature=providerAuthenticationResult({signatureValid:true,payfastValidationStatus:'error',merchantValid:true});
  assert(!none.ok && none.reason==='provider_authentication_failed','invalid signature/server result did not fail closed');
  assert(!unavailable.ok && unavailable.reason==='provider_authentication_unavailable','provider outage did not hold payment');
  assert(server.ok && server.mode==='server_validated_signature_local_mismatch','valid PayFast server confirmation not accepted as provider authentication');
  assert(signature.ok && signature.mode==='signature_validated','valid local signature not accepted');
  const itn=read('netlify/functions/payfast_itn.js');
  assert(itn.includes('providerAuthenticationResult(checks)'),'ITN handler does not enforce shared provider-authentication rule');
  return 'merchant/payment identifiers alone cannot unlock; signature or PayFast server validation is required';
});

await check('P32','QA-failed paid draft remains editable with audited VRS override',()=>{
  const generator=read('netlify/functions/generate_letter-background.js');
  const release=read('netlify/functions/manage_letter_release.js');
  const admin=read('admin-workstation.html');
  assert(generator.includes("wp_quality_gate_failed: true"),'QA failure marker missing');
  assert(generator.includes("draft_letter: partA")&&generator.includes("letter_status: 'pending_review'"),'QA-failed draft is not saved into editable review');
  assert(release.includes('qa_override_reason')&&release.includes('wp_quality_gate_overridden_by'),'VRS QA override is not audited');
  assert(admin.includes('A QA override reason is required before approval.'),'admin UI does not require explicit QA override reason');
  return 'failed QA routes to editable VRS review; approval requires recorded override reason';
});

await check('L19/L13','Current dismissal authority matches the September 2025 Gazette',()=>{
  const registry=verifiedAuthoritySummary();
  assert(registry.dismissal_code_2025.title==='Code of Practice: Dismissal, 2025','wrong current dismissal Code title');
  assert(registry.dismissal_code_2025.gazette==='53294','wrong dismissal Code Gazette');
  const good=validateLegalAuthorities({
    caseBrief:{track:'UD-MISCONDUCT'},
    draft:{part_a_letter:{legal_claims:[{text:'The dismissal is challenged under LRA section 188(1), read with paragraphs 7-11 of the Code of Practice: Dismissal, 2025.'}]}}
  });
  assert(good.ok,good.defects.join(' | '));
  const old=validateLegalAuthorities({
    caseBrief:{track:'UD-MISCONDUCT'},
    draft:{part_a_letter:{legal_claims:[{text:'The dismissal is governed by Schedule 8.'}]}}
  });
  assert(!old.ok,'repealed Schedule 8 passed legal authority validation');
  return 'Gazette 53294 / Notice 3470 authority retained; Schedule 8 rejected';
});

await check('CARD07-L21','Below-threshold unpaid wage letter must identify BCEA s73A CCMA route',()=>{
  const caseBrief={
    track:'CD',
    incident_description:'I resigned after two months of unpaid salary.',
    original_client_narrative:'My employer did not pay me for two months and I resigned.',
    structured_case_facts:{gross_monthly_salary:'R18 000'}
  };
  const missing={part_a_letter:{
    opening_paragraphs:['The client records two months of unpaid salary.'],
    legal_claims:[{title:'Unpaid remuneration',text:'The amount remains owing under the BCEA.'}],
    settlement_intro:'',
    settlement_terms:[],
    conclusion_paragraphs:['We invite resolution within seven business days.']
  }};
  const bad=mandatoryDraftingDefects({draft:missing,caseBrief});
  assert(bad.some(x=>/section 73A/i.test(x)),'missing s73A route was not caught');
  const withRoute=JSON.parse(JSON.stringify(missing));
  withRoute.part_a_letter.legal_claims[0].text='The unpaid amount may be referred to the CCMA under BCEA section 73A.';
  const good=mandatoryDraftingDefects({draft:withRoute,caseBrief});
  assert(!good.some(x=>/section 73A/i.test(x)),'valid s73A CCMA route still rejected');
  const authority=validateLegalAuthorities({draft:withRoute,caseBrief});
  assert(authority.ok,authority.defects.join(' | '));
  return 'below-threshold unpaid wages require registry-backed BCEA s73A / CCMA route';
});

await check('F26','No-letter outcome is track-sensitive, not dismissal boilerplate',()=>{
  const ask=read('netlify/functions/ask.js');
  assert(ask.includes("if (track === 'CD' || employmentStatus.includes('resign'))"),'constructive/resignation no-letter branch missing');
  assert(!ask.includes("it appears your employer followed a fair process and had a valid reason for their decision"),'old dismissal boilerplate still present');
  return 'constructive dismissal/resignation gets neutral track-specific outcome';
});

const failed=results.filter(r=>!r.ok);
console.log(`\nSUMMARY: ${results.length-failed.length}/${results.length} passed; ${failed.length} failed`);
const outDir=path.join(ROOT,'artifacts','launch-blockers');
fs.mkdirSync(outDir,{recursive:true});
fs.writeFileSync(path.join(outDir,'launch-blocker-replay.json'),JSON.stringify({commit:process.env.GITHUB_SHA||null,results},null,2));
fs.writeFileSync(path.join(outDir,'launch-blocker-replay.md'),[
  '# Justine Launch-Blocker Replay','',
  `**Result:** ${failed.length?'❌':'✅'} ${results.length-failed.length}/${results.length} passed`,'',
  '| Status | Replay | Test | Evidence |','|---|---|---|---|',
  ...results.map(r=>`| ${r.ok?'✅ PASS':'❌ FAIL'} | ${r.id} | ${r.name} | ${String(r.detail).replace(/\|/g,'\\|')} |`)
].join('\n'));
if(failed.length) process.exit(1);
})().catch(e=>{console.error(e);process.exit(1);});
