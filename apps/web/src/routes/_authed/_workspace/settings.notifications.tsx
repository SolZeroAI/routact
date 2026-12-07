import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { PageHeader } from "@/components/page-header";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { errorText } from "@/lib/api";
import {
  listNotifications,
  setNotification,
  type NotificationSetting,
  type WorkspaceNotification,
} from "@/lib/notifications";

export const Route = createFileRoute("/_authed/_workspace/settings/notifications")({
  loader: () => listNotifications(),
  component: NotificationSettingsPage,
});

// What each email is. The API lists them in order, operator alerts only for operators.
const EMAILS: Record<string, { label: string; description: string }> = {
  "machine-connected": {
    label: "Machine connected",
    description: "When you connect a new machine with the CLI.",
  },
  "integration-problem": {
    label: "Integration problems",
    description:
      "When an integration in a workspace you own or admin stops working, like the GitHub App being paused or a provider rejecting its token.",
  },
  "runner-offline": {
    label: "Offline runners",
    description: "When a shared runner that isn't a laptop stays offline for 15 minutes.",
  },
  "runner-problem": {
    label: "Runner problems",
    description:
      "When a shared runner is low on disk or was removed on GitHub, or a runner keeps failing jobs in setup.",
  },
  "routing-problem": {
    label: "Jobs that can't be routed",
    description: "When 3 or more jobs in an hour find no runner in your order they can use.",
  },
  "weekly-digest": {
    label: "Weekly CI digest",
    description:
      "On Mondays, last week's CI minutes, spend and what changed, for each workspace you own or admin.",
  },
  feedback: {
    label: "Feedback",
    description: "When someone sends feedback from the dashboard or an agent.",
  },
  "dead-letter-alert": {
    label: "Webhook failures",
    description: "When GitHub webhooks keep failing to process.",
  },
  "health-alert": {
    label: "Failing tasks",
    description: "When background work keeps failing, and when it works again.",
  },
  "price-check": {
    label: "Price changes",
    description: "When the daily price check finds a new price or can't read a page.",
  },
};

function NotificationSettingsPage() {
  const { user } = Route.useRouteContext();
  const { notifications } = Route.useLoaderData();
  const known = notifications.filter((n) => EMAILS[n.type]);
  const yours = known.filter((n) => !n.operator);
  const operator = known.filter((n) => n.operator);

  return (
    <section>
      <PageHeader className="max-w-3xl" title="Email">
        Choose which emails you get{user ? ` at ${user.email}` : ""}. Security emails, like someone
        else taking over your machine's connection, always send.
      </PageHeader>
      <div className="grid max-w-3xl gap-4">
        <EmailCard title="Your account" settings={yours} />
        {operator.length > 0 && (
          <EmailCard
            title="Operator alerts"
            description="These always go to the team inbox. Turn one on to also get it at your own address."
            settings={operator}
          />
        )}
      </div>
    </section>
  );
}

function EmailCard({
  title,
  description,
  settings,
}: {
  title: string;
  description?: string;
  settings: NotificationSetting[];
}) {
  return (
    <Card className="py-4">
      <CardHeader className="px-4">
        <CardTitle className="text-sm">{title}</CardTitle>
        {description && <CardDescription>{description}</CardDescription>}
      </CardHeader>
      <CardContent className="grid gap-1 px-4">
        {settings.map((setting) => (
          <EmailToggle key={setting.type} setting={setting} />
        ))}
      </CardContent>
    </Card>
  );
}

function EmailToggle({ setting }: { setting: NotificationSetting }) {
  const [enabled, setEnabled] = useState(setting.enabled);
  const [workspaces, setWorkspaces] = useState(setting.workspaces ?? []);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { label, description } = EMAILS[setting.type]!;
  // With two or more workspaces, each gets its own switch; this one then turns them all on or off.
  const perWorkspace = workspaces.length > 1;
  const on = perWorkspace ? workspaces.every((w) => w.enabled) : enabled;
  const mixed = perWorkspace && !on && workspaces.some((w) => w.enabled);

  async function save(change: () => Promise<unknown>, apply: () => void, undo: () => void) {
    apply();
    setPending(true);
    setError(null);

    try {
      await change();
    } catch (caught) {
      undo();
      setError(errorText(caught));
    } finally {
      setPending(false);
    }
  }

  function toggleAll(next: boolean) {
    const before = { enabled, workspaces };
    void save(
      () => setNotification(setting.type, next),
      () => {
        setEnabled(next);
        setWorkspaces(workspaces.map((w) => ({ ...w, enabled: next })));
      },
      () => {
        setEnabled(before.enabled);
        setWorkspaces(before.workspaces);
      },
    );
  }

  function toggleWorkspace(id: string, next: boolean) {
    const update = (value: boolean) => (list: WorkspaceNotification[]) =>
      list.map((w) => (w.id === id ? { ...w, enabled: value } : w));

    void save(
      () => setNotification(setting.type, next, id),
      () => setWorkspaces(update(next)),
      () => setWorkspaces(update(!next)),
    );
  }

  return (
    <div className="grid">
      <label className="flex cursor-pointer gap-3 rounded-lg py-2 text-sm">
        <Checkbox checked={on} indeterminate={mixed} disabled={pending} onChange={toggleAll} />
        <span className="grid gap-0.5">
          <span className="font-medium">{label}</span>
          <span className="text-muted-foreground">{description}</span>
          {error && <span className="text-destructive">{error}</span>}
        </span>
      </label>
      {perWorkspace && (
        <div className="grid pb-1 pl-7">
          {workspaces.map((workspace) => (
            <label key={workspace.id} className="flex cursor-pointer gap-3 py-1 text-sm">
              <Checkbox
                checked={workspace.enabled}
                disabled={pending}
                onChange={(next) => toggleWorkspace(workspace.id, next)}
              />
              <span>{workspace.name}</span>
            </label>
          ))}
        </div>
      )}
    </div>
  );
}

function Checkbox({
  checked,
  indeterminate = false,
  disabled,
  onChange,
}: {
  checked: boolean;
  indeterminate?: boolean;
  disabled: boolean;
  onChange: (next: boolean) => void;
}) {
  const ref = useRef<HTMLInputElement>(null);
  // Only settable from script: some workspaces on, some off.
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = indeterminate;
  }, [indeterminate]);

  return (
    <input
      ref={ref}
      type="checkbox"
      className="mt-0.5 size-4 accent-[var(--color-go)]"
      checked={checked}
      disabled={disabled}
      onChange={(e) => onChange(e.target.checked)}
    />
  );
}
