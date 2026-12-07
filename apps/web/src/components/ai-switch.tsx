import { ArrowUpRightIcon, Trash2Icon } from "lucide-react";
import { useState } from "react";
import { DOCS_URL } from "@/components/site-footer";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { deleteAiAnswers, setWorkspaceAi } from "@/lib/ai";
import { errorText } from "@/lib/api";
import { formatDate } from "@/lib/time-zone";

/**
 * The workspace's AI labels switch, on Settings › General. On by default; owners and admins can
 * change it. Turning it off keeps saved labels (hidden); deleting them is a separate, confirmed step.
 */
export function AiSwitchCard({
  workspaceId,
  offAt: loaded,
  saved: loadedSaved,
  manager,
}: {
  workspaceId: string;
  offAt: string | null;
  saved: boolean;
  manager: boolean;
}) {
  const [offAt, setOffAt] = useState(loaded);
  const [saved, setSaved] = useState(loadedSaved);
  const [pending, setPending] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function toggle(next: boolean) {
    const before = offAt;
    setOffAt(next ? null : new Date().toISOString());
    setPending(true);
    setError(null);

    try {
      await setWorkspaceAi(workspaceId, next);
    } catch (caught) {
      setOffAt(before);
      setError(errorText(caught));
    } finally {
      setPending(false);
    }
  }

  return (
    <Card className="py-4">
      <CardHeader className="px-4">
        <CardTitle className="text-sm">AI</CardTitle>
      </CardHeader>
      <CardContent className="grid gap-4 px-4 text-sm">
        <label className="flex cursor-pointer gap-3">
          <input
            type="checkbox"
            className="mt-0.5 size-4 accent-[var(--color-go)]"
            checked={offAt === null}
            disabled={!manager || pending}
            onChange={(e) => toggle(e.target.checked)}
          />
          <span className="grid gap-0.5">
            <span className="font-medium">
              Label jobs and failures with AI
              <span className="font-normal text-muted-foreground">
                {offAt ? ` · Off since ${formatDate(offAt)}` : ""}
              </span>
            </span>
            <span className="text-muted-foreground">
              Labels what each job does and why failed jobs failed. Runs with zero data retention
              (ZDR).{" "}
              <a
                href={`${DOCS_URL}/dashboard/ai`}
                className="inline-flex items-center gap-0.5 text-go hover:text-go-hover"
              >
                What AI reads
                <ArrowUpRightIcon aria-hidden className="size-3" />
              </a>
            </span>
            {offAt && saved && (
              <span className="text-muted-foreground">
                Saved labels are hidden, and come back if you turn this on again.
              </span>
            )}
            {!manager && (
              <span className="text-muted-foreground">An owner or admin can change this.</span>
            )}
            {error && <span className="text-destructive">{error}</span>}
          </span>
        </label>
        {manager && saved && (
          <div className="flex flex-wrap items-center justify-between gap-3 border-t pt-4">
            <span className="text-muted-foreground">Labels AI saved for this workspace.</span>
            <Button variant="outline" size="sm" onClick={() => setConfirming(true)}>
              <Trash2Icon />
              Delete saved labels
            </Button>
          </div>
        )}
      </CardContent>
      {confirming && (
        <DeleteLabelsDialog
          workspaceId={workspaceId}
          aiOn={offAt === null}
          onClose={() => setConfirming(false)}
          onDeleted={() => {
            setSaved(false);
            setConfirming(false);
          }}
        />
      )}
    </Card>
  );
}

function DeleteLabelsDialog({
  workspaceId,
  aiOn,
  onClose,
  onDeleted,
}: {
  workspaceId: string;
  aiOn: boolean;
  onClose: () => void;
  onDeleted: () => void;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function confirm() {
    setPending(true);
    setError(null);

    try {
      await deleteAiAnswers(workspaceId);
      onDeleted();
    } catch (caught) {
      setError(errorText(caught));
      setPending(false);
    }
  }

  return (
    <Dialog open onOpenChange={(next) => !next && !pending && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Delete saved AI labels?</DialogTitle>
          <DialogDescription>
            Job types and failure causes go away from History and Performance. You can't undo this.
            {aiOn && " While AI is on, it labels jobs again as they run."}
          </DialogDescription>
        </DialogHeader>
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={pending}>
            Cancel
          </Button>
          <Button variant="destructive" onClick={() => void confirm()} disabled={pending}>
            Delete labels
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
