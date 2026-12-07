import { useRouter } from "@tanstack/react-router";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { removeRepoOrder, type RepoRunnerOrder, saveRunnerOrder } from "@/lib/runner-order";

const ALL = "*";

/**
 * Which order the editor shows: the workspace's, or one repo's (#709). A repo uses the workspace's
 * until someone gives it its own, a full copy that keeps its steps when the workspace's change.
 */
export function RepoOrderScope({
  workspaceId,
  repos,
  ownOrders,
  repo,
  onPick,
}: {
  workspaceId: string;
  /** Every repo to offer, by name. */
  repos: string[];
  /** The repos with their own order, by name. */
  ownOrders: Set<string>;
  /** The repo picked, with its order; none for the workspace's. */
  repo: RepoRunnerOrder | null;
  onPick: (repository: string | undefined) => void;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  async function change(write: () => Promise<unknown>) {
    setBusy(true);
    setFailed(false);

    try {
      await write();
      await router.invalidate();
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }

  // A repo on the workspace's order copies it (the order it reads is the workspace's) to start its own.
  const action =
    repo &&
    (repo.scope === "repository"
      ? {
          note: "Its own order. Caps still count across the workspace.",
          label: "Use the workspace order",
          write: () => removeRepoOrder(workspaceId, repo.repository),
        }
      : {
          note: "Uses the workspace order.",
          label: "Give it its own order",
          write: () => saveRunnerOrder(workspaceId, repo.order, repo.repository),
        });

  return (
    <div className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-2 text-sm">
      <Select
        value={repo?.repository ?? ALL}
        onValueChange={(value) => onPick(value === ALL ? undefined : value)}
      >
        <SelectTrigger size="sm" aria-label="Runner order for">
          {/* Just the name: the menu's "Own order" notes stay in the menu. */}
          <SelectValue>{repo?.repository ?? "All repos"}</SelectValue>
        </SelectTrigger>
        <SelectContent align="start">
          <SelectItem value={ALL}>All repos</SelectItem>
          {repos.map((name) => (
            <SelectItem key={name} value={name}>
              {name}
              {ownOrders.has(name) && <span className="text-muted-foreground">Own order</span>}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {repo && action ? (
        <>
          <span className="text-muted-foreground">{action.note}</span>
          {repo.canEdit ? (
            <Button
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() => void change(action.write)}
            >
              {action.label}
            </Button>
          ) : (
            <span className="text-muted-foreground">
              Owners, admins and people who can push to it can change it.
            </span>
          )}
        </>
      ) : (
        ownOrders.size > 0 && (
          <span className="text-muted-foreground">
            {ownOrders.size === 1
              ? `${[...ownOrders][0]} has its own order.`
              : `${ownOrders.size} repos have their own order.`}
          </span>
        )
      )}
      {failed && <span className="text-destructive">Couldn't save. Try again.</span>}
    </div>
  );
}
