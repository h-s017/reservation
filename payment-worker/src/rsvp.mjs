import {sql} from './orders.mjs';
import {equal} from './newebpay.mjs';
const now=()=>Math.floor(Date.now()/1000);
const enc=new TextEncoder();
const safe=x=>String(x??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]);
const validId=x=>/^(?:HF[A-Za-z0-9_-]{1,98}|test-rsvp-v2-\d{4}-\d\d-\d\d-(?:experience|overture|kpia))$/.test(x);
async function sign(env,id){
 const secret=env.RSVP_SECRET||env.ADMIN_TOKEN;
 if(typeof secret!=='string'||secret.length<32)throw Error('CONFIGURATION');
 const key=await crypto.subtle.importKey('raw',enc.encode(secret),{name:'HMAC',hash:'SHA-256'},false,['sign']);
 return Array.from(new Uint8Array(await crypto.subtle.sign('HMAC',key,enc.encode('hana-rsvp-v1:'+id))),b=>b.toString(16).padStart(2,'0')).join('');
}
export async function rsvpLink(env,id){
 if(!validId(id))throw Error('BAD_REQUEST');
 const origin=env.PUBLIC_ORIGIN||'https://hana-course-production.hana-reservation-payment.workers.dev';
 const u=new URL('/rsvp',origin);u.searchParams.set('id',id);u.searchParams.set('token',await sign(env,id));return u.href;
}
const page=(body,status=200)=>new Response('<!doctype html><html lang="zh-Hant"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>出席確認｜HANA</title><style>body{font:16px/1.8 Arial,sans-serif;background:#f5f5f5;color:#292929;margin:0}main{max-width:520px;margin:48px auto;padding:32px;background:white}button{background:#292929;color:white;border:0;padding:14px 24px;font:inherit;cursor:pointer}small{color:#666}</style><main><small>HANA SCENT ARTIST</small>'+body+'</main></html>',{status,headers:{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store','Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff','Content-Security-Policy':"default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'"}});
export async function rsvpRequest(request,env,notify){
 try{
 const url=new URL(request.url),id=url.searchParams.get('id')||'',token=url.searchParams.get('token')||'';
 if(!validId(id)||!/^[a-f0-9]{64}$/.test(token)||!equal(token,await sign(env,id)))return page('<h1>連結無效</h1>',404);
 const test=id.startsWith('test-rsvp-');
 if(test&&Math.abs(now()-Date.parse(id.slice(13,23)+'T00:00:00Z')/1000)>7*86400)return page('<h1>測試連結已過期</h1>',404);
 const order=test?{id,course:'測試課程 '+id.split('-').at(-1),quantity:1,booking_unit:'位',name:'測試學員'}:await sql(env.DB,"SELECT id,course,variant,quantity,booking_unit,name FROM orders WHERE id=? AND status='PAID' AND booking_cancelled_at IS NULL AND (cancellation_status IS NULL OR cancellation_status='NONE')",id).first();
 if(!order)return page('<h1>預約目前無法確認</h1>',404);
 const action=test?'RSVP_TEST_CONFIRMED':'RSVP_CONFIRMED';
 const existing=await sql(env.DB,'SELECT created_at FROM admin_audit WHERE action=? AND target=? LIMIT 1',action,id).first();
 const title='<h1>課程出席確認'+(test?'（測試）':'')+'</h1><p>'+safe(order.course)+' '+safe(order.variant)+'</p><p>'+safe(order.quantity)+' '+safe(order.booking_unit)+'</p>';
 if(request.method==='GET')return existing?page(title+'<h2>已確認出席</h2>'):page(title+'<form method="post"><button name="confirm" value="yes">確認出席</button></form><p>未確認不會取消預約。</p>');
 if(request.method!=='POST'||request.headers.get('Origin')!==url.origin)return page('<h1>無法確認</h1>',403);
 const raw=await request.text();if(raw.length>1000||new URLSearchParams(raw).get('confirm')!=='yes')return page('<h1>無法確認</h1>',400);
 const claim=await sql(env.DB,"INSERT INTO admin_audit(action,target,created_at) SELECT ?,?,? WHERE NOT EXISTS(SELECT 1 FROM admin_audit WHERE action=? AND target=?) AND (?=1 OR EXISTS(SELECT 1 FROM orders WHERE id=? AND status='PAID' AND booking_cancelled_at IS NULL AND (cancellation_status IS NULL OR cancellation_status='NONE')))",action,id,now(),action,id,test?1:0,id).run();
 if(claim.meta.changes===1){
 const slots=test?[]:(await sql(env.DB,'SELECT s.date,s.time FROM order_slots os JOIN slots s ON s.id=os.slot_id WHERE os.order_id=? AND os.active=1 ORDER BY s.starts_at',id).all()).results;
 try{await notify(id,{subject:(test?'【測試】':'')+'【出席確認】'+order.course,text:'學員：'+order.name+'\n課程：'+order.course+'\n預約編號：'+id+'\n場次：'+slots.map(s=>s.date+' '+s.time).join('；')+'\n人數：'+order.quantity+'\n已確認出席。'});}catch{ /* Attendance remains confirmed; mail audit is independent. */ }
 }else if(!existing&&!await sql(env.DB,'SELECT created_at FROM admin_audit WHERE action=? AND target=? LIMIT 1',action,id).first())return page('<h1>預約目前無法確認</h1>',409);
 return page(title+'<h2>已確認出席</h2><p>感謝您的回覆，期待與您在課堂見面。</p>');
 }catch{return page('<h1>暫時無法確認</h1>',503);}
}
