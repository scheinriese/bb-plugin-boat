import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import type Database from "better-sqlite3";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { TaskStore } from "../src/store.ts";
import { BoatService, TaskError, type StartTaskInput } from "../src/service.ts";
import type { BoatApi } from "../src/providers/boat/api.ts";
import { createStartQueue } from "../src/start-queue.ts";
import { StartQueueStore, durableStartInput, queueDigest } from "../src/start-queue-store.ts";
import { createPaidStartInteractions } from "../src/start-queue-interaction.ts";
import { createQuotaReader, type Quotas, type QuotaReader } from "../src/quota.ts";
import { defaultSettings, fakeRepos, FakeBoat, FakeChat } from "./fakes.ts";
import { createTestHost } from "./fakes.ts";
import { registerStartQueueRpc } from "../src/start-queue-rpc.ts";
import type { Runtime } from "../src/runtime.ts";
import plugin from "../server.ts";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const input: StartTaskInput = { title: "Cart drawer", role: "implement", brief: "Implement the quantity controls.", repo: "demo/storefront", baseBranch: "main", orchestratorThreadId: "thr_orch" };
const quotas = (claude = 95, codex = 97): Quotas => new Map(([ ["claude",claude], ["codex",codex] ] as const).map(([provider,usedPercent]) => [provider,{provider,usedPercent,...(provider==="claude"?{paidAttemptAllowed:true}:{}),resetsAt:"2026-11-08T00:00:00Z",window:"Weekly limit"}]));
function gate() { let release!: () => void; const promise = new Promise<void>(r=>{release=r;}); return {promise,release}; }
async function until(check: () => boolean) { const end=Date.now()+3000;while(!check()){if(Date.now()>end)throw Error("Timed out");await new Promise(r=>setTimeout(r,2));} }
function setup(asChat = false) {
  const db = new DatabaseSync(":memory:"); for(const sql of TaskStore.migrations())db.exec(sql);
  const database = () => db as unknown as Database.Database;
  const registry = new TaskStore(database), store = new StartQueueStore(database), boat = new FakeBoat();
  const chat = asChat ? new FakeChat() : undefined;
  const { bb, harness } = createFakePluginHost({pluginId:"boat"}); let closed=false, projectValid=true, settings=defaultSettings(asChat ? {workerMode:"chat"} : {}), clock=Date.now(), usage=quotas(), readCount=0;
  let preflight: (()=>Promise<void>) | null=null, onFresh: ((n:number)=>void|Promise<void>)|null=null, afterInsertFailure=false;
  harness.sdk.stub("threads.get", async ({threadId}:{threadId:string})=>({id:threadId,archivedAt:closed?1:null,deletedAt:null}));
  const reader:QuotaReader={async read(_signal,options){if(options?.fresh){await onFresh?.(++readCount);}return Object.assign(new Map([...usage].map(([k,v])=>[k,{...v}])), { unavailable: usage.unavailable });}};
  const lifecycle = new AbortController();
  const service=new BoatService(boat as unknown as BoatApi,registry,{repos:fakeRepos(boat),settings:async()=>settings,lifecycle:lifecycle.signal,changed(){if(afterInsertFailure){afterInsertFailure=false;throw Error("Simulated reload after registry insertion");}},notify:async()=>{},log:{info(){},warn(){}},...(chat?{chat}:{}),quotas:reader,usageRefused:async provider=>{const q=usage.get(provider);if(q)q.blockedUntil=Date.now()+3600000;},preflight:async()=>{await preflight?.();},checkPreview:async()=>"up"});
  const controllers:ReturnType<typeof createStartQueue>[]=[];
  const start=()=>{const q=createStartQueue({bb,service,store,quotas:reader,changed(){},wake(){},now:()=>clock,projectCurrent:()=>projectValid});controllers.push(q);return q;};
  const queue=start();
  return {db,bb,harness,registry,store,boat,service,queue,start,reader,
    setUsage(v:Quotas){usage=v;}, setClosed(){closed=true;}, changeProject(){projectValid=false;}, advance(ms:number){clock+=ms;}, setPreflight(fn:(()=>Promise<void>)|null){preflight=fn;}, setFresh(fn:((n:number)=>void|Promise<void>)|null){onFresh=fn;}, get freshReads(){return readCount;}, get settings(){return settings;}, setSettings(next:Partial<typeof settings>){settings={...settings,...next};}, failAfterInsert(){afterInsertFailure=true;},
    async queued(overrides:Partial<StartTaskInput>={}){const r=await queue.launch({...input,...overrides},5000);assert.equal(r.kind,"queued");if(r.kind!=="queued")throw Error("Not queued");return r.request;},
    async settle(){await until(()=>registry.list().every(t=>t.status!=="starting"));},
    async dispose(){controllers.forEach(q=>q.dispose());lifecycle.abort();await harness.lifecycle.dispose();},
  };
}

test("only agents_at_limit queues the bounded original request, deduplicated without task or sandbox allocation",async t=>{
 const e=setup();t.after(()=>e.dispose());const [a,b]=await Promise.all([e.queued(),e.queued()]);
 assert.equal(a.id,b.id);assert.equal(e.queue.list().length,1);assert.equal(e.registry.list().length,0);assert.equal(e.boat.calls.length,0);assert.equal(a.resetsAt,"2026-11-08T00:00:00Z");
 assert.deepEqual(e.store.get(a.id)!.input,input);
 await assert.rejects(e.queue.launch({...input,title:""},5000),(x:unknown)=>x instanceof TaskError&&x.code==="invalid_task");assert.equal(e.queue.list().length,1);
 assert.throws(()=>durableStartInput({...input,brief:"x".repeat(100001)}));
 assert.throws(()=>durableStartInput({...input,nativeReview:{} as never}));
});
test("subscription reset retries original work once across concurrent ticks and reloads",async t=>{
 const e=setup();t.after(()=>e.dispose());const queued=await e.queued();await e.queue.tick();assert.equal(e.boat.calls.length,0);
 e.setUsage(quotas(95,10));e.advance(30001);await Promise.all([e.queue.tick(),e.queue.tick()]);await e.settle();
 const receipt=e.queue.get(queued.id)!;assert.equal(receipt.state,"started");assert.ok(receipt.taskId);assert.equal(e.registry.get(receipt.taskId!)!.provider,"codex");
 assert.equal(e.boat.calls.filter(c=>c.startsWith("create ")).length,1);assert.ok(e.registry.latestEvent(receipt.taskId!,"queued-start"));
 await e.start().tick();assert.equal(e.boat.calls.filter(c=>c.startsWith("create ")).length,1);
 assert.equal(e.queue.cancel(queued.id,queued.revision).taskId,receipt.taskId);assert.equal(e.registry.get(receipt.taskId!)!.status,"running");
});
test("explicit provider, model and agent-specific effort cannot bypass a fresh public new-work quota guard",async t=>{
 for(const named of [{provider:"codex"},{model:"gpt-6.1"},{reasoningEffort:"ultra"},{provider:"claude"},{model:"claude-opus-5-5"},{reasoningEffort:"ultracode"}] as Partial<StartTaskInput>[]){const e=setup();t.after(()=>e.dispose());const ordinary=await e.queued();const explicit=await e.queued(named);assert.notEqual(explicit.id,ordinary.id);assert.equal(e.registry.list().length,0);assert.equal(e.boat.calls.length,0);assert.equal((e.db.prepare("SELECT count(*) AS n FROM task_events WHERE kind='paid-start-approved'").get() as {n:number}).n,0);}
});
test("a first public request with relay off waits on its named/default agent even when only the other has room",async t=>{
 const e=setup();t.after(()=>e.dispose());e.setUsage(quotas(95,10));e.setSettings({relay:{...e.settings.relay,enabled:false}});assert.equal((await e.queued()).state,"waiting");assert.equal(e.registry.list().length,0);assert.equal(e.boat.calls.length,0);
});
test("disabled relay preserves the preferred agent: other-agent room keeps waiting until the preferred agent resets",async t=>{
 const e=setup();t.after(()=>e.dispose());e.setSettings({relay:{...e.settings.relay,enabled:false}});const q=await e.queued();e.setUsage(quotas(95,10));await e.queue.tick();assert.equal(e.queue.get(q.id)!.state,"waiting");assert.equal(e.boat.calls.length,0);
 e.setUsage(quotas(10,10));e.advance(30001);await e.queue.tick();await e.settle();const receipt=e.queue.get(q.id)!;assert.equal(receipt.state,"started");assert.equal(e.registry.get(receipt.taskId!)!.provider,"claude");assert.equal(e.boat.calls.filter(c=>c.startsWith("create ")).length,1);
});
test("known reset time never substitutes for actual fresh room; unknown usage keeps work waiting",async t=>{
 const e=setup();t.after(()=>e.dispose());await e.queued();e.advance(8*24*3600_000);e.setUsage(new Map());await e.queue.tick();assert.equal(e.registry.list().length,0);assert.equal(e.boat.calls.length,0);
});
test("waiting receipts follow newly observed reset windows without inventing room or allocating",async t=>{
 const e=setup();t.after(()=>e.dispose());const q=await e.queued();const next=quotas();for(const reading of next.values())reading.resetsAt="2026-11-15T00:00:00Z";e.setUsage(next);await e.queue.tick();const updated=e.queue.get(q.id)!;
 assert.equal(updated.resetsAt,"2026-11-15T00:00:00Z");assert.equal(updated.state,"waiting");assert.ok(updated.revision>q.revision);assert.equal(e.registry.list().length,0);assert.equal(e.boat.calls.length,0);
});
test("a repeated tool request joins its pending receipt even after subscription room returns",async t=>{
 const e=setup();t.after(()=>e.dispose());const first=await e.queued();e.setUsage(quotas(10,20));const second=await e.queued();assert.equal(second.id,first.id);assert.equal(e.registry.list().length,0);assert.equal(e.boat.calls.length,0);await e.queue.tick();await e.settle();assert.equal(e.registry.list().length,1);
});
test("cancel wins during preflight before the atomic insertion, and repeated cancel is harmless",async t=>{
 const e=setup();t.after(()=>e.dispose());const q=await e.queued(), hold=gate();let entered=false;
 e.setUsage(quotas(10,20));e.setPreflight(async()=>{entered=true;await hold.promise;});const ticking=e.queue.tick();await until(()=>entered);
 const current=e.queue.get(q.id)!;e.queue.cancel(q.id,current.revision);e.queue.cancel(q.id,current.revision);hold.release();await ticking;
 assert.equal(e.queue.get(q.id)!.state,"cancelled");assert.equal(e.registry.list().length,0);assert.equal(e.boat.calls.length,0);
});
test("closed original chat cancels waiting work, including a close during async preflight",async t=>{
 for(const late of [false,true]){const e=setup();t.after(()=>e.dispose());const q=await e.queued();e.setUsage(quotas(10,20));const hold=gate();let entered=false;
 if(late)e.setPreflight(async()=>{entered=true;await hold.promise;});else e.setClosed();
 const ticking=e.queue.tick();if(late){await until(()=>entered);e.setClosed();hold.release();}await ticking;
 assert.equal(e.queue.get(q.id)!.state,"cancelled");assert.equal(e.boat.calls.length,0);assert.equal(e.registry.list().length,0);}
});
test("a source close during the final fresh-quota read still wins before task insertion",async t=>{
 const e=setup();t.after(()=>e.dispose());const q=await e.queued(),hold=gate();let entered=false;e.setUsage(quotas(10,20));e.setFresh(async()=>{if(!entered&&e.queue.get(q.id)!.state==="dispatching"){entered=true;await hold.promise;}});const work=e.queue.tick();await until(()=>entered);e.setClosed();hold.release();await work;assert.equal(e.queue.get(q.id)!.state,"cancelled");assert.equal(e.registry.list().length,0);assert.equal(e.boat.calls.length,0);
});
test("a new or closed parent generation invalidates queued review work",async t=>{
 for(const closed of [false,true]){const e=setup();t.after(()=>e.dispose());const parent=(await e.service.launchTask({...input,provider:"claude"},5000)).task;
 e.registry.update(parent.id,{status:"idle",finishedAt:new Date().toISOString()});e.boat.calls.length=0;
 const q=await e.queued({role:"review",parentTaskId:parent.id});e.registry.update(parent.id,closed?{status:"done"}:{turns:2,promptId:"new-turn"});e.setUsage(quotas(10,20));await e.queue.tick();
 assert.equal(e.queue.get(q.id)!.state,"cancelled");assert.equal(e.boat.calls.length,0);assert.equal(e.registry.list().length,1);}
});
test("reload before insertion recovers a durable dispatch claim; disposal before insert preserves waiting work",async t=>{
 const e=setup();t.after(()=>e.dispose());const q=await e.queued();e.store.transition(q.id,q.revision,["waiting"],"dispatching","Interrupted before insertion");
 e.queue.dispose();e.setUsage(quotas(10,20));await e.start().tick();await e.settle();assert.equal(e.queue.get(q.id)!.state,"started");assert.equal(e.registry.list().length,1);
 const f=setup();t.after(()=>f.dispose());const q2=await f.queued(),hold=gate();let entered=false;f.setUsage(quotas(10,20));f.setPreflight(async()=>{entered=true;await hold.promise;});const work=f.queue.tick();await until(()=>entered);f.queue.dispose();hold.release();await work;
 assert.equal(f.queue.get(q2.id)!.state,"waiting");assert.equal(f.registry.list().length,0);assert.equal(f.boat.calls.length,0);
});
test("reload after atomic insertion never replays a request, and existing service recovery owns the interrupted task",async t=>{
 const e=setup();t.after(()=>e.dispose());const q=await e.queued();e.setUsage(quotas(10,20));e.failAfterInsert();await e.queue.tick();
 const receipt=e.queue.get(q.id)!;assert.equal(receipt.state,"started");assert.equal(e.registry.get(receipt.taskId!)!.status,"starting");assert.equal(e.boat.calls.length,0);
 await e.start().tick();assert.equal(e.registry.list().length,1);e.db.prepare("UPDATE tasks SET created_at=? WHERE id=?").run(new Date(Date.now()-3*60_000).toISOString(),receipt.taskId);await e.service.sweep();assert.equal(e.registry.get(receipt.taskId!)!.status,"failed");assert.equal(e.boat.calls.length,0);
});
test("registry insertion and receipt binding roll back together on failure",async t=>{
 const e=setup();t.after(()=>e.dispose());const parent=(await e.service.launchTask({...input,provider:"claude"},5000)).task;const q=await e.queued();const claimed=e.store.transition(q.id,q.revision,["waiting"],"dispatching","Test")!;
 assert.throws(()=>e.store.attach(claimed,{...parent,id:claimed.reservedTaskId},()=>{e.registry.insert({...parent,id:claimed.reservedTaskId});throw Error("DB attribution failed");}));
 assert.equal(e.registry.get(claimed.reservedTaskId),null);assert.equal(e.queue.get(q.id)!.state,"dispatching");assert.equal(e.queue.get(q.id)!.taskId,null);
});
test("a changed project during preflight cancels its request before insertion",async t=>{
 const e=setup();t.after(()=>e.dispose());const q=await e.queued(),hold=gate();let entered=false;e.setUsage(quotas(10,20));e.setPreflight(async()=>{entered=true;await hold.promise;});const tick=e.queue.tick();await until(()=>entered);e.changeProject();hold.release();await tick;
 assert.equal(e.queue.get(q.id)!.state,"cancelled");assert.equal(e.registry.list().length,0);assert.equal(e.boat.calls.length,0);
});
test("temporary fresh-usage failure retains the original request and still permits closed-source cancellation",async t=>{
 const e=setup();t.after(()=>e.dispose());e.setFresh(()=>{throw Error("Fake usage source offline");});const q=await e.queued();assert.equal(q.state,"waiting");assert.equal(q.resetsAt,null);e.setClosed();await e.queue.tick();assert.equal(e.queue.get(q.id)!.state,"cancelled");assert.equal(e.boat.calls.length,0);
});
test("deduplication includes parent generation, so a new request never reuses an obsolete parent's receipt",async t=>{
 const e=setup();t.after(()=>e.dispose());const parent=(await e.service.launchTask({...input,provider:"claude"},5000)).task;const first=await e.queued({parentTaskId:parent.id});e.registry.update(parent.id,{turns:parent.turns+1});const second=await e.queued({parentTaskId:parent.id});assert.notEqual(first.id,second.id);assert.equal(e.queue.list().length,2);
});
test("the monitor bounds each dispatch batch and finished receipt retention without dropping waiting work",async t=>{
 const e=setup();t.after(()=>e.dispose());for(let i=0;i<5;i++)await e.queued({title:`Batch ${i}`});e.setUsage(quotas(10,20));await e.queue.tick();await e.settle();assert.equal(e.registry.list().length,3);assert.equal(e.queue.list().length,2);
 // Retention is exercised at the persisted store boundary; no provider or VM actions.
 const f=setup();t.after(()=>f.dispose());for(let i=0;i<1003;i++){const q=f.store.enqueue(durableStartInput({...input,title:`Receipt ${i}`}),null,"Waiting",null);f.queue.cancel(q.dto.id,q.dto.revision);}const live=await f.queued({title:"Keep waiting"});
 assert.equal((f.db.prepare("SELECT count(*) AS n FROM start_queue WHERE state='cancelled'").get() as {n:number}).n,1000);assert.equal(f.queue.get(live.id)!.state,"waiting");assert.equal(f.boat.calls.length,0);
});
test("paid confirmation is one original request and explicit provider only; no global settings or account changes",async t=>{
 const e=setup();t.after(()=>e.dispose());const q=await e.queued();const before=structuredClone(e.settings);const quote=await e.queue.quotePaid(q.id,q.revision,"codex");const launched=await e.queue.confirmPaid(quote,5000);
 assert.equal(launched.kind,"started");if(launched.kind!=="started")throw Error("Not started");assert.equal(launched.task.provider,"codex");assert.deepEqual(e.settings,before);
 const evidence=JSON.parse(e.registry.latestEvent(launched.task.id,"paid-start-approved")!.text);assert.equal(evidence.requestId,q.id);assert.equal(evidence.provider,"codex");assert.equal(evidence.quotas.length,2);
 const duplicate=await e.queue.confirmPaid(quote,5000);assert.equal(duplicate.kind,"started");if(duplicate.kind==="started")assert.equal(duplicate.task.id,launched.task.id);assert.equal(e.boat.calls.filter(c=>c.startsWith("create ")).length,1);
 assert.equal(e.harness.sdk.calls.filter(c=>/account|setting/i.test(c.path)).length,0);
});
test("expired, changed, cancelled, unavailable and unknown-usage paid requests never allocate",async t=>{
 for(const change of ["expired","cancel","provider","unknown","beforeInsert"] as const){const e=setup();t.after(()=>e.dispose());const q=await e.queued();const quote=await e.queue.quotePaid(q.id,q.revision,"codex");
 if(change==="expired")e.advance(300001);if(change==="cancel")e.queue.cancel(q.id,q.revision);if(change==="provider")e.setSettings({agents:"claude"});if(change==="unknown")e.setUsage(new Map());
 if(change==="beforeInsert"){const at=e.freshReads+2;e.setFresh(n=>{if(n===at)e.setUsage(new Map());});}
 await assert.rejects(e.queue.confirmPaid(quote,5000));assert.equal(e.registry.list().length,0);assert.equal(e.boat.calls.length,0);}
});
test("settings changes during confirmation or async preparation invalidate paid approval and return automatic work to waiting",async t=>{
 for(const phase of ["quote","paid-preflight","auto-preflight"] as const){const e=setup();t.after(()=>e.dispose());const q=await e.queued();const quote=phase==="auto-preflight"?null:await e.queue.quotePaid(q.id,q.revision,"codex");
 if(phase==="quote"){e.setSettings({machineType:"large"});await assert.rejects(e.queue.confirmPaid(quote!,5000));}
 else {const hold=gate();let entered=false;e.setPreflight(async()=>{entered=true;await hold.promise;});if(!quote)e.setUsage(quotas(10,20));const work=quote?e.queue.confirmPaid(quote,5000):e.queue.tick();await until(()=>entered);e.setSettings({relay:{...e.settings.relay,switchAtPercent:99}});hold.release();if(quote)await assert.rejects(work);else await work;}
 assert.equal(e.queue.get(q.id)!.state,"waiting");assert.equal(e.registry.list().length,0);assert.equal(e.boat.calls.length,0);}
});
test("native paid interaction returns promptly, deduplicates, and requires a matching explicit Start submission",async t=>{
 for(const choice of ["wait","wrong-id","start","cancel","usage-drift","closed-source"] as const){const e=setup();t.after(()=>e.dispose());const q=await e.queued();
 const interaction=createPaidStartInteractions({queue:e.queue,waitMs:5000,requestInput:(r,o)=>e.bb.ui.requestInput(r,o),changed(){}});t.after(()=>interaction.dispose());
 const request=interaction.request({id:q.id,revision:q.revision,provider:"codex"});assert.equal(request.pending,true);assert.equal(request.threadId,"thr_orch");assert.equal(interaction.request({id:q.id,revision:q.revision,provider:"codex"}).duplicate,true);
 await until(()=>e.harness.inspection.pendingInteractions.length>0);const pending=e.harness.inspection.pendingInteractions[0]!;assert.equal(pending.rendererId,"paid-task-start");assert.equal(e.boat.calls.length,0);
 if(choice==="usage-drift")e.setUsage(quotas(96,98));if(choice==="closed-source")e.setClosed();
 if(choice==="cancel")e.harness.behavior.cancelInteraction(pending.id);else e.harness.behavior.submitInteraction(pending.id,{requestId:choice==="wrong-id"?"stale":request.requestId,choice:choice==="wait"?"wait":"start"} as never);
 await interaction.settled();assert.equal(e.boat.calls.filter(c=>c.startsWith("create ")).length,choice==="start"||choice==="usage-drift"?1:0);assert.equal(e.harness.sdk.callsTo("threads.send").length,0);assert.equal(e.harness.sdk.callsTo("threads.spawn").length,0);if(choice==="wrong-id")assert.match(e.queue.get(q.id)!.message,/choice is invalid/);if(choice==="closed-source")assert.equal(e.queue.get(q.id)!.state,"cancelled");}
});
test("an unavailable paid reviewer publishes queue feedback without opening a question or waking an agent",async t=>{
 const e=setup();t.after(()=>e.dispose());const q=await e.queued();e.setSettings({notConnectedAgents:["codex"]});const interaction=createPaidStartInteractions({queue:e.queue,waitMs:5000,requestInput:(r,o)=>e.bb.ui.requestInput(r,o),changed(){}});t.after(()=>interaction.dispose());
 interaction.request({id:q.id,revision:q.revision,provider:"codex"});await interaction.settled();assert.match(e.queue.get(q.id)!.message,/selected agent is unavailable/);assert.equal(e.harness.inspection.pendingInteractions.length,0);assert.equal(e.harness.sdk.callsTo("threads.send").length,0);assert.equal(e.harness.sdk.callsTo("threads.spawn").length,0);assert.equal(e.boat.calls.length,0);
});
test("queue capacity and serialized data are bounded; corrupt original input cannot authorize a launch",async t=>{
 const e=setup();t.after(()=>e.dispose());for(let i=0;i<100;i++)await e.queued({title:`Task ${i}`});await assert.rejects(e.queued({title:"Overflow"}),/queue is full/);assert.equal(e.queue.list().length,100);assert.equal(e.boat.calls.length,0);
 const first=e.queue.list()[0]!;e.db.prepare("UPDATE start_queue SET input=? WHERE id=?").run(JSON.stringify({...input,provider:"codex"}),first.id);assert.throws(()=>e.queue.get(first.id),/data changed/);assert.equal(e.boat.calls.length,0);
});
test("fresh quota read bypasses cache and explicitly refreshes provider resources",async()=>{
 const refresh:boolean[]=[];let used=95;
 const bb={sdk:{plugins:{async callRpc({method,input}:{method:string,input:{refresh?:boolean}}){if(method.endsWith("listResources"))return{resources:[{id:"claude",providerId:"claude-code"}]};refresh.push(input.refresh===true);return{usage:{status:"ok",windows:[{label:"Weekly",usedPercent:used,resetsAt:null,model:null}]}};}}}};
 const reader=createQuotaReader(bb as never,{sources:["provider-claude-code"],cacheMs:60_000});assert.equal((await reader.read()).get("claude")!.usedPercent,95);used=10;assert.equal((await reader.read()).get("claude")!.usedPercent,95);assert.equal((await reader.read(undefined,{fresh:true})).get("claude")!.usedPercent,10);assert.deepEqual(refresh,[false,true]);
});

test("registered queue RPC reads/cancels actual persisted requests and refuses stale paid starts",async t=>{
 const e=setup();t.after(()=>e.dispose());const q=await e.queued();registerStartQueueRpc({bb:e.bb,startQueue:e.queue,launchWaitMs:5000,changed(){},tellOrchestrator:async()=>{}} as unknown as Runtime);
 const listed=await e.harness.callRpc("queuedStarts",{threadId:"thr_orch"}) as {requests:{id:string}[]};assert.equal(listed.requests[0]!.id,q.id);
 const cancelled=await e.harness.callRpc("cancelQueuedStart",{id:q.id,revision:q.revision}) as {state:string};assert.equal(cancelled.state,"cancelled");
 await assert.rejects(e.harness.callRpc("requestPaidStart",{id:q.id,revision:q.revision,provider:"codex"}));assert.equal(e.harness.inspection.pendingInteractions.length,0);assert.equal(e.boat.calls.length,0);
});
test("registered queue RPC keeps a held request queued and refuses a paid start until the owner chooses",async t=>{
 const e=setup();t.after(()=>e.dispose());const q=await e.queued();registerStartQueueRpc({bb:e.bb,startQueue:e.queue,launchWaitMs:5000,changed(){},tellOrchestrator:async()=>{}} as unknown as Runtime);
 e.setUsage(quotas(95,10));const other=await e.queue.launch({...input,brief:"Implement the stepper instead.",provider:"codex"},5000);assert.equal(other.kind,"started");
 const held=await e.harness.callRpc("queuedStart",{id:q.id}) as {linkedTaskId:string|null;revision:number;startedElsewhere:boolean};assert.equal(held.linkedTaskId,other.kind==="started"?other.task.id:null);assert.equal(held.startedElsewhere,false);
 await assert.rejects(e.harness.callRpc("requestPaidStart",{id:q.id,revision:held.revision,provider:"claude"}),/may already have started as/);assert.equal(e.harness.inspection.pendingInteractions.length,0);
 const kept=await e.harness.callRpc("keepQueuedStart",{id:q.id,revision:held.revision}) as {state:string;linkedTaskId:string|null};assert.equal(kept.state,"waiting");assert.equal(kept.linkedTaskId,null);
 assert.equal(e.registry.list().length,1);
});
test("a post-insertion provider failure keeps a terminal receipt and never automatically starts replacement work",async t=>{
 const e=setup();t.after(()=>e.dispose());const q=await e.queued();const quote=await e.queue.quotePaid(q.id,q.revision,"codex");e.boat.promptError=Error("Fake provider unavailable");await assert.rejects(e.queue.confirmPaid(quote,5000));
 const receipt=e.queue.get(q.id)!;assert.equal(receipt.state,"started");assert.equal(e.registry.get(receipt.taskId!)!.status,"failed");const calls=e.boat.calls.length;await e.start().tick();assert.equal(e.boat.calls.length,calls);
});
test("actual dispatch tool, task-start CLI and New Task RPC all return durable queued receipts without allocating",async t=>{
 const dir=mkdtempSync(join(tmpdir(),"boat-queue-plugin-"));process.env.FAKE_BOAT_STATE=join(dir,"state.json");
 const {bb,harness}=await createTestHost({pluginId:"boat",settings:{boatPath:fileURLToPath(new URL("../src/providers/boat/fixtures/fake-boat.mjs",import.meta.url)),evidenceUploader:"",agents:"both",relayEnabled:true,avoidExtraUsage:true}});t.after(()=>harness.lifecycle.dispose());
 harness.sdk.stub("threads.get",async()=>({id:"thr_orch",environmentId:null,archivedAt:null,deletedAt:null}));harness.sdk.stub("threads.getPluginMetadata",async()=>({role:"orchestrator"}));harness.sdk.stub("threads.send",async()=>({ok:true,delivery:"sent"}));harness.sdk.stub("system.config",async()=>({primaryHostId:"host_1"}));
 harness.sdk.stub("plugins.callRpc",async({pluginId,method,input}:{pluginId:string;method:string;input:{resourceId?:string}})=>{
  if(pluginId!=="account-pool")throw Error("Fake source unavailable");
  if(method==="status.get")return{routing:{claude:true,codex:true},accounts:[{id:"c",provider:"claude",status:"ready"},{id:"x",provider:"codex",status:"ready"}]};
  if(method.endsWith("listResources"))return{resources:[{id:"c",providerId:"claude-code"},{id:"x",providerId:"codex"}]};
  return{usage:{status:"ok",windows:[{label:"Weekly limit",usedPercent:input.resourceId==="c"?95:97,resetsAt:"2026-11-08T00:00:00Z",model:null}]}};
 });
 await plugin(bb);
 const tool=await harness.callAgentTool("boat_dispatch",{title:"Tool work",brief:input.brief,repo:input.repo,tier:"build",reason:"Normal implementation"},{threadId:"thr_orch"});
 const toolText=typeof tool==="string"?tool:(tool.content as {type:string;text?:string}[]).map(c=>c.text??"").join("\n");assert.match(toolText,/::boat-start-queue\{id="qs_/);assert.match(toolText,/No sandbox has been created/);
 const cli=await harness.runCli(["task","start","--title","CLI work","--brief",input.brief,"--repo",input.repo!,"--headless","--json"],{threadId:"thr_orch"});assert.equal(cli.exitCode,0,cli.stderr);assert.ok(JSON.parse(cli.stdout).queued.id);
 const rpc=await harness.callRpc("startTask",{title:"Page work",brief:input.brief,role:"implement",repo:input.repo!,branch:null,baseBranch:null,provider:null,model:null,sandbox:null,machineType:null,notifyThreadId:"thr_orch"}) as {queued:{id:string};pending:boolean};assert.ok(rpc.queued.id);assert.equal(rpc.pending,true);
 assert.equal((bb.storage.database().prepare("SELECT count(*) AS n FROM start_queue WHERE state='waiting'").get() as {n:number}).n,3);assert.equal((bb.storage.database().prepare("SELECT count(*) AS n FROM tasks").get() as {n:number}).n,0);
 assert.equal(harness.sdk.calls.filter(c=>/spawn|machine.*create|accounts.*(update|remove)/i.test(c.path)).length,0);
});

test("the dispatch tool, task-start CLI and New Task RPC settle the waiting request they start another way",async t=>{
 const dir=mkdtempSync(join(tmpdir(),"boat-queue-plugin-"));process.env.FAKE_BOAT_STATE=join(dir,"state.json");writeFileSync(process.env.FAKE_BOAT_STATE,JSON.stringify({sandboxes:{},convos:{},calls:[],next:1,maxActive:5}));
 const {bb,harness}=await createTestHost({pluginId:"boat",settings:{boatPath:fileURLToPath(new URL("../src/providers/boat/fixtures/fake-boat.mjs",import.meta.url)),evidenceUploader:"",agents:"both",relayEnabled:true,avoidExtraUsage:true}});t.after(()=>harness.lifecycle.dispose());
 // Claude is at its limit, Codex has room: Claude-only requests wait.
 harness.sdk.stub("threads.get",async()=>({id:"thr_orch",environmentId:null,archivedAt:null,deletedAt:null}));harness.sdk.stub("threads.getPluginMetadata",async()=>({role:"orchestrator"}));harness.sdk.stub("threads.send",async()=>({ok:true,delivery:"sent"}));harness.sdk.stub("system.config",async()=>({primaryHostId:"host_1"}));
 harness.sdk.stub("plugins.callRpc",async({pluginId,method,input}:{pluginId:string;method:string;input:{resourceId?:string}})=>{
  if(pluginId!=="account-pool")throw Error("Fake source unavailable");
  if(method==="status.get")return{routing:{claude:true,codex:true},accounts:[{id:"c",provider:"claude",status:"ready"},{id:"x",provider:"codex",status:"ready"}]};
  if(method.endsWith("listResources"))return{resources:[{id:"c",providerId:"claude-code"},{id:"x",providerId:"codex"}]};
  return{usage:{status:"ok",windows:[{label:"Weekly limit",usedPercent:input.resourceId==="c"?95:10,resetsAt:"2026-11-08T00:00:00Z",model:null}]}};
 });
 await plugin(bb);const db=bb.storage.database();
 const text=(r:unknown)=>typeof r==="string"?r:((r as {content:{text?:string}[]}).content).map(c=>c.text??"").join("\n");
 const row=(id:string)=>db.prepare("SELECT state,task_id,linked_task_id FROM start_queue WHERE id=?").get(id) as {state:string;task_id:string|null;linked_task_id:string|null};
 const provider=(id:string|null)=>(db.prepare("SELECT provider FROM tasks WHERE id=?").get(id) as {provider:string}).provider;
 // The owner OK'd Codex in a decision; the lead dispatches the request again and names it.
 const queued=text(await harness.callAgentTool("boat_dispatch",{title:"Cart drawer",brief:input.brief,repo:input.repo,tier:"build",reason:"Normal implementation",agent:"claude"},{threadId:"thr_orch"}));
 const id=/::boat-start-queue\{id="(qs_[^"]+)"\}/.exec(queued)![1]!;assert.match(queued,new RegExp(`replaces: "${id}"`));
 const again=text(await harness.callAgentTool("boat_dispatch",{title:"Cart drawer on Codex",brief:"Implement it on Codex.",repo:input.repo,tier:"build",reason:"The user chose Codex",agent:"codex",replaces:id},{threadId:"thr_orch"}));
 assert.match(again,new RegExp(`Waiting request ${id}: the same work, now marked started as this task. It won't start again.`));
 assert.equal(row(id).state,"started");assert.equal(provider(row(id).task_id),"codex");
 // The CLI names it the same way; the owner's New Task in the overview settles a matching request in any chat.
 const cliQueued=await harness.runCli(["task","start","--title","Header spacing","--brief","Tighten the header.","--repo",input.repo!,"--headless","--agent","claude","--json"],{threadId:"thr_orch"});const cliId=JSON.parse(cliQueued.stdout).queued.id as string;
 const pageQueued=await harness.runCli(["task","start","--title","Footer links","--brief","Fix the footer links.","--repo",input.repo!,"--headless","--agent","claude","--json"],{threadId:"thr_orch"});const pageId=JSON.parse(pageQueued.stdout).queued.id as string;
 const cli=await harness.runCli(["task","start","--title","Header spacing","--brief","Tighten the header.","--repo",input.repo!,"--headless","--agent","codex","--replaces",cliId,"--json"],{threadId:"thr_orch"});assert.equal(cli.exitCode,0,cli.stderr);
 assert.deepEqual(JSON.parse(cli.stdout).sameWork,{started:[cliId],held:[]});assert.equal(row(cliId).state,"started");
 const page=await harness.callRpc("startTask",{title:"Footer links",brief:"Fix the footer links. Keep the order.",role:"implement",repo:input.repo!,branch:null,baseBranch:null,provider:"codex",model:null,sandbox:null,machineType:null,runner:"boat",notifyThreadId:null}) as {task:{id:string}};
 assert.equal(row(pageId).state,"waiting");assert.equal(row(pageId).linked_task_id,page.task.id);
 assert.equal((db.prepare("SELECT count(*) AS n FROM tasks").get() as {n:number}).n,3);
});

function paidUsage(claude=100,codex=100,allowed=true):Quotas {
 const value=quotas(claude,codex);value.get("claude")!.extraUsage={allowed,observedAt:Date.now()};value.get("claude")!.paidAttemptAllowed=true;return value;
}
test("automatic paid policy starts one eligible bb chat only after included allowances are exhausted, with its own receipt",async t=>{
 const e=setup(true);t.after(()=>e.dispose());e.setSettings({relay:{...e.settings.relay,paidClaudeFallback:true}});e.setUsage(paidUsage());
 const result=await e.queue.launch({...input,repo:null,baseBranch:null},5000);assert.equal(result.kind,"started");if(result.kind!=="started")throw Error("Expected started");
 assert.equal(result.task.provider,"claude");assert.equal(result.task.runner,"chat");assert.ok(e.registry.latestEvent(result.task.id,"paid-fallback-authorized"));assert.equal(e.registry.latestEvent(result.task.id,"paid-start-approved"),null);
 assert.equal(e.boat.calls.filter(c=>c.startsWith("create ")).length,1);
});
test("included Codex beats authorized paid Claude and does not record a paid approval",async t=>{
 const e=setup(true);t.after(()=>e.dispose());e.setSettings({relay:{...e.settings.relay,paidClaudeFallback:true}});e.setUsage(paidUsage(100,20));
 const result=await e.queue.launch({...input,repo:null,baseBranch:null},5000);assert.equal(result.kind,"started");if(result.kind!=="started")throw Error("Expected started");assert.equal(result.task.provider,"codex");assert.equal(e.registry.latestEvent(result.task.id,"paid-fallback-authorized"),null);
});
test("automatic policy never spends on headless Harbormaster credentials or a named exhausted Codex agent",async t=>{
 for(const asChat of [false,true]){const e=setup(asChat);t.after(()=>e.dispose());e.setSettings({relay:{...e.settings.relay,paidClaudeFallback:true}});e.setUsage(paidUsage());await e.queued(asChat?{provider:"codex",repo:null,baseBranch:null}:{});assert.equal(e.registry.list().length,0);assert.equal(e.boat.calls.length,0);}
});
test("a saved waiting receipt starts exactly once after the automatic policy is enabled",async t=>{
 const e=setup(true);t.after(()=>e.dispose());const q=await e.queued({repo:null,baseBranch:null});e.setSettings({relay:{...e.settings.relay,paidClaudeFallback:true}});e.setUsage(paidUsage());await Promise.all([e.queue.tick(),e.queue.tick()]);await e.settle();assert.equal(e.queue.get(q.id)!.state,"started");assert.equal(e.boat.calls.filter(c=>c.startsWith("create ")).length,1);await e.start().tick();assert.equal(e.boat.calls.filter(c=>c.startsWith("create ")).length,1);
});
test("lost account availability, source closure or policy revocation during paid preflight allocates nothing",async t=>{
 for(const change of ["billing","source","policy"]){const e=setup(true);t.after(()=>e.dispose());const q=await e.queued({repo:null,baseBranch:null});e.setSettings({relay:{...e.settings.relay,paidClaudeFallback:true}});e.setUsage(paidUsage());const hold=gate();let entered=false;e.setPreflight(async()=>{entered=true;await hold.promise;});const work=e.queue.tick();await until(()=>entered);
 if(change==="billing"){const restricted=paidUsage(100,100,false);restricted.get("claude")!.paidAttemptAllowed=false;e.setUsage(restricted);}else if(change==="source")e.setClosed();else e.setSettings({relay:{...e.settings.relay,paidClaudeFallback:false}});hold.release();await work;assert.equal(e.registry.list().length,0);assert.equal(e.boat.calls.length,0);assert.equal(e.queue.get(q.id)!.state,change==="source"?"cancelled":"waiting");}
});

test("headless automatic paid start requires the separately saved same-account authorization",async t=>{
 const e=setup();t.after(()=>e.dispose());const q=await e.queued();e.setSettings({relay:{...e.settings.relay,paidClaudeFallback:true,paidClaudeHeadless:true}});e.setUsage(paidUsage());await e.queue.tick();await e.settle();const receipt=e.queue.get(q.id)!;assert.equal(receipt.state,"started");assert.equal(e.registry.get(receipt.taskId!)!.runner,"boat");assert.ok(e.registry.latestEvent(receipt.taskId!,"paid-fallback-authorized"));assert.equal(e.boat.calls.filter(c=>c.startsWith("create ")).length,1);
});

test("a same-account headless credit refusal prevents the next automatic request from allocating another sandbox",async t=>{
 const e=setup();t.after(()=>e.dispose());e.setSettings({relay:{...e.settings.relay,paidClaudeFallback:true,paidClaudeHeadless:true}});e.setUsage(paidUsage());e.boat.prompt=async()=>{throw Error("Out of credits");};await assert.rejects(e.queue.launch(input,5000),/Out of credits/);const created=e.boat.calls.filter(c=>c.startsWith("create ")).length;assert.equal(created,1);await e.queued({title:"Another task"});assert.equal(e.boat.calls.filter(c=>c.startsWith("create ")).length,created);
});


test("native paid start tolerates monitor revisions, reset jitter and unrelated quota changes at both fresh reads",async t=>{
 const e=setup();t.after(()=>e.dispose());const q=await e.queued();
 const interaction=createPaidStartInteractions({queue:e.queue,waitMs:5000,requestInput:(r,o)=>e.bb.ui.requestInput(r,o),changed(){}});t.after(()=>interaction.dispose());
 const request=interaction.request({id:q.id,revision:q.revision,provider:"claude"});await until(()=>e.harness.inspection.pendingInteractions.length>0);
 const pending=e.harness.inspection.pendingInteractions[0]!;
 const updated=quotas(95,100);updated.get("claude")!.resetsAt="2026-11-08T00:00:00.125Z";e.setUsage(updated);await e.queue.tick();
 assert.ok(e.queue.get(q.id)!.revision>q.revision); // The original reproducible revision race.
 e.setFresh(()=>{const current=quotas(99,12);current.get("claude")!.resetsAt=new Date(Date.now()+1000).toISOString();e.setUsage(current);});
 e.harness.behavior.submitInteraction(pending.id,{requestId:request.requestId,choice:"start"} as never);await interaction.settled();await e.settle();
 assert.equal(e.queue.get(q.id)!.state,"started");assert.equal(e.registry.list().length,1);assert.equal(e.registry.list()[0]!.provider,"claude");assert.equal(e.registry.list()[0]!.claudePaidContinuation,false);
 assert.equal(e.boat.calls.filter(c=>c.startsWith("create ")).length,1);
});

test("paid quotation tolerates metadata updates during its own fresh read",async t=>{
 const e=setup();t.after(()=>e.dispose());const q=await e.queued();e.setFresh(()=>{const current=e.store.get(q.id)!;e.store.transition(q.id,current.dto.revision,["waiting"],"waiting","Updated reset display","2026-11-09T00:00:00Z");});
 const quote=await e.queue.quotePaid(q.id,q.revision,"claude");e.setFresh(null);const result=await e.queue.confirmPaid(quote,5000);assert.equal(result.kind,"started");assert.equal(e.registry.list().length,1);
});

test("concurrent and repeated confirmations allocate the original reserved task exactly once",async t=>{
 const e=setup();t.after(()=>e.dispose());const q=await e.queued();const quote=await e.queue.quotePaid(q.id,q.revision,"claude"),reserved=e.store.get(q.id)!.reservedTaskId;
 const results=await Promise.all([e.queue.confirmPaid(quote,5000),e.queue.confirmPaid(quote,5000)]);assert.ok(results.some(r=>r.kind==="started"));await e.settle();
 const repeat=await e.queue.confirmPaid(quote,5000);assert.equal(repeat.kind,"started");if(repeat.kind==="started")assert.equal(repeat.task.id,reserved);
 assert.equal(e.registry.list().length,1);assert.equal(e.boat.calls.filter(c=>c.startsWith("create ")).length,1);
});

test("material original request, source, reserved task or provider changes still reject paid confirmation",async t=>{
 for(const field of ["brief","orchestratorThreadId","provider","reservedTaskId"] as const){const e=setup();t.after(()=>e.dispose());const q=await e.queued();const quote=await e.queue.quotePaid(q.id,q.revision,"claude");const entry=e.store.get(q.id)!;
 if(field==="reservedTaskId")e.db.prepare("UPDATE start_queue SET reserved_task_id=? WHERE id=?").run("t_fake_replacement",q.id);
 else {const changed={...entry.input,[field]:field==="provider"?"codex":"Changed original input"};e.db.prepare("UPDATE start_queue SET input=?,digest=? WHERE id=?").run(JSON.stringify(changed),queueDigest({input:changed,parentGeneration:entry.parentGeneration}),q.id);}
 await assert.rejects(e.queue.confirmPaid(quote,5000),/request changed/);assert.equal(e.registry.list().length,0);assert.equal(e.boat.calls.length,0);}
});

test("failed native confirmation keeps concrete feedback after a monitor revision",async t=>{
 const e=setup();t.after(()=>e.dispose());const q=await e.queued();const interaction=createPaidStartInteractions({queue:e.queue,waitMs:5000,requestInput:(r,o)=>e.bb.ui.requestInput(r,o),changed(){}});t.after(()=>interaction.dispose());
 const request=interaction.request({id:q.id,revision:q.revision,provider:"claude"});await until(()=>e.harness.inspection.pendingInteractions.length>0);const pending=e.harness.inspection.pendingInteractions[0]!;
 const updated=quotas();updated.get("claude")!.resetsAt="2026-11-09T00:00:00Z";updated.get("codex")!.resetsAt="2026-11-09T00:00:00Z";e.setUsage(updated);await e.queue.tick();assert.ok(e.queue.get(q.id)!.revision>q.revision);
 e.setSettings({agents:"codex"});e.harness.behavior.submitInteraction(pending.id,{requestId:request.requestId,choice:"start"} as never);await interaction.settled();
 assert.match(e.queue.get(q.id)!.message,/Paid start stopped.*selected agent is unavailable/);assert.equal(e.registry.list().length,0);
});

test("only the newly offered native Claude continuation choice creates durable task consent",async t=>{
 for(const choice of ["start","start-claude-continuation"] as const){const e=setup();t.after(()=>e.dispose());const q=await e.queued({role:"custom",provider:"claude",userApproved:true});const interaction=createPaidStartInteractions({queue:e.queue,waitMs:5000,requestInput:(r,o)=>e.bb.ui.requestInput(r,o),changed(){}});t.after(()=>interaction.dispose());
 const request=interaction.request({id:q.id,revision:q.revision,provider:"claude"});await until(()=>e.harness.inspection.pendingInteractions.length>0);const pending=e.harness.inspection.pendingInteractions[0]!;assert.equal((pending.payload as {claudeContinuationOffered:boolean}).claudeContinuationOffered,true);
 const usage=quotas(95,100);usage.get("claude")!.extraUsage={allowed:false,observedAt:Date.now()-3600000};e.setUsage(usage);
 e.harness.behavior.submitInteraction(pending.id,{requestId:request.requestId,choice} as never);await interaction.settled();
 const task=e.registry.list()[0]!;assert.equal(task.claudePaidContinuation,choice==="start-claude-continuation");assert.equal(e.queue.get(q.id)!.claudePaidContinuation,choice==="start-claude-continuation");
 assert.equal(e.registry.latestEvent(task.id,"claude-continuation-approved")!==null,choice==="start-claude-continuation");assert.equal(e.registry.list().length,1);
 const another=await e.queued({title:"Unrelated work"});assert.equal(another.claudePaidContinuation,false);assert.equal(e.registry.list().length,1);
 assert.equal(e.harness.sdk.calls.filter(c=>/account|setting/i.test(c.path)).length,0);}
});

test("Claude continuation is never offered or accepted for Codex, reviews or child work",async t=>{
 for(const kind of ["codex","review","child"] as const){const e=setup();t.after(()=>e.dispose());const parent=kind==="child"?(await e.service.launchTask({...input,provider:"claude"},5000)).task:null;const q=await e.queued({role:kind==="review"?"review":"custom",...(parent?{parentTaskId:parent.id}:{}),provider:kind==="codex"?"codex":"claude"});const interaction=createPaidStartInteractions({queue:e.queue,waitMs:5000,requestInput:(r,o)=>e.bb.ui.requestInput(r,o),changed(){}});t.after(()=>interaction.dispose());
 const request=interaction.request({id:q.id,revision:q.revision,provider:kind==="codex"?"codex":"claude"});await until(()=>e.harness.inspection.pendingInteractions.length>0);const pending=e.harness.inspection.pendingInteractions[0]!;assert.equal((pending.payload as {claudeContinuationOffered:boolean}).claudeContinuationOffered,false);
 e.harness.behavior.submitInteraction(pending.id,{requestId:request.requestId,choice:"start-claude-continuation"} as never);await interaction.settled();assert.match(e.queue.get(q.id)!.message,/not offered/);assert.equal(e.registry.list().length,parent?1:0);}
});

test("scoped pending consent survives reload and transfers atomically to its original task ID",async t=>{
 const e=setup();t.after(()=>e.dispose());const q=await e.queued({provider:"claude",role:"custom"});const quote=await e.queue.quotePaid(q.id,q.revision,"claude");const reserved=quote.entry.reservedTaskId;const hold=gate();let entered=false;
 e.setPreflight(async()=>{entered=true;await hold.promise;});const confirming=e.queue.confirmPaid({...quote,claudePaidContinuation:true},5000);await until(()=>entered);
 assert.equal(e.store.get(q.id)!.claudeConsent!.reservedTaskId,reserved);e.queue.dispose();hold.release();await assert.rejects(confirming);assert.equal(e.queue.get(q.id)!.state,"waiting");assert.equal(e.registry.list().length,0);
 e.setPreflight(null);const restored=e.start();assert.equal(restored.get(q.id)!.claudePaidContinuation,true);await restored.tick();await e.settle();const receipt=restored.get(q.id)!;assert.equal(receipt.taskId,reserved);assert.equal(e.registry.get(reserved)!.claudePaidContinuation,true);assert.ok(e.registry.latestEvent(reserved,"claude-continuation-approved"));
 await e.start().tick();assert.equal(e.boat.calls.filter(c=>c.startsWith("create ")).length,1);
});

test("cancelled or expired scoped queue consent cannot resume after reload",async t=>{
 for(const stop of ["cancel","expire","policy"] as const){const e=setup();t.after(()=>e.dispose());const q=await e.queued({provider:"claude",role:"custom"});const quote=await e.queue.quotePaid(q.id,q.revision,"claude");const hold=gate();let entered=false;e.setPreflight(async()=>{entered=true;await hold.promise;});const confirming=e.queue.confirmPaid({...quote,claudePaidContinuation:true},5000);await until(()=>entered);e.queue.dispose();hold.release();await assert.rejects(confirming);e.setPreflight(null);
 if(stop==="cancel")e.queue.cancel(q.id,e.queue.get(q.id)!.revision);if(stop==="expire")e.advance(300001);if(stop==="policy")e.setSettings({machineType:"large"});
 const restored=e.start();await restored.tick();assert.equal(e.registry.list().length,0);assert.equal(e.boat.calls.length,0);assert.equal(restored.get(q.id)!.state,stop==="cancel"?"cancelled":"waiting");if(stop!=="cancel"){assert.match(restored.get(q.id)!.message,/expired or.*policy changed/);e.setUsage(quotas(100,10));e.advance(30001);await restored.tick();assert.equal(e.registry.list().length,0);assert.equal(restored.get(q.id)!.claudePaidContinuation,true);}}
});


test("scoped Claude attempts use included or full quota despite rejected, stale or absent extra telemetry in both runners",async t=>{
 for(const chat of [false,true])for(const percent of [95,100])for(const telemetry of ["missing","stale","rejected"] as const){const e=setup(chat);t.after(()=>e.dispose());const q=await e.queued({provider:"claude",role:"custom",...(chat?{repo:null,baseBranch:null}:{})});const usage=quotas(percent,100);usage.get("claude")!.paidAttemptAllowed=true;if(telemetry!=="missing")usage.get("claude")!.extraUsage={allowed:telemetry!=="rejected",observedAt:Date.now()-3600000};e.setUsage(usage);
 const quote=await e.queue.quotePaid(q.id,q.revision,"claude");const result=await e.queue.confirmPaid({...quote,claudePaidContinuation:true},5000);assert.equal(result.kind,"started");if(result.kind==="started"){assert.equal(result.task.provider,"claude");assert.equal(result.task.claudePaidContinuation,true);assert.equal(result.task.runner,chat?"chat":"boat");}assert.equal(e.registry.list().length,1);}
});

test("scoped consent cannot bypass concrete account restrictions before admission or insertion",async t=>{
 for(const phase of ["admission","insert"] as const){const e=setup();t.after(()=>e.dispose());const q=await e.queued({provider:"claude",role:"custom"});const quote=await e.queue.quotePaid(q.id,q.revision,"claude");const restrict=()=>{const usage=quotas();usage.get("claude")!.paidAttemptAllowed=false;e.setUsage(usage);};
 if(phase==="admission")restrict();else {const read=e.freshReads+2;e.setFresh(n=>{if(n===read)restrict();});}
 await assert.rejects(e.queue.confirmPaid({...quote,claudePaidContinuation:true},5000),/routing, credentials or account restrictions/);assert.equal(e.registry.list().length,0);assert.equal(e.boat.calls.length,0);}
});

test("expired scoped intent cannot be downgraded by an older manual-only confirmation",async t=>{
 const e=setup();t.after(()=>e.dispose());const q=await e.queued({provider:"claude",role:"custom"});const quote=await e.queue.quotePaid(q.id,q.revision,"claude");const hold=gate();let entered=false;e.setPreflight(async()=>{entered=true;await hold.promise;});const confirming=e.queue.confirmPaid({...quote,claudePaidContinuation:true},5000);await until(()=>entered);e.queue.dispose();hold.release();await assert.rejects(confirming);e.setPreflight(null);
 const restored=e.start();await assert.rejects(restored.confirmPaid(quote,5000),/older start-only receipt/);assert.equal(e.registry.list().length,0);assert.equal(restored.get(q.id)!.claudePaidContinuation,true);
});


test("unknown Claude never holds flexible work on Codex's 10% weekly reset, initially or queued",async t=>{
 for(const queued of [false,true]){
  const e=setup();t.after(()=>e.dispose());e.setSettings({relay:{...e.settings.relay,enabled:true,paidClaudeFallback:true,paidClaudeHeadless:false}});
  const receipt=queued?await e.queued():null;
  const usage=quotas(11,10);usage.delete("claude");e.setUsage(usage);
  if(receipt){await e.queue.tick();await e.settle();assert.equal(e.queue.get(receipt.id)!.state,"started");}
  else assert.equal((await e.queue.launch(input,5000)).kind,"started");
  assert.equal(e.registry.list()[0]!.provider,"codex");
 }
});

test("an unknown fixed agent's card names the stale reading and has no other agent's reset",async t=>{
 const e=setup();t.after(()=>e.dispose());e.setSettings({relay:{...e.settings.relay,enabled:true,paidClaudeFallback:true}});
 const usage=quotas(11,10);usage.delete("claude");usage.unavailable={claude:{reason:"Anthropic is rate-limiting usage checks",observedAt:Date.now()-45*60_000}};e.setUsage(usage);
 const receipt=await e.queued({provider:"claude"});
 assert.equal(receipt.resetsAt,null);assert.match(receipt.message,/Waiting for confirmed usage.*Claude: usage unknown.*rate-limiting.*last reading is from .*too old/);
 assert.doesNotMatch(receipt.message,/Waiting for a usage reset/);
 await e.queue.tick();assert.equal(e.queue.get(receipt.id)!.resetsAt,null);assert.equal(e.registry.list().length,0);
});

// A waiting request that started another way never starts a second task
// (the owner OK'd another agent; the lead dispatched it again). Each test
// counts tasks right after the drain: on the old queue that count was 2.
const creates=(e:ReturnType<typeof setup>)=>e.boat.calls.filter(c=>c.startsWith("create ")).length;
async function drain(e:ReturnType<typeof setup>){e.setUsage(quotas(10,10));e.advance(30001);await e.queue.tick();await e.settle();e.advance(30001);await e.queue.tick();await e.settle();}
const started=(r:Awaited<ReturnType<ReturnType<typeof setup>["queue"]["launch"]>>)=>{assert.equal(r.kind,"started");if(r.kind!=="started")throw Error("Not started");return r;};
test("the owner's agent switch consumes the waiting request; a later drain starts no second task",async t=>{
 for(const via of ["named","card"] as const){const e=setup();t.after(()=>e.dispose());const q=await e.queued();e.setUsage(quotas(95,10));
  // The owner chose Codex: the lead names the request (decision path), or the owner confirms it on the queue card.
  const codex=started(via==="named"?await e.queue.launch({...input,title:"Cart drawer on Codex",brief:"Implement the quantity controls. Use Codex.",provider:"codex"},5000,{replaces:q.id}):await e.queue.confirmPaid(await e.queue.quotePaid(q.id,q.revision,"codex"),5000));
  assert.equal(codex.task.provider,"codex");
  await drain(e);await e.start().tick();await e.settle();
  assert.equal(e.registry.list().length,1);assert.equal(creates(e),1);
  const receipt=e.queue.get(q.id)!;assert.equal(receipt.state,"started");assert.equal(receipt.taskId,codex.task.id);
  if(via==="named"){assert.equal(receipt.startedElsewhere,true);assert.equal(receipt.message,`Started as ${codex.task.id} on Codex.`);assert.deepEqual(codex.sameWork,{started:[q.id],held:[]});}}
});
test("a separate dispatch of the same work marks the waiting request started; the drain starts nothing",async t=>{
 const e=setup();t.after(()=>e.dispose());const q=await e.queued();e.setUsage(quotas(95,10));
 const again=started(await e.queue.launch({...input,title:"  cart DRAWER ",brief:"Implement the quantity\n controls.",provider:"codex",tier:"build"},5000));
 await drain(e);assert.equal(e.registry.list().length,1);assert.equal(creates(e),1);
 assert.deepEqual(again.sameWork,{started:[q.id],held:[]});
 const receipt=e.queue.get(q.id)!;assert.equal(receipt.state,"started");assert.equal(receipt.taskId,again.task.id);assert.match(receipt.message,/^Started as t_\w+ on Codex\.$/);
});
test("a dispatch that may be the same work holds the waiting request, visibly, until the owner chooses",async t=>{
 for(const choice of ["cancel","keep"] as const)for(const change of [{brief:"Implement the quantity controls with a stepper."},{title:"Cart drawer (Codex)"}]){
  const e=setup();t.after(()=>e.dispose());const q=await e.queued();e.setUsage(quotas(95,10));
  const other=started(await e.queue.launch({...input,...change,provider:"codex"},5000));
  await drain(e);assert.equal(e.registry.list().length,1);assert.equal(creates(e),1);
  assert.deepEqual(other.sameWork,{started:[],held:[q.id]});
  const held=e.queue.get(q.id)!;assert.equal(held.state,"waiting");assert.equal(held.linkedTaskId,other.task.id);assert.equal(held.taskId,null);assert.equal(held.message,`Maybe the same work as ${other.task.id} on Codex. It won't start until you choose.`);
  await assert.rejects(e.queue.quotePaid(q.id,held.revision,"claude"),/may already have started as/);
  if(choice==="cancel"){assert.equal(e.queue.cancel(q.id,held.revision).state,"cancelled");await drain(e);assert.equal(e.registry.list().length,1);}
  else {const kept=e.queue.keep(q.id,held.revision);assert.equal(kept.linkedTaskId,null);assert.equal(kept.state,"waiting");await drain(e);
   const receipt=e.queue.get(q.id)!;assert.equal(receipt.state,"started");assert.equal(receipt.startedElsewhere,false);assert.equal(e.registry.list().length,2);assert.equal(creates(e),2);}}
});
test("two concurrent drains of one request, or of two requests for the same work, start one task",async t=>{
 for(const twice of [false,true]){const e=setup();t.after(()=>e.dispose());const q=await e.queued();const sibling=twice?await e.queued({tier:"build"}):null;if(sibling)assert.notEqual(sibling.id,q.id);
  e.setUsage(quotas(10,20));const hold=gate();let entered=0;e.setPreflight(async()=>{entered++;await hold.promise;});
  const ticks=[e.queue.tick(),e.start().tick()];await until(()=>entered>=1);await new Promise(r=>setTimeout(r,20));hold.release();await Promise.all(ticks);await e.settle();
  await e.start().tick();await e.settle();
  assert.equal(e.registry.list().length,1);assert.equal(creates(e),1);
  const rows=[q,...(sibling?[sibling]:[])].map(r=>e.queue.get(r.id)!);assert.ok(rows.every(r=>r.state==="started"&&r.taskId===e.registry.list()[0]!.id));}
});
test("a drain and a separate start of the same work racing start one task, whichever inserts first",async t=>{
 for(const first of ["dispatch","drain"] as const){const e=setup();t.after(()=>e.dispose());const q=await e.queued();e.setUsage(quotas(10,10));const hold=gate();let held=false;
  e.setPreflight(async()=>{if(held)return;held=true;await hold.promise;});
  if(first==="dispatch"){// The drain waits in preflight while the lead's dispatch starts the same work on Codex.
   const tick=e.queue.tick();await until(()=>held&&e.queue.get(q.id)!.state==="dispatching");
   const other=started(await e.queue.launch({...input,provider:"codex"},5000));hold.release();await tick;await e.settle();await drain(e);
   assert.equal(e.registry.list().length,1);assert.equal(creates(e),1);
   assert.equal(e.queue.get(q.id)!.state,"started");assert.equal(e.queue.get(q.id)!.taskId,other.task.id);}
  else {// The dispatch waits in preflight while the drain starts the request.
   const other=e.queue.launch({...input,provider:"codex"},5000);other.catch(()=>{});await until(()=>held);await e.queue.tick();await e.settle();assert.equal(e.queue.get(q.id)!.state,"started");hold.release();
   await other.then(()=>undefined,()=>undefined);await drain(e);
   assert.equal(e.registry.list().length,1);assert.equal(creates(e),1);
   await assert.rejects(other,(x:unknown)=>x instanceof TaskError&&x.code==="queued_start_started"&&/No second task was started/.test(x.message));}}
});
test("an unrelated waiting request still starts normally beside other starts in its chat",async t=>{
 const e=setup();t.after(()=>e.dispose());e.boat.limitsValue.maxActiveSandboxes=10;const q=await e.queued({title:"Header spacing",brief:"Tighten the header spacing."});e.setUsage(quotas(95,10));
 const others=[
  await e.queue.launch({...input,orchestratorThreadId:"thr_other",title:"Header spacing",brief:"Tighten the header spacing.",provider:"codex"},5000),
  await e.queue.launch({...input,repo:"demo/admin",title:"Header spacing",brief:"Tighten the header spacing.",provider:"codex"},5000),
  await e.queue.launch({...input,baseBranch:"release",title:"Header spacing",brief:"Tighten the header spacing.",provider:"codex"},5000),
  await e.queue.launch({...input,provider:"codex"},5000),
 ].map(started);
 for(const r of others)assert.ok(!r.sameWork?.started.length&&!r.sameWork?.held.length);
 const before=e.queue.get(q.id)!;assert.equal(before.state,"waiting");assert.ok(!before.linkedTaskId);
 await drain(e);const receipt=e.queue.get(q.id)!;assert.equal(receipt.state,"started");assert.ok(!receipt.startedElsewhere);
 assert.equal(e.registry.list().length,5);assert.equal(e.registry.get(receipt.taskId!)!.title,"Header spacing");assert.equal(creates(e),5);
});
test("the drain's last check finds the same work started outside the queue and starts nothing",async t=>{
 for(const kind of ["same","similar"] as const){const e=setup();t.after(()=>e.dispose());const q=await e.queued();e.setUsage(quotas(10,10));
  // A start with no queue guard (an adopted bb chat; a start from before the queue's guard).
  e.service.guardStarts(null);
  const direct=(await e.service.launchTask({...input,provider:"codex",...(kind==="similar"?{brief:"Implement the quantity controls differently."}:{})},5000)).task;
  e.advance(30001);await e.queue.tick();await e.settle();
  assert.equal(e.registry.list().length,1);assert.equal(creates(e),1);
  const receipt=e.queue.get(q.id)!;
  if(kind==="same"){assert.equal(receipt.state,"started");assert.equal(receipt.taskId,direct.id);}else{assert.equal(receipt.state,"waiting");assert.equal(receipt.linkedTaskId,direct.id);
   e.queue.keep(q.id,receipt.revision);await drain(e);assert.equal(e.registry.list().length,2);assert.equal(e.queue.get(q.id)!.state,"started");}}
});
test("naming a request from a start already waiting as its own request replaces the named one; the drain starts one task",async t=>{
 const e=setup();t.after(()=>e.dispose());const a=await e.queued();
 const codex:StartTaskInput={...input,title:"Cart drawer on Codex",brief:"Implement the quantity controls. Use Codex.",provider:"codex"};
 const b=await e.queued(codex);assert.notEqual(b.id,a.id);assert.equal(e.queue.get(a.id)!.state,"waiting");
 // The lead dispatches the replacement again, now naming the original request.
 const again=await e.queue.launch(codex,5000,{replaces:a.id});assert.equal(again.kind,"queued");if(again.kind!=="queued")throw Error("Not queued");assert.equal(again.request.id,b.id);
 await drain(e);assert.equal(e.registry.list().length,1);assert.equal(creates(e),1);
 const replaced=e.queue.get(a.id)!;assert.equal(replaced.state,"cancelled");assert.match(replaced.message,new RegExp(`Replaced by request ${b.id}`));
 assert.equal(e.queue.get(b.id)!.state,"started");assert.equal(e.registry.list()[0]!.title,"Cart drawer on Codex");
});
test("a direct review asked for while the drain starts its waiting equivalent starts no second review",async t=>{
 for(const window of ["preflight","source checks"] as const){const e=setup();t.after(()=>e.dispose());e.boat.limitsValue.maxActiveSandboxes=10;
  const parent=(await e.service.launchTask({...input,provider:"claude"},5000)).task;e.registry.update(parent.id,{status:"idle",finishedAt:new Date().toISOString()});
  const q=await e.queued(await e.service.reviewInput(parent.id));assert.equal(e.queue.get(q.id)!.state,"waiting");e.setUsage(quotas(10,10));
  let review:Promise<unknown>;
  if(window==="preflight"){// Like boat_review: BoatService.launchTask directly; it waits in preflight while the drain starts the queued review.
   const hold=gate();let held=false;e.setPreflight(async()=>{if(held)return;held=true;await hold.promise;});
   review=e.service.launchTask(await e.service.reviewInput(parent.id),5000);review.catch(()=>{});await until(()=>held);
   e.advance(30001);await e.queue.tick();await e.settle();assert.equal(e.queue.get(q.id)!.state,"started");hold.release();}
  else {// Its source checks ran before the drain; it is inserted after.
   const asked=await e.service.reviewInput(parent.id);
   e.advance(30001);await e.queue.tick();await e.settle();assert.equal(e.queue.get(q.id)!.state,"started");
   review=e.service.launchTask(asked,5000);}
  const refused=await review.then(()=>null,(x:unknown)=>x);
  await drain(e);const reviews=e.registry.list().filter(r=>r.role==="review");
  assert.equal(reviews.length,1);assert.equal(creates(e),2);assert.equal(e.queue.get(q.id)!.taskId,reviews[0]!.id);
  assert.ok(refused instanceof TaskError&&refused.code==="queued_start_started"&&refused.message.includes(`Waiting request ${q.id} already started as ${reviews[0]!.id}.`)&&/No second task was started/.test(refused.message));
  // Asked for after that: the owner wants another review, and it starts.
  const another=(await e.service.launchTask(await e.service.reviewInput(parent.id),5000)).task;assert.equal(another.role,"review");assert.equal(e.registry.list().filter(r=>r.role==="review").length,2);}
});
test("a direct review marks its waiting equivalent started; the drain starts no second review",async t=>{
 const e=setup();t.after(()=>e.dispose());e.boat.limitsValue.maxActiveSandboxes=10;
 const parent=(await e.service.launchTask({...input,provider:"claude"},5000)).task;e.registry.update(parent.id,{status:"idle",finishedAt:new Date().toISOString()});
 const q=await e.queued(await e.service.reviewInput(parent.id));const other=await e.queued({title:"Header spacing",brief:"Tighten the header spacing."});e.setUsage(quotas(10,10));
 const review=(await e.service.launchTask(await e.service.reviewInput(parent.id),5000)).task;assert.equal(e.queue.get(other.id)!.state,"waiting");
 // Its card says so at once, not only at the next drain.
 assert.equal(e.queue.get(q.id)!.state,"started");
 await drain(e);assert.equal(e.registry.list().filter(r=>r.role==="review").length,1);assert.equal(e.queue.get(other.id)!.state,"started");assert.equal(creates(e),3);
 const receipt=e.queue.get(q.id)!;assert.equal(receipt.state,"started");assert.equal(receipt.taskId,review.id);assert.equal(receipt.startedElsewhere,true);assert.match(receipt.message,new RegExp(`^Started as ${review.id} on (Codex|Claude)\\.$`));
});
test("a named replacement that has to wait replaces the request; naming another chat's or a started request is refused",async t=>{
 const e=setup();t.after(()=>e.dispose());const q=await e.queued();
 const replacement=await e.queue.launch({...input,provider:"codex"},5000,{replaces:q.id});assert.equal(replacement.kind,"queued");if(replacement.kind!=="queued")throw Error("Not queued");
 await drain(e);assert.equal(e.registry.list().length,1);assert.equal(creates(e),1);
 assert.notEqual(replacement.request.id,q.id);assert.equal(e.queue.get(q.id)!.state,"cancelled");assert.match(e.queue.get(q.id)!.message,new RegExp(`Replaced by request ${replacement.request.id}`));assert.equal(e.queue.get(replacement.request.id)!.state,"started");
 await assert.rejects(e.queue.launch({...input,provider:"codex"},5000,{replaces:replacement.request.id}),(x:unknown)=>x instanceof TaskError&&x.code==="queued_start_started");
 e.setUsage(quotas());const other=await e.queued({title:"Other chat's work",orchestratorThreadId:"thr_else"});
 await assert.rejects(e.queue.launch({...input,provider:"codex"},5000,{replaces:other.id}),(x:unknown)=>x instanceof TaskError&&x.code==="queued_start_other_chat");
 assert.equal(e.registry.list().length,1);assert.equal(e.queue.get(other.id)!.state,"waiting");
});
test("a start that has to wait after a drain started the same request meanwhile is never queued again",async t=>{
 for(const change of ["same","named","similar"] as const){const e=setup();t.after(()=>e.dispose());const q=await e.queued();e.setUsage(quotas(10,10));const hold=gate();let held=false;
  e.setPreflight(async()=>{if(held)return;held=true;await hold.promise;});
  // The lead's Codex start waits in preflight; the drain starts the request on Claude; then Codex is found full.
  const again=e.queue.launch({...input,provider:"codex",...(change==="same"?{}:{brief:"Implement the quantity stepper."}),...(change==="named"?{title:"On Codex"}:{})},5000,change==="named"?{replaces:q.id}:{});again.catch(()=>{});
  await until(()=>held);await e.queue.tick();await e.settle();const first=e.queue.get(q.id)!;assert.equal(first.state,"started");e.setUsage(quotas(10,97));hold.release();
  if(change==="similar"){const r=await again;assert.equal(r.kind,"queued");if(r.kind!=="queued")throw Error("Not queued");assert.equal(r.request.linkedTaskId,first.taskId);assert.match(r.request.message,new RegExp(`Maybe the same work as ${first.taskId} on Claude`));}
  else await assert.rejects(again,(x:unknown)=>x instanceof TaskError&&x.code==="queued_start_started"&&/wasn't queued again/.test(x.message));
  await drain(e);assert.equal(e.registry.list().length,1);assert.equal(creates(e),1);}
});
test("a task inserted after the request was queued counts at the drain even when it began preparing before",async t=>{
 const e=setup();t.after(()=>e.dispose());e.setSettings({relay:{...e.settings.relay,paidClaudeFallback:true}});e.setUsage(quotas(95,10));
 const hold=gate();let armed=true,entered=false;e.setFresh(async()=>{if(!armed)return;armed=false;entered=true;await hold.promise;});
 // Like a review: BoatService.launchTask directly; its created_at is set before its last usage read.
 const direct=e.service.launchTask({...input,provider:"codex"},5000);await until(()=>entered);await new Promise(r=>setTimeout(r,5));
 const q=await e.queued({provider:"claude"});hold.release();const task=(await direct).task;assert.ok(task.createdAt<q.createdAt);
 await drain(e);assert.equal(e.registry.list().length,1);assert.equal(creates(e),1);assert.equal(e.queue.get(q.id)!.taskId,task.id);
});
test("a same-work start that fails after insertion still says which waiting request it marked started",async t=>{
 const e=setup();t.after(()=>e.dispose());const q=await e.queued();e.setUsage(quotas(95,10));e.boat.promptError=Error("Fake provider unavailable");
 await assert.rejects(e.queue.launch({...input,provider:"codex"},5000),(x:unknown)=>x instanceof Error&&/Fake provider unavailable/.test(x.message)&&x.message.includes(`Waiting request ${q.id}: the same work, now marked started as this task.`));
 const receipt=e.queue.get(q.id)!;assert.equal(receipt.state,"started");assert.equal(e.registry.get(receipt.taskId!)!.status,"failed");
 e.boat.promptError=null;await drain(e);assert.equal(e.registry.list().length,1);
});
test("the owner's own start counts a waiting request in any chat; a lead's start counts only its own chat",async t=>{
 const e=setup();t.after(()=>e.dispose());const q=await e.queued();e.setUsage(quotas(95,10));
 const lead=started(await e.queue.launch({...input,orchestratorThreadId:"thr_other",provider:"codex"},5000));assert.equal(e.queue.get(q.id)!.state,"waiting");
 const owner=started(await e.queue.launch({...input,orchestratorThreadId:null,provider:"codex"},5000,{anyChat:true}));
 await drain(e);assert.equal(e.registry.list().length,2);assert.equal(creates(e),2);
 assert.ok(!lead.sameWork?.started.length);assert.deepEqual(owner.sameWork,{started:[q.id],held:[]});assert.equal(e.queue.get(q.id)!.taskId,owner.task.id);
});
