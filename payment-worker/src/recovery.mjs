import {sha256,equal} from './newebpay.mjs';
import {sql} from './orders.mjs';
const phone=s=>String(s||'').replace(/[+() -]/g,'').replace(/^886(?=9\d{8}$)/,'0');
export async function recoverOrder(db,d,ip,now=Math.floor(Date.now()/1000)){
  if(!ip||typeof d?.id!=='string'||typeof d.email!=='string'||typeof d.phone!=='string')throw new Error('NOT_FOUND');
  const id=d.id.trim(),email=d.email.trim().toLowerCase(),tel=phone(d.phone);
  if(!/^[A-Za-z0-9_]{3,30}$/.test(id)||email.length>100||!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)||!/^\d{7,20}$/.test(tel))throw new Error('NOT_FOUND');
  const ipKey=await sha256('recover-ip:'+ip),orderKey=await sha256('recover-order:'+id.toLowerCase());
  // One atomic statement reserves both rate budgets. Count successful AND failed attempts.
  const marker=ipKey+':'+orderKey;
  const result=await sql(db,`INSERT INTO admin_audit(action,target,created_at)
    SELECT 'CUSTOMER_RECOVERY',?,? WHERE
    (SELECT COUNT(*) FROM admin_audit WHERE action='CUSTOMER_RECOVERY' AND created_at>? AND substr(target,1,64)=?)<10
    AND (SELECT COUNT(*) FROM admin_audit WHERE action='CUSTOMER_RECOVERY' AND created_at>? AND substr(target,66,64)=?)<5`,
    marker,now,now-900,ipKey,now-900,orderKey).run();
  if(result.meta.changes!==1)throw new Error('RATE_LIMIT');
  const o=await sql(db,'SELECT id,email,phone,status,course,variant,amount,quantity,unit_price,booking_unit,booking_cancelled_at,cancellation_status FROM orders WHERE id=?',id).first();
  const emailOK=equal(await sha256(email),await sha256(String(o?.email||'').trim().toLowerCase()));
  const phoneOK=equal(await sha256(tel),await sha256(phone(o?.phone)));
  if(!o||!emailOK||!phoneOK)throw new Error('NOT_FOUND');
  const slots=await sql(db,'SELECT s.date,s.time FROM order_slots os JOIN slots s ON s.id=os.slot_id WHERE os.order_id=? ORDER BY s.starts_at',id).all();
  return {id:o.id,status:o.booking_cancelled_at?'CANCELLED':o.status,course:o.course,variant:o.variant,amount:o.amount,quantity:o.quantity,unit_price:o.unit_price,booking_unit:o.booking_unit,cancellation_status:o.cancellation_status,slots:slots.results};
}
