import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture} from './db.mjs';
import {createOrder,startCheckout,notifyOrder} from '../src/orders.mjs';
import {newsletterOptinAvailable,syncPaidNewsletterConsents} from '../src/newsletter-bridge.mjs';
import worker from '../src/index.mjs';

const data={slotIds:['s'],name:'訂閱測試',phone:'0912345678',email:'test@example.invalid',line:'',note:''};
const validConfig={NEWSLETTER_OPTIN_ENABLED:'true',RESERVATION_NEWSLETTER_TOKEN:'t'.repeat(64)};
const get=db=>db.sqlite.prepare('SELECT * FROM order_newsletter_consents').all();
test('opt-in is optional, unselected and invalid consent cannot create a record',async()=>{
 const db=fixture();
 await createOrder(db,'a'.repeat(64),data);
 assert.equal(get(db).length,0);
 await assert.rejects(createOrder(db,'b'.repeat(64),{...data,newsletterOptIn:'yes'}),/BAD_REQUEST/);
 await assert.rejects(createOrder(db,'c'.repeat(64),{...data,newsletterOptIn:1}),/BAD_REQUEST/);
 assert.equal(get(db).length,0);
});
test('opt-in is saved atomically but never synced while still awaiting payment',async()=>{
 const db=fixture(),r=await createOrder(db,'a'.repeat(64),{...data,newsletterOptIn:true});
 const row=get(db)[0];
 assert.equal(row.order_id,r.id);
 assert.equal(row.consent_version,'course-booking-v1');
 assert.equal(row.state,'pending');
 let sent=0;
 assert.deepEqual(await syncPaidNewsletterConsents(db,validConfig,async()=>{sent++;return Response.json({ok:true,status:'subscribed'});}),{enabled:true,attempted:0,success:0});
 assert.equal(sent,0);
});
test('paid, consented orders sync once, and duplicate payment callbacks never resubscribe',async()=>{
 const db=fixture(),order=await createOrder(db,'a'.repeat(64),{...data,newsletterOptIn:true});
 const checkout=await startCheckout(db,'a'.repeat(64),order.id);
 await notifyOrder(db,{merchantOrderNo:checkout.attempt.id,amount:6500,status:'PAID',tradeNo:'trade-123'});
 let sends=0,received=null;
 const mock=async (url,options)=>{sends++;received=JSON.parse(options.body);assert.equal(options.method,'POST');assert.equal(options.headers['x-reservation-newsletter-token'],validConfig.RESERVATION_NEWSLETTER_TOKEN);return Response.json({ok:true,status:'subscribed'});};
 const outcome=await syncPaidNewsletterConsents(db,validConfig,mock);
 assert.deepEqual(outcome,{enabled:true,attempted:1,success:1});
 assert.equal(sends,1);
 assert.equal(received.email,data.email);
 assert.equal(received.order_id,order.id);
 assert.equal(received.consent_version,'course-booking-v1');
 assert.equal(get(db)[0].state,'synced');
 await notifyOrder(db,{merchantOrderNo:checkout.attempt.id,amount:6500,status:'PAID',tradeNo:'trade-123'});
 await syncPaidNewsletterConsents(db,validConfig,mock);
 assert.equal(sends,1);
});
test('failures remain retryable and do not announce success',async()=>{
 const db=fixture(),o=await createOrder(db,'a'.repeat(64),{...data,newsletterOptIn:true});
 const ck=await startCheckout(db,'a'.repeat(64),o.id);
 await notifyOrder(db,{merchantOrderNo:ck.attempt.id,amount:6500,status:'PAID',tradeNo:'t'});
 const result=await syncPaidNewsletterConsents(db,validConfig,async()=>new Response('server unavailable',{status:503}));
 assert.deepEqual(result,{enabled:true,attempted:1,success:0});
 assert.equal(get(db)[0].state,'pending');
 assert.ok(get(db)[0].next_retry_at>Math.floor(Date.now()/1000));
});
test('cancelled and refunded bookings never sync even when opt-in is stored',async()=>{
 for(const change of [
  "UPDATE orders SET booking_cancelled_at=unixepoch()",
  "UPDATE orders SET cancellation_status='REFUND_PENDING'"
 ]){
  const db=fixture(),o=await createOrder(db,'a'.repeat(64),{...data,newsletterOptIn:true});
  const ck=await startCheckout(db,'a'.repeat(64),o.id);
  await notifyOrder(db,{merchantOrderNo:ck.attempt.id,amount:6500,status:'PAID',tradeNo:'t'});
  db.sqlite.exec(change);
  let calls=0;await syncPaidNewsletterConsents(db,validConfig,async()=>{calls++;return Response.json({ok:true,status:'subscribed'})});
  assert.equal(calls,0);
 }
});
test('worker capability remains hidden unless migration and integration are explicitly enabled',async()=>{
 const db=fixture();
 assert.equal(await newsletterOptinAvailable(db,{}),false);
 assert.equal(await newsletterOptinAvailable(db,validConfig),true);
 const origin='https://reservation.hanascent.com';
 const res=await worker.fetch(new Request('https://worker.test/api/capabilities',{headers:{Origin:origin}}),{DB:db,SITE_ORIGIN:origin});
 assert.equal((await res.json()).newsletterOptInAvailable,false);
 const enabled=await worker.fetch(new Request('https://worker.test/api/capabilities',{headers:{Origin:origin}}),{DB:db,SITE_ORIGIN:origin,...validConfig});
 assert.equal((await enabled.json()).newsletterOptInAvailable,true);
 const req=new Request('https://worker.test/orders',{method:'POST',headers:{Origin:origin,Authorization:'Bearer '+'a'.repeat(64)},body:JSON.stringify({...data,newsletterOptIn:true})});
 const blocked=await worker.fetch(req,{DB:db,SITE_ORIGIN:origin});
 assert.equal(blocked.status,503);
 assert.equal(get(db).length,0);
});
