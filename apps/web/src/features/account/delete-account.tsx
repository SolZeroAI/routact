import { useQuery } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import { Trash2Icon } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { errorText } from "@/lib/api";
import type { AccountDeletionPlan } from "@kinhin-relay/api-types";
import { plural } from "@/lib/job-times";
import { accountDeletionPlan, deleteAccount } from "@/lib/session";

/** What the person types to enable Delete. */
const CONFIRM_TEXT = "delete my account";

/** Settings › Profile: deletes the signed-in account after a type-to-confirm dialog. */
export function DeleteAccountCard() {
  const [open, setOpen] = useState(false);

  return (
    <Card className="py-4">
      <CardHeader className="px-4">
        <CardTitle className="text-sm">Delete account</CardTitle>
        <CardDescription>
          Deletes your account and your personal runners, and signs you out everywhere.
        </CardDescription>
        <CardAction>
          <Button variant="outline" size="sm" onClick={() => setOpen(true)}>
            <Trash2Icon />
            Delete account
          </Button>
        </CardAction>
      </CardHeader>
      {open && <DeleteAccountDialog onClose={() => setOpen(false)} />}
    </Card>
  );
}

function DeleteAccountDialog({ onClose }: { onClose: () => void }) {
  const router = useRouter();
  const plan = useQuery({ queryKey: ["account-deletion"], queryFn: accountDeletionPlan });
  // Last-member workspaces left unticked; the rest are deleted with the account.
  const [keep, setKeep] = useState<Set<string>>(() => new Set());
  const [typed, setTyped] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const blocked = plan.data?.lastMember.some((workspace) => !workspace.canDelete) ?? false;
  const ready = plan.isSuccess && !blocked && typed.trim().toLowerCase() === CONFIRM_TEXT;

  function toggle(id: string, deleteIt: boolean) {
    setKeep((current) => {
      const next = new Set(current);

      if (deleteIt) next.delete(id);
      else next.add(id);

      return next;
    });
  }

  async function confirm() {
    if (pending || !ready) return;
    setPending(true);
    setError(null);

    try {
      await deleteAccount(plan.data.lastMember.filter((w) => !keep.has(w.id)).map((w) => w.id));
      await router.navigate({ to: "/login" });
    } catch (caught) {
      setError(errorText(caught));
      setPending(false);
    }
  }

  return (
    <Dialog open onOpenChange={(next) => !next && !pending && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Delete your account?</DialogTitle>
          <DialogDescription>You can't undo this.</DialogDescription>
        </DialogHeader>
        {plan.isPending ? (
          <p className="text-sm text-muted-foreground">Checking what goes with it…</p>
        ) : plan.isError ? (
          <p role="alert" className="text-sm text-destructive">
            {errorText(plan.error)}
          </p>
        ) : blocked ? (
          <Blocked plan={plan.data} />
        ) : (
          <form
            id="delete-account-form"
            className="grid gap-4 text-sm"
            onSubmit={(e) => {
              e.preventDefault();
              void confirm();
            }}
          >
            <PlanList plan={plan.data} />
            {plan.data.lastMember.map((workspace) => (
              <label
                key={workspace.id}
                className="flex cursor-pointer gap-3 rounded-lg border px-3 py-3"
              >
                <input
                  type="checkbox"
                  className="mt-0.5 size-4 accent-[var(--color-destructive)]"
                  checked={!keep.has(workspace.id)}
                  disabled={pending}
                  onChange={(e) => toggle(workspace.id, e.target.checked)}
                />
                <span className="grid gap-1">
                  <span className="font-medium">
                    Also delete {workspace.name} and uninstall the GitHub App there
                  </span>
                  <span className="text-muted-foreground">
                    Nobody else has signed in to this workspace. Jobs in its repos that use Kinhin
                    Relay stop being routed. Left unticked, the workspace stays for the
                    organization.
                  </span>
                </span>
              </label>
            ))}
            <label className="grid gap-1.5">
              <span>
                Type <span className="font-mono font-medium">{CONFIRM_TEXT}</span> to confirm
              </span>
              <Input
                value={typed}
                onChange={(e) => setTyped(e.target.value)}
                autoComplete="off"
                disabled={pending}
              />
            </label>
          </form>
        )}
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        <DialogFooter>
          <Button variant="ghost" disabled={pending} onClick={onClose}>
            {blocked ? "Close" : "Cancel"}
          </Button>
          {!blocked && (
            <Button
              type="submit"
              form="delete-account-form"
              variant="destructive"
              disabled={pending || !ready}
            >
              {pending ? "Deleting…" : "Delete account"}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

const names = (list: { name: string }[]) =>
  new Intl.ListFormat("en", { type: "conjunction" }).format(
    list.map((workspace) => workspace.name),
  );

/** The last member of workspaces they don't manage on GitHub: someone else has to act first. */
function Blocked({ plan }: { plan: AccountDeletionPlan }) {
  const stuck = plan.lastMember.filter((workspace) => !workspace.canDelete);

  return (
    <p className="text-sm">
      You're the only member of {names(stuck)}, and only an owner of the GitHub organization can
      remove {stuck.length === 1 ? "it" : "them"}. Ask an owner to uninstall the Kinhin Relay GitHub
      App, or have someone else from the organization sign in first. Then you can delete your
      account.
    </p>
  );
}

function PlanList({ plan }: { plan: AccountDeletionPlan }) {
  return (
    <ul className="grid list-disc gap-2 pl-5 text-muted-foreground">
      <li>Your profile, GitHub sign-in, agent access and email settings are deleted.</li>
      {plan.machines > 0 && (
        <li>
          Your {plan.machines === 1 ? "personal runner" : plural(plan.machines, "personal runner")}{" "}
          {plan.machines === 1 ? "stops" : "stop"} taking jobs right away.
        </li>
      )}
      {plan.deleted.length > 0 && (
        <li>
          {names(plan.deleted)} is deleted with its data, and the GitHub App is uninstalled from
          your GitHub account. Jobs in your repos that use Kinhin Relay stop being routed.
        </li>
      )}
      {plan.kept.length > 0 && (
        <li>
          {names(plan.kept)} {plan.kept.length === 1 ? "stays" : "stay"} for the other members, and
          Activity there keeps what happened without your name.
        </li>
      )}
    </ul>
  );
}
