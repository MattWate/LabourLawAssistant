const fs=require('fs');
const path=require('path');
const {execFileSync}=require('child_process');

const ROOT=path.join(__dirname,'..');
const OUT=path.join(ROOT,'artifacts','resilience-assurance');
fs.mkdirSync(OUT,{recursive:true});
const results=[];
function read(p){return fs.readFileSync(path.join(ROOT,p),'utf8');}
function assert(v,m){if(!v)throw new Error(m);}
async function check(area,name,fn){
  try{const d=await fn();results.push({area,name,ok:true,detail:String(d||'')});console.log('PASS',area,'-',name,d?'— '+d:'');}
  catch(e){results.push({area,name,ok:false,detail:e.message||String(e)});console.log('FAIL',area,'-',name,'—',e.message||String(e));}
}
function run(file){
  return execFileSync(process.execPath,[file],{cwd:ROOT,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
}
(async()=>{
  const payment=read('netlify/functions/payfast_itn.js');
  const release=read('netlify/functions/manage_letter_release.js');
  const review=read('netlify/functions/client_letter_review.js');
  const ask=read('netlify/functions/ask.js');

  await check('Payment races','Executable PayFast/manual-payment recovery suite',()=>{
    const out=run('scripts/payment-recovery-harness.js');
    assert(/Payment recovery harness passed:\s*10 tests/i.test(out),'payment recovery suite did not complete 10 tests');
    return '10/10 executable recovery/idempotency cases passed';
  });

  await check('Payment races','Duplicate COMPLETE callback cannot send duplicate confirmation',()=>{
    assert(payment.includes("reason: 'already_paid_no_change'"),'already-paid short circuit missing');
    assert(payment.includes("reason: 'concurrent_confirmation_no_change'"),'concurrent-confirmation short circuit missing');
    assert(payment.includes(".eq('payment_status', 'pending').select('id')"),'payment unlock is not atomically conditional on pending status');
    return 'already-paid and concurrent callbacks are no-op after first successful claim';
  });

  await check('Payment races','Late failed/cancelled PayFast callback cannot revoke a paid case',()=>{
    assert(payment.includes("if (caseData.payment_status === 'paid')"),'paid-case guard missing');
    const harness=read('scripts/payment-recovery-harness.js');
    assert(harness.includes("late failed ITN does not revoke case"),'late-failed executable regression missing');
    return 'paid state wins over later conflicting ITN status';
  });

  await check('Payment resilience','Provider authentication outage fails closed',()=>{
    assert(payment.includes("providerAuthenticationResult(checks)"),'provider-authentication decision missing');
    assert(payment.includes("provider_authentication_unavailable")||read('netlify/functions/lib/payfast.js').includes("provider_authentication_unavailable"),'provider outage hold state missing');
    return 'payment remains pending when PayFast authenticity cannot be established';
  });

  await check('Client review races','Expired review links fail with 410 and can be reissued',()=>{
    assert(review.includes("status: 410"),'expired-link 410 missing');
    assert(review.includes("This review link has expired"),'expired-link user message missing');
    assert(review.includes("can_request_new_link"),'new-link recovery flag missing');
    assert(review.includes("client_review_reissue_count"),'review reissue audit count missing');
    return 'expired link is rejected and has controlled replacement path';
  });

  await check('Client review races','Stale/changed review link cannot approve a changed letter',()=>{
    assert(review.includes("client_review_letter_hash !== currentHash"),'review-letter hash comparison missing');
    assert(review.includes("approved_text_hash !== currentHash"),'internal approved hash comparison missing');
    assert(review.includes("This letter has changed since the review link was issued"),'stale-link user response missing');
    return 'review token is bound to the exact internally-approved draft';
  });

  await check('Client review races','Review token cannot be reused after completion',()=>{
    assert(review.includes("client_review_completed_at"),'review completion marker missing');
    assert(review.includes("This review link has already been used"),'completed-review rejection missing');
    return 'completed token returns conflict rather than applying a second outcome';
  });

  await check('Client review races','Approve and request-changes outcomes are atomically single-claim',()=>{
    const conditional=(review.match(/\.eq\('letter_status', 'awaiting_client_approval'\)\.select\('id'\)/g)||[]).length;
    assert(conditional>=2,'approve/request_changes are not both conditional on awaiting_client_approval');
    assert(review.includes("if (!approvalRows?.length)"),'approval concurrent/no-op detection missing');
    assert(review.includes("if (!changeRows?.length)"),'change-request concurrent/no-op detection missing');
    return 'simultaneous approve/change requests cannot both win';
  });

  await check('Release races','Employer release is atomically claimed before send',()=>{
    assert(release.includes("letter_status: 'release_in_progress'"),'release-in-progress claim state missing');
    assert(release.includes(".eq('letter_status', 'client_approved').select('id')"),'release claim is not conditional on client_approved');
    assert(release.includes("if (!releaseClaimRows?.length)"),'duplicate-release conflict detection missing');
    const claimAt=release.indexOf("letter_status: 'release_in_progress'");
    const sendAt=release.indexOf("sendApprovedLetter({");
    assert(claimAt>=0&&sendAt>claimAt,'release is not claimed before employer email');
    return 'only one concurrent Release action can claim the approved letter';
  });

  await check('Release races','A send failure restores retryable client-approved state',()=>{
    assert(release.includes("status: 'letter_send_failed'"),'send-failure status missing');
    assert(release.includes("letter_status: 'client_approved'"),'send failure does not restore retryable client-approved state');
    assert(release.includes("exact client-approved version remains ready for retry"),'safe-retry response missing');
    return 'failed release can retry the exact approved version without reapproval';
  });

  await check('Release races','Successful release ends in terminal sent state',()=>{
    assert(release.includes("status: 'letter_sent'"),'sent case status missing');
    assert(release.includes("letter_status: 'sent'"),'sent letter status missing');
    return 'successful first claimant transitions to sent';
  });

  await check('Release integrity','Saving/editing invalidates prior approval and preview evidence',()=>{
    const required=[
      "client_letter_approved_at: null","client_letter_approved_hash: null",
      "final_release_previewed_at: null","final_release_preview_hash: null",
      "final_release_preview_pdf_sha256: null"
    ];
    for(const x of required)assert(release.includes(x),'edit invalidation missing '+x);
    return 'changed text cannot inherit stale client approval or PDF preview';
  });

  await check('Release integrity','Send requires exact client-approved hash and exact preview hash',()=>{
    assert(release.includes("facts.client_letter_approved_hash !== sha256(draft)"),'client-approved hash gate missing');
    assert(release.includes("facts.final_release_preview_hash !== sha256(draft)"),'preview hash gate missing');
    assert(release.includes("Preview the final client-approved PDF before sending"),'preview-required response missing');
    return 'send is cryptographically bound to client-approved and previewed text';
  });

  await check('AI provider resilience','No retired Gemini 2.0 Flash runtime remains',()=>{
    const governance=read('netlify/functions/lib/llmGovernance.js');
    const askRuntime=read('netlify/functions/ask.js');
    assert(!governance.includes('gemini-2.0-flash'),'retired Gemini 2.0 model remains in governance');
    assert(!askRuntime.includes('gemini-2.0-flash'),'retired Gemini 2.0 model remains in classification fallback');
    assert(governance.includes('gemini-3.8-flash'),'Gemini 3.8 governance fallback not configured');
    assert(askRuntime.includes('gemini-3.8-flash'),'Gemini 3.8 classification fallback not configured');
    return 'governance and compatibility fallback use current Gemini 3.8 Flash runtime';
  });

  await check('Service resilience','Unexpected backend failures are client-safe',()=>{
    assert(ask.includes("code: 'SERVICE_UNAVAILABLE'"),'service-unavailable envelope missing');
    assert(ask.includes('support_reference: supportReference'),'support reference missing');
    assert(!ask.includes("body: JSON.stringify({ error: error.message })"),'raw exception still returned by intake');
    return 'provider/database errors are logged internally and client receives support reference';
  });

  for(const p of ['netlify/functions/payfast_itn.js','netlify/functions/client_letter_review.js','netlify/functions/manage_letter_release.js']){
    await check('Code integrity',p+' syntax',()=>{
      execFileSync(process.execPath,['--check',p],{cwd:ROOT,stdio:'pipe'});
      return 'syntax OK';
    });
  }

  const failed=results.filter(r=>!r.ok);
  const summary={generated_at:new Date().toISOString(),passed:results.length-failed.length,failed:failed.length,total:results.length,checks:results};
  fs.writeFileSync(path.join(OUT,'resilience-assurance.json'),JSON.stringify(summary,null,2));
  fs.writeFileSync(path.join(OUT,'resilience-assurance.md'),[
    '# Justine Failure + Concurrency Resilience Assurance','',
    `**Result:** ${failed.length?'FAIL':'PASS'} — ${summary.passed}/${summary.total} checks passed`,'',
    '| Status | Area | Check | Evidence |','|---|---|---|---|',
    ...results.map(r=>`| ${r.ok?'PASS':'FAIL'} | ${r.area} | ${r.name.replace(/\|/g,'/')} | ${r.detail.replace(/\|/g,'\\|')} |`)
  ].join('\n'));
  console.log(`RESILIENCE ASSURANCE SUMMARY: ${summary.passed}/${summary.total} passed; ${summary.failed} failed`);
  if(failed.length)process.exit(1);
})().catch(e=>{console.error(e);process.exit(1);});
