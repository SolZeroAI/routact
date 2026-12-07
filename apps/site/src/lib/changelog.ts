import { execFileSync } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { docsLoader } from "@astrojs/starlight/loaders";
import type { Loader } from "astro/loaders";

/*
 * /docs/changelog merges three lists by date:
 * - CLI releases, from the CLI's CHANGELOG.md, which the Release workflow writes from Tegami entries.
 * - Mac app releases, from the Mac app's CHANGELOG.md, also written from Tegami entries.
 * - Platform updates, hand-written in src/content/changelog/*.md (a title, date and type in the
 *   frontmatter, a few lines of Markdown under it), only for changes worth announcing. The
 *   homepage's What's new lists the latest ones (latestUpdates). A Mac or CLI release that brings
 *   something new gets a platform update too.
 * /docs/changelog/platform, /docs/changelog/cli and /docs/changelog/mac show one list each, and
 * each platform update also gets its own page at /docs/changelog/<slug> (the file name without its
 * date) to share. The
 * pages are added to the docs collection, so they get the docs layout, share image and the .md,
 * .txt and llms.txt versions like any other page. /changelog.xml (src/pages/changelog.xml.ts) is the combined list as an RSS feed.
 */

export const CHANGELOG_ID = "docs/changelog";
export const FEED_PATH = "/changelog.xml";

/** How many entries the combined changelog shows. */
const ALL_LIMIT = 40;

/** Versioned apps whose CHANGELOG.md (Tegami, scripts/tegami.mts) feeds the changelog, with their entry title prefix. */
const RELEASES = [
  { kind: "CLI", prefix: "CLI", file: new URL("../../../cli/CHANGELOG.md", import.meta.url) },
  { kind: "Mac", prefix: "Mac app", file: new URL("../../../mac/CHANGELOG.md", import.meta.url) },
] as const;

const UPDATES = new URL("../content/changelog/", import.meta.url);

const HEADINGS: Record<string, string> = {
  "Major Changes": "Breaking changes",
  "Minor Changes": "New",
  "Patch Changes": "Fixes and improvements",
};

const DATE = new Intl.DateTimeFormat("en-US", { dateStyle: "long", timeZone: "UTC" });

type Kind = "CLI" | "Mac" | "Platform";

/** What a platform update is, shown next to it on the homepage. */
export const UPDATE_TYPES = ["Feature", "Integration", "Agents", "Mac app", "Reliability"] as const;

export type UpdateType = (typeof UPDATE_TYPES)[number];

const LABELS: Record<Kind, string> = {
  CLI: "CLI release",
  Mac: "Mac app release",
  Platform: "Platform update",
};

/** A platform update also gets its own page at /docs/changelog/<slug>, for sharing one link. */
type Entry = {
  kind: Kind;
  title: string;
  date?: Date;
  body: string;
  slug?: string;
  description?: string;
  type?: UpdateType;
};

const PAGES: { id: string; kind?: Kind; label: string; title: string; description: string }[] = [
  {
    id: CHANGELOG_ID,
    label: "All",
    title: "Changelog",
    description: "What's new in Kinhin Relay, the CLI and the Mac app.",
  },
  {
    id: `${CHANGELOG_ID}/platform`,
    kind: "Platform",
    label: "Platform",
    title: "Platform changelog",
    description: "What's new in the dashboard, routing and docs.",
  },
  {
    id: `${CHANGELOG_ID}/cli`,
    kind: "CLI",
    label: "CLI",
    title: "CLI changelog",
    description: "What's new in each release of the Kinhin Relay CLI.",
  },
  {
    id: `${CHANGELOG_ID}/mac`,
    kind: "Mac",
    label: "Mac app",
    title: "Mac app changelog",
    description: "What's new in each release of Kinhin Relay for Mac.",
  },
];

/** Release date per version: when its "## x.y.z" line was committed. Empty without git history. */
function releaseDates(changelog: URL) {
  const dates = new Map<string, Date>();

  try {
    const blame = execFileSync("git", ["blame", "--line-porcelain", fileURLToPath(changelog)], {
      cwd: fileURLToPath(new URL(".", changelog)),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });

    let time = 0;
    let boundary = false;

    for (const line of blame.split("\n")) {
      if (line.startsWith("committer-time ")) time = Number(line.slice(15));
      else if (line === "boundary") boundary = true;
      else if (line.startsWith("\t")) {
        const version = line.match(/^\t## (\S+)/)?.[1];

        // A shallow clone blames its oldest commit for everything before it: no date beats a wrong one.
        if (version && !boundary) dates.set(version, new Date(time * 1000));
        boundary = false;
      }
    }
  } catch {}

  return dates;
}

/** One entry per release, without the package-name title and commit ids, with friendlier headings. */
async function releases({ kind, prefix, file }: (typeof RELEASES)[number]): Promise<Entry[]> {
  const raw = await readFile(file, "utf8");
  const dates = releaseDates(file);

  const notes = raw
    .replace(/^# .*\n+/, "")
    .replace(/^- [0-9a-f]{7,}: /gm, "- ")
    .replace(/^### (.+)$/gm, (line, name: string) =>
      HEADINGS[name] ? `### ${HEADINGS[name]}` : line,
    );

  return notes.split(/^(?=## \S+$)/m).flatMap((section) => {
    const version = section.match(/^## (\S+)\n/)?.[1];

    if (!version) return [];
    const body = section.slice(section.indexOf("\n")).trim();

    return [{ kind, title: `${prefix} v${version}`, date: dates.get(version), body }];
  });
}

/**
 * Hand-written platform updates: `title`, `date` (YYYY-MM-DD), `type` (one of UPDATE_TYPES) and
 * optional `description` (the share card's subtitle) frontmatter over a Markdown body. The file name without its date is the slug.
 */
async function platformUpdates(): Promise<Entry[]> {
  const files = (await readdir(UPDATES).catch(() => [])).filter((file) => file.endsWith(".md"));

  return Promise.all(
    files.map(async (file) => parseUpdate(file, await readFile(new URL(file, UPDATES), "utf8"))),
  );
}

function parseUpdate(file: string, raw: string): Entry {
  const [, frontmatter = "", body = raw] = raw.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/) ?? [];

  const field = (key: string) =>
    frontmatter
      .match(new RegExp(`^${key}:\\s*(.+)$`, "m"))?.[1]
      .trim()
      .replace(/^(["'])(.*)\1$/, "$2");

  const title = field("title");
  const date = new Date(`${field("date")}T00:00:00Z`);
  const type = UPDATE_TYPES.find((name) => name === field("type"));

  if (!title || Number.isNaN(date.getTime()) || !type) {
    throw new Error(
      `src/content/changelog/${file} needs a title, a date (YYYY-MM-DD) and a type (${UPDATE_TYPES.join(", ")})`,
    );
  }

  const slug = file.replace(/^\d{4}-\d{2}-\d{2}-/, "").replace(/\.md$/, "");

  if (PAGES.some((page) => page.id === `${CHANGELOG_ID}/${slug}`)) {
    throw new Error(`src/content/changelog/${file}: "${slug}" is taken by a changelog view`);
  }

  const description = field("description");

  return { kind: "Platform", title, date, body: body.trim(), slug, description, type };
}

/** Newest first. A release with no known date (a shallow clone) keeps its place after the newer one. */
function byDate(entries: Entry[]) {
  let last = Infinity;

  const time = new Map(
    entries.map((entry) => {
      if (entry.date) last = entry.date.getTime();

      return [entry, entry.date?.getTime() ?? last];
    }),
  );

  return entries.sort((a, b) => time.get(b)! - time.get(a)!);
}

/**
 * The newest platform updates, for the homepage's What's new. Pages are bundled, so the files come
 * from Vite's glob rather than a path relative to this module, which points into dist/ at build.
 */
export function latestUpdates(count: number) {
  const files = import.meta.glob<string>("../content/changelog/*.md", {
    query: "?raw",
    import: "default",
    eager: true,
  });

  const all = Object.entries(files).map(([path, raw]) => parseUpdate(path.split("/").pop()!, raw));

  if (!all.length) throw new Error("What's new found no platform updates in src/content/changelog");
  const updates = byDate(all).slice(0, count);

  return updates.map(({ title, date, slug, type }) => ({
    title,
    date: date!,
    href: `/${CHANGELOG_ID}/${slug}`,
    type: type!,
  }));
}

const metaLine = (entry: Entry) => {
  const label = LABELS[entry.kind];

  if (!entry.date) return label;
  const date = DATE.format(entry.date);

  // The date links to a platform update's own page.
  return `${label} · ${entry.slug ? `[${date}](/${CHANGELOG_ID}/${entry.slug})` : date}`;
};

function pageBody(page: (typeof PAGES)[number], entries: Entry[]) {
  const filter = PAGES.map((other) =>
    other === page ? `**${other.label}**` : `[${other.label}](/${other.id})`,
  ).join(" · ");

  const intro = `Show: ${filter}\n\nFollow along with the [RSS feed](${FEED_PATH}).`;
  const shown = entries.filter((entry) => !page.kind || entry.kind === page.kind);
  // The combined list stops at the newest entries, so the page stays under the size search engines
  // read in full (Bing stops at 125 KB). Each list of one kind keeps everything.
  const capped = !page.kind && shown.length > ALL_LIMIT;

  const sections = shown
    .slice(0, capped ? ALL_LIMIT : undefined)
    .map((entry) => `## ${entry.title}\n\n${metaLine(entry)}\n\n${entry.body}`);

  const older = new Intl.ListFormat("en", { type: "conjunction" }).format(
    PAGES.filter((other) => other.kind).map((other) => `[${other.label}](/${other.id})`),
  );

  const footer = capped ? [`Older entries are in the ${older} changelogs.`] : [];

  return [intro, ...sections, ...footer].join("\n\n");
}

type LoaderContext = Parameters<Loader["load"]>[0];

async function addPage(
  context: LoaderContext,
  id: string,
  title: string,
  description: string | undefined,
  body: string,
) {
  const data = await context.parseData({
    id,
    data: {
      title,
      description,
      tableOfContents: { minHeadingLevel: 2, maxHeadingLevel: 2 },
      head: [
        {
          tag: "link",
          attrs: {
            rel: "alternate",
            type: "application/rss+xml",
            title: "Kinhin Relay changelog",
            href: FEED_PATH,
          },
        },
      ],
    },
  });

  context.store.set({
    id,
    data,
    body,
    rendered: await context.renderMarkdown(body),
    digest: context.generateDigest(body),
  });
}

/** Starlight's docs loader, plus the changelog pages and a page per platform update. */
export function docsWithChangelog(): Loader {
  const docs = docsLoader();

  return {
    name: "docs-with-changelog",
    async load(context) {
      await docs.load(context);

      const addChangelog = async () => {
        const entries = byDate([
          ...(await Promise.all(RELEASES.map(releases))).flat(),
          ...(await platformUpdates()),
        ]);

        for (const page of PAGES) {
          await addPage(context, page.id, page.title, page.description, pageBody(page, entries));
        }

        for (const entry of entries) {
          if (!entry.slug) continue;
          const body = `${metaLine({ ...entry, slug: undefined })}\n\n${entry.body}\n\n[All updates](/${CHANGELOG_ID})`;
          await addPage(
            context,
            `${CHANGELOG_ID}/${entry.slug}`,
            entry.title,
            entry.description,
            body,
          );
        }
      };

      await addChangelog();
      const watched = [...RELEASES.map(({ file }) => fileURLToPath(file)), fileURLToPath(UPDATES)];
      context.watcher?.add(watched);
      context.watcher?.on("all", (_, changed) => {
        if (watched.some((path) => changed.startsWith(path))) void addChangelog();
      });
    },
  };
}
