import {rsvpLink} from './rsvp.mjs';
import {renderReservationMail,templateForCourse,templates} from './reservation-mail.mjs';
import {sql} from './orders.mjs';
const now=()=>Math.floor(Date.now()/1000);
const fail=code=>{throw Error(code)};
// Never retain raw provider response, exception messages, credentials or recipient data.
const providerCodes=new Set(['validation_error','missing_required_field','invalid_access','invalid_api_key','missing_api_key','restricted_api_key','invalid_from_address','invalid_parameter','invalid_idempotency_key','invalid_idempotent_request','concurrent_idempotent_requests','rate_limit_exceeded','daily_quota_exceeded','monthly_quota_exceeded','internal_server_error','application_error','not_found','method_not_allowed','security_error']);
function diagnostic(code,status=null,provider=null){const e=new Error(code);e.diagnostic={code,status,provider};return e;}
export async function sendResend(env,to,mail,key,fetcher=(...args)=>fetch(...args)){
 if(typeof env.RESEND_API_KEY!=='string'||env.RESEND_API_KEY.length<16)throw diagnostic('CONFIGURATION');
 if(typeof to!=='string'||to.length>100||!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to))throw diagnostic('BAD_REQUEST');
 let r;
 // Build standard request options compatible with workerd; avoid AbortSignal.timeout runtime variance.
 const controller=new AbortController();let timer;
 try{
 timer=setTimeout(()=>controller.abort(),15000);
 r=await fetcher('https://api.resend.com/emails',{method:'POST',redirect:'manual',signal:controller.signal,headers:{Authorization:'Bearer '+env.RESEND_API_KEY,'Content-Type':'application/json','Idempotency-Key':key},body:JSON.stringify({from:'HANA SCENT ARTIST <no-reply@auth.hanascent.com>',to:[to],...mail})});
 }catch(e){const msg=typeof e?.message==='string'?e.message:'';const code=controller.signal.aborted||e?.name==='TimeoutError'||e?.name==='AbortError'?'NETWORK_TIMEOUT':/illegal invocation/i.test(msg)?'FETCH_BINDING_ERROR':/header|byte|string.*convert/i.test(msg)?'INVALID_REQUEST_HEADER':/redirect/i.test(msg)?'FETCH_REDIRECT_ERROR':/signal|abort/i.test(msg)?'FETCH_SIGNAL_ERROR':/dns|resolve/i.test(msg)?'NETWORK_DNS_ERROR':/tls|certificate|ssl/i.test(msg)?'NETWORK_TLS_ERROR':e?.name==='TypeError'?'NETWORK_TYPE_ERROR':'NETWORK_ERROR';throw diagnostic(code);}finally{if(timer!==undefined)clearTimeout(timer);}
 const status=Number.isInteger(r.status)&&r.status>=100&&r.status<=599?r.status:null;
 if(status>=300&&status<400)throw diagnostic('HTTP_REDIRECT',status);
 let data;try{data=await r.json();}catch{throw diagnostic(r.ok?'RESPONSE_NOT_JSON':'HTTP_RESPONSE_NOT_JSON',status);}
 if(!r.ok){
 const provider=providerCodes.has(data?.name)?data.name:null;
 throw diagnostic(status===401?'HTTP_AUTH':status===403?'HTTP_FORBIDDEN':status===429?'HTTP_RATE_LIMIT':status===409?'HTTP_CONFLICT':status>=500?'HTTP_SERVER':'HTTP_REJECTED',status,provider);
 }
 if(typeof data?.id!=='string'||!/^[a-zA-Z0-9-]{1,100}$/.test(data.id))throw diagnostic('RESPONSE_MISSING_ID',status);
 return data.id;
}
// Keep the original provider key and body. Retry only test attempts, within a conservative
// 23-hour window of the first claim (Resend retains idempotency keys for 24 hours).
// Each retry must atomically claim after the latest terminal record; no overlapping sends.
export async function deliver(env,key,to,mail,fetcher,{retryTest=false}={}){
 if(typeof env.RESEND_API_KEY!=='string'||env.RESEND_API_KEY.length<16)return {state:'configuration',key,diagnostic:{code:'CONFIGURATION',status:null,provider:null}};
 const db=env.DB,t=now();
 const existing=await sql(db,"SELECT id,action,target,created_at FROM admin_audit WHERE (target=? OR (action='MAIL_ACCEPTED' AND substr(target,1,?)=?)) AND action IN ('MAIL_CLAIM','MAIL_ACCEPTED','MAIL_REJECTED','MAIL_UNCONFIRMED') ORDER BY id DESC LIMIT 1",key,key.length+1,key+':').first();
 if(existing?.action==='MAIL_ACCEPTED')return {state:'already_accepted',key,id:existing.target.slice(key.length+1)};
 if(existing){
 if(!retryTest||existing.action==='MAIL_CLAIM')return {state:'duplicate_or_pending',key};
 const first=await sql(db,"SELECT MIN(created_at) AS first_at,COUNT(*) AS attempts FROM admin_audit WHERE action='MAIL_CLAIM' AND target=?",key).first();
 if(t-first.first_at>=23*3600)return {state:'retry_window_expired',key};
 if(t-existing.created_at<10)return {state:'retry_cooldown',key};
 if(first.attempts>=5)return {state:'retry_limit',key};
 }
 const claim=await sql(db,"INSERT INTO admin_audit(action,target,created_at) SELECT 'MAIL_CLAIM',?,? WHERE COALESCE((SELECT id FROM admin_audit WHERE (target=? OR (action='MAIL_ACCEPTED' AND substr(target,1,?)=?)) AND action IN ('MAIL_CLAIM','MAIL_ACCEPTED','MAIL_REJECTED','MAIL_UNCONFIRMED') ORDER BY id DESC LIMIT 1),0)=?",key,t,key,key.length+1,key+':',existing?.id||0).run();
 if(claim.meta.changes!==1)return {state:'duplicate_or_pending',key};
 let id;
 try{id=await sendResend(env,to,mail,key,fetcher);}
 catch(e){
 const detail=e.diagnostic||{code:'INTERNAL_SEND_ERROR',status:null,provider:null};
 const state=detail.status>=400&&detail.status<500&&detail.status!==409?'rejected':'unconfirmed';
 await db.batch([
 sql(db,'INSERT INTO admin_audit(action,target,created_at) VALUES(?,?,?)','MAIL_DIAGNOSTIC',key+':'+JSON.stringify(detail),now()),
 sql(db,'INSERT INTO admin_audit(action,target,created_at) VALUES(?,?,?)','MAIL_'+state.toUpperCase(),key,now())
 ]);
 return {state,key,diagnostic:detail};
 }
 await sql(db,"INSERT INTO admin_audit(action,target,created_at) VALUES('MAIL_ACCEPTED',?,?)",key+':'+id,now()).run();
 return {state:'accepted',key,id};
}
export async function mailAdmin(env,path,d,fetcher=(...args)=>fetch(...args)){
 if(path==='/api/admin/mail/logs'){
 const r=await sql(env.DB,"SELECT action,target,created_at FROM admin_audit WHERE action IN ('MAIL_CLAIM','MAIL_ACCEPTED','MAIL_REJECTED','MAIL_UNCONFIRMED','MAIL_DIAGNOSTIC') ORDER BY id DESC LIMIT 100").all();return {records:r.results};
 }
 if(d?.confirmed!==true)fail('BAD_REQUEST');
 if(path==='/api/admin/mail/test'){
 if(!['overture','experience','kpia','all'].includes(d.kind))fail('BAD_REQUEST');
 // Fixed owner mailbox; failed or ambiguous attempts reuse the original key and payload.
 const kinds=d.kind==='all'?['overture','experience','kpia']:[d.kind],results=[];
 for(const kind of kinds){
 const key='reservation-test-v2-'+new Date().toISOString().slice(0,10)+'-'+kind;
 const order={id:'TEST-SAMPLE',course:templates[kind].title,quantity:2,booking_unit:'位',slots:[{date:'示範日期',time:'14:00–16:00'}],location:'示範上課地點',address:'示範地址'};
 results.push({kind,...await deliver(env,key,'hanasscent@gmail.com',renderReservationMail(kind,order,{test:true,rsvpUrl:await rsvpLink(env,'test-rsvp-v2-'+new Date().toISOString().slice(0,10)+'-'+kind)}),fetcher,{retryTest:true})});
 }
 return {results};
 }
 if(path==='/api/admin/mail/manual-send'){
 // Explicit per-order operator authorization; no automatic backfill, arbitrary recipient or bulk route.
 if(typeof d.id!=='string'||!/^[A-Za-z0-9_-]{1,100}$/.test(d.id))fail('BAD_REQUEST');
 const location=typeof d.location==='string'?d.location.trim():'',address=typeof d.address==='string'?d.address.trim():'';
 if(!location||location.length>120||!address||address.length>250||d.venueConfirmed!==true)fail('MISSING_BOOKING_DETAILS');
 const order=await sql(env.DB,"SELECT * FROM orders WHERE id=? AND status='PAID' AND booking_cancelled_at IS NULL AND (cancellation_status IS NULL OR cancellation_status='NONE')",d.id).first();
 if(!order)fail('NOT_FOUND');
 if(!order.email||d.expectedEmail!==order.email)fail('ORDER_STATE_CONFLICT');
 const kind=templateForCourse(order.course_id);if(!kind)fail('UNKNOWN_TEMPLATE');
 const slots=await sql(env.DB,'SELECT s.date,s.time FROM order_slots os JOIN slots s ON s.id=os.slot_id WHERE os.order_id=? AND os.active=1 ORDER BY s.starts_at,s.id',order.id).all();
 if(!slots.results.length||d.expectedSessions!==slots.results.map(s=>s.date+' '+s.time).join(' / '))fail('ORDER_STATE_CONFLICT');
 const mail=renderReservationMail(kind,{...order,slots:slots.results,location,address},{rsvpUrl:await rsvpLink(env,order.id)});
 return {results:[{kind,...await deliver(env,'reservation-confirmation-'+order.id,order.email,mail,fetcher)}]};
 }
 if(path==='/api/admin/mail/send'){
 // No customer emails until real venue and RSVP integration have been verified.
 if(env.RESERVATION_MAIL_ENABLED!=='true')fail('MAIL_DISABLED');
 if(typeof d.id!=='string'||!/^[A-Za-z0-9_-]{1,100}$/.test(d.id))fail('BAD_REQUEST');
 const order=await sql(env.DB,"SELECT * FROM orders WHERE id=? AND status='PAID' AND booking_cancelled_at IS NULL AND (cancellation_status IS NULL OR cancellation_status='NONE')",d.id).first();
 if(!order)fail('NOT_FOUND');
 const kind=templateForCourse(order.course_id);if(!kind)fail('UNKNOWN_TEMPLATE');
 // Only administrator-configured course venues and a verified RSVP service are accepted.
 let venues;try{venues=JSON.parse(env.RESERVATION_MAIL_VENUES||'{}');}catch{fail('CONFIGURATION');}
 const venue=venues[order.course_id];if(!venue?.location||!venue?.address)fail('CONFIGURATION');
 if(typeof env.RESERVATION_RSVP_URL!=='string'||!env.RESERVATION_RSVP_URL.startsWith('https://'))fail('CONFIGURATION');
 const rsvp=new URL(env.RESERVATION_RSVP_URL);
 if(rsvp.origin!==env.SITE_ORIGIN||rsvp.username||rsvp.password)fail('CONFIGURATION');
 // RSVP service must independently authenticate the mailbox; ID alone grants no access.
 rsvp.searchParams.set('order',order.id);
 const slots=await sql(env.DB,'SELECT s.date,s.time FROM order_slots os JOIN slots s ON s.id=os.slot_id WHERE os.order_id=? AND os.active=1 ORDER BY s.starts_at,s.id',order.id).all();
 const mail=renderReservationMail(kind,{...order,slots:slots.results,location:venue.location,address:venue.address},{rsvpUrl:rsvp.href});
 return {results:[{kind,...await deliver(env,'reservation-confirmation-'+order.id,order.email,mail,fetcher)}]};
 }
 fail('BAD_REQUEST');
}
