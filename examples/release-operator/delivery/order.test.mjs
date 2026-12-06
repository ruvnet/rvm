import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { advance } from "../scheduled.mjs";
import { probe } from "../probe.mjs";
import { confirm, validate, sha, signedBytes, readChannel, select } from "./order.mjs";

const base = readFileSync(new URL("./baseline.json", import.meta.url));
const wasm = (await WebAssembly.instantiate(readFileSync(new URL("../policy.wasm", import.meta.url)))).instance.exports;
const empty = {schema:1, paused:false, generation:0, lastSlot:-1, receipts:[]};
const groups = ["stable","reversal","correlated","quiet"];
const slot = 490000, now = (slot + 2) * 3600;
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const fingerprint = sha(publicKey.export({type:"spki", format:"der"}));
const trust = {[fingerprint]: publicKey.export({type:"spki", format:"pem"})};
const state = {schema:1, paused:false, parent:0, lastSlot:slot, last:{mode:"confirmation",
  sourceSha256:"6a29fc3839db7443102218e99577ccd9d8126bf71daf7dd0e5b4a1de692fc87d",
  driverSha256:"029e72c3ff6d25dff601883c0a2523015c0acf88e19c676a3cc23bb7239db37b",
  result:{model:"paired-release-order-v1",slot,creator:"rUv",confirm_parent:true,parent_id:0,candidate_id:0,
    episodes:1250000,validation_episodes:250000,arms:8,steps_per_episode:100,policy_evaluations:1000000000,
    screen_pass:true,frozen_candidate:"cost2p1",arm_order:["cold64","raw64","legacy4","cost2p1","a","b","c","d"],
    validation_total_modeled_ms:[100,100,100,70,80,80,80,80],gain_fraction:0.3,max_gain_fraction_on_validation:0.4,
    paired_delta_95ci_ms:{cold64:[-5,-1],raw64:[-5,-1],legacy4:[-5,-1]},
    strata:groups.map(world=>({world,episodes:62500,candidate_ms:7,baseline_ms:10}))}}};
const confirmation = Buffer.from(JSON.stringify(state));
const data = {candidate:0,previous:sha(base),confirmationCommit:"1".repeat(40),confirmationSha256:sha(confirmation),
  signer:fingerprint,started:now-100,ended:now-10,expires:now+86400,protocol:"independent-paired-holdout-v1",
  rows:Array.from({length:100},(_,i)=>({incident:sha("fixture"+i),regime:groups[i%4],baselineMs:100,candidateMs:70,
    correctBoth:true,bothChecks:true,interventionsBase:0,interventionsNext:0,revoked:false,spendCents:0}))};
function envelope(d) {
  return Buffer.from(JSON.stringify({schema:1,mode:"field",data:d,signature:sign(null,signedBytes(d),privateKey).toString("base64")}));
}
const baseline = ["archive","boot"];

test("declared baseline and unreadable channel preserve incumbent order", () => {
  const ctrl = validate(base,Buffer.alloc(0),{},now);
  assert.equal(ctrl.status,"baseline");
  assert.deepEqual(select(ctrl,[],baseline).order,baseline);
  assert.deepEqual(readChannel("/no/such/rvm-order-file"),{status:"rejected"});
  assert.throws(()=>validate(Buffer.from('{"schema":1,"mode":"baseline","code":1}'),Buffer.alloc(0),{},now));
});
test("signed field record is bound to the exact confirmation, signer, and dates", () => {
  const bytes=envelope(data);
  assert.equal(validate(bytes,confirmation,trust,now).candidate,0);
  for (const [proof,keys,clock] of [[Buffer.from("{}"),trust,now],[confirmation,{},now],[confirmation,trust,data.expires]]) {
    assert.throws(()=>validate(bytes,proof,keys,clock));
  }
  const tamper=JSON.parse(bytes); tamper.data.expires++;
  assert.throws(()=>validate(Buffer.from(JSON.stringify(tamper)),confirmation,trust,now));
  for (const mutate of [d=>d.rows.pop(), d=>{d.rows[0].incident=d.rows[1].incident;},
      d=>{d.rows[0].revoked=true;}, d=>{d.rows[0].spendCents=1;}, d=>{d.rows[0].correctBoth=false;},
      d=>{for (const r of d.rows) if(r.regime==="quiet") r.candidateMs=101;},
      d=>{for (const r of d.rows) r.candidateMs=76;},d=>{d.started=slot*3600;}]) {
    const d=structuredClone(data);mutate(d);assert.throws(()=>validate(envelope(d),confirmation,trust,now));
  }
  for (const mutate of [s=>{s.last.mode="pilot";},s=>{s.last.result.validation_total_modeled_ms[3]=76;},
      s=>{s.last.result.strata[0].candidate_ms=11;}]) {
    const s=structuredClone(state);mutate(s);assert.throws(()=>confirm(s,0));
  }
});
test("slot publishes the reviewed order with both checks and zero spend, failures trigger sticky fallback",async()=>{
  const channel={...validate(envelope(data),confirmation,trust,now),expires:Math.floor(Date.now()/1000)+1000};
  const seen=[];
  const reviewer=(_id,order)=>{seen.push([...order]);return {accepted:true};};
  const run=(prior,s,pass)=>advance(prior,s,wasm,order=>probe(order,{
    boot:async()=>{if (!pass) throw Error("test");return {};},archive:async()=>({})}),reviewer,channel);
  const first=await run(empty,slot,true);
  const failed=await run(first,slot+1,false);
  const reverted=await run(failed,slot+2,true);
  const sticky=await run(reverted,slot+3,true);
  const control=await advance(empty,slot,wasm,order=>probe(order,{archive:async()=>({}),boot:async()=>({})}));
  assert.deepEqual(seen[0],["boot","archive"]);
  assert.deepEqual(seen[0],first.receipts[0].evidence.order);
  assert.deepEqual(seen[2],control.receipts[0].evidence.order);
  assert.deepEqual(sticky.receipts.map(r=>r.evidence.delivery.status),["canary","active","rollback","rollback"]);
  assert(sticky.receipts.every(r=>r.actualMoneyMovedCents===0 && r.evidence.order.length===2 && r.evidence.review.accepted));
  assert.equal(await run(first,slot,true),first);
  const paused={...first,paused:true};assert.equal(await run(paused,slot+1,true),paused);
  assert.equal(select(channel,[],baseline,channel.expires).delivery.status,"rollback");
});
