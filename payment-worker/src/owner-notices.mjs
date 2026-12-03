import {sql} from './orders.mjs';
import {deliver} from './resend-mail.mjs';

export function ownerNoticesEnabled(env){return env.NEWEBPAY_ENV==='production';}
const events={'OWNER_REG_PENDING':['registered','【HANA 新報名】','已送出報名，尚未付款'],'OWNER_REG_LINE':['registered','【HANA 新報名】','已送出報名，待 LINE／人工確認'],'OWNER_PAYMENT_PAID':['paid','【HANA 付款成功】','已核實付款成功']};
const clean=v=>String(v??'').replace(/[\r\n\x00-\x1f]/g,' ').slice(0,200);
export async function drainOwnerNotices(env,fetcher=(...args)=>fetch(...args)){
 if(!ownerNoticesEnabled(env))return {skipped:'nonproduction'};
 const db=env.DB;
 // Only persisted new events; never backfill existing orders. Exclude claimed keys,
 // including unconfirmed sends, rather than risking a duplicate.
 const {results:rows}=await sql(db,`SELECT a.action,a.target AS order_id,a.created_at,o.course,o.variant,o.amount,o.quantity,o.booking_unit
 FROM admin_audit a JOIN orders o ON o.id=a.target
 WHERE a.action IN ('OWNER_REG_PENDING','OWNER_REG_LINE','OWNER_PAYMENT_PAID')
 AND NOT EXISTS (SELECT 1 FROM admin_audit m WHERE m.action IN ('MAIL_CLAIM','MAIL_ACCEPTED','MAIL_REJECTED','MAIL_UNCONFIRMED')
 AND (m.target=('owner-booking-v1-'||CASE WHEN a.action='OWNER_PAYMENT_PAID' THEN 'paid' ELSE 'registered' END||'-'||a.target)
 OR (m.action='MAIL_ACCEPTED' AND substr(m.target,1,length('owner-booking-v1-'||CASE WHEN a.action='OWNER_PAYMENT_PAID' THEN 'paid' ELSE 'registered' END||'-'||a.target)+1)=('owner-booking-v1-'||CASE WHEN a.action='OWNER_PAYMENT_PAID' THEN 'paid' ELSE 'registered' END||'-'||a.target||':'))))
 ORDER BY a.id LIMIT 10`).all();
 let accepted=0,notConfirmed=0;
 for(const row of rows){
  try{
   const [kind,subject,status]=events[row.action];
   const slots=await sql(db,'SELECT s.date,s.time FROM order_slots os JOIN slots s ON s.id=os.slot_id WHERE os.order_id=? ORDER BY s.starts_at,s.id',row.order_id).all();
   const key='owner-booking-v1-'+kind+'-'+row.order_id;
   const mail={subject:subject+' '+clean(row.course),text:['事件：'+status,'訂單編號：'+clean(row.order_id),'課程：'+clean(row.course),'方案：'+clean(row.variant),'場次：'+slots.results.map(s=>clean(s.date)+' '+clean(s.time)).join('；'),'人數／單位：'+clean(row.quantity)+' '+clean(row.booking_unit),'訂單金額：NT$ '+clean(row.amount),'請至原預約管理後台核對最新狀態。','此通知僅供管理者，不是學員確認信。'].join('\n')};
   const receipt=await deliver(env,key,'hanasscent@gmail.com',mail,fetcher);
   if(['accepted','already_accepted'].includes(receipt.state))accepted++;else {
    notConfirmed++;
    if(receipt.state==='configuration')await sql(db,"INSERT INTO admin_audit(action,target,created_at) SELECT 'OWNER_NOTICE_CONFIGURATION',?,? WHERE NOT EXISTS(SELECT 1 FROM admin_audit WHERE action='OWNER_NOTICE_CONFIGURATION' AND target=?)",key,Math.floor(Date.now()/1000),key).run();
   }
  }catch{notConfirmed++; /* Event remains in the audit queue; payment/order state is untouched. */}
 }
 return {accepted,notConfirmed};
}
export function kickOwnerNotices(env,ctx){
 if(!ownerNoticesEnabled(env)||typeof ctx?.waitUntil!=='function')return;
 ctx.waitUntil(drainOwnerNotices(env).catch(()=>{}));
}
