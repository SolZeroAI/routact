// The Usage page's Share button: a dialog that draws the workspace's CI usage as images to post,
// one wide card or a carousel of tall ones, and copies or downloads them.
import { useQuery } from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";
import { CopyIcon, DownloadIcon, ImageIcon } from "lucide-react";
import { type ReactNode, useRef, useState } from "react";
import { ImageButton } from "@/components/chart-card";
import { OptionPicker, TimeRangePicker } from "@/components/range-picker";
import { type CardContext, TALL, tallCards, WIDE, WideCard } from "@/components/share-card";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { TooltipProvider } from "@/components/ui/tooltip";
import { CARD_RANGES, cardRange, getCardData, getCardRepos } from "@/lib/share-card";
import { track } from "@/lib/analytics";
import { downloadBlob } from "@/lib/table-export";
import type { TimeRange } from "@/lib/time-range";

type Format = "wide" | "tall";

type ShareAction = "copy" | "download" | "download all";

const FORMATS = [
  { value: "wide", label: "Single image" },
  { value: "tall", label: "Tall carousel" },
] as const satisfies readonly { value: Format; label: string }[];

// Scope choices besides one repo. Repo names hold a slash, so these can't clash with one.
const WORKSPACE = "all";
const BY_REPO = "by-repo";

// How small each card shows in the dialog.
const PREVIEW = { wide: 0.72, tall: 0.3 };

const draw = (node: HTMLElement, size: { width: number; height: number }) =>
  import("@/lib/chart-image").then((m) => m.cardImage(node, size));

async function copyImage(png: Promise<Blob>, name: string) {
  try {
    // Safari only allows the write inside the click, so it gets the image as a promise.
    await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
  } catch {
    downloadBlob(await png, name, "png");
  }
}

/** An image as a data URL, or null when there's none or it won't load (or allow reading). */
async function imageData(url: string | null) {
  if (!url) return null;

  try {
    const response = await fetch(url);

    if (!response.ok) return null;
    const blob = await response.blob();

    return await new Promise<string | null>((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : null);
      reader.onerror = () => resolve(null);
      reader.readAsDataURL(blob);
    });
  } catch {
    return null;
  }
}

/** A card at its full size, shown scaled down; `capture` draws it at full size. */
function Preview({
  size,
  scale,
  children,
  capture,
}: {
  size: { width: number; height: number };
  scale: number;
  children: ReactNode;
  capture: React.RefObject<HTMLDivElement | null>;
}) {
  return (
    <div
      className="shrink-0 overflow-hidden rounded-lg border"
      style={{ width: size.width * scale, height: size.height * scale }}
    >
      <div
        ref={capture}
        data-card
        style={{ ...size, transform: `scale(${scale})`, transformOrigin: "0 0" }}
      >
        {children}
      </div>
    </div>
  );
}

/** A tall card's preview with its own copy and download buttons. */
function TallPreview({
  name,
  card,
  onShare,
}: {
  name: string;
  card: ReactNode;
  onShare: (action: ShareAction) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const image = () => draw(ref.current!, TALL);

  return (
    <div className="grid justify-items-center gap-1">
      <Preview size={TALL} scale={PREVIEW.tall} capture={ref}>
        {card}
      </Preview>
      <div className="flex">
        <ImageButton
          kind="copy"
          icon={<CopyIcon aria-hidden />}
          run={() => {
            onShare("copy");

            return copyImage(image(), name);
          }}
        />
        <ImageButton
          kind="download"
          icon={<DownloadIcon aria-hidden />}
          run={async () => {
            onShare("download");
            downloadBlob(await image(), name, "png");
          }}
        />
      </div>
    </div>
  );
}

function ShareDialog({ range: pageRange }: { range: TimeRange }) {
  const { current } = useRouteContext({ from: "/_authed/_workspace" });
  const [format, setFormat] = useState<Format>("wide");
  const [range, setRange] = useState(() => cardRange(pageRange));
  const [scope, setScope] = useState(WORKSPACE);
  const repo = scope === WORKSPACE || scope === BY_REPO ? undefined : scope;

  const data = useQuery({
    queryKey: ["share-card", range, repo ?? null],
    queryFn: () => getCardData(range, repo),
    staleTime: 5 * 60_000,
  });

  const repos = useQuery({
    queryKey: ["share-card-repos", range],
    queryFn: () => getCardRepos(range),
    staleTime: 5 * 60_000,
  });

  // The logo as data, so the image carries it; null (the letter mark) when it can't be read.
  const logo = useQuery({
    queryKey: ["share-card-logo", current.workspace.logo],
    queryFn: () => imageData(current.workspace.logo),
    staleTime: Infinity,
  });

  const wide = useRef<HTMLDivElement>(null);
  const tall = useRef<HTMLDivElement>(null);

  const context: CardContext = {
    workspace: { name: current.workspace.name, logo: logo.data ?? null },
    repo,
    byRepo: scope === BY_REPO,
  };

  const name = `ci-usage-${repo?.split("/")[1] ?? current.workspace.slug}`;
  const cards = data.data ? tallCards(data.data, context) : [];

  // What was shared and how, never which repo.
  const shared = (action: ShareAction, card?: string) =>
    track("usage_image_shared", {
      format,
      range,
      scope: repo ? "repo" : scope,
      action,
      ...(card && { card }),
    });

  return (
    <>
      <DialogHeader>
        <DialogTitle>Share your CI usage</DialogTitle>
        <DialogDescription>
          Images of your CI minutes and where they ran, to post anywhere. Repo names stay off them
          unless you pick a repo or list the busiest ones.
        </DialogDescription>
      </DialogHeader>
      <div className="flex flex-wrap items-center gap-3">
        <OptionPicker label="Format" options={FORMATS} value={format} onChange={setFormat} />
        <span aria-hidden className="h-5 w-px bg-border" />
        <TimeRangePicker {...CARD_RANGES} value={range} onChange={setRange} />
        <Select value={scope} onValueChange={setScope}>
          <SelectTrigger size="sm" aria-label="Repos">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={WORKSPACE}>All repos</SelectItem>
            <SelectItem value={BY_REPO}>All repos, busiest named</SelectItem>
            {repos.data &&
              repos.data.length > 1 &&
              repos.data.map((name) => (
                <SelectItem key={name} value={name}>
                  {name}
                </SelectItem>
              ))}
          </SelectContent>
        </Select>
      </div>
      <TooltipProvider>
        <div className="overflow-x-auto pb-1">
          {data.isError ? (
            <p className="py-10 text-sm text-muted-foreground">
              Couldn't read your usage. Try again in a moment.
            </p>
          ) : !data.data || logo.isPending ? (
            <div
              className="animate-pulse rounded-lg bg-secondary"
              style={
                format === "wide"
                  ? { width: WIDE.width * PREVIEW.wide, height: WIDE.height * PREVIEW.wide }
                  : { height: TALL.height * PREVIEW.tall }
              }
            />
          ) : data.data.jobs === 0 ? (
            <p className="py-10 text-sm text-muted-foreground">
              No finished jobs in this range yet.
            </p>
          ) : format === "wide" ? (
            <Preview size={WIDE} scale={PREVIEW.wide} capture={wide}>
              <WideCard data={data.data} context={context} />
            </Preview>
          ) : (
            <div ref={tall} className="flex gap-3">
              {cards.map(({ key, card }, i) => (
                <TallPreview
                  key={key}
                  name={`${name}-${i + 1}-${key}`}
                  card={card}
                  onShare={(action) => shared(action, key)}
                />
              ))}
            </div>
          )}
        </div>
      </TooltipProvider>
      {data.data && data.data.jobs > 0 && (
        <div className="flex flex-wrap items-center justify-end gap-2">
          {format === "wide" ? (
            <>
              <ActionButton
                icon={<CopyIcon aria-hidden />}
                run={() => {
                  shared("copy");

                  return copyImage(draw(wide.current!, WIDE), name);
                }}
              >
                Copy image
              </ActionButton>
              <ActionButton
                icon={<DownloadIcon aria-hidden />}
                run={async () => {
                  shared("download");
                  downloadBlob(await draw(wide.current!, WIDE), name, "png");
                }}
              >
                Download
              </ActionButton>
            </>
          ) : (
            <ActionButton
              icon={<DownloadIcon aria-hidden />}
              run={async () => {
                shared("download all");
                // One file per card, in carousel order.
                const nodes = tall.current!.querySelectorAll<HTMLElement>("[data-card]");

                for (const [i, node] of [...nodes].entries())
                  downloadBlob(await draw(node, TALL), `${name}-${i + 1}-${cards[i]!.key}`, "png");
              }}
            >
              Download all {cards.length}
            </ActionButton>
          )}
        </div>
      )}
    </>
  );
}

/** A labeled button that shows it's working while `run` draws. */
function ActionButton({
  icon,
  run,
  children,
}: {
  icon: ReactNode;
  run: () => Promise<void>;
  children: ReactNode;
}) {
  const [busy, setBusy] = useState(false);

  return (
    <Button
      variant="outline"
      size="sm"
      disabled={busy}
      onClick={async () => {
        setBusy(true);

        try {
          await run();
        } finally {
          setBusy(false);
        }
      }}
    >
      {icon}
      {children}
    </Button>
  );
}

/** Opens the share dialog, starting on the Usage page's range when a card can cover it. */
export function ShareUsage({ range }: { range: TimeRange }) {
  return (
    <Dialog onOpenChange={(open) => open && track("usage_share_opened", { range })}>
      <DialogTrigger asChild>
        <Button variant="outline" size="sm">
          <ImageIcon aria-hidden />
          Share
        </Button>
      </DialogTrigger>
      <DialogContent className="sm:max-w-[920px]">
        <ShareDialog range={range} />
      </DialogContent>
    </Dialog>
  );
}
