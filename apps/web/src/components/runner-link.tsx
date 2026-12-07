import { Link, useSearch } from "@tanstack/react-router";
import {
  BASE_BOOK,
  githubRate,
  isProviderId,
  isRate,
  labelOfEnvironment,
  listRate,
  rateText,
  runnerSize,
  sizeText,
} from "@kinhin-relay/providers";
import { type ReactNode, useState } from "react";
import { providerOf, RunnerMark } from "@/components/providers";
import { RunnerPanelLink } from "@/components/runner-panel-link";
import {
  CliVersion,
  clientLabel,
  machineView,
  MachineOwner,
  StatusDot,
} from "@/components/runner-card";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@/components/ui/hover-card";
import { deviceName } from "@/lib/device";
import type { Environment } from "@/lib/job-times";
import { useWorkspaceMachine } from "@/lib/machines";
import { providerInfo } from "@/lib/provider-catalog";
import { cn } from "@/lib/utils";

/** The runner a job ran on: its Performance environment, or just its key and name. */
export type RunnerRef = Pick<Environment, "key" | "label"> & Partial<Environment>;

const MACHINE = "machine:";
const SELF_HOSTED = "self-hosted:";

/**
 * A runner's mark and name inline (in a table, a feed or a run), with a card on hover showing its
 * specs: a connected machine's hardware, VM size, CLI and status, or a cloud runner's size and
 * list price. A click opens the runner's panel; the card links on to its provider or Runners.
 */
export function RunnerLink({
  runner,
  className,
  markClassName,
  specsShown = false,
  mark = true,
  children,
}: {
  runner: RunnerRef;
  /** Left out where the page is already about one provider, so every row would show its mark. */
  mark?: boolean;
  /** The row already shows the runner's detail and size, so the card leaves them out. */
  specsShown?: boolean;
  className?: string;
  markClassName?: string;
  /** What names it; its label when left out. */
  children?: ReactNode;
}) {
  const provider = providerOf(runner);

  const content = (
    <>
      {mark && <RunnerMark runner={runner} className={markClassName} />}
      {children ?? runner.label}
    </>
  );

  // Closed while a runner's panel is open, so the card doesn't sit over the panel a click opens.
  const panelOpen = useSearch({ strict: false, select: (search) => Boolean(search.runner) });
  const [open, setOpen] = useState(false);

  return (
    <HoverCard open={open && !panelOpen} onOpenChange={setOpen}>
      <HoverCardTrigger asChild>
        <RunnerPanelLink
          runner={runner.key}
          className={cn("hover:underline hover:underline-offset-2", className)}
        >
          {content}
        </RunnerPanelLink>
      </HoverCardTrigger>
      <HoverCardContent className="w-72">
        {runner.key.startsWith(MACHINE) ? (
          <MachineCardBody id={runner.key.slice(MACHINE.length)} specsShown={specsShown} />
        ) : runner.key.startsWith(SELF_HOSTED) ? (
          <SelfHostedBody />
        ) : (
          <CloudBody runner={runner} provider={provider} specsShown={specsShown} />
        )}
      </HoverCardContent>
    </HoverCard>
  );
}

// The card's first line. The name is left out, since the link that opened the card shows it.
function Lead({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">{children}</div>
  );
}

/** Label-value rows, skipping the ones with nothing to say. */
function Specs({ rows }: { rows: [string, ReactNode][] }) {
  const shown = rows.filter(([, value]) => value != null && value !== "" && value !== false);

  if (!shown.length) return null;

  return (
    <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-xs [&:not(:first-child)]:mt-3 [&:not(:first-child)]:border-t [&:not(:first-child)]:pt-3">
      {shown.map(([label, value]) => (
        <div key={label} className="contents">
          <dt className="text-muted-foreground">{label}</dt>
          <dd className="min-w-0 truncate">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function Footer({ children }: { children: ReactNode }) {
  return <div className="mt-3 border-t pt-3 text-xs font-medium">{children}</div>;
}

// A connected machine or a runner added from GitHub: read from the workspace's machines on open.
function MachineCardBody({ id, specsShown }: { id: string; specsShown: boolean }) {
  // Straight from the cache when another card already read it, so it opens without a skeleton.
  const machine = useWorkspaceMachine(id);

  if (machine === undefined)
    return (
      <div aria-label="Loading" className="grid gap-2">
        {[0, 1, 2].map((row) => (
          <span key={row} className="h-3 w-3/4 animate-pulse rounded bg-muted" />
        ))}
      </div>
    );

  if (machine === null || machine.revokedAt)
    return (
      <Lead>
        {machine ? "This machine was revoked." : "This machine isn't in this workspace anymore."}
      </Lead>
    );

  const view = machineView(machine);
  const device = machine.device;
  const model = device ? [deviceName(device), device.chip].filter(Boolean).join(" · ") : null;

  return (
    <>
      <Lead>
        <StatusDot connection={view.connection} />
        <span className="truncate">
          {view.label}
          {view.detail && ` · ${view.detail}`}
        </span>
      </Lead>
      <Specs
        rows={[
          ["Device", !specsShown && model],
          ["Hardware", view.hardware],
          ["Platform", view.platform],
          ["Jobs run", view.jobPlace],
          ["Caches", view.caches],
          ["Runners", view.runners != null && `${view.runners} at once`],
          [clientLabel(machine), machine.cli && <CliVersion machine={machine} />],
          [
            view.isGithub ? "Registered in" : "Owner",
            <MachineOwner key="owner" machine={machine} view={view} />,
          ],
        ]}
      />
      <Footer>
        <Link to="/runners" className="hover:underline">
          Open in Runners →
        </Link>
      </Footer>
    </>
  );
}

// Jobs on self-hosted runners nobody added, by runner group (the row says which).
function SelfHostedBody() {
  return (
    <>
      <p className="text-xs text-muted-foreground">
        A self-hosted runner you haven't added. Add it from GitHub on the Runners page to see its
        jobs and specs under its own name.
      </p>
      <Footer>
        <Link to="/runners" className="hover:underline">
          Open Runners →
        </Link>
      </Footer>
    </>
  );
}

function CloudBody({
  runner,
  provider,
  specsShown,
}: {
  runner: RunnerRef;
  provider: string;
  specsShown: boolean;
}) {
  const { name, summary } = providerInfo(provider);
  // Keys are `<provider>:<label>`; the container's is plain `container`.
  const label = labelOfEnvironment(runner.key);
  const size = runner.size ?? runnerSize(provider, label);
  const price = listPrice(provider, label);
  const detail = runner.detail && runner.detail !== name ? runner.detail : null;

  return (
    <>
      <Specs
        rows={[
          ["Provider", detail && !specsShown ? `${name} · ${detail}` : name],
          ["Size", !specsShown && sizeText(size)],
          ["List price", price !== null && rateText(price)],
          [
            "Label",
            runner.key.includes(":") && runner.label !== label && (
              <code className="font-mono">{label}</code>
            ),
          ],
        ]}
      />
      {provider === "other" && <p className="mt-3 text-xs text-muted-foreground">{summary}</p>}
      <Footer>
        <Link to="/providers/$provider" params={{ provider }} className="hover:underline">
          Your usage on {name} →
        </Link>
      </Footer>
    </>
  );
}

/** What a minute on this runner costs at list price, or null when Kinhin Relay doesn't know. */
function listPrice(provider: string, label: string) {
  if (provider === "github")
    return isRate("github", label) ? githubRate(BASE_BOOK, label as never) : null;

  return isProviderId(provider) ? listRate(BASE_BOOK, provider, label) : null;
}
