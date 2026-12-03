import {rsvpRequest} from './rsvp.mjs';
import {ownerNoticesEnabled,kickOwnerNotices} from './owner-notices.mjs';
import {mailAdmin,deliver} from './resend-mail.mjs';
import {requestOtp,verifyOtp,cleanOtp} from './otp.mjs';
import {recoverOrder} from './recovery.mjs';
import {saveAccount,reconcileExpired} from './atm.mjs';
import {focusSyncAction} from './focus-sync.mjs';
import {newsletterBridgeConfigured,newsletterOptinAvailable,syncPaidNewsletterConsents} from './newsletter-bridge.mjs';
import {checkout,sha256,verifyNotification,verifyAccount,equal} from './newebpay.mjs';
import {createOrder,ownedOrder,startCheckout,cancelOrder,notifyOrder,listSlots,expireDrafts,adminAction,publicOrder} from './orders.mjs';
export default {
  async scheduled(event,env,ctx){kickOwnerNotices(env,ctx);ctx.waitUntil(Promise.all([expireDrafts(env.DB),reconcileExpired(env),syncPaidNewsletterConsents(env.DB,env),cleanOtp(env.DB)]));},
  async fetch(request,env,ctx){
    const url=new URL(request.url),headers={'Cache-Control':'no-store','Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff'};
    const reply=(data,status=200)=>Response.json(data,{status,headers});
    if(url.pathname==='/rsvp')return rsvpRequest(request,env,(id,mail)=>deliver(env,'rsvp-notify-'+id,'hanasscent@gmail.com',mail,(...args)=>fetch(...args)));
    if(url.pathname==='/payment/return'&&['GET','POST'].includes(request.method)){
      // Diagnostic only: ReturnURL never changes payment state or authorizes a booking.
      if(request.method==='POST')try{const form=await request.formData();const code=String(form.get('Status')||'UNKNOWN');if(/^[A-Z0-9_]{1,40}$/.test(code))await env.DB.prepare('INSERT INTO admin_audit(action,target,created_at) VALUES(?,?,?)').bind('UNVERIFIED_RETURN_CODE',code,Math.floor(Date.now()/1000)).run();}catch(_){}
      return new Response(null,{status:303,headers:{...headers,Location:env.SITE_ORIGIN+'/?payment=return'}});
    }
    if(['/payment/notify','/payment/account'].includes(url.pathname)&&request.method==='POST'){
      let stage='PARSE';
      try{const raw=await request.text();if(raw.length>40000)return reply({ok:false},413);const type=request.headers.get('Content-Type')||'';const form=type.toLowerCase().startsWith('multipart/form-data')?await new Response(raw,{headers:{'Content-Type':type}}).formData():new URLSearchParams(raw);if(url.pathname==='/payment/account'){stage='ACCOUNT';await saveAccount(env.DB,await verifyAccount(form,env));return new Response(null,{status:303,headers:{...headers,Location:env.SITE_ORIGIN+'/?payment=return'}});}stage='VERIFY';const notification=await verifyNotification(form,env);stage='UPDATE';await notifyOrder(env.DB,notification,ownerNoticesEnabled(env));if(notification.status==='PAID')kickOwnerNotices(env,ctx);return new Response('SUCCESS',{headers});}
      catch(error){const code=['CONFIGURATION','INVALID_NOTIFICATION','NOT_FOUND','AMOUNT_MISMATCH','PAYMENT_PENDING','TRADE_CONFLICT'].includes(error.message)||/^ACCOUNT_(MPG[0-9]{5}|PROVIDER_FAILED|METHOD|BANK|NUMBER|EXPIRY_FORMAT|EXPIRY_DATE|DEADLINE_MISMATCH)$/.test(error.message)?error.message:'PROCESSING_ERROR';try{await env.DB.prepare('INSERT INTO admin_audit(action,target,created_at) VALUES(?,?,?)').bind('NOTIFY_REJECTED',stage+':'+code+':'+(['Error','TypeError','SyntaxError','OperationError'].includes(error.name)?error.name:'OTHER'),Math.floor(Date.now()/1000)).run();}catch(_){}return reply({ok:false,error:'NOTIFICATION_NOT_ACCEPTED'},503);}
    }
    if(url.pathname==='/api/capabilities'&&request.method==='GET'){
      if(request.headers.get('Origin')===env.SITE_ORIGIN)headers['Access-Control-Allow-Origin']=env.SITE_ORIGIN;
      return reply({ok:true,newsletterOptInAvailable:await newsletterOptinAvailable(env.DB,env)});
    }
    if(url.pathname==='/api/slots'&&request.method==='GET'){
      if(request.headers.get('Origin')===env.SITE_ORIGIN)headers['Access-Control-Allow-Origin']=env.SITE_ORIGIN;
      try{return reply({ok:true,slots:await listSlots(env.DB)});}catch(_){return reply({ok:false,error:'SERVICE_UNAVAILABLE'},503);}
    }
    if(url.pathname==='/api/focus/calendar-sync'){
      if(request.method!=='POST')return reply({ok:false},405);
      const token=(request.headers.get('Authorization')||'').replace(/^Bearer /,'');
      if(!env.FOCUS_SYNC_TOKEN||env.FOCUS_SYNC_TOKEN.length<32||!equal(token,env.FOCUS_SYNC_TOKEN))return reply({ok:false,error:'UNAUTHORIZED'},401);
      try{const raw=await request.text();if(raw.length>10000)return reply({ok:false},413);return reply({ok:true,...await focusSyncAction(env.DB,JSON.parse(raw))});}
      catch(e){return reply({ok:false,error:['BAD_REQUEST','SYNC_SOURCE_CHANGED','ENROLLED_REVIEW_REQUIRED','SYNC_TOO_SOON','SYNC_DATE_BLOCKED','SYNC_INCOMPLETE'].includes(e.message)?e.message:'SYNC_UNAVAILABLE'},409);}
    }
    const api=url.pathname.startsWith('/api/')||url.pathname.startsWith('/orders')||url.pathname==='/contest';
    if(!api){
      if(env.NEWEBPAY_ENV==='production'&&['/','/index.html'].includes(url.pathname)&&url.origin!==env.SITE_ORIGIN)return new Response(null,{status:302,headers:{...headers,Location:env.SITE_ORIGIN+url.search}});
      if(!env.ASSETS)return reply({ok:false},404);
      const asset=await env.ASSETS.fetch(request),h=new Headers(asset.headers);
      for(const [k,v] of Object.entries(headers))h.set(k,v);h.set('X-Frame-Options','DENY');
      if(url.pathname.startsWith('/admin'))h.set('Content-Security-Policy',"default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'");
      return new Response(asset.body,{status:asset.status,headers:h});
    }
    const admin=url.pathname.startsWith('/api/admin/'),allowedOrigin=admin?url.origin:env.SITE_ORIGIN;
    if(request.headers.get('Origin')!==allowedOrigin)return reply({ok:false},403);
    headers['Access-Control-Allow-Origin']=allowedOrigin;headers.Vary='Origin';
    if(request.method==='OPTIONS')return new Response(null,{status:204,headers:{...headers,'Access-Control-Allow-Methods':'POST, OPTIONS','Access-Control-Allow-Headers':'Content-Type, Authorization'}});
    if(request.method!=='POST')return reply({ok:false},405);
    try{
      const token=(request.headers.get('Authorization')||'').replace(/^Bearer /,'');
      if(admin){
        if(!env.ADMIN_TOKEN||env.ADMIN_TOKEN.length<32||!equal(token,env.ADMIN_TOKEN))return reply({ok:false,error:'UNAUTHORIZED'},401);
        const raw=await request.text();if(raw.length>10000)return reply({ok:false},413);
        if(url.pathname.startsWith('/api/admin/mail/'))return reply({ok:true,...await mailAdmin(env,url.pathname,JSON.parse(raw))});
        return reply({ok:true,...await adminAction(env.DB,url.pathname,JSON.parse(raw))});
      }
      if(['/orders/otp/request','/orders/otp/verify'].includes(url.pathname)){
        try{const raw=await request.text();if(raw.length>2048)return reply({ok:false,error:'NOT_FOUND'},404);
          const result=await (url.pathname.endsWith('/request')?requestOtp:verifyOtp)(env,JSON.parse(raw),request.headers.get('CF-Connecting-IP'));
          return reply({ok:true,...result});
        }catch(e){const code=['RATE_LIMIT','CONFIGURATION'].includes(e.message)?e.message:'NOT_FOUND';return reply({ok:false,error:code},code==='RATE_LIMIT'?429:code==='CONFIGURATION'?503:404);}
      }
      if(url.pathname==='/orders/recover'){
        try{const raw=await request.text();if(raw.length>2048)return reply({ok:false,error:'NOT_FOUND'},404);
          return reply({ok:true,order:await recoverOrder(env.DB,JSON.parse(raw),request.headers.get('CF-Connecting-IP'))});
        }catch(e){return reply({ok:false,error:e.message==='RATE_LIMIT'?'RATE_LIMIT':'NOT_FOUND'},e.message==='RATE_LIMIT'?429:404);}
      }
      if(!/^[a-f0-9]{64}$/.test(token))return reply({ok:false},401);
      const raw=await request.text();if(raw.length>10000)return reply({ok:false},413);
      const d=JSON.parse(raw),hash=await sha256(token);let order,payment;
      if(url.pathname==='/orders'||url.pathname==='/contest'){
        const {slotIds,name,phone,email,line,note,website,quantity,newsletterOptIn}=d;
        if(newsletterOptIn===true&&
          (!newsletterBridgeConfigured(env)||!await newsletterOptinAvailable(env.DB,env)))throw Error('CONFIGURATION');
        order=await createOrder(env.DB,hash,{slotIds,name,phone,email,line,note,website,quantity,
          newsletterOptIn:newsletterOptIn===true},url.pathname==='/contest',null,ownerNoticesEnabled(env));
        kickOwnerNotices(env,ctx);
      }else if(url.pathname==='/orders/status')order=await ownedOrder(env.DB,hash,d.id);
      else if(url.pathname==='/orders/cancel')order=await cancelOrder(env.DB,hash,d.id);
      else if(url.pathname==='/orders/checkout'){
        if(!env.NEWEBPAY_MERCHANT_ID||new TextEncoder().encode(env.NEWEBPAY_HASH_KEY||'').length!==32||new TextEncoder().encode(env.NEWEBPAY_HASH_IV||'').length!==16||!['test','production'].includes(env.NEWEBPAY_ENV)||!/^https:\/\//.test(env.PUBLIC_ORIGIN||''))throw new Error('CONFIGURATION');
        order=await startCheckout(env.DB,hash,d.id);if(order.status==='PENDING'&&!order.attempt.account_no)payment=await checkout(order,env);
      }else return reply({ok:false},404);
      return reply({ok:true,order:publicOrder(order),payment});
    }catch(err){
      const codes=['BAD_REQUEST','SLOT_FULL','NOT_FOUND','PAYMENT_PENDING','COURSE_UNAVAILABLE','CONFIGURATION','CAPACITY_CONFLICT','PAYMENT_ATTEMPTS_EXHAUSTED','REFUND_STATE_CONFLICT','ORDER_STATE_CONFLICT','MAIL_DISABLED','UNKNOWN_TEMPLATE','MISSING_BOOKING_DETAILS'];
      const error=codes.includes(err.message)?err.message:'SERVICE_UNAVAILABLE';return reply({ok:false,error},['SERVICE_UNAVAILABLE','CONFIGURATION'].includes(error)?503:409);
    }
  }
};
