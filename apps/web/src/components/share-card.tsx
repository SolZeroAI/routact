// The images a workspace shares its CI usage with: one wide card for a single post, and a set of
// tall, thin cards for a carousel, one number each. Drawn at a fixed size in the dashboard's own
// styles (light or dark, as the dashboard is) and captured as PNGs by lib/chart-image.ts.
import type { CSSProperties, ReactNode } from "react";
import { ProviderMark, providerStyle } from "@/components/providers";
import { seriesColor } from "@/components/stacked-bars";
import { WorkspaceMark } from "@/components/workspace-menu";
import { type TypeKey, typeColor, typeLabel } from "@/lib/job-types";
import { type CardData, compactMoney, OTHER, type Slice, topSlices } from "@/lib/card-data";
import { shortDate } from "@/lib/time-zone";
import { cn, count, percent } from "@/lib/utils";

export const WIDE = { width: 1200, height: 675 };
export const TALL = { width: 400, height: 2000 };

/** Who and what a card covers. */
export type CardContext = {
  workspace: { name: string; logo: string | null };
  /** The one repo it covers, else every repo. */
  repo?: string;
  /** List the busiest repos, which names them; off by default, since names can be private. */
  byRepo: boolean;
};

const OS_NAMES: Record<string, string> = { linux: "Linux", macos: "macOS", windows: "Windows" };

const OS_COLORS: Record<string, string> = {
  linux: "var(--job-test)",
  macos: "var(--job-build)",
  windows: "var(--job-lint)",
};

const osName = (key: string) => OS_NAMES[key] ?? key;
const osColor = (key: string) => OS_COLORS[key] ?? "var(--job-none)";

const providerName = (key: string) => (key === OTHER ? "Other" : providerStyle(key).name);
const repoName = (key: string) => (key === OTHER ? "Other repos" : key);

const FOOTNOTE = "Spend is estimated at list prices, before any included minutes.";

/** "Nov 1 – Nov 30, 2026". */
function period({ from, to }: CardData) {
  const last = Math.max(from, to - 1);
  const year = new Date(last).getFullYear();
  const end = shortDate(last);

  return shortDate(from) === end ? `${end}, ${year}` : `${shortDate(from)} – ${end}, ${year}`;
}

const share = (part: number, whole: number) => (whole > 0 ? part / whole : 0);

/** The workspace's mark and name, with the repo (or every repo) and the dates under it. */
function Heading({
  data,
  context,
  size,
}: {
  data: CardData;
  context: CardContext;
  size: "sm" | "lg";
}) {
  const { workspace, repo } = context;

  return (
    <div className="flex min-w-0 items-center gap-3">
      <WorkspaceMark
        name={workspace.name}
        logo={workspace.logo}
        className={size === "lg" ? "size-11 text-lg" : "size-9"}
      />
      <div className="min-w-0">
        <div className={cn("truncate font-bold", size === "lg" ? "text-xl" : "text-base")}>
          {repo ?? workspace.name}
        </div>
        <div className="truncate text-sm text-muted-foreground">
          {repo ? `${workspace.name} · ` : ""}
          {period(data)}
        </div>
      </div>
    </div>
  );
}

function Mark({ className }: { className?: string }) {
  return (
    <span className={cn("inline-flex shrink-0 items-center gap-2 font-semibold", className)}>
      <img src="/runner-head.svg" alt="" className="size-6" />
      relay.kinhin.dev
    </span>
  );
}

function Stat({ label, value, className }: { label: string; value: string; className?: string }) {
  return (
    <div className={className}>
      <div className="text-sm text-muted-foreground">{label}</div>
      <div className="text-[28px] leading-tight font-semibold tabular-nums">{value}</div>
    </div>
  );
}

/** The three numbers beside the minutes. Spend carries the footnote's mark. */
function stats(data: CardData) {
  return [
    { label: "Est. spend*", value: compactMoney(data.cost) },
    { label: "Jobs", value: count(data.jobs) },
    { label: "Passed", value: data.passed === null ? "–" : percent(data.passed) },
  ];
}

/** A thin bar split by share, in the dashboard's share-bar style. */
function Strip({
  parts,
  className,
}: {
  parts: { key: string; value: number; color: string }[];
  className?: string;
}) {
  const total = parts.reduce((sum, part) => sum + part.value, 0);

  return (
    <div className={cn("flex gap-[3px]", className)}>
      {parts
        .filter((part) => part.value > 0)
        .map((part) => (
          <span
            key={part.key}
            className="h-full min-w-1 rounded-full"
            style={{ width: `${share(part.value, total) * 100}%`, background: part.color }}
          />
        ))}
    </div>
  );
}

/** Minutes a day as columns, the busiest day full height. */
function DailyBars({ data, className }: { data: CardData; className?: string }) {
  const most = Math.max(1, ...data.daily.map((day) => day.minutes));

  return (
    <div className={cn("flex items-end gap-[3px]", className)}>
      {data.daily.map((day) => (
        <span
          key={day.day}
          className="min-h-[3px] max-w-7 flex-1 rounded-[2px] bg-muted-foreground/45"
          style={{ height: `${share(day.minutes, most) * 100}%` }}
        />
      ))}
    </div>
  );
}

function busiestDay(data: CardData) {
  const top = data.daily.reduce<CardData["daily"][number] | null>(
    (best, day) => (!best || day.minutes > best.minutes ? day : best),
    null,
  );

  // Days are dates in the dashboard's zone; read them as such, not as UTC midnight.
  return top && { ...top, label: shortDate(new Date(`${top.day}T12:00`).getTime()) };
}

function Footnote({ className }: { className?: string }) {
  return <p className={cn("text-[13px] text-muted-foreground", className)}>* {FOOTNOTE}</p>;
}

/** A labeled list of slices: name, minutes and a bar of its share. */
function SliceList({
  title,
  slices,
  name,
  color,
  mark,
}: {
  title: string;
  slices: Slice[];
  name: (key: string) => string;
  color: (key: string, index: number) => string;
  mark?: (key: string) => ReactNode;
}) {
  const total = slices.reduce((sum, slice) => sum + slice.minutes, 0);

  return (
    <div className="grid gap-3">
      <div className="text-sm font-semibold">{title}</div>
      {slices.map((slice, i) => (
        <div key={slice.key} className="grid gap-1.5">
          <div className="flex items-center justify-between gap-3 text-[15px]">
            <span className="flex min-w-0 items-center gap-2">
              {mark?.(slice.key)}
              <span className="truncate">{name(slice.key)}</span>
            </span>
            <span className="shrink-0 font-mono text-[13px] text-muted-foreground tabular-nums">
              {count(slice.minutes)} min · {percent(share(slice.minutes, total))}
            </span>
          </div>
          <div className="h-1.5 rounded-full bg-secondary">
            <div
              className="h-full rounded-full"
              style={{
                width: `${share(slice.minutes, total) * 100}%`,
                background: color(slice.key, i),
              }}
            />
          </div>
        </div>
      ))}
    </div>
  );
}

const providerMark = (key: string) =>
  key === OTHER ? <span className="size-5" /> : <ProviderMark provider={key} />;

/** Minutes and spend by operating system, side by side, so a pricey OS shows. */
function OsSplit({ data }: { data: CardData }) {
  const parts = (value: (slice: Slice) => number) =>
    data.os.map((slice) => ({ key: slice.key, value: value(slice), color: osColor(slice.key) }));

  return (
    <div className="grid gap-3">
      <div className="text-sm font-semibold">By operating system</div>
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-[13px] text-muted-foreground">
        {data.os.map((slice) => (
          <span key={slice.key} className="flex items-center gap-1.5">
            <span className="size-2.5 rounded-[3px]" style={{ background: osColor(slice.key) }} />
            {osName(slice.key)}
          </span>
        ))}
      </div>
      <div className="grid grid-cols-[64px_1fr] items-center gap-x-3 gap-y-2.5 text-[13px] text-muted-foreground">
        <span>Minutes</span>
        <Strip className="h-2.5" parts={parts((slice) => slice.minutes)} />
        <span>Spend*</span>
        <Strip className="h-2.5" parts={parts((slice) => slice.cost)} />
      </div>
    </div>
  );
}

/** One image for a single post: the minutes, the daily rhythm, and where they went. */
export function WideCard({ data, context }: { data: CardData; context: CardContext }) {
  const busiest = busiestDay(data);

  return (
    <div
      style={WIDE as CSSProperties}
      className="flex flex-col gap-8 bg-background p-12 font-sans text-foreground"
    >
      <div className="flex items-center justify-between gap-6">
        <Heading data={data} context={context} size="lg" />
        <Mark className="text-lg" />
      </div>
      <div className="grid min-h-0 flex-1 grid-cols-[1fr_420px] gap-14">
        <div className="flex min-w-0 flex-col">
          <div className="text-base text-muted-foreground">CI minutes</div>
          <div className="text-[104px] leading-none font-bold tracking-[-0.04em] tabular-nums">
            {count(data.minutes)}
          </div>
          <div className="mt-6 grid grid-cols-3 gap-4 border-t pt-5">
            {stats(data).map((stat) => (
              <Stat key={stat.label} {...stat} />
            ))}
          </div>
          <DailyBars data={data} className="mt-auto h-[96px]" />
          <div className="mt-2 flex justify-between text-[13px] text-muted-foreground">
            <span>Minutes each day</span>
            {busiest && (
              <span>
                Busiest: {busiest.label}, {count(busiest.minutes)} min
              </span>
            )}
          </div>
        </div>
        <div className="flex min-w-0 flex-col gap-7">
          {data.os.length > 0 && <OsSplit data={data} />}
          {context.byRepo && !context.repo ? (
            <SliceList
              title="By repo"
              slices={topSlices(data.repos, 4)}
              name={repoName}
              color={(_, i) => seriesColor(i)}
            />
          ) : (
            <SliceList
              title="Ran on"
              slices={topSlices(data.providers, 4)}
              name={providerName}
              color={(_, i) => seriesColor(i)}
              mark={providerMark}
            />
          )}
        </div>
      </div>
      <Footnote />
    </div>
  );
}

/** A tall card's frame: the heading, then its own content, then the footnote (if any) and mark. */
function Tall({
  data,
  context,
  footnote,
  children,
}: {
  data: CardData;
  context: CardContext;
  footnote?: boolean;
  children: ReactNode;
}) {
  return (
    <div
      style={TALL as CSSProperties}
      className="flex flex-col gap-8 bg-background px-8 pt-10 pb-9 font-sans text-foreground"
    >
      <Heading data={data} context={context} size="sm" />
      <div className="flex min-h-0 flex-1 flex-col gap-5">{children}</div>
      <div className="grid gap-4 border-t pt-5">
        {footnote && <Footnote />}
        <Mark className="text-lg" />
      </div>
    </div>
  );
}

/** A tall card's headline: what it's about, a big number and a line saying what it means. */
function Headline({
  title,
  value,
  line,
  color,
}: {
  title: string;
  value: string;
  line: string;
  color?: string;
}) {
  return (
    <>
      <div className="text-lg font-medium text-muted-foreground">{title}</div>
      <div
        className="text-[96px] leading-[0.95] font-bold tracking-[-0.045em] tabular-nums"
        style={color ? { color } : undefined}
      >
        {value}
      </div>
      <div className="text-[22px] leading-snug font-medium">{line}</div>
    </>
  );
}

/** Each day's minutes as a calendar, Sunday first, darker green for busier days. */
function Calendar({ data }: { data: CardData }) {
  const most = Math.max(1, ...data.daily.map((day) => day.minutes));
  const first = data.daily[0] ? new Date(`${data.daily[0].day}T12:00`).getDay() : 0;

  return (
    <div className="grid grid-cols-7 gap-1.5">
      {"SMTWTFS".split("").map((letter, i) => (
        <span key={i} className="text-center font-mono text-xs text-muted-foreground">
          {letter}
        </span>
      ))}
      {Array.from({ length: first }, (_, i) => (
        <span key={`gap-${i}`} />
      ))}
      {data.daily.map((day) => {
        const level = share(day.minutes, most);

        return (
          <span
            key={day.day}
            className="aspect-square rounded-md"
            style={{
              background: day.minutes
                ? `color-mix(in srgb, var(--primary) ${Math.round(20 + level * 80)}%, var(--secondary))`
                : "var(--secondary)",
            }}
          />
        );
      })}
    </div>
  );
}

/** Slices as one tall stacked bar with their names beside each part. */
function TallStack({
  slices,
  name,
  color,
  mark,
}: {
  slices: Slice[];
  name: (key: string) => string;
  color: (key: string, index: number) => string;
  mark?: (key: string) => ReactNode;
}) {
  const total = slices.reduce((sum, slice) => sum + slice.minutes, 0);
  // Small parts still get room for their name.
  const grow = (slice: Slice) => Math.max(share(slice.minutes, total), 0.08);

  return (
    <div className="flex min-h-0 flex-1 gap-5 pt-4">
      <div className="flex w-20 shrink-0 flex-col gap-1">
        {slices.map((slice, i) => (
          <span
            key={slice.key}
            className="rounded-md"
            style={{ flex: grow(slice), background: color(slice.key, i) }}
          />
        ))}
      </div>
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        {slices.map((slice) => (
          <div
            key={slice.key}
            className="flex min-h-0 flex-col gap-1 pt-1"
            style={{ flex: grow(slice) }}
          >
            <span className="flex min-w-0 items-center gap-2 text-lg font-semibold">
              {mark?.(slice.key)}
              <span className="truncate">{name(slice.key)}</span>
            </span>
            <span className="font-mono text-[13px] text-muted-foreground tabular-nums">
              {count(slice.minutes)} min · {percent(share(slice.minutes, total))}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

/** One OS's spend, minutes and rate, with a bar of its share of the spend. */
function OsCost({ slice, total }: { slice: Slice; total: number }) {
  return (
    <div className="grid gap-2.5">
      <div className="flex items-baseline justify-between gap-3">
        <span className="text-xl font-semibold">{osName(slice.key)}</span>
        <span className="text-[40px] leading-none font-bold tracking-[-0.02em] tabular-nums">
          {compactMoney(slice.cost)}
        </span>
      </div>
      <div className="h-3 rounded-full bg-secondary">
        <div
          className="h-full rounded-full"
          style={{ width: `${share(slice.cost, total) * 100}%`, background: osColor(slice.key) }}
        />
      </div>
      <div className="flex justify-between font-mono text-[13px] text-muted-foreground tabular-nums">
        <span>{count(slice.minutes)} min</span>
        {slice.minutes > 0 && <span>${(slice.cost / slice.minutes).toFixed(3)}/min</span>}
      </div>
    </div>
  );
}

/** The carousel's cards, in order, each with a key for its file name. */
export function tallCards(
  data: CardData,
  context: CardContext,
): { key: string; card: ReactNode }[] {
  const frame = { data, context };
  const cards: { key: string; card: ReactNode }[] = [];
  const busiest = busiestDay(data);

  cards.push({
    key: "overview",
    card: (
      <Tall {...frame} footnote>
        <div className="text-lg font-medium text-muted-foreground">CI minutes</div>
        <div className="text-[96px] leading-[0.95] font-bold tracking-[-0.045em] tabular-nums">
          {count(data.minutes)}
        </div>
        <div className="grid gap-4 border-t pt-5">
          {stats(data).map((stat) => (
            <div key={stat.label} className="flex items-baseline justify-between">
              <span className="text-[15px] text-muted-foreground">{stat.label}</span>
              <span className="text-[28px] font-semibold tabular-nums">{stat.value}</span>
            </div>
          ))}
        </div>
        <div className="grid flex-1 content-center gap-3">
          <Calendar data={data} />
          <div className="flex justify-between text-[13px] text-muted-foreground">
            <span>Minutes each day</span>
            {busiest && <span>Busiest: {busiest.label}</span>}
          </div>
        </div>
        <div className="text-base text-muted-foreground">Swipe for the breakdown →</div>
      </Tall>
    ),
  });

  const providers = topSlices(data.providers, 5);

  if (providers.length) {
    const github = share(
      data.providers.find((slice) => slice.key === "github")?.minutes ?? 0,
      data.minutes,
    );

    cards.push({
      key: "providers",
      card: (
        <Tall {...frame}>
          <Headline
            title="Where it ran"
            value={percent(github === 1 ? 1 : 1 - github)}
            line={
              github === 1
                ? "of minutes ran on GitHub-hosted runners"
                : "of minutes ran somewhere other than GitHub-hosted"
            }
            color={github === 1 ? undefined : "var(--primary)"}
          />
          <TallStack
            slices={providers}
            name={providerName}
            color={(_, i) => seriesColor(i)}
            mark={providerMark}
          />
        </Tall>
      ),
    });
  }

  if (data.os.length) {
    const os = data.os.toSorted((a, b) => b.cost - a.cost || b.minutes - a.minutes);
    const top = os[0]!;
    cards.push({
      key: "spend",
      card: (
        <Tall {...frame} footnote>
          <Headline
            title="What it cost"
            value={`${compactMoney(data.cost)}*`}
            line={
              data.cost > 0
                ? `${osName(top.key)} was ${percent(share(top.minutes, data.minutes))} of the minutes and ${percent(share(top.cost, data.cost))} of the spend`
                : "Every minute ran on free runners"
            }
          />
          <div className="flex flex-1 flex-col justify-evenly gap-8">
            {os.map((slice) => (
              <OsCost key={slice.key} slice={slice} total={data.cost} />
            ))}
          </div>
        </Tall>
      ),
    });
  }

  if (data.jobTypes) {
    const types = topSlices(data.jobTypes, 6);
    const top = types[0]!;
    cards.push({
      key: "job-types",
      card: (
        <Tall {...frame}>
          <Headline
            title="What it did"
            value={percent(share(top.minutes, data.minutes))}
            line={`of minutes went to ${typeLabel(top.key as TypeKey).toLowerCase()}`}
            color={typeColor(top.key as TypeKey)}
          />
          <TallStack
            slices={types}
            name={(key) => typeLabel(key as TypeKey)}
            color={(key) => typeColor(key as TypeKey)}
          />
        </Tall>
      ),
    });
  }

  if (context.byRepo && !context.repo && data.repos.length > 1) {
    const repos = topSlices(data.repos, 6);
    const top = repos[0]!;
    cards.push({
      key: "repos",
      card: (
        <Tall {...frame}>
          <Headline
            title="By repo"
            value={percent(share(top.minutes, data.minutes))}
            line={`of minutes were in ${repoName(top.key)}`}
          />
          <TallStack slices={repos} name={repoName} color={(_, i) => seriesColor(i)} />
        </Tall>
      ),
    });
  }

  return cards;
}
