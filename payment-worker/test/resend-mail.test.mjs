import test from 'node:test';import assert from 'node:assert/strict';
import {fixture} from './db.mjs';import {mailAdmin,sendResend} from '../src/resend-mail.mjs';import worker from '../src/index.mjs';
const env=()=>({DB:fixture(),RESEND_API_KEY:'test-secret-not-real',ADMIN_TOKEN:'a'.repeat(40),SITE_ORIGIN:'https://reservation.hanascent.com'});
test('three fixed-recipient test mails, duplicate prevention and logs',async()=>{
 const e=env(),seen=[];const fake=async(url,req)=>{assert.equal(url,'https://api.resend.com/emails');const d=JSON.parse(req.body);assert.deepEqual(d.to,['hanasscent@gmail.com']);assert.match(d.subject,/測試信/);assert.match(req.headers['Idempotency-Key'],/^reservation-test/);seen.push(d);return {ok:true,json:async()=>({id:'fake-'+seen.length})};};
 const a=await mailAdmin(e,'/api/admin/mail/test',{kind:'all',confirmed:true},fake);assert.equal(a.results.length,3);assert.ok(a.results.every(x=>x.state==='accepted'));assert.equal(seen.length,3);
 const b=await mailAdmin(e,'/api/admin/mail/test',{kind:'all',confirmed:true},fake);assert.ok(b.results.every(x=>x.state==='already_accepted'));assert.equal(seen.length,3);
 const logs=await mailAdmin(e,'/api/admin/mail/logs',{});assert.equal(logs.records.length,6);assert.ok(logs.records.every(x=>!x.target.includes('@')));
});
test('ambiguous delivery retries using the original key; disabled production and invalid kind',async()=>{
 const e=env();let n=0;const fake=async()=>{n++;throw Error('network');};
 const d={kind:'kpia',confirmed:true};assert.equal((await mailAdmin(e,'/api/admin/mail/test',d,fake)).results[0].state,'unconfirmed');
 assert.equal((await mailAdmin(e,'/api/admin/mail/test',d,fake)).results[0].state,'retry_cooldown');assert.equal(n,1);
 e.DB.sqlite.exec("UPDATE admin_audit SET created_at=created_at-11");
 const retry=await mailAdmin(e,'/api/admin/mail/test',d,async(url,req)=>{n++;assert.match(req.headers['Idempotency-Key'],/^reservation-test-v1-.*-kpia$/);return {ok:true,status:200,json:async()=>({id:'retry-ok'})};});
 assert.equal(retry.results[0].state,'accepted');assert.equal(n,2);
 assert.equal((await mailAdmin(e,'/api/admin/mail/test',d,fake)).results[0].state,'already_accepted');
 await assert.rejects(mailAdmin(e,'/api/admin/mail/send',{id:'x',confirmed:true},fake),/MAIL_DISABLED/);
 await assert.rejects(mailAdmin(e,'/api/admin/mail/test',{kind:'bad',confirmed:true},fake),/BAD_REQUEST/);
});
test('admin mail route rejects unauthenticated and cross-origin requests',async()=>{
 const e=env(),url='https://worker.example/api/admin/mail/test';
 for(const [origin,token,status] of [['https://worker.example','bad',401],['https://evil.example',e.ADMIN_TOKEN,403]]){
 const r=await worker.fetch(new Request(url,{method:'POST',headers:{Origin:origin,Authorization:'Bearer '+token},body:'{"kind":"all","confirmed":true}'}),e);assert.equal(r.status,status);
 }
});

test('HTTP diagnostics retain only allowlisted code and status',async()=>{
 const e=env();const result=await mailAdmin(e,'/api/admin/mail/test',{kind:'kpia',confirmed:true},async()=>({ok:false,status:403,json:async()=>({name:'validation_error',message:'private secret@example.com'})}));
 assert.deepEqual(result.results[0].diagnostic,{code:'HTTP_FORBIDDEN',status:403,provider:'validation_error'});
 const logs=await mailAdmin(e,'/api/admin/mail/logs',{});assert.ok(JSON.stringify(logs).includes('HTTP_FORBIDDEN'));assert.ok(!JSON.stringify(logs).includes('secret@example.com'));
});
test('old unconfirmed claim can retry; concurrent requests cannot both send',async()=>{
 const e=env(),d={kind:'kpia',confirmed:true},key='reservation-test-v1-'+new Date().toISOString().slice(0,10)+'-kpia';
 e.DB.sqlite.prepare('INSERT INTO admin_audit(action,target,created_at) VALUES(?,?,?)').run('MAIL_CLAIM',key,Math.floor(Date.now()/1000)-30);
 e.DB.sqlite.prepare('INSERT INTO admin_audit(action,target,created_at) VALUES(?,?,?)').run('MAIL_UNCONFIRMED',key,Math.floor(Date.now()/1000)-29);
 let n=0;const fake=async(url,req)=>{n++;assert.equal(req.headers['Idempotency-Key'],key);return {ok:true,status:200,json:async()=>({id:'old-retry'})};};
 await Promise.all([mailAdmin(e,'/api/admin/mail/test',d,fake),mailAdmin(e,'/api/admin/mail/test',d,fake)]);assert.equal(n,1);
});

test('manual send uses verified paid order, actual venue, LINE and same permanent key',async()=>{
 const e=env(),db=e.DB.sqlite;
 db.exec("INSERT INTO courses VALUES('course-01','系列','香氣探索','',1350,5,'位','single',1,1,0,1)");
 db.exec("INSERT INTO slots(id,course_id,date,time,starts_at,capacity) VALUES('mail-slot','course-01','2099-12-01','14:00–16:00',4100000000,5)");
 const {createOrder}=await import('../src/orders.mjs');
 const o=await createOrder(e.DB,'manual-mail-test',{slotIds:['mail-slot'],quantity:1,name:'Test',phone:'0912345678',email:'test@example.com',line:'',note:'',website:''},false,{received:true});
 const d={id:o.id,confirmed:true,venueConfirmed:true,location:'實際場地',address:'實際地址',expectedEmail:'test@example.com',expectedSessions:'2099-12-01 14:00–16:00'};
 let n=0;const fake=async(url,req)=>{n++;const data=JSON.parse(req.body);assert.deepEqual(data.to,['test@example.com']);assert.match(data.html,/實際地址/);assert.match(data.html,/透過官方 LINE 確認出席/);assert.ok(!data.html.includes('測試示意'));assert.equal(req.headers['Idempotency-Key'],'reservation-confirmation-'+o.id);return {ok:true,status:200,json:async()=>({id:'manual-ok'})};};
 await assert.rejects(mailAdmin(e,'/api/admin/mail/manual-send',{...d,expectedEmail:'other@example.com'},fake),/ORDER_STATE_CONFLICT/);
 await assert.rejects(mailAdmin(e,'/api/admin/mail/manual-send',{...d,address:''},fake),/MISSING_BOOKING_DETAILS/);
 assert.equal((await mailAdmin(e,'/api/admin/mail/manual-send',d,fake)).results[0].state,'accepted');
 assert.equal((await mailAdmin(e,'/api/admin/mail/manual-send',d,fake)).results[0].state,'already_accepted');assert.equal(n,1);
});

test('portable request signal and redacted detailed TypeError diagnostics',async()=>{
 const e=env();
 await assert.rejects(sendResend(e,'test@example.com',{subject:'test',text:'test'},'key',async(url,req)=>{assert.equal(req.redirect,'manual');assert.ok(req.signal instanceof AbortSignal);throw new TypeError('Illegal invocation');}),e=>e.diagnostic.code==='FETCH_BINDING_ERROR');
 await assert.rejects(sendResend(e,'test@example.com',{subject:'test',text:'test'},'key',async()=>({ok:false,status:302})),e=>e.diagnostic.code==='HTTP_REDIRECT');
 await assert.rejects(sendResend(e,'test@example.com',{subject:'test',text:'test'},'key',async()=>{throw new TypeError('invalid header secret-value');}),e=>e.diagnostic.code==='INVALID_REQUEST_HEADER'&&!JSON.stringify(e.diagnostic).includes('secret-value'));
});
