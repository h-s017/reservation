import test from 'node:test';import assert from 'node:assert/strict';
import {fixture} from './db.mjs';import {rsvpLink,rsvpRequest} from '../src/rsvp.mjs';
test('RSVP test GET is inert; POST verifies origin, records once and notifies once',async()=>{
 const env={DB:fixture(),ADMIN_TOKEN:'a'.repeat(40),PUBLIC_ORIGIN:'https://worker.example'},id='test-rsvp-v2-'+new Date().toISOString().slice(0,10)+'-experience',url=await rsvpLink(env,id);let n=0;const notify=async()=>{n++;};
 const read=await rsvpRequest(new Request(url),env,notify);assert.equal(read.status,200);assert.equal(n,0);
 const post=origin=>new Request(url,{method:'POST',headers:{Origin:origin},body:'confirm=yes'});
 assert.equal((await rsvpRequest(post('https://evil.example'),env,notify)).status,403);
 await rsvpRequest(post('https://worker.example'),env,notify);await rsvpRequest(post('https://worker.example'),env,notify);assert.equal(n,1);
 assert.equal(env.DB.sqlite.prepare("SELECT COUNT(*) n FROM admin_audit WHERE action='RSVP_TEST_CONFIRMED'").get().n,1);
 assert.equal(env.DB.sqlite.prepare("SELECT COUNT(*) n FROM admin_audit WHERE action='RSVP_CONFIRMED'").get().n,0);
});
