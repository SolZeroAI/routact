import { ExternalLinkIcon, TriangleAlertIcon } from "lucide-react";
import { useState } from "react";
import { CONNECT_COMMAND, CopyCommand } from "@/components/add-runner";
import { githubRunnerUrl } from "@/components/runner-card";
import { RunnerPanelLink } from "@/components/runner-panel-link";
import { DOCS_URL } from "@/components/site-footer";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import type { AttentionFix, AttentionItem } from "@/lib/attention";
import { canRetryNow, clearMachineHealth, resumeMachine, revokeMachine } from "@/lib/machines";

/**
 * The Runners page's "Needs attention" list: one row per thing that won't sort itself out, each
 * with what fixes it. Nothing at all when the list is empty.
 */
export function NeedsAttention({
  items,
  onAddRunner,
  onChanged,
}: {
  items: AttentionItem[];
  /** Opens the Add runners dialog; left out for members who can't add runners. */
  onAddRunner?: () => void;
  /** Called after a row's fix changed a machine, such as unpausing it. */
  onChanged: () => unknown;
}) {
  if (!items.length) return null;

  return (
    <section aria-label="Needs attention" className="grid content-start gap-3">
      <h2 className="flex items-center gap-2 text-sm font-semibold">
        <TriangleAlertIcon aria-hidden className="size-4 text-run" />
        Needs attention
      </h2>
      <Card className="gap-0 divide-y divide-line-soft overflow-hidden py-0">
        {items.map((item) => (
          <div
            key={item.key}
            className="flex min-w-0 flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-2.5 text-sm"
          >
            <span className="min-w-0">{item.text}</span>
            <Fix fix={item.fix} onAddRunner={onAddRunner} onChanged={onChanged} />
          </div>
        ))}
      </Card>
    </section>
  );
}

function Fix({
  fix,
  onAddRunner,
  onChanged,
}: {
  fix: AttentionFix;
  onAddRunner?: () => void;
  onChanged: () => unknown;
}) {
  const link = "text-sm text-muted-foreground underline underline-offset-2 hover:text-foreground";

  switch (fix.kind) {
    case "unpause":
      return (
        <ActionButton
          label="Unpause"
          pendingLabel="Unpausing…"
          run={() => resumeMachine(fix.machine.id)}
          onChanged={onChanged}
        />
      );
    case "connect":
      // Started again on the machine itself.
      return (
        <div className="grid gap-1">
          <CopyCommand command={CONNECT_COMMAND} prompt={false} />
          <span className="text-xs text-muted-foreground">Or turn the Mac app back on.</span>
        </div>
      );
    case "github": {
      const href = githubRunnerUrl(fix.machine.github);

      return href ? (
        <a
          href={href}
          target="_blank"
          rel="noreferrer"
          className={`${link} flex items-center gap-1`}
        >
          Open on GitHub
          <ExternalLinkIcon aria-hidden className="size-3.5" />
        </a>
      ) : null;
    }

    case "add-runner":
      return onAddRunner ? (
        <Button size="xs" variant="outline" onClick={onAddRunner}>
          Add runner
        </Button>
      ) : (
        <a href={`${DOCS_URL}/runners/self-hosted`} className={link}>
          Self-hosted runners
        </a>
      );
    case "missing":
      // Removed on purpose: forget it here too (it can be added again later). Otherwise add it
      // back. Only owners and admins can do either; members get its panel.
      return fix.machine.canRevoke !== false && onAddRunner ? (
        <div className="flex gap-1">
          <ActionButton
            label="Remove"
            pendingLabel="Removing…"
            variant="ghost"
            run={() => revokeMachine(fix.machine.id)}
            onChanged={onChanged}
          />
          <Button size="xs" variant="outline" onClick={onAddRunner}>
            Add again
          </Button>
        </div>
      ) : (
        <RunnerPanelLink runner={`machine:${fix.machine.id}`} className={link}>
          Open {fix.machine.name}
        </RunnerPanelLink>
      );
    case "unhealthy":
      // Fixed on the machine itself (such as freeing disk), then its next job tries it.
      return canRetryNow(fix.machine) ? (
        <ActionButton
          label="Try again now"
          pendingLabel="Trying…"
          run={() => clearMachineHealth(fix.machine.id)}
          onChanged={onChanged}
        />
      ) : (
        <span className="text-xs text-muted-foreground">Its next job tries it again</span>
      );
    case "runner":
      return (
        <RunnerPanelLink runner={`machine:${fix.machine.id}`} className={link}>
          Open {fix.machine.name}
        </RunnerPanelLink>
      );
  }
}

/** A button that changes a machine, then refreshes the list so the row goes away. */
function ActionButton({
  label,
  pendingLabel,
  variant = "outline",
  run,
  onChanged,
}: {
  label: string;
  pendingLabel: string;
  variant?: "outline" | "ghost";
  run: () => Promise<unknown>;
  onChanged: () => unknown;
}) {
  const [pending, setPending] = useState(false);

  return (
    <Button
      size="xs"
      variant={variant}
      disabled={pending}
      onClick={async () => {
        setPending(true);

        try {
          await run();
          await onChanged();
        } catch {
          // The row stays, so they can try again or use the card's menu.
        } finally {
          setPending(false);
        }
      }}
    >
      {pending ? pendingLabel : label}
    </Button>
  );
}
