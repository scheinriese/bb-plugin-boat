import { useEffect, useId, useRef, useState } from "react";
import { experimental_useQuestionFormHost, experimental_useRpcMutation, experimental_useRpcQuery, type PluginAppBuilder, type PluginMessageDirectiveProps, type PluginPendingInteractionProps } from "@get-bb/plugin-sdk/app";
import { PAID_START_RENDERER_ID, paidStartFormSchema, startQueueRpcContract, type PaidStartForm, type QueuedStartDto } from "../contract-start-queue";
import { Button } from "../components/ui/button";
import { AgentLogo } from "./ui";
import { toast } from "sonner";
import { useCloudAgentsNavigation, useInterval, useRelay } from "./hooks";
import { resetTimeText } from "@/lib/reset-time";
import { cn } from "@/lib/utils";
import { cancelQueuedStartReveal, claimQueuedStartReveal, onQueuedStartReveal, queuedRowClickId, revealQueuedStart } from "./start-queue-reveal";
import { USAGE_SETTINGS_HREF } from "./format";
import "./ship-interaction.css";

export function registerStartQueueUi(app: PluginAppBuilder): void {
  app.slots.pendingInteraction({id: PAID_START_RENDERER_ID, component: PaidStartInteraction});
  app.slots.messageDirective({id: "boat-start-queue", component: QueuedStartCard});
  // A sidebar row for a queued start opens the chat that requested it; its
  // card there then scrolls into view (start-queue-reveal.ts).
  app.contentScripts.register({id: "queued-start-reveal", mount() {
    const onClick = (event: MouseEvent) => {
      const id = queuedRowClickId(event);
      if (id) revealQueuedStart(id);
    };
    // Scrolling after the click means the user went elsewhere: a card that
    // renders later doesn't pull the chat back.
    const onScroll = () => cancelQueuedStartReveal();
    document.addEventListener("click", onClick, true);
    document.addEventListener("wheel", onScroll, {capture: true, passive: true});
    document.addEventListener("touchmove", onScroll, {capture: true, passive: true});
    return () => {
      document.removeEventListener("click", onClick, true);
      document.removeEventListener("wheel", onScroll, true);
      document.removeEventListener("touchmove", onScroll, true);
    };
  }});
}

/** Scrolls this card into view and rings it briefly when one of its requests is opened from elsewhere. */
function useQueuedStartReveal(ownId: string | null, ids: readonly string[], onReveal?: (id: string) => void) {
  const ref = useRef<HTMLElement>(null);
  const [revealed, setRevealed] = useState<string | null>(null);
  const key = ids.join(" ");
  useEffect(() => {
    const attempt = () => {
      const element = ref.current;
      if (!element) return;
      const id = claimQueuedStartReveal(ownId, key.split(" "));
      if (!id) return;
      scrollIntoChat(element);
      setRevealed(id);
      onReveal?.(id);
    };
    attempt();
    return onQueuedStartReveal(attempt);
  }, [ownId, key]);
  useEffect(() => {
    if (!revealed) return;
    const timer = window.setTimeout(() => setRevealed(null), 2400);
    return () => window.clearTimeout(timer);
  }, [revealed]);
  return { ref, revealed };
}

function scrollIntoChat(element: HTMLElement) {
  const behavior = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth";
  const scroll = () => { if (element.isConnected) element.scrollIntoView({block: "center", behavior}); };
  requestAnimationFrame(scroll);
  // A chat that just opened may still settle its own scroll position.
  window.setTimeout(() => {
    const box = element.getBoundingClientRect();
    if (box.bottom < 0 || box.top > window.innerHeight) scroll();
  }, 400);
}

export function useQueuedStarts(threadId?:string) {
  const query=experimental_useRpcQuery({contract:startQueueRpcContract,method:"queuedStarts",input:threadId?{threadId}:{}});
  useInterval(()=>{if(document.visibilityState==="visible"&&!query.isFetching)void query.refetch();},query.data?.requests.some(item=>item.state==="waiting"||item.state==="dispatching")?5000:null);
  return query;
}

export function CancelQueuedStartButton({request,className}:{request:QueuedStartDto;className?:string}) {
  const cancel=experimental_useRpcMutation({contract:startQueueRpcContract,method:"cancelQueuedStart"});
  return <Button size="sm" variant="outline" className={className} disabled={cancel.pendingInputs.length>0} onClick={()=>void cancel.mutate({id:request.id,revision:request.revision}).catch(reason=>toast.error(reason instanceof Error?reason.message:"Couldn't cancel this request."))}>Cancel request</Button>;
}

/** A held request with no chat card (the overview's own start): it's other work, so it starts on its own again. */
export function KeepQueuedStartButton({request,className}:{request:QueuedStartDto;className?:string}) {
  const keep=experimental_useRpcMutation({contract:startQueueRpcContract,method:"keepQueuedStart"});
  return <Button size="sm" variant="outline" className={className} disabled={keep.pendingInputs.length>0} onClick={()=>void keep.mutate({id:request.id,revision:request.revision}).catch(reason=>toast.error(reason instanceof Error?reason.message:"Couldn't keep this request queued."))}>Keep queued</Button>;
}

/** A start that may be this request's work: the owner says whether it is, rather than the queue guessing. */
function SameWorkChoice({request,onDone,className}:{request:QueuedStartDto;onDone?:()=>unknown;className?:string}) {
  const cancel=experimental_useRpcMutation({contract:startQueueRpcContract,method:"cancelQueuedStart"});
  const keep=experimental_useRpcMutation({contract:startQueueRpcContract,method:"keepQueuedStart"});
  const {openTask}=useCloudAgentsNavigation();
  const [busy,setBusy]=useState(false);const [error,setError]=useState<string|null>(null);
  async function act(action:"cancel"|"keep") {
    if(busy)return;setBusy(true);setError(null);
    try {await (action==="cancel"?cancel:keep).mutate({id:request.id,revision:request.revision});await onDone?.();}
    catch(reason){setError(reason instanceof Error?reason.message:String(reason));}
    finally{setBusy(false);}
  }
  return <div className={cn("flex flex-wrap items-center gap-2",className)}>
    <Button type="button" size="sm" variant="outline" disabled={busy} onClick={()=>openTask(request.linkedTaskId!)}>Open task</Button>
    <Button type="button" size="sm" variant="outline" disabled={busy} onClick={()=>void act("cancel")}>Same work, cancel</Button>
    <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={()=>void act("keep")}>Different work, keep queued</Button>
    {error&&<p role="alert" className="w-full text-xs text-destructive">{error}</p>}
  </div>;
}

/** "Started as t_… on Codex." after the title, when another start did this request's work. */
const startedLine=(request:QueuedStartDto)=>request.startedElsewhere?request.message.charAt(0).toLowerCase()+request.message.slice(1):"started";

export function PaidStartInteraction({interaction, submit, cancel}: PluginPendingInteractionProps) {
  const parsed = paidStartFormSchema.safeParse(interaction.payload);
  if (!parsed.success) return <section className="boat-ui boat-ship-form"><p role="alert">This start request is unavailable. Cancel it and ask again.</p><Button variant="outline" size="sm" onClick={()=>void cancel()}>Cancel confirmation</Button></section>;
  return <PaidStartView key={interaction.id} form={parsed.data} submit={submit} cancel={cancel}/>;
}

function PaidStartView({form, submit, cancel}: {form: PaidStartForm} & Pick<PluginPendingInteractionProps,"submit"|"cancel">) {
  const id=useId();
  const host=experimental_useQuestionFormHost();
  const [choice,setChoice]=useState<"start"|"wait"|"start-claude-continuation">("wait");
  const choices = form.provider === "claude" && form.claudeContinuationOffered ? ["wait", "start", "start-claude-continuation"] as const : ["wait", "start"] as const;
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState<string|null>(null);
  const locked=useRef(false);
  async function act(action:"submit"|"cancel") {
    if(locked.current)return;
    locked.current=true;setBusy(true);setError(null);
    try { if(action==="cancel")await cancel();else await submit({requestId:form.requestId,choice}); }
    catch(reason){setError(reason instanceof Error?reason.message:"Couldn't send your choice. Try again.");locked.current=false;setBusy(false);}
  }
  useEffect(()=>host.registerChoiceHandler(index=>{
    const value = choices[index];
    if(!value)return false;
    if(!locked.current)setChoice(value);
    return true;
  }),[host, form.provider, form.claudeContinuationOffered]);
  useEffect(()=>host.registerActionHandler(action=>{
    if(action!=="submit"&&action!=="cancel")return false;
    void act(action);return true;
  }),[host,choice,submit,cancel]);
  const provider=form.provider==="codex"?"Codex":"Claude";
  const hints=[host.actionShortcuts.get("submit")?.label,host.actionShortcuts.get("cancel")?.label];
  return <form className="boat-ui boat-ship-form" data-question-form aria-labelledby={`${id}-title`} aria-busy={busy} onSubmit={event=>{event.preventDefault();void act("submit");}}>
    <div className="boat-ship-body">
      <div className="boat-ship-heading"><span className="boat-ship-dot" aria-hidden="true"/><h3 id={`${id}-title`}>Start “{form.title}” before the reset?</h3></div>
      <p className="boat-ship-consequence">Starting with {provider} may use paid extra usage. The provider uses included allowance first and controls billing and limits. Harbormaster cannot verify a balance or guarantee paid availability.</p>
      <ul className="boat-ship-checks" aria-label="Current subscription usage">{form.quotas.map(quota=><li key={quota.provider}><AgentLogo provider={quota.provider} className="mr-1 inline-flex size-3"/>{quota.provider==="codex"?"Codex":"Claude"} · {Math.round(quota.usedPercent)}% used · {quota.window}{resetTimeText(quota.resetsAt)?` · resets ${resetTimeText(quota.resetsAt)}`:" · reset time unavailable"}</li>)}</ul>
      <fieldset disabled={busy} className="boat-ship-options"><legend className="sr-only">Start choice</legend>{choices.map((value,index)=>{
        const shortcut=host.shortcuts.get(String(index));
        return <label key={value} className="boat-ship-option" data-selected={choice===value}><input type="radio" name={`${id}-choice`} value={value} checked={choice===value} onChange={()=>setChoice(value)} aria-keyshortcuts={shortcut?.ariaKeyshortcuts}/><kbd aria-hidden="true">{shortcut?.label??index+1}</kbd><span className="boat-ship-option-label">{value==="wait"?"Wait for the reset":value==="start"?`Start with ${provider}`:"Start and allow Claude continuation"}</span><span className="boat-ship-muted">{value==="wait"?"keep this request queued; no sandbox starts now":value==="start"?"approve this start only; keep the existing continuation policy":"allow attempts using paid Claude for this task’s future turns and limit recovery; no other tasks or reviews"}</span></label>;
      })}</fieldset>
      {choice==="start-claude-continuation"&&<p className="boat-ship-consequence">This task stays on Claude. Pooler’s missing or rejected extra-usage readings will not block an attempt; actual provider refusals still stop it. Permission persists until revoked or the task closes. Headless tasks use their own environment’s Claude login and billing controls.</p>}
      {error&&<p role="alert" className="boat-ship-error">{error}</p>}
    </div>
    <div className="boat-ship-footer"><span className="boat-ship-muted">{hints[0]?`${hints[0]} confirm`:""}{hints[1]?` · ${hints[1]} not now`:""}</span><Button type="button" variant="outline" size="sm" disabled={busy} onClick={()=>void act("cancel")}>Not now</Button><Button type="submit" size="sm" disabled={busy}>{choice==="wait"?"Keep waiting":`Start with ${provider}`}</Button></div>
  </form>;
}

function QueuedStartCard(props:PluginMessageDirectiveProps) {
  const id=props.attributes.id??"";
  const query=experimental_useRpcQuery({contract:startQueueRpcContract,method:"queuedStart",input:{id},enabled:!!id});
  useInterval(()=>{if(document.visibilityState==="visible"&&!query.isFetching)void query.refetch();},query.data?.state==="waiting"||query.data?.state==="dispatching"?5000:null);
  if(!id)return null;
  if(query.data?.threadId)return <QueuedStartGroup initial={query.data}/>;
  return <QueuedStartReceipt request={query.data} loading={!query.data&&!query.error}/>;
}

function QueuedStartGroup({initial}:{initial:QueuedStartDto}) {
  const query=experimental_useRpcQuery({contract:startQueueRpcContract,method:"queuedStarts",input:{threadId:initial.threadId!}});
  const relay=useRelay().data;
  const paid=experimental_useRpcMutation({contract:startQueueRpcContract,method:"requestPaidStart"});
  const cancel=experimental_useRpcMutation({contract:startQueueRpcContract,method:"cancelQueuedStart"});
  const requests=(query.data?.requests??[initial]).filter(item=>item.state==="waiting");
  const [selected,setSelected]=useState(initial.id);
  const request=requests.find(item=>item.id===selected)??requests[0];
  const resetProvider=(item:QueuedStartDto)=>item.requestedProvider??relay?.agents.find(agent=>agent.resetsAt===item.resetsAt)?.provider??null;
  const [busy,setBusy]=useState(false);const [error,setError]=useState<string|null>(null);
  const reveal=useQueuedStartReveal(initial.id,[initial.id,...(query.data?.requests??[]).filter(item=>item.id!==initial.id&&(item.state==="waiting"||item.state==="dispatching")).map(item=>item.id)],id=>{if(requests.some(item=>item.id===id))setSelected(id);});
  useInterval(()=>{if(document.visibilityState==="visible"&&!query.isFetching)void query.refetch();},5000);
  async function act(item:QueuedStartDto,action:"paid"|"cancel") {
    if(busy)return;setBusy(true);setError(null);
    try {if(action==="cancel")await cancel.mutate({id:item.id,revision:item.revision});else await paid.mutate({id:item.id,revision:item.revision,provider:item.requestedProvider??"claude"});await query.refetch();}
    catch(reason){setError(reason instanceof Error?reason.message:String(reason));}
    finally{setBusy(false);}
  }
  if(!requests.length)return <QueuedStartReceipt request={initial}/>;
  const heading=requests.every(item=>item.resetsAt!==null)?"Waiting for a reset":"Waiting to start";
  return <section ref={reveal.ref} data-boat-start-queue-id={initial.id} className={cn("boat-ui my-2 -ml-2 flex w-[calc(100%+16px)] max-w-[720px] flex-col gap-2.5 rounded-[10px] border border-border bg-card px-3.5 py-3 text-[13px] leading-5 transition-shadow duration-500 sm:ml-0 sm:w-[calc(100%+8px)]",reveal.revealed&&"ring-2 ring-ring")} aria-label={heading}>
    <header className="flex flex-wrap items-center justify-between gap-2"><h3 className="font-medium text-[color:var(--boat-heading)]">{heading}</h3><span className="text-xs leading-4 text-[#FC8C45]">{relay?.agents.filter(item=>item.usedPercent!==null).map(item=>`${item.provider==="codex"?"Codex":"Claude"} ${Math.round(item.usedPercent!)}%`).join(" · ")}</span></header>
    {relay?.paidClaudeFallback&&<p role="status" className="text-xs leading-4 text-muted-foreground">Automatic Claude paid attempts are enabled. Requests still wait for routing/account restrictions, a provider refusal, a fixed agent or an execution mode outside the saved approval. Pooler extra-usage readings do not prove availability or a spending balance.</p>}
    {initial.state!=="waiting"&&initial.state!=="dispatching"&&<p role="status" className="text-xs leading-4 text-muted-foreground">{initial.title}: {initial.state==="started"?startedLine(initial):initial.message}</p>}
    {requests.map(item=><div key={item.id} className={cn("space-y-1 border-t border-border py-1.5 transition-colors duration-500",reveal.revealed===item.id&&requests.length>1&&"bg-[var(--boat-active)]")}><div className="group relative flex items-center gap-2.5"><AgentLogo provider={resetProvider(item)??"claude"} className="size-3"/><span className="min-w-0 flex-1 text-[color:var(--boat-label)]">{item.title}</span><span className="text-xs leading-4 text-muted-foreground group-hover:opacity-0 group-focus-within:opacity-0">{item.linkedTaskId?"waiting for your choice":resetTimeText(item.resetsAt)?`starts ${resetTimeText(item.resetsAt)} · ${resetProvider(item)==="codex"?"Codex ":resetProvider(item)==="claude"?"Claude ":""}reset`:"checking usage and policy"}</span><button type="button" aria-label={`Cancel ${item.title}`} title="Cancel request" disabled={busy} onClick={()=>void act(item,"cancel")} className="absolute right-0 text-xs text-muted-foreground opacity-0 hover:underline focus:opacity-100 group-hover:opacity-100">Cancel</button></div>{item.claudePaidContinuation&&<p role="status" className="pl-[22px] text-xs leading-4 text-muted-foreground">Claude paid continuation approved for this request only. Cancel the request to withdraw before launch.</p>}<p role="status" className="pl-[22px] text-xs leading-4 text-[#FC8C45]">{item.message}</p>{item.linkedTaskId&&<SameWorkChoice request={item} onDone={()=>query.refetch()} className="pl-[22px] pt-1"/>}</div>)}
    <footer className="flex flex-wrap items-center gap-2"><Button variant="outline" size="sm" disabled={busy||!request||!!request.linkedTaskId} onClick={()=>request&&void act(request,"paid")} className="text-[#FC8C45]">Start now on paid usage…</Button>{requests.length>1&&<><label className="sr-only" htmlFor={`queued-choice-${initial.id}`}>Task to start before reset</label><select id={`queued-choice-${initial.id}`} value={request?.id} onChange={event=>setSelected(event.target.value)} disabled={busy} className="h-7 max-w-[140px] rounded-md border border-border bg-background px-2 text-xs">{requests.map(item=><option key={item.id} value={item.id}>{item.title}</option>)}</select></>}<a href={USAGE_SETTINGS_HREF} className="ml-auto text-xs leading-4 text-muted-foreground hover:underline focus-visible:ring-1 focus-visible:ring-ring">Change in Settings › Usage limits</a></footer>
    {error&&<p role="alert" className="text-xs text-destructive">{error}</p>}
  </section>;
}

export function QueuedStartReceipt({request,loading=false}:{request:QueuedStartDto|null|undefined;loading?:boolean}) {
  const cancel=experimental_useRpcMutation({contract:startQueueRpcContract,method:"cancelQueuedStart"});
  const paid=experimental_useRpcMutation({contract:startQueueRpcContract,method:"requestPaidStart"});
  const [provider,setProvider]=useState<"claude"|"codex">(request?.requestedProvider??"claude");
  const {openTask}=useCloudAgentsNavigation();
  useEffect(()=>setProvider(request?.requestedProvider??"claude"),[request?.id,request?.requestedProvider]);
  const reveal=useQueuedStartReveal(request?.id??null,request?[request.id]:[]);
  const [busy,setBusy]=useState(false);const [error,setError]=useState<string|null>(null);
  async function act(action:"cancel"|"paid") {
    if(!request||busy)return;setBusy(true);setError(null);
    try {if(action==="cancel")await cancel.mutate({id:request.id,revision:request.revision});else await paid.mutate({id:request.id,revision:request.revision,provider});}
    catch(reason){setError(reason instanceof Error?reason.message:String(reason));}
    finally{setBusy(false);}
  }
  if(!request)return <p className="boat-ui my-2 text-xs text-muted-foreground">{loading?"Checking the queued request…":"This queued request is no longer available."}</p>;
  const waiting=request.state==="waiting";
  return <section ref={reveal.ref} data-boat-start-queue-id={request.id} className={cn("boat-ui my-2 max-w-[720px] rounded-[10px] border border-border bg-card p-3.5 text-[13px] leading-5 transition-shadow duration-500",reveal.revealed&&"ring-2 ring-ring")} aria-label="Queued cloud task">
    <p className="font-medium">{request.title}</p><p className="text-muted-foreground" role="status">{request.state==="started"&&!request.startedElsewhere?"Started. Follow the task for progress.":request.message}</p>
    {request.claudePaidContinuation&&<p role="status" className="mt-1 text-xs text-muted-foreground">Claude paid continuation approved for this request only. {request.taskId ? "Open its task to revoke future continuation." : "Cancel the request to withdraw before launch."}</p>}
    {waiting&&request.linkedTaskId&&<SameWorkChoice request={request} className="mt-3"/>}
    {waiting&&!request.linkedTaskId&&<><p className="mt-1 text-xs text-muted-foreground">No sandbox has started.{resetTimeText(request.resetsAt)?` Next reset ${resetTimeText(request.resetsAt)}.`:""}</p>{request.threadId===null&&<p className="mt-1 text-xs text-muted-foreground">Starting before the reset needs a request made from a chat, where you can confirm potential extra usage.</p>}<div className="mt-3 flex flex-wrap items-center gap-2"><label className="sr-only" htmlFor={`paid-provider-${request.id}`}>Provider for a potential paid start</label><select id={`paid-provider-${request.id}`} value={provider} onChange={event=>setProvider(event.target.value as "claude"|"codex")} disabled={busy||request.threadId===null} className="h-7 rounded-md border border-border bg-background px-2 text-xs"><option value="claude">Claude</option><option value="codex">Codex</option></select><Button type="button" size="sm" variant="outline" disabled={busy||request.threadId===null} onClick={()=>void act("paid")}>Start before reset…</Button><Button type="button" size="sm" variant="ghost" disabled={busy} onClick={()=>void act("cancel")}>Cancel request</Button></div></>}
    {request.state==="started"&&request.taskId&&<Button size="sm" variant="outline" className="mt-2" onClick={()=>openTask(request.taskId!)}>Open task</Button>}
    {error&&<p role="alert" className="mt-2 text-xs text-destructive">{error}</p>}
  </section>;
}
