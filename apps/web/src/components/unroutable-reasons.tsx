// The Router page's "Couldn't route" line, in the rail under the week of routing: how many jobs
// found nowhere to run this week, opening to one row per reason that links to
// where it's fixed. Hidden while every job found a runner.
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { ChevronDownIcon } from "lucide-react";
import { useState } from "react";
import { ProviderMark } from "@/components/providers";
import { timeAgo } from "@/lib/activity";
import { plural } from "@/lib/job-times";
import {
  getUnroutable,
  reasonCode,
  reasonFix,
  reasonText,
  type UnroutableReason,
  UNROUTABLE_DAYS,
} from "@/lib/unroutable";
import { cn, exact } from "@/lib/utils";
import { RAIL_ASIDE, RAIL_HEADING } from "@/components/rail-text";

export function UnroutableCard({
  workspaceId,
  className,
}: {
  workspaceId: string;
  className?: string;
}) {
  // The page works without it, so a failed read shows nothing.
  const { data: report } = useQuery({
    queryKey: ["unroutable", workspaceId],
    queryFn: () => getUnroutable(workspaceId),
  });

  const [open, setOpen] = useState(false);

  if (!report || report.reasons.length === 0) return null;

  return (
    <section
      aria-label={`Couldn't route, past ${UNROUTABLE_DAYS} days`}
      className={cn("grid gap-0.5", className)}
    >
      <h2 className={RAIL_HEADING}>Couldn't route</h2>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className={cn(ROW, "text-left outline-none hover:bg-muted/60 focus-visible:bg-muted/60")}
      >
        <span aria-hidden className="flex size-5 shrink-0 items-center justify-center">
          <span className="size-1.5 rounded-full bg-[var(--rr-del)]" />
        </span>
        <span className="min-w-0 flex-1 truncate">{plural(report.failed, "job")}</span>
        <ChevronDownIcon
          aria-hidden
          className={cn(
            "size-3.5 shrink-0 text-muted-foreground transition-transform",
            open && "rotate-180",
          )}
        />
      </button>
      {open && (
        <div className="grid gap-1.5">
          <ul className="grid">
            {report.reasons.map((reason) => (
              <Reason key={reasonCode(reason)} reason={reason} />
            ))}
          </ul>
          <Link
            to="/activity"
            search={{ type: "job", result: "failed", days: UNROUTABLE_DAYS }}
            className="text-sm text-go hover:text-go-hover"
          >
            See failed jobs in Activity
          </Link>
        </div>
      )}
    </section>
  );
}

// "Machine paused" from "Self-hosted: machine paused": the row's mark already names the runner.
function shortText(reason: UnroutableReason) {
  const text = reasonText(reason);
  const at = text.indexOf(": ");
  const tail = at === -1 ? text : text.slice(at + 2);

  return tail.charAt(0).toUpperCase() + tail.slice(1);
}

const ROW = "group -mx-2 flex items-center gap-2 rounded-md px-2 py-1 text-sm";

// One line: runner mark, reason, count. The row goes where it's fixed; its tooltip says how and
// when it last happened.
function Reason({ reason }: { reason: UnroutableReason }) {
  const fix = reasonFix(reason);
  const title = [fix?.label, `Latest ${timeAgo(reason.latest.at)}`].filter(Boolean).join(" · ");

  const body = (
    <>
      <ProviderMark provider={reason.kind === "setup" ? "github" : reason.provider} />
      <span className="min-w-0 flex-1 truncate">{shortText(reason)}</span>
      <span className={RAIL_ASIDE}>{exact(reason.count)}</span>
    </>
  );

  const linked = cn(ROW, "outline-none hover:bg-muted/60 focus-visible:bg-muted/60");

  if (fix && "to" in fix)
    return (
      <li>
        <Link
          to={fix.to}
          params={"provider" in fix ? { provider: fix.provider } : undefined}
          title={title}
          className={linked}
        >
          {body}
        </Link>
      </li>
    );

  if (fix && "href" in fix)
    return (
      <li>
        <a href={fix.href} target="_blank" rel="noreferrer" title={title} className={linked}>
          {body}
        </a>
      </li>
    );

  return (
    <li title={title} className={ROW}>
      {body}
    </li>
  );
}
