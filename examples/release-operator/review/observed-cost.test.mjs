import assert from "node:assert/strict";
import test from "node:test";
import {replay} from "./observed-cost.mjs";
function receipt(first, archiveOK, bootOK) {
  return {id:"audit-1",mode:"audit",actualMoneyMovedCents:0,evidence:{
    order:first==="boot"?["boot","archive"]:["archive","boot"],
    archive:{ok:archiveOK,elapsedMs:13.25},boot:{ok:bootOK,elapsedMs:45.75}}};
}
const run = (...receipts) => replay({schema:1,receipts});
test("all eight recorded outcomes reproduce the v1 score alongside measured delay",()=>{
  for (const first of ["archive","boot"]) for (const a of [false,true]) for(const b of [false,true]) {
    const row=receipt(first,a,b);
    const observed = first==="archive" && !a ? 13.25 : first==="boot" && !b ? 45.75 : 59;
    const model = first==="archive" && !a ? 24 : first==="boot" && !b ? 5 : 29;
    assert.deepEqual(run(row),{model:"observed-cost-replay-v1",cases:1,observedDelayMs:observed,v1ModeledDelayMs:model});
  }
});
test("partial and duplicate datasets cannot produce a score",()=>{
  const valid=receipt("archive",false,true);
  const partial=structuredClone(valid);
  partial.id="audit-2";delete partial.evidence.boot.elapsedMs;
  partial.evidence.boot.bootMs=1598;
  assert.throws(()=>run(valid,partial),/paired/);
  assert.throws(()=>run(valid,valid),/sequence/);
  for (const value of [null,-1,Infinity,"2"]) {
    partial.evidence.boot.elapsedMs=value;
    assert.throws(()=>run(partial),/paired/);
  }
});
