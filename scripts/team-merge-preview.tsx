// Interactive fixture shell around the production Team and Merge components.
import { useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { TeamAskTray, TeamAskStrip, TeamAvatar } from "../web/team";
import { MergeInteraction } from "../web/merge-interaction";
import { setTeamClock } from "../web/team-asks-logic";
import { setMergePreviewHost } from "../test/fixtures/team-merge-preview-sdk";
import type { TeamState } from "../contract-team";
import type { PullRequestFacts } from "../contract-merge";
const initial: TeamState = JSON.parse(document.getElementById("merge-fixture")!.textContent!);
const initialAsk = initial.asks.find((a) => a.title === "Review and merge the checkout fix")!;
const fixtureAsk = { ...initialAsk, taskId: "t_checkout", threadId: "checkout-chat", options: initialAsk.options.map((o) => o.id === "primary" ? { ...o, id: "merge" } : o) };
const facts: PullRequestFacts = {
  repo: "acme/web", number: 128, url: "https://github.com/acme/web/pull/128", title: "Fix the checkout total rounding",
  head: "3f2a9c1" + "0".repeat(33), base: "2".repeat(40), headBranch: "boat/checkout", baseBranch: "main",
  additions: 24, deletions: 8, commits: 2, state: "OPEN", draft: false, mergeable: "MERGEABLE", mergeState: "CLEAN",
  reviewDecision: "APPROVED", checks: [{ name: "Checkout tests", state: "SUCCESS", url: null }], checksTruncated: false, mergeMethod: "merge",
};
setTeamClock(() => Date.parse("2026-11-26T15:53:02Z"));
function Demo() {
  const [ask, setAsk] = useState(fixtureAsk);
  const selectedAsk = useRef(fixtureAsk);
  const [thread, setThread] = useState(false);
  const [pending, setPending] = useState(false);
  setMergePreviewHost(async (method, input) => {
    if (method === "answerAsk") {
      const next = { ...ask, revision: ask.revision + 1, state: input.option === "merge" ? "confirming" as const : "answered" as const,
        answer: { option: String(input.option), text: "", at: "2026-11-26T15:52:00Z", surface: "tray", provenance: "owner tap" as const, consent: null } };
      selectedAsk.current = next;
      setAsk(next);
      return { ask: next, message: "Review the merge in the task chat." };
    }
    if (method === "requestMerge") {
      const target = input.teamAsk as { id: string; revision: number } | undefined;
      if (target?.id !== selectedAsk.current.id || target.revision !== selectedAsk.current.revision)
        throw new Error("The merge handoff must name the selected ask and its current revision");
      setPending(true);
      return { threadId: "checkout-chat", requestId: "fixture-merge", pending: true, duplicate: false };
    }
    throw new Error("This demo only implements the merge handoff");
  }, () => setThread(true));
  async function cancel() { setPending(false); setAsk({ ...fixtureAsk, revision: ask.revision + 1 }); }
  return <div className="preview-shell">
    <aside className="preview-sidebar">
      <div className="preview-nora"><TeamAvatar name="Nora" /><span><b>Nora</b> · chief of staff<small>Review and merge the checkout fix</small></span></div>
      <p>Team</p><p>Web app</p><small>Fix the checkout total rounding</small>
      <p className="preview-caption">Fictional example-day fixture<br />Local simulation · no external actions</p>
    </aside>
    <main className="preview-chat">
      <h1>{thread ? "Fix the checkout total rounding · task chat" : "Nora · chief of staff"}</h1>
      <div className="preview-message"><TeamAvatar name={thread ? "Web app lead" : "Nora"} /><p>{thread ? "The checkout fix is ready. Review the current checks and commit before merging." : "The checkout fix is ready for your review."}</p></div>
      {pending && <section aria-label="Harbormaster merge confirmation" style={{ border: "1px solid var(--border)", borderRadius: 10, padding: 16 }}>
        <p style={{ color: "var(--muted-foreground)", marginBottom: 12 }}>Harbormaster · Merge confirmation</p>
        <MergeInteraction interaction={{ id: "fixture-merge", threadId: "checkout-chat", title: "Merge PR #128?", createdAt: 0, expiresAt: null,
          payload: { requestId: "fixture-merge", taskId: "t_checkout", title: facts.title, facts } }} cancel={cancel} submit={async (value) => {
            const choice = value as { choice: string };
            if (choice.choice !== "merge") return cancel();
            setPending(false);
            setAsk({ ...ask, state: "answered", updatedAt: "2026-11-26T15:53:00Z", after: { ...ask.after, ranAt: "2026-11-26T15:53:00Z" } });
          }} />
      </section>}
      <div className="preview-composer">
        {thread ? <TeamAskStrip state={{ ...initial, asks: [ask] }} threadId="checkout-chat" /> : <TeamAskTray state={{ ...initial, asks: [ask] }} />}
        <div className="preview-input">{thread ? "Ask for a follow-up" : "Ask Nora anything"}</div>
      </div>
    </main>
  </div>;
}
createRoot(document.getElementById("merge-demo")!).render(<Demo />);
