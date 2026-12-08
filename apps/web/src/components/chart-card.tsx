import { track, usePage } from "@/lib/analytics";
import { CheckIcon, CopyIcon, DownloadIcon, LoaderCircleIcon } from "lucide-react";
import { useRouteContext, useSearch } from "@tanstack/react-router";
import { type ReactNode, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { CHART_CARD, CHART_CARDS, SHARE_HIDE } from "@/lib/chart-share";
import { downloadBlob } from "@/lib/table-export";

// The capture code loads on the first copy or download, not with the app.
const draw = (card: HTMLElement, scope: string) =>
  import("@/lib/chart-image").then((m) => m.chartImage(card, scope));

/**
 * What the image says it covers: the workspace, then the repo when the chart shows one. `repo`
 * names it where the page knows it another way; otherwise a `repo` filter in the URL does.
 */
function useScope(repo?: string) {
  const { current } = useRouteContext({ from: "/_authed/_workspace" });
  const search: { repo?: unknown } = useSearch({ strict: false });

  // A repo filter names the repo (owner/name); some pages key it by id instead.
  const named =
    repo ??
    (typeof search.repo === "string" && search.repo.includes("/") ? search.repo : undefined);

  return [current.workspace.name, named].filter(Boolean).join(" · ");
}

const LABELS = {
  copy: { idle: "Copy as image", drawing: "Copying image…", done: "Copied" },
  download: { idle: "Download image", drawing: "Saving image…", done: "Saved" },
};

/**
 * Copy and download buttons for the chart card they sit in (marked with CHART_CARD). Both give the
 * same PNG: the card with a small relay.kinhin.dev mark, and the workspace (and repo, see useScope)
 * under it. Download saves `<name>-<today>.png`; copy falls back to it where the browser can't put
 * images on the clipboard.
 */
export function ShareChart({ name, repo }: { name: string; repo?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const scope = useScope(repo);
  const page = usePage();

  const shared = (action: "copy" | "download") =>
    track("chart_image_copied", { action, page: page() });

  const image = () => {
    const card = ref.current?.closest<HTMLElement>(CHART_CARDS);

    return card ? draw(card, scope) : Promise.reject(new Error("No chart card"));
  };

  return (
    <div ref={ref} {...SHARE_HIDE} className="flex shrink-0 items-center">
      <TooltipProvider>
        <ImageButton
          kind="copy"
          icon={<CopyIcon aria-hidden />}
          run={async () => {
            shared("copy");
            const png = image();

            try {
              // Safari only allows the write inside the click, so it gets the image as a promise.
              await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
            } catch {
              downloadBlob(await png, name, "png");
            }
          }}
        />
        <ImageButton
          kind="download"
          icon={<DownloadIcon aria-hidden />}
          run={async () => {
            shared("download");
            downloadBlob(await image(), name, "png");
          }}
        />
      </TooltipProvider>
    </div>
  );
}

export function ImageButton({
  kind,
  icon,
  run,
}: {
  kind: keyof typeof LABELS;
  icon: ReactNode;
  run: () => Promise<void>;
}) {
  const [state, setState] = useState<"idle" | "drawing" | "done">("idle");

  async function click() {
    if (state === "drawing") return;
    setState("drawing");

    try {
      await run();
    } catch {
      setState("idle");

      return;
    }

    setState("done");
    setTimeout(() => setState("idle"), 1500);
  }

  const label = LABELS[kind][state];

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label={label}
          className="size-7 text-muted-foreground"
          onClick={click}
        >
          {state === "drawing" ? (
            <LoaderCircleIcon aria-hidden className="animate-spin" />
          ) : state === "done" ? (
            <CheckIcon aria-hidden />
          ) : (
            icon
          )}
        </Button>
      </TooltipTrigger>
      <TooltipContent side="bottom">{label}</TooltipContent>
    </Tooltip>
  );
}

/**
 * A chart's card: title and note over the chart, with `actions` (pickers) and copy and download
 * image buttons on the right. The image leaves the actions out. `name` starts the saved file's name.
 */
export function ChartCard({
  title,
  note,
  name,
  repo,
  actions,
  heading: Heading = "h2",
  children,
}: {
  title: ReactNode;
  note?: ReactNode;
  name: string;
  /** The repo the chart covers, when the URL's `repo` filter doesn't say. */
  repo?: string;
  actions?: ReactNode;
  heading?: "h2" | "h3";
  children: ReactNode;
}) {
  return (
    <section {...CHART_CARD} className="grid gap-3 rounded-xl border bg-card p-4 sm:p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <Heading className="text-sm font-semibold">{title}</Heading>
          {note && <p className="text-sm text-muted-foreground">{note}</p>}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {actions && (
            <div {...SHARE_HIDE} className="flex flex-wrap items-center gap-2">
              {actions}
            </div>
          )}
          <ShareChart name={name} repo={repo} />
        </div>
      </div>
      {children}
    </section>
  );
}
