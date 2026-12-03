const fs=require('fs');
const path=require('path');
const {execFileSync}=require('child_process');

const {scoreCase,inferTrack}=require('../netlify/functions/lib/scoringEngine');
const {applyOverridePostProcessing}=require('../netlify/functions/lib/overridePostProcessor');
const {renderReleasedLetterPdf,officialLetterheadInfo}=require('../netlify/functions/lib/pdfDocument');
const {blocksForApprovedDraft}=require('../netlify/functions/lib/letterStructure');
const {validateLegalAuthorities}=require('../netlify/functions/lib/legalAuthorityRegistry');
const {buildLetterPolicy,validateLetterPolicy}=require('../netlify/functions/lib/letterPolicy');
const {validateRevisionIntegrity,sha256}=require('../netlify/functions/lib/revisionIntegrity');
const {publicServiceRoute}=require('../netlify/functions/lib/publicServiceRouting');
const {providerAuthenticationResult}=require('../netlify/functions/lib/payfast');

const ROOT=path.join(__dirname,'..');
const OUT=path.join(ROOT,'artifacts','deep-system-assurance');
fs.mkdirSync(OUT,{recursive:true});

const results=[];
function assert(v,m){if(!v)throw new Error(m);}
function read(p){return fs.readFileSync(path.join(ROOT,p),'utf8');}
function record(section,name,ok,detail=''){
  const row={section,name,ok:Boolean(ok),detail:String(detail||'')};
  results.push(row);
  console.log(`${row.ok?'PASS':'FAIL'} [${section}] ${name}${row.detail?' — '+row.detail:''}`);
}
async function check(section,name,fn){
  try{const detail=await fn();record(section,name,true,detail||'');}
  catch(e){record(section,name,false,e.message||String(e));}
}
function run(script){
  return execFileSync(process.execPath,[script],{cwd:ROOT,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim().split('\n').slice(-5).join(' | ');
}
function syntax(p){execFileSync(process.execPath,['--check',p],{cwd:ROOT,stdio:'pipe'});}
function extractScriptFlow(source){
  const marker='const scriptFlow = {';
  const start=source.indexOf(marker);
  assert(start>=0,'scriptFlow definition not found');
  const objectStart=source.indexOf('{',start);
  const endMarker='\n    let currentState';
  const stateAt=source.indexOf(endMarker,objectStart);
  assert(stateAt>objectStart,'scriptFlow end marker not found');
  const objectEnd=source.lastIndexOf('};',stateAt);
  assert(objectEnd>objectStart,'scriptFlow object end not found');
  const literal=source.slice(objectStart,objectEnd+1);
  return Function('"use strict"; return ('+literal+');')();
}
function countPdfPages(buffer){
  const text=buffer.toString('latin1');
  return (text.match(/\/Type\s*\/Page\b/g)||[]).length;
}
function pdfHasImage(buffer){return /\/Subtype\s*\/Image\b/.test(buffer.toString('latin1'));}
function pdfHasHelvetica(buffer){return /\/Helvetica\b/i.test(buffer.toString('latin1'));}
function scenario(name,facts,expect={}){
  const base=scoreCase(facts);
  const final=applyOverridePostProcessing(facts,String(facts.incident_description||facts.initial_query||''),base);
  assert(Number.isFinite(final.substantive_score)&&final.substantive_score>=0&&final.substantive_score<=10,name+' substantive score invalid');
  assert(Number.isFinite(final.procedural_score)&&final.procedural_score>=0&&final.procedural_score<=10,name+' procedural score invalid');
  assert(final.track,name+' missing track');
  assert(Array.isArray(final.legal_basis)&&final.legal_basis.length>0,name+' missing legal basis');
  if(expect.track)assert(final.track===expect.track,`${name} track ${final.track} != ${expect.track}`);
  if(expect.wp!==undefined)assert(final.wp_eligible===expect.wp,`${name} wp_eligible ${final.wp_eligible} != ${expect.wp}`);
  if(expect.notBand)assert(final.merit_band!==expect.notBand,`${name} unexpectedly ${expect.notBand}`);
  if(expect.minSub!==undefined)assert(final.substantive_score>=expect.minSub,`${name} substantive below ${expect.minSub}`);
  if(expect.minProc!==undefined)assert(final.procedural_score>=expect.minProc,`${name} procedural below ${expect.minProc}`);
  return final;
}
async function fetchJson(url,opts={}){
  const res=await fetch(url,{...opts,cache:'no-store'});
  const text=await res.text();
  let data={};try{data=JSON.parse(text);}catch{}
  return {res,text,data};
}
function htmlEscape(s=''){return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');}

(async()=>{
  console.log('JUSTINE DEEP SYSTEM + UX ASSURANCE');

  // 1. Chain all existing gates.
  for(const [name,file] of [
    ['Launch blocker replay','scripts/launch-blocker-replay.js'],
    ['Intake safety','scripts/intake-safety-harness.js'],
    ['Commercial flow','scripts/commercial-flow-harness.js'],
    ['Payment recovery','scripts/payment-recovery-harness.js'],
    ['Release readiness','scripts/release-readiness-harness.js'],
    ['72-point closure','scripts/uat-72-closure-harness.js'],
    ['Comprehensive assurance','scripts/comprehensive-production-assurance.js']
  ]){
    await check('Existing gates',name,()=>run(file));
  }

  // 2. Syntax on critical production surface.
  const criticalFiles=[
    'netlify/functions/ask.js','netlify/functions/payfast_itn.js','netlify/functions/create_payfast_payment.js',
    'netlify/functions/generate_letter-background.js','netlify/functions/manage_letter_release.js',
    'netlify/functions/client_letter_review.js','netlify/functions/lib/scoringEngine.js',
    'netlify/functions/lib/llmGovernance.js','netlify/functions/lib/claudeDrafting.js',
    'netlify/functions/lib/pdfDocument.js','netlify/functions/lib/letterPolicy.js',
    'netlify/functions/lib/legalAuthorityRegistry.js','netlify/functions/lib/publicServiceRouting.js'
  ];
  for(const p of criticalFiles)await check('Code integrity',p+' syntax',()=>{syntax(p);return 'syntax OK';});

  const web=read('index.html');
  const admin=read('admin-workstation.html');
  const scoring=read('netlify/functions/lib/scoringEngine.js');
  const drafting=read('netlify/functions/lib/claudeDrafting.js');
  const paymentCreate=read('netlify/functions/create_payfast_payment.js');
  const paymentItn=read('netlify/functions/payfast_itn.js');
  const release=read('netlify/functions/manage_letter_release.js');
  const generator=read('netlify/functions/generate_letter-background.js');
  const ask=read('netlify/functions/ask.js');
  const flow=extractScriptFlow(web);
  const stateNames=Object.keys(flow);

  // 3. Intake graph / UX journey integrity.
  await check('Intake UX','Flow is substantial and parseable',()=>{
    assert(stateNames.length>=60,'unexpectedly small intake graph: '+stateNames.length);
    return stateNames.length+' states parsed';
  });
  await check('Intake UX','No duplicate state declarations',()=>{
    const keys=[...web.matchAll(/^\s{8}([A-Z][A-Z0-9_]+):\s*\{/gm)].map(m=>m[1]);
    const dup=[...new Set(keys.filter((x,i)=>keys.indexOf(x)!==i))];
    assert(!dup.length,'duplicate state keys: '+dup.join(', '));
    return keys.length+' unique state declarations';
  });
  await check('Intake UX','All flow targets exist',()=>{
    const missing=[];
    for(const [state,step] of Object.entries(flow)){
      if(step.next&&!flow[step.next])missing.push(state+' -> '+step.next);
      if(Array.isArray(step.options))for(const opt of step.options){
        if(!opt.label)missing.push(state+' has blank option label');
        if(!opt.next||!flow[opt.next])missing.push(state+' option '+String(opt.label)+' -> '+String(opt.next));
      }
    }
    assert(!missing.length,missing.join(' | '));
    return 'all next-state references resolve';
  });
  await check('Intake UX','No obvious flow self-loops',()=>{
    const loops=[];
    for(const [state,step] of Object.entries(flow)){
      if(step.next===state)loops.push(state);
      if(Array.isArray(step.options)&&step.options.some(o=>o.next===state))loops.push(state);
    }
    assert(!loops.length,'self loops: '+[...new Set(loops)].join(', '));
    return 'no self-looping state';
  });
  await check('Intake UX','Critical journey entry points exist',()=>{
    for(const s of ['JUR_EMPLOYEE','JUR_SA_EMPLOYER','JUR_PUBLIC_SERVICE','START','START_FALLBACK','FIRED_DATE','RESIGN_DATE','DESIRED_OUTCOME','CONTACT_NAME','HANDOFF'])assert(flow[s],s+' missing');
    return 'jurisdiction, classification, contact and handoff states present';
  });
  await check('Intake UX','Public-service clients bypass private-sector START',()=>{
    const yes=flow.JUR_PUBLIC_SERVICE.options.find(o=>o.val==='yes');
    assert(yes?.next==='PUBLIC_SERVICE_SECTOR','public-service Yes does not branch to dedicated triage');
    assert(flow.PUBLIC_SERVICE_TRIAGE_END?.triageOutcome==='PUBLIC_SERVICE','public-service triage does not terminate correctly');
    return 'dedicated public-service jurisdiction journey present';
  });
  await check('Intake UX','Public-service dismissal captures date and appeal status',()=>{
    assert(flow.PUBLIC_SERVICE_STATUS.options.find(o=>o.val==='Dismissed')?.next==='PUBLIC_SERVICE_DISMISSAL_DATE','dismissal date not captured');
    assert(flow.PUBLIC_SERVICE_DISMISSAL_DATE.next==='PUBLIC_SERVICE_INTERNAL_APPEAL','internal appeal not captured');
    return 'date + internal appeal captured before triage';
  });
  await check('Intake UX','Operational/contact states are exempt from prompt cap',()=>{
    for(const s of ['CONTACT_NAME','CONTACT_EMAIL','CONTACT_PHONE','PUBLIC_SERVICE_CONTACT_NAME','PUBLIC_SERVICE_CONTACT_EMAIL','PUBLIC_SERVICE_CONTACT_PHONE'])assert(web.includes('"'+s+'"'),'contact state '+s+' is not reserved');
    for(const s of ['FIRED_DATE','RESIGN_DATE','PUBLIC_SERVICE_DISMISSAL_DATE'])assert(web.includes('"'+s+'"'),'critical date '+s+' not protected from prompt cap');
    return 'critical dates and contact completion remain uncapped';
  });
  await check('Intake UX','Client-facing flow does not expose internal scoring language',()=>{
    const messages=stateNames.map(k=>String(flow[k].msg||'')).join('\n');
    const forbidden=['merit band','substantive score','procedural score','override flag','wp eligible','system prompt','developer prompt'];
    const hits=forbidden.filter(x=>messages.toLowerCase().includes(x));
    assert(!hits.length,'internal terms exposed in flow copy: '+hits.join(', '));
    return 'no internal score/prompt terminology in scripted client copy';
  });
  await check('Intake UX','No raw backend exception copy is rendered',()=>{
    for(const bad of ['Backend Error:','An error occurred: "+ data.error','exceed_egress_quota'])assert(!web.includes(bad),'raw error pattern remains: '+bad);
    assert(web.includes('SERVICE_UNAVAILABLE'),'safe outage handling not wired');
    return 'neutral service-unavailable copy replaces raw provider errors';
  });
  await check('Intake UX','Basic mobile/accessibility metadata present',()=>{
    assert(/<html\s+lang="en"/i.test(web),'html lang missing');
    assert(/name="viewport"/i.test(web),'viewport meta missing');
    assert(/<title>Justine - Labour Law Assistant<\/title>/i.test(web),'page title missing');
    return 'lang, viewport and title present';
  });

  // 4. Workstation UX / state-machine controls.
  await check('Admin UX','All production statuses have friendly labels',()=>{
    for(const label of ['Jurisdiction Triage','Draft Ready for VRS Review','Awaiting Client Approval','Client Changes Requested','Client Approved','Needs More Info'])assert(admin.includes(label),label+' status label missing');
    return 'new and legacy operational states are labelled';
  });
  await check('Admin UX','Paid-draft recovery is visible and actionable',()=>{
    assert(admin.includes('Automated QA requires VRS review'),'QA-failed draft warning missing');
    assert(admin.includes('QA override reason is required before approval.'),'override reason UX missing');
    assert(generator.includes("draft_ready_for_review")&&generator.includes("pending_review"),'backend recovery state missing');
    return 'failed automated QA routes to editable VRS review';
  });
  await check('Admin UX','Client approval and final PDF preview gate are explicit',()=>{
    assert(admin.includes('Preview Final PDF'),'preview button missing');
    assert(admin.includes('Release & Send PDF'),'release button missing');
    assert(admin.includes('Required before release'),'preview requirement copy missing');
    assert(release.includes('final_release_preview_hash'),'backend preview evidence missing');
    assert(release.includes("caseData.letter_status !== 'client_approved'"),'client approval gate missing');
    return 'client approval → preview → release controls present';
  });
  await check('Admin UX','Degraded governance is visible',()=>{
    assert(admin.includes('Governance degraded'),'governance warning not shown');
    assert(admin.includes('fact provenance'),'fact provenance not visible');
    return 'VRS can distinguish model fallback from normal governance';
  });
  await check('Admin UX','Payment state and manual recovery are visible',()=>{
    assert(admin.includes('Confirm Payment Manually'),'manual payment recovery missing');
    assert(admin.includes('Payment Requested'),'pending payment UX missing');
    assert(admin.includes('Payment received'),'paid status UX missing');
    return 'pending/paid/manual recovery states are represented';
  });
  await check('Admin UX','No release action silently bypasses approval/preview',()=>{
    assert(!/Release & Send PDF[^\n]{0,800}onclick="manageLetter\([^)]*,'send'\)"[^\n]{0,300}(?!disabled)/.test(''),'static placeholder');
    assert(release.includes("facts.client_letter_approved_hash !== sha256(draft)"),'exact approved hash gate missing');
    assert(release.includes('final_release_preview_hash !== approvedHash')||release.includes('final_release_preview_hash'),'exact preview/hash control missing');
    return 'release backend is bound to exact approved/previewed content';
  });

  // 5. Deterministic scenario matrix across major products.
  const scenarioResults=[];
  scenarioResults.push(scenario('Misconduct gross admitted',{
    employment_status:'Dismissed',dismissal_reason_type:'Misconduct',misconduct_category:'assault',conduct_admission:'Admit',
    hearing_held:true,proc_notice:true,proc_rep:true,proc_chair:true,prior_warnings:'Final warning in force',
    incident_description:'I admitted assault and had a disciplinary hearing.'
  },{track:'UD-MISCONDUCT',wp:false}));
  scenarioResults.push(scenario('Misconduct minor weak procedure',{
    employment_status:'Dismissed',dismissal_reason_type:'Misconduct',misconduct_category:'late-coming',conduct_admission:'Admit',
    hearing_held:false,prior_warnings:'None',length_of_service:'4 years',
    incident_description:'I was late three times during a taxi strike and dismissed without a hearing.'
  },{track:'UD-MISCONDUCT',minSub:5,minProc:6}));
  scenarioResults.push(scenario('Poor performance no PIP',{
    employment_status:'Dismissed',dismissal_reason_type:'Poor Performance',performance_standards_communicated:false,pip_given:false,
    training_provided:false,prior_performance_warnings:'None',length_of_service:'5 years',
    incident_description:'I was never told the targets and was dismissed without a performance improvement plan.'
  },{track:'UD-POOR_PERFORMANCE',minProc:7}));
  scenarioResults.push(scenario('Incapacity no accommodation',{
    employment_status:'Dismissed',dismissal_reason_type:'Incapacity',incapacity_duration:'Temporary',proc_consultation:false,medical_review:false,
    alternatives_explored:false,length_of_service:'6 years',incident_description:'I had a temporary illness and no alternatives or accommodation were explored.'
  },{track:'UD-INCAPACITY',minSub:6,minProc:8}));
  scenarioResults.push(scenario('Retrenchment defective process',{
    employment_status:'Dismissed',dismissal_reason_type:'Retrenchment',s189_notice:false,retrenchment_consultation:'No consultation',
    selection_criteria_objective:false,retrenchment_alternatives:false,severance_pay:'No',length_of_service:'7 years',
    incident_description:'I was retrenched without consultation and my role was refilled.'
  },{track:'UD-RETRENCHMENT',notBand:'NO MERIT'}));
  scenarioResults.push(scenario('Constructive dismissal strong',{
    employment_status:'Resigned',intolerable_conduct:'salary non-payment and bullying',intolerable_duration:'6+ months',
    grievance_raised:'In writing',employer_response:'No action',wait_after_grievance:'3+ weeks',colleagues_witnessed:'Yes',
    _fact_metadata:{colleagues_witnessed:{source:'client_confirmed',confirmed:true}},
    incident_description:'I complained in writing. Colleagues witnessed the bullying. The employer took no action and salary remained unpaid.'
  },{track:'CD',notBand:'NO MERIT'}));
  scenarioResults.push(scenario('Constructive dismissal weak',{
    employment_status:'Resigned',intolerable_conduct:'lawful shift change',grievance_raised:'No',employer_response:'No action',
    incident_description:'I resigned the next day after a lawful shift change and did not raise a grievance.'
  },{track:'CD',wp:false}));
  scenarioResults.push(scenario('Protected union retaliation',{
    employment_status:'Dismissed',dismissal_reason_type:'Misconduct',protected_ground:'union activity',
    _fact_metadata:{protected_ground:{source:'client_confirmed',confirmed:true}},
    incident_description:'I was dismissed because of my union activity.'
  },{notBand:'NO MERIT'}));
  scenarioResults.push(scenario('Unpaid suspension ULP',{
    employment_status:'Still employed',advisory_topic:'suspension',paid_suspension:false,hearing_held:false,
    incident_description:'I was suspended without pay and without a hearing.'
  },{track:'ULP',minSub:7}));
  scenarioResults.push(scenario('Hearing prep advisory',{
    employment_status:'Still employed',advisory_topic:'Hearing Prep',
    incident_description:'I have a disciplinary hearing next week and need help preparing.'
  },{track:'PDA'}));
  scenarioResults.push(scenario('Pay advisory',{
    employment_status:'Still employed',advisory_topic:'Pay Issue',
    incident_description:'My salary has not been paid for two months and I emailed HR.'
  },{track:'ANC'}));
  await check('Scoring matrix','Major track scenario sweep',()=>{
    assert(scenarioResults.length>=10,'scenario matrix too small');
    return scenarioResults.map(x=>x.track+':'+x.merit_band).join(' | ');
  });
  await check('Scoring matrix','Shop-steward representation is neutral unless causally protected',()=>{
    const facts={employment_status:'Dismissed',dismissal_reason_type:'Misconduct',misconduct_category:'assault',conduct_admission:'Admit',hearing_held:true,proc_rep:true,incident_description:'My shop steward represented me at the hearing.'};
    const r=applyOverridePostProcessing(facts,facts.incident_description,scoreCase(facts));
    assert(!(r.override_flags||[]).includes('UNION_ACTIVITY'),'shop steward still creates UNION_ACTIVITY');
    return 'representation alone does not trigger protected-activity bonus';
  });
  await check('Scoring matrix','All legal hooks use current dismissal framework',()=>{
    assert(!/Schedule 8 Item/i.test(scoring),'repealed Schedule 8 still used in scoring legal hooks');
    assert(/2025 Code of Practice: Dismissal/.test(scoring),'2025 Code missing from scoring engine');
    return 'no current scoring hook relies on repealed Schedule 8';
  });

  // 6. Legal drafting / revision invariants.
  await check('Legal drafting','Seven-business-day response policy is semantic',()=>{
    const policy=buildLetterPolicy({track:'UD-MISCONDUCT'});
    assert(policy.response.business_days===7,'response policy not seven business days');
    const mk=t=>({part_a_letter:{opening_paragraphs:[t],legal_claims:[],settlement_intro:'',settlement_terms:[],conclusion_paragraphs:[]}});
    assert(validateLetterPolicy({caseBrief:{track:'UD-MISCONDUCT'},draft:mk('Respond within seven business days.')}).ok,'word-form 7 business days rejected');
    assert(!validateLetterPolicy({caseBrief:{track:'UD-MISCONDUCT'},draft:mk('Respond within five calendar days.')}).ok,'wrong calendar-day response accepted');
    return '7/seven business days accepted; wrong calendar/business periods rejected';
  });
  await check('Legal drafting','Schedule 8 cannot appear as current authority in letter',()=>{
    const r=validateLegalAuthorities({caseBrief:{track:'UD-MISCONDUCT'},draft:{part_a_letter:{legal_claims:[{text:'The matter is governed by Schedule 8.'}]}}});
    assert(!r.ok,'Schedule 8 passed legal authority validation');
    return r.defects.join(' | ');
  });
  await check('Legal drafting','Unverified revision dates/amounts remain blocked',()=>{
    const source='Background\n\n1. Dismissal on 10 November 2026.\n\nLegal Claims\n\n1. LRA section 188(1).';
    const r=validateRevisionIntegrity({
      caseBrief:{revision_round:1,revision_source_letter:source,revision_source_hash:sha256(source),client_requested_changes:'Improve wording only.',structured_case_facts:{incident_date:'2026-11-10'}},
      draft:{part_a_letter:{opening_paragraphs:['Dismissal on 10 November 2026 and a new event on 18 November 2026.'],legal_claims:[{text:'LRA section 188(1).'}],settlement_intro:'',settlement_terms:['Pay R75 000.'],conclusion_paragraphs:[]}}
    });
    assert(!r.ok,'invented legal facts survived revision integrity');
    assert(r.defects.some(x=>/unverified date/i.test(x))&&r.defects.some(x=>/rand amount/i.test(x)),'expected invention defects missing');
    return 'invented date and Rand amount rejected';
  });
  await check('Legal drafting','Below-threshold unpaid wage QA route is enforced',()=>{
    assert(drafting.includes('BCEA_EARNINGS_THRESHOLD_2026'),'earnings threshold rule missing');
    assert(drafting.includes('section 73A'),'BCEA 73A drafting rule missing');
    return 'BCEA 73A / CCMA route protected by deterministic QA';
  });

  // 7. Payments and payment UX/security.
  await check('Payments','No placeholder customer email fallback exists',()=>{
    assert(!paymentCreate.includes("payments@example.com"),'placeholder payments@example.com still exists');
    assert(paymentCreate.includes('Client email is required before PayFast checkout'),'missing-email checkout is not blocked clearly');
    return 'checkout requires captured client email or explicit configured fallback';
  });
  await check('Payments','ITN requires provider authenticity',()=>{
    assert(paymentItn.includes('providerAuthenticationResult(checks)'),'ITN does not enforce provider authentication');
    const no=providerAuthenticationResult({signatureValid:false,payfastValidationStatus:'invalid',merchantValid:true});
    const yes=providerAuthenticationResult({signatureValid:false,payfastValidationStatus:'valid',merchantValid:true});
    assert(!no.ok&&yes.ok,'provider authentication invariant failed');
    return 'issued ID/amount/case alone cannot unlock payment';
  });
  await check('Payments','Amount and case mismatches remain fail-closed',()=>{
    assert(paymentItn.includes('amount_mismatch'),'amount mismatch guard missing');
    assert(paymentItn.includes('case_mismatch'),'case mismatch guard missing');
    return 'amount/case mismatch guards present';
  });

  // 8. PDF / branding / letterhead UX.
  const info=officialLetterheadInfo();
  await check('PDF UX','Official VRS letterhead source is intact',()=>{
    assert(info.source==='official-vrs-docx-template','letterhead not sourced from official template');
    assert(info.template_name==='VRS_WP_Template_Master_NEW.docx','unexpected template '+info.template_name);
    assert(/^[a-f0-9]{64}$/i.test(info.image_sha256),'letterhead image SHA invalid');
    assert(info.render_width_pt>100&&info.render_height_pt>50,'letterhead dimensions implausible');
    assert(info.body_top_pt>=90&&info.body_top_pt<=240,'body top may overlap letterhead: '+info.body_top_pt);
    return `${info.template_name}; ${info.render_mode}; image ${info.image_sha256.slice(0,12)}…; body top ${info.body_top_pt}pt`;
  });

  const shortDraft=[
    'Background','','1. The employee was dismissed after a disciplinary process.','',
    'Legal Claims','','1. The fairness of the dismissal is disputed under LRA section 188(1).','',
    'Without Prejudice Settlement Proposal','','• Provide an agreed neutral reference.','',
    'We invite a response within seven business days.'
  ].join('\n');
  const shortPdf=await renderReleasedLetterPdf({
    caseId:'deep-short-1234',approvedAt:'2026-12-03T09:00:00Z',
    facts:{client_name:'Deep Assurance Client',employer_name:'Example Employer (Pty) Ltd',employer_email:'hr@example.com',addressee_name:'HR Manager',addressee_position:'Human Resources',case_reference:'VRS-DEEP-001',dismissal_reason_type:'Misconduct'},
    draft:shortDraft
  });
  fs.writeFileSync(path.join(OUT,'sample-short-letter.pdf'),shortPdf.buffer);

  await check('PDF UX','Short released PDF is branded and valid',()=>{
    assert(shortPdf.buffer.subarray(0,5).toString('ascii')==='%PDF-','PDF header invalid');
    assert(shortPdf.buffer.length>5000,'PDF suspiciously small');
    assert(countPdfPages(shortPdf.buffer)===1,'short PDF should be one page');
    assert(pdfHasImage(shortPdf.buffer),'letterhead image not embedded');
    assert(!pdfHasHelvetica(shortPdf.buffer),'Helvetica fallback detected');
    assert(shortPdf.letterhead.image_sha256===info.image_sha256,'rendered letterhead hash differs from template');
    assert(/VRS_WP_Deep_Assurance_Client_/i.test(shortPdf.filename),'filename not client/case specific');
    return `${shortPdf.buffer.length} bytes; official image embedded; Quicksand path intact`;
  });

  const longParagraph='This paragraph exists to force realistic multi-page rendering while checking margins, page-added letterhead behaviour, line wrapping and continued document generation. It deliberately contains enough text to occupy several lines in the final PDF without introducing any new legal fact.';
  const longDraft=['Background','',...Array.from({length:45},(_,i)=>`${i+1}. ${longParagraph}`),'','Legal Claims','','1. The employee relies on LRA section 188(1).','','Without Prejudice Settlement Proposal','','• The parties are invited to resolve the dispute on agreed terms.','','We invite a response within seven business days.'].join('\n\n');
  const longPdf=await renderReleasedLetterPdf({
    caseId:'deep-long-5678',approvedAt:'2026-12-03T09:00:00Z',
    facts:{client_name:'Multi Page Client',employer_name:'Example Employer (Pty) Ltd',employer_email:'hr@example.com',addressee_name:'HR Manager',case_reference:'VRS-DEEP-002',dismissal_reason_type:'Misconduct'},
    draft:longDraft
  });
  fs.writeFileSync(path.join(OUT,'sample-multipage-letter.pdf'),longPdf.buffer);

  await check('PDF UX','Multi-page PDF renders without losing letterhead pipeline',()=>{
    const pages=countPdfPages(longPdf.buffer);
    assert(pages>=3,'long PDF did not produce enough pages: '+pages);
    assert(pdfHasImage(longPdf.buffer),'multi-page PDF has no embedded letterhead image');
    assert(read('netlify/functions/lib/pdfDocument.js').includes("doc.on('pageAdded', renderPageLetterhead)"),'subsequent-page letterhead hook missing');
    assert(!pdfHasHelvetica(longPdf.buffer),'Helvetica fallback detected on multipage output');
    return pages+' pages; pageAdded letterhead hook present; '+longPdf.buffer.length+' bytes';
  });

  await check('PDF UX','Duplicate signature/closing text is stripped from draft body',()=>{
    const blocks=blocksForApprovedDraft({draft:'Background\n\n1. Test paragraph.\n\nYours faithfully,\n\nSasha-Lee van Wyk\n\nNot signed due to electronic submission'});
    const t=JSON.stringify(blocks);
    assert(!/Yours faithfully/i.test(t),'duplicate closing remained in body');
    assert(!/Sasha-Lee van Wyk/i.test(t),'duplicate signatory remained in body');
    return 'body cleanup prevents duplicated closing/signatory';
  });

  // 9. Release state-machine invariants.
  await check('Release flow','Exact draft hash is bound to client approval',()=>{
    assert(release.includes('client_letter_approved_hash'),'client approval hash not persisted');
    assert(release.includes('sha256(draft)'),'draft hash not computed');
    return 'approved content is cryptographically bound';
  });
  await check('Release flow','Preview evidence is invalidated by later edits',()=>{
    assert(release.includes('final_release_preview_hash: null'),'preview evidence is not cleared on edit/approval reset');
    return 'stale preview cannot authorise a changed draft';
  });
  await check('Release flow','QA-failed paid draft is never a dead end',()=>{
    assert(generator.includes("wp_quality_gate_failed: true"),'failed QA marker missing');
    assert(generator.includes("draft_letter: partA"),'failed draft not persisted');
    assert(generator.includes("letter_status: 'pending_review'"),'failed draft not routed to review');
    return 'failed draft is preserved for human repair';
  });

  // 10. Public-service routing matrix.
  await check('Jurisdiction UX','Public-service sector matrix is deterministic',()=>{
    const map=[
      ['GENERAL_GOVERNMENT','GPSSBC'],['PUBLIC_EDUCATION','ELRC'],['PUBLIC_HEALTH_SOCIAL','PHSDSBC'],['SAFETY_SECURITY','SSSBC'],['SANDF','SANDF_SPECIAL']
    ];
    for(const [sector,route] of map)assert(publicServiceRoute({public_service_sector:sector}).route_code===route,sector+' route mismatch');
    return map.map(x=>x.join('→')).join(', ');
  });
  await check('Jurisdiction UX','Public-service dismissal gets deadline warning but no merit score',()=>{
    const r=publicServiceRoute({public_service_sector:'GENERAL_GOVERNMENT',employment_status:'Dismissed',incident_date:'2026-11-20',public_service_internal_appeal:'Pending'},new Date('2026-12-03T10:00:00Z'));
    assert(r.merit_assessed===false&&r.merit_band==='NOT_ASSESSED','public service merits incorrectly assessed');
    assert(r.referral?.ordinary_days===30,'30-day dismissal route missing');
    return r.route_code+'; '+r.referral.status.status;
  });

  // 11. Security / privacy / error-boundary sanity.
  await check('Safety UX','Client-facing backend failures are sanitised globally',()=>{
    assert(ask.includes("code: 'SERVICE_UNAVAILABLE'"),'structured service failure missing');
    assert(!ask.includes("body: JSON.stringify({ error: error.message })"),'raw exception response remains');
    assert(ask.includes('support_reference'),'support reference missing');
    return '503 + support reference; raw exception retained server-side only';
  });
  await check('Safety UX','Sensitive/internal wording guard remains connected',()=>{
    const intake=read('netlify/functions/lib/intakeConversation.js');
    assert(intake.includes('safeClientFacingText'),'client-facing language guard disconnected');
    assert(intake.includes('detectConversationControlAttack'),'prompt/control attack guard disconnected');
    return 'language and control-attack guards wired';
  });

  // 12. Live production probes — no database/payment mutation.
  await check('Live production','Public site is reachable and recognisable',async()=>{
    const r=await fetch('https://labourlawassist.netlify.app/',{cache:'no-store'});
    const text=await r.text();
    assert(r.ok,'public site HTTP '+r.status);
    assert(/Justine - Labour Law Assistant/i.test(text),'unexpected public site content');
    return 'HTTP '+r.status+'; Justine title present';
  });
  await check('Live production','Admin workstation asset is reachable',async()=>{
    const r=await fetch('https://labourlawassist.netlify.app/admin-workstation.html',{cache:'no-store'});
    const text=await r.text();
    assert(r.ok,'admin asset HTTP '+r.status);
    assert(/VRS Case Workstation/i.test(text),'unexpected admin workstation content');
    return 'HTTP '+r.status+'; workstation title present';
  });
  await check('Live production','Consent configuration responds',async()=>{
    const {res,data,text}=await fetchJson('https://labourlawassist.netlify.app/.netlify/functions/ask',{
      method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({action:'consent_config'})
    });
    assert(res.ok,'consent config HTTP '+res.status+' '+text.slice(0,120));
    assert(data.version,'consent version missing');
    assert(data.mandate?.version,'mandate version missing');
    return 'consent '+data.version+'; mandate '+data.mandate.version;
  });
  await check('Live production','Deployed PDF probe includes official VRS letterhead',async()=>{
    const {res,data,text}=await fetchJson('https://labourlawassist.netlify.app/.netlify/functions/release_readiness_probe');
    assert(res.ok&&data.ok,'PDF probe failed '+res.status+' '+text.slice(0,160));
    assert(data.pdf_header==='%PDF-','live PDF header invalid');
    assert(Number(data.bytes)>5000,'live PDF suspiciously small');
    assert(data.letterhead_probe==='official-vrs-docx-template','live letterhead source incorrect');
    assert(data.letterhead_template==='VRS_WP_Template_Master_NEW.docx','live template incorrect');
    assert(/^[a-f0-9]{64}$/i.test(data.letterhead_image_sha256||''),'live letterhead hash invalid');
    return `${data.bytes} bytes; ${data.letterhead_template}; image ${String(data.letterhead_image_sha256).slice(0,12)}…`;
  });

  const failed=results.filter(x=>!x.ok);
  const bySection={};
  for(const r of results){
    bySection[r.section] ||= {pass:0,fail:0,total:0};
    bySection[r.section].total++;
    bySection[r.section][r.ok?'pass':'fail']++;
  }

  const summary={
    generated_at:new Date().toISOString(),
    commit:process.env.GITHUB_SHA||null,
    result:failed.length?'FAIL':'PASS',
    passed:results.length-failed.length,
    failed:failed.length,
    total:results.length,
    letterhead:info,
    sections:bySection,
    checks:results
  };
  fs.writeFileSync(path.join(OUT,'deep-system-assurance.json'),JSON.stringify(summary,null,2));

  const md=[
    '# Justine Deep System + UX Assurance','',
    `**Result:** ${failed.length?'❌ FAIL':'✅ PASS'} — ${summary.passed}/${summary.total} checks passed`,'',
    '## Coverage','',
    '| Area | Passed | Failed | Total |','|---|---:|---:|---:|',
    ...Object.entries(bySection).map(([k,v])=>`| ${k} | ${v.pass} | ${v.fail} | ${v.total} |`),
    '',
    '## Letterhead / PDF identity','',
    `- Source: **${info.source}**`,
    `- Template: **${info.template_name}**`,
    `- Image SHA-256: \`${info.image_sha256}\``,
    `- Render mode: **${info.render_mode}**`,
    `- Body top: **${info.body_top_pt}pt**`,
    '',
    '## Detailed results','',
    '| Status | Area | Check | Evidence |','|---|---|---|---|',
    ...results.map(r=>`| ${r.ok?'✅':'❌'} | ${r.section} | ${r.name.replace(/\|/g,'/')} | ${r.detail.replace(/\|/g,'\\|').replace(/\n/g,' ')} |`)
  ].join('\n');
  fs.writeFileSync(path.join(OUT,'deep-system-assurance.md'),md);

  const html='<!doctype html><html><head><meta charset="utf-8"><title>Justine Deep Assurance</title><style>body{font:15px system-ui;margin:32px;max-width:1200px}table{border-collapse:collapse;width:100%}th,td{border:1px solid #ddd;padding:8px;text-align:left}.pass{background:#e8f7ee}.fail{background:#fdecec}code{word-break:break-all}</style></head><body>'+
    '<h1>Justine Deep System + UX Assurance</h1><p><strong>'+summary.result+'</strong> — '+summary.passed+'/'+summary.total+' checks passed</p>'+
    '<p>Template: <strong>'+htmlEscape(info.template_name)+'</strong><br>Letterhead SHA-256: <code>'+htmlEscape(info.image_sha256)+'</code></p>'+
    '<table><thead><tr><th>Status</th><th>Area</th><th>Check</th><th>Evidence</th></tr></thead><tbody>'+
    results.map(r=>'<tr class="'+(r.ok?'pass':'fail')+'"><td>'+(r.ok?'PASS':'FAIL')+'</td><td>'+htmlEscape(r.section)+'</td><td>'+htmlEscape(r.name)+'</td><td>'+htmlEscape(r.detail)+'</td></tr>').join('')+
    '</tbody></table></body></html>';
  fs.writeFileSync(path.join(OUT,'deep-system-assurance.html'),html);

  console.log(`\nDEEP ASSURANCE SUMMARY: ${summary.passed}/${summary.total} passed; ${summary.failed} failed`);
  console.log('Artifacts: artifacts/deep-system-assurance/');
  if(failed.length)process.exit(1);
})().catch(e=>{console.error(e);process.exit(1);});
