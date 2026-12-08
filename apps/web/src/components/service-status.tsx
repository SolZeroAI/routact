import { useQuery } from "@tanstack/react-query";
import { ArrowUpRightIcon } from "lucide-react";
import { api } from "@/lib/api";
import { cn } from "@/lib/utils";

export const STATUS_URL = "https://status.relay.kinhin.dev";

export type ServiceState = "operational" | "degraded" | "downtime" | "maintenance";

/** An upstream service the status page follows, such as GitHub Actions, while it has trouble. */
export type UpstreamStatus = { name: string; state: "degraded" | "downtime" };

export type ServiceStatus = { state: ServiceState; incident?: string; upstream?: UpstreamStatus };

const LABELS: Record<ServiceState, string> = {
  operational: "All systems operational",
  degraded: "Degraded performance",
  downtime: "Outage",
  maintenance: "Maintenance",
};

const DOT: Record<ServiceState, string> = {
  operational: "bg-go",
  degraded: "bg-run",
  downtime: "bg-destructive",
  maintenance: "bg-run",
};

/** How often an open dashboard asks again. The API caches Better Stack's answer for a minute. */
const REFRESH_MS = 120_000;

/** What an upstream service's trouble reads as, such as "GitHub Actions is down". */
function upstreamLabel({ name, state }: UpstreamStatus) {
  return state === "downtime" ? `${name} is down` : `${name} is degraded`;
}

/**
 * Kinhin Relay's own status from GET /api/status (status.relay.kinhin.dev, read by the API), and the
 * worst upstream service with trouble. Until the first answer, and when the status page can't be
 * read, it reads as operational: a missing status never puts a banner up.
 */
export function useServiceStatus(): ServiceStatus {
  const { data } = useQuery({
    queryKey: ["service-status"],
    queryFn: () =>
      api<{ state: ServiceState | null; incident: string | null; upstream?: UpstreamStatus[] }>(
        "/status",
      ),
    refetchInterval: REFRESH_MS,
    staleTime: REFRESH_MS / 2,
  });

  const upstream = data?.upstream?.[0];

  // A state this build doesn't know reads as operational too, rather than a blank label.
  if (!data?.state || !(data.state in LABELS)) return { state: "operational", upstream };

  return { state: data.state, incident: data.incident ?? undefined, upstream };
}

export function StatusDot({ state, className }: { state: ServiceState; className?: string }) {
  return (
    <span aria-hidden className={cn("relative flex size-2 shrink-0", className)}>
      {state !== "operational" && (
        <span className={cn("absolute inset-0 animate-ping rounded-full opacity-60", DOT[state])} />
      )}
      <span className={cn("relative size-2 rounded-full", DOT[state])} />
    </span>
  );
}

/**
 * The sidebar's status row: a dot and the short state, linking to the status page. Kinhin Relay's
 * own trouble comes first; while it's operational, an upstream outage shows as degraded.
 */
export function StatusLink({ className }: { className?: string }) {
  const { state, upstream } = useServiceStatus();
  const showUpstream = state === "operational" && upstream;
  const dot = showUpstream ? "degraded" : state;
  const title = showUpstream ? upstreamLabel(upstream) : LABELS[state];
  const label = showUpstream ? upstream.name : state === "operational" ? "Status" : LABELS[state];

  return (
    <a
      href={STATUS_URL}
      title={title}
      className={cn(className, dot !== "operational" && "text-sidebar-accent-foreground")}
    >
      <span className="flex size-4 shrink-0 items-center justify-center">
        <StatusDot state={dot} />
      </span>
      <span className="group-data-[collapsed]/sidebar:sr-only">{label}</span>
    </a>
  );
}

/**
 * A thin bar over every page while something is wrong, with the incident's title. While
 * Kinhin Relay is operational and an upstream service isn't, the bar names that service instead.
 */
export function StatusBanner() {
  const { state, incident, upstream } = useServiceStatus();

  if (state === "operational") {
    if (!upstream) return null;

    return (
      <a
        href={STATUS_URL}
        className="flex items-center gap-2.5 border-b border-run/30 bg-run/10 px-4 py-2 text-[13px] transition-colors hover:bg-run/15 sm:px-8"
      >
        <StatusDot state="degraded" />
        <span className="min-w-0 flex-1 truncate">
          <span className="font-medium">{upstreamLabel(upstream)}</span>
          <span className="text-muted-foreground">
            {" "}
            · Workflow runs may start late or fail, whichever runner they use
          </span>
        </span>
        <span className="flex shrink-0 items-center gap-1 text-muted-foreground">
          Status page
          <ArrowUpRightIcon aria-hidden className="size-3.5" />
        </span>
      </a>
    );
  }

  return (
    <a
      href={STATUS_URL}
      className={cn(
        "flex items-center gap-2.5 border-b px-4 py-2 text-[13px] transition-colors sm:px-8",
        state === "downtime"
          ? "border-destructive/30 bg-destructive/10 hover:bg-destructive/15"
          : "border-run/30 bg-run/10 hover:bg-run/15",
      )}
    >
      <StatusDot state={state} />
      <span className="min-w-0 flex-1 truncate">
        <span className="font-medium">{LABELS[state]}</span>
        {incident && <span className="text-muted-foreground"> · {incident}</span>}
      </span>
      <span className="flex shrink-0 items-center gap-1 text-muted-foreground">
        Status page
        <ArrowUpRightIcon aria-hidden className="size-3.5" />
      </span>
    </a>
  );
}
