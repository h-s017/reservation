import {sql} from './orders.mjs';
import {equal} from './newebpay.mjs';
const emailNorm=v=>String(v||'').trim().toLowerCase();
const phoneNorm=v=>String(v||'').replace(/[+() -]/g,'').replace(/^886(?=9\d{8}$)/,'0');
const emailOK=v=>v.length<=100&&/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);
const phoneSQL="replace(replace(replace(replace(replace(phone,'+',''),' ',''),'-',''),'(',''),')','')";
const hex=b=>Array.from(new Uint8Array(b),v=>v.toString(16).padStart(2,'0')).join('');
async function mac(key,value){
 const e=new TextEncoder(),k=await crypto.subtle.importKey('raw',e.encode(key),{name:'HMAC',hash:'SHA-256'},false,['sign']);
 return hex(await crypto.subtle.sign('HMAC',k,e.encode(value)));
}
function keyFor(env){if(typeof env.RESEND_API_KEY!=='string'||env.RESEND_API_KEY.length<16)throw Error('CONFIGURATION');return env.RESEND_API_KEY;}
const randomCode=()=>{let a=new Uint32Array(1);do{crypto.getRandomValues(a)}while(a[0]>=4294000000);return String(a[0]%1000000).padStart(6,'0');};
const fail=()=>{throw Error('NOT_FOUND')};
export async function requestOtp(env,d,ip,now=Math.floor(Date.now()/1000),send=fetch){
 const secret=keyFor(env),db=env.DB;
 if(!ip||typeof d?.value!=='string'||d.value.length>120||!['email','phone'].includes(d.method))fail();
 const value=d.method==='email'?emailNorm(d.value):phoneNorm(d.value);
 if(d.method==='email'?!emailOK(value):!/^09\d{8}$/.test(value))fail();
 const ipKey=await mac(secret,'ip:'+ip),inputKey=await mac(secret,'input:'+d.method+':'+value);
 const budget=await sql(db,"INSERT INTO admin_audit(action,target,created_at) SELECT 'OTP_REQUEST',?,? WHERE (SELECT COUNT(*) FROM admin_audit WHERE action='OTP_REQUEST' AND created_at>? AND substr(target,1,64)=?)<10 AND (SELECT COUNT(*) FROM admin_audit WHERE action='OTP_REQUEST' AND created_at>? AND substr(target,66,64)=?)<3 AND NOT EXISTS(SELECT 1 FROM admin_audit WHERE action='OTP_REQUEST' AND created_at>? AND substr(target,66,64)=?)",ipKey+':'+inputKey,now,now-900,ipKey,now-900,inputKey,now-60,inputKey).run();
 if(budget.meta.changes!==1)throw Error('RATE_LIMIT');
 let recipient='';
 if(d.method==='email'){
  const row=await sql(db,"SELECT email FROM orders WHERE lower(trim(email))=? LIMIT 1",value).first();
  if(row)recipient=emailNorm(row.email);
 }else{
  const rows=await sql(db,"SELECT DISTINCT lower(trim(email)) AS email FROM orders WHERE ("+phoneSQL+"=? OR "+phoneSQL+"=?) AND trim(email)<>'' LIMIT 2",value,'886'+value.slice(1)).all();
  if(rows.results.length===1)recipient=rows.results[0].email;
 }
 const challenge=hex(crypto.getRandomValues(new Uint8Array(24))),code=randomCode();
 if(!emailOK(recipient))return {challenge};
 const recipientKey=await mac(secret,'recipient:'+recipient);
 const delivery=await sql(db,"INSERT INTO admin_audit(action,target,created_at) SELECT 'OTP_DELIVERY',?,? WHERE (SELECT COUNT(*) FROM admin_audit WHERE action='OTP_DELIVERY' AND target=? AND created_at>?)<3 AND NOT EXISTS(SELECT 1 FROM admin_audit WHERE action='OTP_DELIVERY' AND target=? AND created_at>?)",recipientKey,now,recipientKey,now-900,recipientKey,now-60).run();
 if(delivery.meta.changes!==1)return {challenge};
 const digest=await mac(secret,'code:'+challenge+':'+code);
 // No email, phone, plaintext OTP or API key is persisted.
 await sql(db,"INSERT INTO admin_audit(action,target,created_at) VALUES('OTP_CHALLENGE',?,?)",challenge+':'+digest+':'+recipientKey,now).run();
 try{
 const response=await send('https://api.resend.com/emails',{method:'POST',headers:{Authorization:'Bearer '+secret,'Content-Type':'application/json'},body:JSON.stringify({from:'HANA SCENT ARTIST <no-reply@auth.hanascent.com>',to:[recipient],subject:'HANA｜報名查詢驗證碼',text:'您的報名查詢驗證碼：'+code+'。有效期限為 5 分鐘。請勿將驗證碼提供給他人。若非本人操作，請忽略此信。'})});
 if(!response.ok)throw Error('DELIVERY_FAILED');
 }catch(_){await sql(db,"UPDATE admin_audit SET action='OTP_INVALID' WHERE action='OTP_CHALLENGE' AND substr(target,1,48)=?",challenge).run();}
 return {challenge};
}
export async function verifyOtp(env,d,ip,now=Math.floor(Date.now()/1000)){
 const secret=keyFor(env),db=env.DB;
 if(!ip||typeof d?.challenge!=='string'||typeof d.code!=='string'||!/^[a-f0-9]{48}$/.test(d.challenge)||!/^\d{6}$/.test(d.code))fail();
 const challenge=d.challenge,ipKey=await mac(secret,'verify-ip:'+ip);
 const budget=await sql(db,"INSERT INTO admin_audit(action,target,created_at) SELECT 'OTP_ATTEMPT',?,? WHERE (SELECT COUNT(*) FROM admin_audit WHERE action='OTP_ATTEMPT' AND created_at>? AND substr(target,1,64)=?)<20 AND (SELECT COUNT(*) FROM admin_audit WHERE action='OTP_ATTEMPT' AND created_at>? AND substr(target,66,48)=?)<5",ipKey+':'+challenge,now,now-900,ipKey,now-300,challenge).run();
 if(budget.meta.changes!==1)throw Error('RATE_LIMIT');
 const row=await sql(db,"SELECT id,target FROM admin_audit WHERE action='OTP_CHALLENGE' AND substr(target,1,48)=? AND created_at>? AND created_at<=? LIMIT 1",challenge,now-300,now).first();
 const digest=await mac(secret,'code:'+challenge+':'+d.code);
 if(!row||!equal(row.target.split(':')[1],digest))fail();
 const used=await sql(db,"UPDATE admin_audit SET action='OTP_USED' WHERE id=? AND action='OTP_CHALLENGE'",row.id).run();
 if(used.meta.changes!==1)fail();
 const recipientKey=row.target.split(':')[2];
 // Resolve the verified mailbox using the original lookup identifier, never another mailbox.
 if(typeof d.value!=='string'||d.value.length>120||!['email','phone'].includes(d.method))fail();
 const value=d.method==='email'?emailNorm(d.value):phoneNorm(d.value);
 let recipient=value;
 if(d.method==='phone'){
 if(!/^09\d{8}$/.test(value))fail();
 const rows=await sql(db,"SELECT DISTINCT lower(trim(email)) AS email FROM orders WHERE ("+phoneSQL+"=? OR "+phoneSQL+"=?) AND trim(email)<>'' LIMIT 2",value,'886'+value.slice(1)).all();
 if(rows.results.length!==1)fail();recipient=rows.results[0].email;
 }
 if(!emailOK(recipient)||!equal(recipientKey,await mac(secret,'recipient:'+recipient)))fail();
 const rows=await sql(db,"SELECT id,status,course,variant,amount,quantity,unit_price,booking_unit,booking_cancelled_at,cancellation_status FROM orders WHERE lower(trim(email))=? ORDER BY created_at DESC,id DESC LIMIT 200",recipient).all();
 const orders=[];
 for(const o of rows.results){
 const slots=await sql(db,"SELECT s.date,s.time FROM order_slots os JOIN slots s ON s.id=os.slot_id WHERE os.order_id=? ORDER BY s.starts_at",o.id).all();
 const {booking_cancelled_at,...safe}=o;orders.push({...safe,status:booking_cancelled_at?'CANCELLED':o.status,slots:slots.results});
 }
 return {orders,truncated:rows.results.length===200};
}
export async function cleanOtp(db,now=Math.floor(Date.now()/1000)){
 await sql(db,"DELETE FROM admin_audit WHERE action IN ('OTP_REQUEST','OTP_DELIVERY','OTP_CHALLENGE','OTP_INVALID','OTP_ATTEMPT','OTP_USED') AND created_at<?",now-86400).run();
}
