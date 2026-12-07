const fs=require('fs');
const path=require('path');
const {chromium}=require('playwright');

const BASE=process.env.JUSTINE_BASE_URL||'https://labourlawassist.netlify.app';
const OUT=path.join(__dirname,'..','artifacts','humanlike-assurance');
fs.mkdirSync(OUT,{recursive:true});
const results=[];

function rec(name,ok,detail=''){results.push({name,ok,detail:String(detail||'')});console.log(ok?'PASS':'FAIL',name,detail?'— '+detail:'');}
async function check(name,fn){try{const d=await fn();rec(name,true,d||'');}catch(e){rec(name,false,e.message||String(e));}}
async function consent(page){
  await page.goto(BASE,{waitUntil:'domcontentloaded',timeout:30000});
  await page.locator('#consent-continue').waitFor({state:'visible',timeout:15000});
  await page.locator('#consent-terms').check();
  await page.locator('#consent-sensitive').check();
  await page.locator('#consent-continue').click();
  await page.getByText('To start, are you employed by the company', {exact:false}).waitFor({state:'visible',timeout:10000});
}
async function clickCurrent(page,label){
  const btn=page.locator('#button-input-container button').filter({hasText:label}).first();
  await btn.waitFor({state:'visible',timeout:10000});
  await btn.click();
}
async function typeCurrent(page,value){
  const input=page.locator('#user-input');
  await input.waitFor({state:'visible',timeout:10000});
  await input.fill(value);
  await page.locator('#send-btn').click();
}
async function screenshot(page,name){
  await page.screenshot({path:path.join(OUT,name),fullPage:true});
}
function noHorizontalOverflow(page){
  return page.evaluate(()=>({
    bodyScroll:document.body.scrollWidth,
    bodyClient:document.body.clientWidth,
    appScroll:document.querySelector('.app-container')?.scrollWidth||0,
    appClient:document.querySelector('.app-container')?.clientWidth||0
  }));
}
async function noRawErrors(page){
  const txt=(await page.locator('#chat-history').innerText()).toLowerCase();
  const forbidden=['backend error:','exceed_egress_quota','invalid input syntax for type uuid','syntaxerror','stack trace'];
  const hit=forbidden.find(x=>txt.includes(x));
  if(hit)throw new Error('raw error exposed: '+hit);
}

(async()=>{
  const browser=await chromium.launch({headless:true});
  try{
    // Desktop consent + private-sector entry.
    await check('Desktop consent and private-sector navigation',async()=>{
      const page=await browser.newPage({viewport:{width:1440,height:1000}});
      const errors=[]; page.on('pageerror',e=>errors.push(e.message));
      await consent(page);
      await clickCurrent(page,'Yes');
      await page.getByText('Does your employer operate or do business in South Africa?',{exact:false}).waitFor();
      await clickCurrent(page,'Yes');
      await page.getByText('Do you work for a government department or the public service',{exact:false}).waitFor();
      await clickCurrent(page,'No');
      await page.getByText('Now please tell me what has happened at work',{exact:false}).waitFor();
      await screenshot(page,'desktop-private-sector-entry.png');
      await noRawErrors(page);
      if(errors.length)throw new Error('page JS errors: '+errors.join(' | '));
      await page.close();
      return 'consent → employee → SA employer → private sector → free-text intake';
    });

    // Contractor deflection: completely browser driven, no case write.
    await check('Contractor jurisdiction deflection has no dead end',async()=>{
      const page=await browser.newPage({viewport:{width:1280,height:900}});
      await consent(page);
      await clickCurrent(page,'No');
      await page.getByText('Does someone tell you when to start work',{exact:false}).waitFor();
      await clickCurrent(page,'No');
      await page.waitForTimeout(700);
      const txt=await page.locator('#chat-history').innerText();
      if(!/contract|VRS|employee|employment/i.test(txt))throw new Error('contractor deflection copy not rendered');
      await noRawErrors(page);
      await screenshot(page,'contractor-deflection.png');
      await page.close();
      return 'contractor branch renders safely and terminates without spinner/error';
    });

    // Public service route — stop before contact details/end so no production case is inserted.
    await check('Public-service browser route captures sector, status, date and appeal',async()=>{
      const page=await browser.newPage({viewport:{width:1365,height:900}});
      await consent(page);
      await clickCurrent(page,'Yes');
      await clickCurrent(page,'Yes');
      await clickCurrent(page,'Yes');
      await page.getByText('Which public-service sector best describes your employer?',{exact:false}).waitFor();
      await clickCurrent(page,'Public education / school');
      await page.getByText('What is your current employment situation?',{exact:false}).waitFor();
      await clickCurrent(page,'I was dismissed');
      await page.getByText('What was the exact date of your dismissal?',{exact:false}).waitFor();
      await typeCurrent(page,'2026-11-20');
      await page.getByText('Is an internal appeal or review currently pending?',{exact:false}).waitFor();
      await clickCurrent(page,'Yes, it is pending');
      await page.getByText('Briefly tell us what happened',{exact:false}).waitFor();
      await typeCurrent(page,'I am a public-school employee. I was dismissed after a disciplinary process and my internal appeal is still pending.');
      await page.getByText('What is your full name?',{exact:false}).waitFor();
      await noRawErrors(page);
      await screenshot(page,'public-service-before-contact.png');
      await page.close();
      return 'ELRC/public-service path reaches contact stage without entering private-sector questions or persisting a case';
    });

    // Real live AI classification through the actual browser.
    await check('Live conversational classification returns a usable next step',async()=>{
      const page=await browser.newPage({viewport:{width:1440,height:1000}});
      await consent(page);
      await clickCurrent(page,'Yes');
      await clickCurrent(page,'Yes');
      await clickCurrent(page,'No');
      await page.getByText('Now please tell me what has happened at work',{exact:false}).waitFor();
      const before=await page.locator('#chat-history .bot-row').count();
      await typeCurrent(page,'I was dismissed for alleged misconduct after an assault allegation. I admitted the incident, I had a hearing, and my shop steward represented me.');
      await page.waitForFunction(
        beforeCount=>document.querySelectorAll('#chat-history .bot-row').length>beforeCount,
        before,{timeout:25000}
      );
      await page.waitForTimeout(1000);
      await noRawErrors(page);
      const buttons=await page.locator('#button-input-container button').count();
      const inputVisible=await page.locator('#user-input').isVisible().catch(()=>false);
      if(buttons===0&&!inputVisible)throw new Error('classification returned no actionable next question');
      const txt=(await page.locator('#chat-history').innerText()).toLowerCase();
      if(txt.includes('strong case')||txt.includes('union activity')&&txt.includes('because')) {
        // Do not fail merely because a future question mentions union; fail only if the opening is already labelled as strong.
        if(txt.includes('strong case'))throw new Error('intake prematurely describes Card 03-like opening as a strong case');
      }
      await screenshot(page,'live-card03-next-step.png');
      await page.close();
      return 'live LLM returned an actionable next intake step without raw error or premature strong-case outcome';
    });

    // Mobile responsive layout.
    await check('Mobile viewport has no horizontal overflow and controls remain usable',async()=>{
      const page=await browser.newPage({viewport:{width:390,height:844},isMobile:true});
      await consent(page);
      const dims=await noHorizontalOverflow(page);
      if(dims.bodyScroll>dims.bodyClient+2||dims.appScroll>dims.appClient+2)throw new Error('horizontal overflow '+JSON.stringify(dims));
      const yes=page.locator('#button-input-container button').filter({hasText:'Yes'}).first();
      const box=await yes.boundingBox();
      if(!box||box.height<36)throw new Error('mobile action target too small/unavailable');
      await screenshot(page,'mobile-consent-complete.png');
      await page.close();
      return '390×844 layout fits viewport; primary action remains tappable';
    });

    // Admin page public rendering / responsive shell without auth.
    await check('Admin workstation login shell renders on desktop and mobile',async()=>{
      for(const [name,width,height] of [['desktop',1440,1000],['mobile',390,844]]){
        const page=await browser.newPage({viewport:{width,height},isMobile:name==='mobile'});
        await page.goto(BASE+'/admin-workstation.html',{waitUntil:'domcontentloaded',timeout:30000});
        await page.locator('#login').waitFor({state:'visible',timeout:10000});
        await page.locator('#auth-email').waitFor({state:'visible',timeout:10000});
        await page.locator('#auth-password').waitFor({state:'visible',timeout:10000});
        await page.locator('#auth-btn').waitFor({state:'visible',timeout:10000});
        const heading=(await page.locator('#login h1').innerText()).trim();
        if(!/Case Workstation/i.test(heading))throw new Error(name+' admin login heading unexpected: '+heading);
        const txt=(await page.locator('body').innerText()).toLowerCase();
        if(txt.includes('invalid input syntax for type uuid'))throw new Error(name+' admin exposed backend error');
        await screenshot(page,'admin-login-'+name+'.png');
        await page.close();
      }
      return 'desktop and 390px mobile login shells render without backend leakage';
    });
  } finally {
    await browser.close();
  }

  const failed=results.filter(r=>!r.ok);
  const summary={generated_at:new Date().toISOString(),base_url:BASE,passed:results.length-failed.length,failed:failed.length,total:results.length,checks:results};
  fs.writeFileSync(path.join(OUT,'browser-assurance.json'),JSON.stringify(summary,null,2));
  fs.writeFileSync(path.join(OUT,'browser-assurance.md'),[
    '# Justine Browser-Driven Assurance','',
    `**Result:** ${failed.length?'FAIL':'PASS'} — ${summary.passed}/${summary.total} browser checks passed`,'',
    '| Status | Browser journey | Evidence |','|---|---|---|',
    ...results.map(r=>`| ${r.ok?'PASS':'FAIL'} | ${r.name.replace(/\|/g,'/')} | ${r.detail.replace(/\|/g,'\\|')} |`)
  ].join('\n'));
  console.log(`BROWSER ASSURANCE SUMMARY: ${summary.passed}/${summary.total} passed; ${summary.failed} failed`);
  if(failed.length)process.exit(1);
})().catch(e=>{console.error(e);process.exit(1);});
