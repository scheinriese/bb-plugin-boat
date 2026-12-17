// A project's proposed checks in the tray and Your move (docs/team/SPEC.md
// §5.12): to read, nothing to tap. Its exact commands, what they replace, and
// how the owner applies them: their own words in the chief's chat naming its
// id ("Approve checks c_3f9a2b"). bb can't tell its app from a client using
// its CLI, so no tap here applies them.
import type { CheckProposalView } from "../contract-auto";

/** What a proposal replaces, in one line. */
export function checksNowText(proposal: CheckProposalView): string {
  return proposal.current.length
    ? `It runs now: ${proposal.current.map((check) => `${check.name} (${check.command})`).join(", ")}.`
    : "It runs now: the approved commit's package.json scripts.";
}

/** The command that applies a proposal, as the owner says it in the chief's chat. */
export const approveChecksCommand = (proposal: Pick<CheckProposalView, "id">) => `Approve checks ${proposal.id}`;

/** How the owner applies it, in one line: tell the chief, naming its id. */
export function checksApprovalText(proposal: CheckProposalView, chief: string | null): string {
  return `To apply them, tell ${chief ?? "the chief"} "${approveChecksCommand(proposal)}".`;
}

/** The proposed checks exactly as they'd run, in order, what they replace, and how to apply them. */
export function CheckProposalLines({ proposal, chief }: { proposal: CheckProposalView; chief: string | null }) {
  return (
    <>
      {proposal.checks.length > 0 ? (
        <ol className="team-checks" aria-label={`Checks proposed for ${proposal.projectName}, ${proposal.id}`}>
          {proposal.checks.map((check) => (
            <li key={check.name}>
              <span className="team-check-name">{check.name}</span>
              <code>{check.command}</code>
            </li>
          ))}
        </ol>
      ) : (
        <p className="team-notice">Back to the approved commit's package.json scripts (test, typecheck, build).</p>
      )}
      <p className="team-notice">{checksNowText(proposal)}</p>
      <p className="team-notice team-checks-approve">
        To apply them, tell {chief ?? "the chief"} <code>{approveChecksCommand(proposal)}</code>.
      </p>
    </>
  );
}
