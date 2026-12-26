import {apply} from './index.js';
import assert from 'node:assert/strict';
const tools = {};
let reason;
apply({tools:{register:t=>{tools[t.name]=t}},get:()=>({async *stream(){
  yield {type:'text-delta',text:'sample'};
  if(reason) yield {type:'finish',reason:{kind:reason}};
}})}, {roles:[{id:'test',provider:'mock',model:'stub'}]});
for(const kind of ['stop','length','max-tokens','error','aborted',null]){
  reason=kind;
  const r=await tools.orch_dispatch.execute({role:'test',task:'fixture'});
  assert.equal(r.ok,kind==='stop');
  if(['length','max-tokens'].includes(kind)){
    assert.match(r.text,/截断.*\nsample/);
    assert.match((await tools.orch_status.execute()).text.split('\n')[0],/失败.*截断/);
  }
}
console.log('6 finish cases passed');
