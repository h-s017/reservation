// Reservation-owned consent -> existing HANA Supabase newsletter list.
// No browser can invoke this bridge. Only verified PAID, uncancelled orders qualify.
const now=()=>Math.floor(Date.now()/1000);
const endpoint='https://uzqaodfmnrjrsbvxhlmh.supabase.co/functions/v1/reservation-newsletter-enroll';
export const newsletterBridgeConfigured=env=>
  env?.NEWSLETTER_OPTIN_ENABLED==='true'&&
  typeof env?.RESERVATION_NEWSLETTER_TOKEN==='string'&&
  env.RESERVATION_NEWSLETTER_TOKEN.length>=50;

export async function newsletterOptinAvailable(db,env){
  if(!newsletterBridgeConfigured(env))return false;
  try{
    const row=await db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='order_newsletter_consents'").first();
    return row?.name==='order_newsletter_consents';
  }catch{return false;}
}
const eligible=()=>`o.status='PAID' AND o.booking_cancelled_at IS NULL
 AND (o.cancellation_status IS NULL OR o.cancellation_status='NONE')`;
export async function syncPaidNewsletterConsents(db,env,fetcher=fetch){
  if(!newsletterBridgeConfigured(env))return {enabled:false,attempted:0,success:0};
  let rows;
  try{
    const rs=await db.prepare(`SELECT c.order_id, c.consent_version, c.consent_at, c.state, c.attempts,
       o.name, o.email FROM order_newsletter_consents c
       JOIN orders o ON o.id=c.order_id
       WHERE ${eligible()} AND
         ((c.state='pending' AND c.next_retry_at<=?)
           OR (c.state='sending' AND c.locked_at<?))
       ORDER BY c.consent_at ASC LIMIT 5`)
       .bind(now(),now()-600).all();
    rows=rs.results||[];
  }catch{return {enabled:false,attempted:0,success:0};} // Until the D1 migration has been applied.
  let success=0,attempted=0;
  for(const row of rows){
    const t=now();
    const claim=await db.prepare(`UPDATE order_newsletter_consents
      SET state='sending',locked_at=?,attempts=attempts+1
      WHERE order_id=? AND
        ((state='pending' AND next_retry_at<=?) OR (state='sending' AND locked_at<?))
        AND EXISTS (SELECT 1 FROM orders o WHERE o.id=order_newsletter_consents.order_id AND ${eligible()})
      RETURNING order_id`)
      .bind(t,row.order_id,t,t-600).first().catch(()=>null);
    if(!claim)continue;
    attempted++;
    let accepted=false;
    try{
      const r=await fetcher(endpoint,{
        method:'POST',redirect:'error',
        signal:AbortSignal.timeout(10000),
        headers:{'Content-Type':'application/json','x-reservation-newsletter-token':env.RESERVATION_NEWSLETTER_TOKEN},
        body:JSON.stringify({order_id:row.order_id,name:row.name,email:row.email,
          consent_version:row.consent_version,consent_at:row.consent_at})
      });
      if(!r.ok)throw Error('receiver_unavailable');
      const d=await r.json();
      if(d?.ok!==true||!['subscribed','already_subscribed','suppressed'].includes(d.status))throw Error('invalid_ack');
      accepted=true;
    }catch{
      const delay=Math.min(3600,60*2**Math.min(6,Number(row.attempts)||0));
      await db.prepare(`UPDATE order_newsletter_consents
        SET state='pending',next_retry_at=?,locked_at=NULL,last_error='sync_not_confirmed'
        WHERE order_id=? AND state='sending' AND locked_at=?`)
        .bind(t+delay,row.order_id,t).run().catch(()=>{});
    }
    if(accepted){
      success++;
      await db.prepare(`UPDATE order_newsletter_consents
        SET state='synced',synced_at=?,locked_at=NULL,last_error=NULL
        WHERE order_id=? AND state='sending' AND locked_at=?`)
        .bind(t,row.order_id,t).run().catch(()=>{});
    }
  }
  return {enabled:true,attempted,success};
}
