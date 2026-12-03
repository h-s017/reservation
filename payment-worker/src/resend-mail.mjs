import {renderReservationMail,templateForCourse,templates} from './reservation-mail.mjs';
import {sql} from './orders.mjs';
const now=()=>Math.floor(Date.now()/1000);
const fail=code=>{throw Error(code)};
export async function sendResend(env,to,mail,key,fetcher=fetch){
 if(typeof env.RESEND_API_KEY!=='string'||env.RESEND_API_KEY.length<16)fail('CONFIGURATION');
 if(typeof to!=='string'||to.length>100||!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to))fail('BAD_REQUEST');
 const r=await fetcher('https://api.resend.com/emails',{method:'POST',redirect:'error',signal:AbortSignal.timeout(15000),headers:{Authorization:'Bearer '+env.RESEND_API_KEY,'Content-Type':'application/json','Idempotency-Key':key},body:JSON.stringify({from:'HANA SCENT ARTIST <no-reply@auth.hanascent.com>',to:[to],...mail})});
 if(!r.ok)fail('RESEND_REJECTED');
 const data=await r.json();if(typeof data.id!=='string'||!/^[a-zA-Z0-9-]{1,100}$/.test(data.id))fail('RESEND_UNCONFIRMED');
 return data.id;
}
// Atomic claim in existing D1 audit table: no schema change, no mailbox or body in logs.
// An ambiguous delivery is never automatically retried, even after provider key expiry.
async function deliver(env,key,to,mail,fetcher){
 if(typeof env.RESEND_API_KEY!=='string'||env.RESEND_API_KEY.length<16)fail('CONFIGURATION');
 const db=env.DB,t=now();
 const claim=await sql(db,"INSERT INTO admin_audit(action,target,created_at) SELECT 'MAIL_CLAIM',?,? WHERE NOT EXISTS(SELECT 1 FROM admin_audit WHERE action='MAIL_CLAIM' AND target=?)",key,t,key).run();
 if(claim.meta.changes!==1)return {state:'duplicate_or_pending',key};
 let id;
 try{id=await sendResend(env,to,mail,key,fetcher);}
 catch(e){const state=e.message==='RESEND_REJECTED'?'rejected':'unconfirmed';await sql(db,'INSERT INTO admin_audit(action,target,created_at) VALUES(?,?,?)','MAIL_'+state.toUpperCase(),key,now()).run();return {state,key};}
 await sql(db,"INSERT INTO admin_audit(action,target,created_at) VALUES('MAIL_ACCEPTED',?,?)",key+':'+id,now()).run();
 return {state:'accepted',key,id};
}
export async function mailAdmin(env,path,d,fetcher=fetch){
 if(path==='/api/admin/mail/logs'){
 const r=await sql(env.DB,"SELECT action,target,created_at FROM admin_audit WHERE action IN ('MAIL_CLAIM','MAIL_ACCEPTED','MAIL_REJECTED','MAIL_UNCONFIRMED') ORDER BY id DESC LIMIT 100").all();return {records:r.results};
 }
 if(d?.confirmed!==true)fail('BAD_REQUEST');
 if(path==='/api/admin/mail/test'){
 if(!['overture','experience','kpia','all'].includes(d.kind))fail('BAD_REQUEST');
 // Fixed owner mailbox, one batch per UTC day per template; retries cannot send duplicates.
 const kinds=d.kind==='all'?['overture','experience','kpia']:[d.kind],results=[];
 for(const kind of kinds){
 const key='reservation-test-v1-'+new Date().toISOString().slice(0,10)+'-'+kind;
 const order={id:'TEST-SAMPLE',course:templates[kind].title,quantity:2,booking_unit:'位',slots:[{date:'示範日期',time:'14:00–16:00'}],location:'示範上課地點',address:'示範地址'};
 results.push({kind,...await deliver(env,key,'hanasscent@gmail.com',renderReservationMail(kind,order,{test:true}),fetcher)});
 }
 return {results};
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
 const slots=await sql(env.DB,'SELECT s.date,s.time FROM order_slots os JOIN slots s ON s.id=os.slot_id WHERE os.order_id=? AND os.active=1 ORDER BY s.starts_at',order.id).all();
 const mail=renderReservationMail(kind,{...order,slots:slots.results,location:venue.location,address:venue.address},{rsvpUrl:rsvp.href});
 return {results:[{kind,...await deliver(env,'reservation-confirmation-'+order.id,order.email,mail,fetcher)}]};
 }
 fail('BAD_REQUEST');
}
