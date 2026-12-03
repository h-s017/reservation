import {effectiveHeartVillageCourse} from './heart-village-catalogue.mjs';
const now=()=>Math.floor(Date.now()/1000);
export function atmDeadline(timestamp,startsAt){
  const end=(Math.floor((timestamp+28800)/86400)+1)*86400-28800-1;
  return end>timestamp && end<=startsAt-129600?end:0;
}
const id=prefix=>prefix+crypto.randomUUID().replaceAll('-','').slice(0,28);
const fail=code=>{throw new Error(code);};
export const sql=(db,text,...args)=>db.prepare(text).bind(...args);
async function getOrder(db,where,...args){
  const row=await sql(db,'SELECT * FROM orders WHERE '+where,...args).first();
  if(!row)fail('NOT_FOUND');
  const slots=await sql(db,'SELECT s.id,s.date,s.time,s.starts_at FROM order_slots os JOIN slots s ON s.id=os.slot_id WHERE os.order_id=? ORDER BY s.starts_at',row.id).all();
  const attempt=await sql(db,'SELECT * FROM payment_attempts WHERE order_id=? ORDER BY ordinal DESC LIMIT 1',row.id).first();
  return {...row,slots:slots.results,attempt};
}
export const ownedOrder=(db,hash,orderId)=>getOrder(db,'access_hash=? AND (? IS NULL OR id=?)',hash,orderId||null,orderId||null);
export function publicOrder(o){
  const {id,status,course,variant,slots,amount,name,phone,email,line,created_at,paid_at}=o;
  const a=o.attempt;const transfer=a?.account_no?{bankCode:a.bank_code,account:a.account_no,deadline:a.deadline,expired:a.deadline<=now()}:null;
  return {id,status:o.booking_cancelled_at?'CANCELLED':status,payment_status:status,booking_cancelled_at:o.booking_cancelled_at,course,variant,slots,amount,name,phone,email,line,created_at,paid_at,transfer:o.booking_cancelled_at?null:transfer,quantity:o.quantity,unit_price:o.unit_price,booking_unit:o.booking_unit,cancellation_status:o.cancellation_status,refunded_at:o.refunded_at};
}
export async function listSlots(db,from=new Date().toLocaleDateString('en-CA',{timeZone:'Asia/Taipei'})){
  const rows=await sql(db,`SELECT s.id,s.course_id,c.series,c.course,c.variant,s.date,s.time,c.price,s.capacity,s.booked,c.unit,
    CASE WHEN s.status='CLOSED' OR c.enabled=0 OR d.date IS NOT NULL THEN '關閉' ELSE '開放' END AS status
    FROM slots s JOIN courses c ON c.id=s.course_id LEFT JOIN closed_dates d ON d.date=s.date WHERE s.date>=? ORDER BY s.date,s.time`,from).all();
  return rows.results.flatMap(row=>{
    const effective=effectiveHeartVillageCourse(row);
    if(!effective)return [];
    const {course_id,...slot}=effective;
    return [slot];
  });
}
export async function createOrder(db,hash,d,contest=false,manual=null,ownerNotices=false){
  try{return await ownedOrder(db,hash);}catch(e){if(e.message!=='NOT_FOUND')throw e;}
  const quantity=d.quantity===undefined?1:d.quantity;
  if(!Number.isInteger(quantity)||quantity<1||quantity>100||(contest&&quantity!==1))fail('BAD_REQUEST');
  // A legacy form omits this field; only an explicit boolean true records consent.
  if(d.newsletterOptIn!==undefined&&typeof d.newsletterOptIn!=='boolean')fail('BAD_REQUEST');
  if(contest&&d.newsletterOptIn===true)fail('BAD_REQUEST');
  const fields={};for(const key of ['name','phone','email','line','note'])fields[key]=typeof d[key]==='string'?d[key].trim():'';
  if(d.website||!fields.name||fields.name.length>50||!/^[0-9+\-() ]{7,20}$/.test(fields.phone)||fields.line.length>50||fields.note.length>800||
    (!contest&&!fields.email)||(fields.email&&(fields.email.length>100||!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(fields.email))))fail('BAD_REQUEST');
  if(!Array.isArray(d.slotIds)||!d.slotIds.length||d.slotIds.length>12||new Set(d.slotIds).size!==d.slotIds.length||d.slotIds.some(s=>typeof s!=='string'||s.length>140))fail('BAD_REQUEST');
  const rows=await sql(db,`SELECT s.*,c.course,c.variant,c.price,c.unit,c.contest,c.required_slots,c.max_slots,c.enabled
    FROM slots s JOIN courses c ON c.id=s.course_id WHERE s.id IN (${d.slotIds.map(()=>'?').join(',')})`,...d.slotIds).all();
  const raw=rows.results[0];
  if(!raw||rows.results.length!==d.slotIds.length||rows.results.some(x=>x.course_id!==raw.course_id)||raw.required_slots!==d.slotIds.length||d.slotIds.length>raw.max_slots)fail('BAD_REQUEST');
  // Keep legacy slot IDs and historic order snapshots, but never trust stale D1
  // Heart Village labels/prices or permit retired single/double 10mL options.
  const s=effectiveHeartVillageCourse(raw);
  if(!s||Boolean(s.contest)!==contest||!s.enabled||(!contest&&s.price<=0))fail('COURSE_UNAVAILABLE');
  const orderId=id('HF'),timestamp=now();
  try{
    await db.batch([
      sql(db,`INSERT INTO orders(id,access_hash,course_id,course,variant,amount,name,phone,email,line,note,status,created_at,hold_until,quantity,unit_price,booking_unit,paid_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,orderId,hash,s.course_id,s.course,s.variant,s.price*quantity,fields.name,fields.phone,fields.email,fields.line,fields.note,manual?(manual.received?'PAID':'LINE_CONFIRMATION'):(contest?'LINE_CONFIRMATION':'PENDING'),timestamp,timestamp+1800,quantity,s.price,s.unit,manual?.received?timestamp:null),
      ...d.slotIds.map(slotId=>sql(db,'INSERT INTO order_slots(order_id,slot_id) VALUES(?,?)',orderId,slotId)),
      ...(d.newsletterOptIn===true?[sql(db,
        'INSERT INTO order_newsletter_consents(order_id,consent_version,consent_at) VALUES(?,?,?)',
        orderId,'course-booking-v1',timestamp)]:[]),
      ...(manual?[sql(db,'INSERT INTO admin_audit(action,target,created_at) VALUES(?,?,?)',manual.received?'MANUAL_ORDER_RECEIVED':'MANUAL_ORDER_UNPAID',orderId,timestamp)]:[]),
      ...(ownerNotices&&!manual?[sql(db,'INSERT INTO admin_audit(action,target,created_at) VALUES(?,?,?)',contest?'OWNER_REG_LINE':'OWNER_REG_PENDING',orderId,timestamp)]:[])
    ]);
  }catch(e){
    // A competing request using the same token may have committed first.
    try{return await ownedOrder(db,hash);}catch(_){}
    if(String(e).includes('SLOT_FULL'))fail('SLOT_FULL');throw e;
  }
  return ownedOrder(db,hash,orderId);
}
export async function startCheckout(db,hash,orderId){
  let order=await ownedOrder(db,hash,orderId);
  if(order.booking_cancelled_at)fail('ORDER_STATE_CONFLICT');
  if(order.status==='PAID'||order.attempt?.status==='PENDING')return order;
  if(order.status==='LINE_CONFIRMATION')fail('BAD_REQUEST');
  try{
    await db.batch([
      sql(db,"UPDATE orders SET status='PENDING',hold_until=? WHERE id=? AND status IN ('CANCELLED','FAILED','PENDING')",now()+1800,order.id),
      sql(db,`INSERT INTO payment_attempts(id,order_id,ordinal,status,timestamp,deadline)
        SELECT ?,?,COALESCE(MAX(ordinal),0)+1,'PENDING',?,? FROM payment_attempts WHERE order_id=? HAVING COALESCE(MAX(ordinal),0)<20`,id('H'),order.id,now(),atmDeadline(now(),Math.min(...order.slots.map(s=>s.starts_at))),order.id)
    ]);
  }catch(e){
    const latest=await ownedOrder(db,hash,order.id);
    if(latest.status==='PAID'||latest.attempt?.status==='PENDING')return latest;
    if(String(e).includes('SLOT_FULL'))fail('SLOT_FULL');
    if(String(e).includes('COURSE_UNAVAILABLE'))fail('COURSE_UNAVAILABLE');throw e;
  }
  order=await ownedOrder(db,hash,order.id);
  if(order.attempt?.status!=='PENDING')fail('PAYMENT_ATTEMPTS_EXHAUSTED');
  return order;
}
export async function cancelOrder(db,hash,orderId){
  const o=await ownedOrder(db,hash,orderId);
  if(o.status==='PAID'||o.attempt?.status==='PENDING'||o.status==='LINE_CONFIRMATION')fail('PAYMENT_PENDING');
  try{await sql(db,"UPDATE orders SET status='CANCELLED' WHERE id=? AND status IN ('PENDING','FAILED','CANCELLED')",o.id).run();}
  catch(e){if(String(e).includes('PAYMENT_PENDING'))fail('PAYMENT_PENDING');throw e;}
  const latest=await ownedOrder(db,hash,o.id);if(latest.status!=='CANCELLED')fail('PAYMENT_PENDING');return latest;
}
export async function notifyOrder(db,n,ownerNotices=false){
  const a=await sql(db,'SELECT * FROM payment_attempts WHERE id=?',n.merchantOrderNo).first();
  if(!a)fail('NOT_FOUND');
  const o=await getOrder(db,'id=?',a.order_id);
  if(o.amount!==n.amount)fail('AMOUNT_MISMATCH');
  if(o.status==='PAID'){
    if(n.status==='PAID'&&o.trade_no!==n.tradeNo)fail('TRADE_CONFLICT');return;
  }
  if(n.status==='PAID'){
    if(!n.tradeNo||a.status!=='PENDING'||o.attempt.id!==a.id||o.status!=='PENDING')fail('PAYMENT_PENDING');
    // One statement atomically sets order, attempt and all permanent records.
    // The trigger refuses conflicting transitions and updates the attempt too.
    const payment=sql(db,"UPDATE payment_attempts SET status='PAID',trade_no=? WHERE id=? AND status='PENDING'",n.tradeNo,a.id);
    // Production event and verified payment commit atomically. Replay cannot enqueue twice.
    const result=ownerNotices?(await db.batch([payment,sql(db,"INSERT INTO admin_audit(action,target,created_at) SELECT 'OWNER_PAYMENT_PAID',?,? WHERE EXISTS(SELECT 1 FROM orders WHERE id=? AND status='PAID' AND trade_no=?) AND NOT EXISTS(SELECT 1 FROM admin_audit WHERE action='OWNER_PAYMENT_PAID' AND target=?)",o.id,now(),o.id,n.tradeNo,o.id)]))[0]:await payment.run();
    if(!result.meta.changes){const latest=await getOrder(db,'id=?',a.order_id);if(latest.status!=='PAID'||latest.trade_no!==n.tradeNo)fail('TRADE_CONFLICT');}
  }else if(n.status==='FAILED'){
    await sql(db,"UPDATE payment_attempts SET status='FAILED' WHERE id=? AND status='PENDING'",a.id).run();
  }else fail('BAD_REQUEST');
}
export async function expireDrafts(db){
  // Never expire an attempt with an unknown provider result.
  await sql(db,`UPDATE orders SET status='CANCELLED' WHERE status IN ('PENDING','FAILED') AND hold_until<?
    AND NOT EXISTS(SELECT 1 FROM payment_attempts WHERE order_id=orders.id AND status IN ('PENDING','PAID'))`,now()).run();
}
export async function manualOrder(db,d){
  if(!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(d.request_id||'')||d.confirmed!==true||typeof d.received!=='boolean')fail('BAD_REQUEST');
  const reference=typeof d.reference==='string'?d.reference.trim():'';
  if(reference.length>150||(d.received&&!reference)||typeof d.note!=='string'||d.note.length>500)fail('BAD_REQUEST');
  const hash=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode('hana-focus-manual:'+d.request_id))),x=>x.toString(16).padStart(2,'0')).join('');
  const payload={...d,note:d.note.trim()+'\n管理者手動成立｜'+(d.received?'已確認實際收款；參考：'+reference:'待收款')};
  let existing;try{existing=await ownedOrder(db,hash);}catch(e){if(e.message!=='NOT_FOUND')throw e;}
  const order=existing||await createOrder(db,hash,payload,false,{received:d.received});
  if(['name','phone','email','line','note'].some(k=>order[k]!==String(payload[k]||'').trim())||order.quantity!==(d.quantity??1)||!Array.isArray(d.slotIds)||JSON.stringify(order.slots.map(s=>s.id).sort())!==JSON.stringify([...d.slotIds].sort())||order.status!==(d.received?'PAID':'LINE_CONFIRMATION'))fail('ORDER_STATE_CONFLICT');
  return {order:publicOrder(order)};
}
const archiveState=`COALESCE((SELECT a.action FROM admin_audit a WHERE a.target=o.id AND a.action IN ('ARCHIVE_ORDER','RESTORE_ORDER') ORDER BY a.id DESC LIMIT 1),'RESTORE_ORDER')`;
export async function adminAction(db,path,d){
  if(path==='/api/admin/cancel-reservation'){
    if(typeof d.id!=='string'||d.confirmed!==true||typeof d.reason!=='string'||!d.reason.trim()||d.reason.length>500)fail('BAD_REQUEST');
    const order=await getOrder(db,'id=?',d.id);
    await sql(db,'UPDATE orders SET booking_cancelled_at=?,booking_cancel_reason=? WHERE id=? AND booking_cancelled_at IS NULL',now(),d.reason.trim(),order.id).run();
    return {order:publicOrder(await getOrder(db,'id=?',order.id))};
  }
  if(path==='/api/admin/manual-order')return manualOrder(db,d);
  if(['/api/admin/archive-order','/api/admin/restore-order'].includes(path)){
    if(typeof d.id!=='string'||!/^[A-Za-z0-9_-]{1,100}$/.test(d.id)||d.confirmed!==true)fail('BAD_REQUEST');
    if(path.endsWith('restore-order')){
      const row=await sql(db,'SELECT id FROM orders WHERE id=?',d.id).first();if(!row)fail('NOT_FOUND');
      await sql(db,'INSERT INTO admin_audit(action,target,created_at) VALUES(?,?,?)','RESTORE_ORDER',d.id,now()).run();return {id:d.id,archived:false};
    }
    const result=await db.batch([
      sql(db,`UPDATE orders SET status='CANCELLED' WHERE id=? AND status IN ('PENDING','FAILED','CANCELLED') AND NOT EXISTS(SELECT 1 FROM payment_attempts WHERE order_id=orders.id AND status IN ('PENDING','PAID'))`,d.id),
      sql(db,`INSERT INTO admin_audit(action,target,created_at) SELECT 'ARCHIVE_ORDER',id,? FROM orders WHERE id=? AND status='CANCELLED' AND NOT EXISTS(SELECT 1 FROM payment_attempts WHERE order_id=orders.id AND status IN ('PENDING','PAID'))`,now(),d.id)
    ]);if(!result[0].meta.changes)fail('ORDER_STATE_CONFLICT');return {id:d.id,archived:true};
  }

  if(['/api/admin/refund-request','/api/admin/refund-confirm'].includes(path)){
    if(typeof d.id!=='string')fail('BAD_REQUEST');
    const o=await sql(db,'SELECT * FROM orders WHERE id=?',d.id).first();if(!o)fail('NOT_FOUND');
    if(o.status!=='PAID')fail('REFUND_STATE_CONFLICT');
    if(path.endsWith('refund-request')){
      const reason=typeof d.reason==='string'?d.reason.trim():'';
      if(!reason||reason.length>500)fail('BAD_REQUEST');
      await sql(db,"UPDATE orders SET cancellation_status='REFUND_PENDING',cancellation_reason=?,refund_requested_at=? WHERE id=? AND cancellation_status='NONE'",reason,now(),o.id).run();
    }else{
      const reference=typeof d.reference==='string'?d.reference.trim():'';
      if(!reference||reference.length>200||d.confirmed!==true||d.amount!==o.amount)fail('BAD_REQUEST');
      if(o.cancellation_status==='NONE')fail('REFUND_STATE_CONFLICT');
      if(o.cancellation_status==='REFUNDED'&&o.refund_reference!==reference)fail('REFUND_STATE_CONFLICT');
      await sql(db,"UPDATE orders SET cancellation_status='REFUNDED',refund_reference=?,refunded_at=? WHERE id=? AND cancellation_status='REFUND_PENDING'",reference,now(),o.id).run();
    }
    return {order:publicOrder(await getOrder(db,'id=?',o.id))};
  }
  if(path==='/api/admin/calendar'){
    const month=String(d.month||'');
    if(!/^\d{4}-(0[1-9]|1[0-2])$/.test(month))fail('BAD_REQUEST');
    const from=month+'-01',until=new Date(Date.UTC(Number(month.slice(0,4)),Number(month.slice(5,7)),1)).toISOString().slice(0,10);
    const dates=await sql(db,'SELECT date,reason FROM closed_dates WHERE date>=? AND date<? ORDER BY date',from,until).all();
    const courses=await sql(db,'SELECT id,series,course,variant,price,unit,required_slots,max_slots,contest,capacity,enabled FROM courses ORDER BY series,course,variant').all();
    const slots=await sql(db,`SELECT s.id,s.course_id,c.series,c.course,c.variant,c.enabled,s.date,s.time,s.starts_at,s.capacity,s.booked,s.status,
      CASE WHEN s.status='OPEN' AND c.enabled=1 AND d.date IS NULL AND s.booked<s.capacity AND s.starts_at>=? THEN 1 ELSE 0 END AS bookable
      FROM slots s JOIN courses c ON c.id=s.course_id LEFT JOIN closed_dates d ON d.date=s.date
      WHERE s.date>=? AND s.date<? ORDER BY s.date,s.time`,now()+129600,from,until).all();
    return {management_version:1,dates:dates.results,
      courses:courses.results.map(row=>effectiveHeartVillageCourse(row)||{...row,enabled:0}),
      slots:slots.results.map(row=>effectiveHeartVillageCourse(row)||{...row,enabled:0,bookable:0,status:'CLOSED'})};
  }
  if(path==='/api/admin/create-slot'){
    const date=String(d.date||''),time=String(d.time||''),courseId=String(d.courseId||''),capacity=d.capacity;
    if(!/^\d{4}-\d{2}-\d{2}$/.test(date)||new Date(date+'T00:00:00Z').toISOString().slice(0,10)!==date||
      !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)||!courseId||courseId.length>200||
      !Number.isInteger(capacity)||capacity<1||capacity>100)fail('BAD_REQUEST');
    const startsAt=Math.floor(Date.parse(date+'T'+time+':00+08:00')/1000);
    if(startsAt<now()+129600||startsAt>now()+86400*550)fail('BAD_REQUEST');
    const course=await sql(db,'SELECT id FROM courses WHERE id=? AND enabled=1',courseId).first();
    if(!course||!effectiveHeartVillageCourse(course))fail('COURSE_UNAVAILABLE');
    const existing=await sql(db,'SELECT id FROM slots WHERE course_id=? AND date=? AND time=?',courseId,date,time).first();
    if(existing)fail('CAPACITY_CONFLICT');
    const slotId='admin-'+crypto.randomUUID();
    await db.batch([
      sql(db,'INSERT INTO slots(id,course_id,date,time,starts_at,capacity,booked,status) VALUES(?,?,?,?,?,?,0,?)',slotId,courseId,date,time,startsAt,capacity,'OPEN'),
      sql(db,'INSERT INTO admin_audit(action,target,created_at) VALUES(?,?,?)','CREATE_SLOT',slotId,now())
    ]);return {id:slotId};
  }
  if(path==='/api/admin/orders'){
    const before=Number.isSafeInteger(d.before)?d.before:now()+1,beforeId=typeof d.beforeId==='string'?d.beforeId:'\uffff';
    const rows=await sql(db,`SELECT id,course,variant,name,phone,email,line,note,amount,status,trade_no,created_at,paid_at,quantity,unit_price,booking_unit,cancellation_status,cancellation_reason,refund_reference,refund_requested_at,refunded_at,booking_cancelled_at,booking_cancel_reason,
      CASE WHEN ${archiveState}='ARCHIVE_ORDER' THEN 1 ELSE 0 END AS archived,
      (SELECT MIN(created_at) FROM admin_audit WHERE action='RSVP_CONFIRMED' AND target=o.id) AS rsvp_confirmed_at,
      (SELECT group_concat(session,' / ') FROM (SELECT s.date||' '||s.time AS session FROM order_slots os JOIN slots s ON s.id=os.slot_id WHERE os.order_id=o.id ORDER BY s.starts_at,s.id)) AS sessions
      FROM orders o WHERE created_at<? OR (created_at=? AND id<?) ORDER BY created_at DESC,id DESC LIMIT 200`,before,before,beforeId).all();return {orders:rows.results.map(o=>({...o,payment_status:o.status,status:o.booking_cancelled_at?'CANCELLED':o.status}))};
  }
  if(path==='/api/admin/slots')return {slots:await listSlots(db,typeof d.from==='string'?d.from:'0000')};
  if(path==='/api/admin/slot'){
    if(typeof d.id!=='string'||!['OPEN','CLOSED'].includes(d.status)||!Number.isInteger(d.capacity)||d.capacity<1||d.capacity>100)fail('BAD_REQUEST');
    const result=await db.batch([
      sql(db,'UPDATE slots SET status=?,capacity=? WHERE id=? AND booked<=?',d.status,d.capacity,d.id,d.capacity),
      sql(db,'INSERT INTO admin_audit(action,target,created_at) VALUES(?,?,?)',JSON.stringify({status:d.status,capacity:d.capacity}),d.id,now())
    ]);if(!result[0].meta.changes)fail('CAPACITY_CONFLICT');return {};
  }
  if(path==='/api/admin/date'){
    if(!/^\d{4}-\d{2}-\d{2}$/.test(d.date)||typeof d.closed!=='boolean')fail('BAD_REQUEST');
    await db.batch([d.closed?sql(db,'INSERT INTO closed_dates(date,reason) VALUES(?,?) ON CONFLICT(date) DO UPDATE SET reason=excluded.reason',d.date,String(d.reason||'').slice(0,200)):sql(db,'DELETE FROM closed_dates WHERE date=?',d.date),
      sql(db,'INSERT INTO admin_audit(action,target,created_at) VALUES(?,?,?)',d.closed?'CLOSE_DATE':'REMOVE_DATE_OVERRIDE',d.date,now())]);return {};
  }
  if(path==='/api/admin/cancel'){
    const row=await sql(db,'SELECT access_hash FROM orders WHERE id=?',d.id).first();if(!row)fail('NOT_FOUND');
    return {order:publicOrder(await cancelOrder(db,row.access_hash,d.id))};
  }
  fail('NOT_FOUND');
}
