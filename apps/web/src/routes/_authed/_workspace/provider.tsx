import { PRICE_FILE_PATH, rateText } from "@kinhin-relay/providers";
import { createFileRoute, Link, redirect } from "@tanstack/react-router";
import { ArrowRightIcon, ArrowUpRightIcon, CircleAlertIcon, CircleCheckIcon } from "lucide-react";
import { type FormEvent, useState } from "react";
import { PageHeader } from "@/components/page-header";
import { DOCS_URL } from "@/components/site-footer";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { timeAgo } from "@/lib/activity";
import { errorText } from "@/lib/api";
import {
  checkPriceFile,
  getProviderAccount,
  hideListing,
  type ListingFields,
  type ProviderAccount,
  saveListing,
} from "@/lib/provider-account";
import { updateCatalogProvider } from "@/lib/provider-catalog";
import { canManage } from "@/lib/roles";

// The listing of the runner provider this workspace speaks for (linked by an operator in Admin ›
// Providers). Only that workspace has the page; anyone else lands on Runners.
export const Route = createFileRoute("/_authed/_workspace/provider")({
  beforeLoad: ({ context }) => {
    if (!context.current.provider) throw redirect({ to: "/runners" });
  },
  loader: (): Promise<ProviderAccount> => getProviderAccount(),
  component: ProviderPage,
});

const fieldsOf = ({ provider }: ProviderAccount): ListingFields => ({
  summary: provider.summary,
  setup: provider.setup ?? "",
  dashboardUrl: provider.dashboardUrl ?? "",
  docsUrl: provider.docsUrl ?? "",
  logoUrl: provider.logoUrl ?? "",
  priceUrl: provider.priceUrl ?? "",
});

type Notice = { ok: boolean; text: string } | null;

function ProviderPage() {
  const { current } = Route.useRouteContext();
  const [account, setAccount] = useState<ProviderAccount>(Route.useLoaderData());
  const manager = canManage(current.role);
  const { provider } = account;

  // Shows what the API kept, and names the provider the new way everywhere at once.
  function apply(next: ProviderAccount) {
    setAccount(next);
    updateCatalogProvider(next.provider);
  }

  return (
    <section>
      <PageHeader className="max-w-3xl" title={provider.name}>
        How {provider.name} shows up for people who route jobs. Changes apply right away, and show
        in Activity.{" "}
        <Link
          to="/providers/$provider"
          params={{ provider: provider.id }}
          className="inline-flex items-center gap-0.5 text-go hover:text-go-hover"
        >
          See the provider page
          <ArrowRightIcon aria-hidden className="size-3" />
        </Link>
      </PageHeader>
      <div className="grid max-w-3xl gap-8">
        <ListingSection account={account} manager={manager} onChange={apply} />
        <VisibilitySection account={account} manager={manager} onChange={apply} />
      </div>
    </section>
  );
}

type SectionProps = {
  account: ProviderAccount;
  manager: boolean;
  onChange: (account: ProviderAccount) => void;
};

/** Runs a change, showing what went wrong if it fails. */
function useAction(onChange: (account: ProviderAccount) => void) {
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState<Notice>(null);

  async function run(
    action: () => Promise<ProviderAccount>,
    done: (next: ProviderAccount) => Notice,
  ) {
    setPending(true);
    setNotice(null);

    try {
      const next = await action();
      onChange(next);
      setNotice(done(next));
    } catch (caught) {
      setNotice({ ok: false, text: errorText(caught) });
    } finally {
      setPending(false);
    }
  }

  return { pending, notice, run };
}

function NoticeLine({ notice }: { notice: Notice }) {
  if (!notice) return null;

  return (
    <p role="status" className={notice.ok ? "text-muted-foreground" : "text-destructive"}>
      {notice.text}
    </p>
  );
}

const LINKS = [
  { key: "docsUrl", label: "Docs link" },
  { key: "dashboardUrl", label: "Dashboard link" },
] as const;

function ListingSection({ account, manager, onChange }: SectionProps) {
  const { pending, notice, run } = useAction(onChange);
  const { provider } = account;
  const [fields, setFields] = useState(() => fieldsOf(account));
  const saved = fieldsOf(account);

  const changed = (Object.keys(fields) as (keyof ListingFields)[]).some(
    (key) => fields[key] !== saved[key],
  );

  const input = (key: keyof ListingFields) => ({
    disabled: !manager,
    value: fields[key],
    onChange: (e: { target: { value: string } }) =>
      setFields((f) => ({ ...f, [key]: e.target.value })),
  });

  function submit(event: FormEvent) {
    event.preventDefault();
    void run(
      () => saveListing(fields),
      (next) => {
        setFields(fieldsOf(next));

        return next.provider.priceUrl && next.provider.priceUrl !== saved.priceUrl
          ? { ok: true, text: "Saved. Press Check now to read the price file." }
          : { ok: true, text: "Saved." };
      },
    );
  }

  const check = () =>
    run(checkPriceFile, (next) =>
      next.check?.error
        ? null
        : { ok: true, text: "Read it. Any price changes below 2x apply right away." },
    );

  return (
    <div className="grid gap-2">
      <h2 className="text-base font-medium">Listing</h2>
      <p className="text-sm text-muted-foreground">
        What the Providers page and {provider.name}'s own page say about it. To change its name,
        labels or runner sizes, email feedback@relayrunner.app.
      </p>
      <Card className="py-4">
        <CardContent className="px-4">
          <form onSubmit={submit} className="grid gap-4 text-sm">
            <Field label="Summary" hint="One line, shown under its name.">
              <Input required maxLength={200} {...input("summary")} />
            </Field>
            <Field label="Setup step" hint="What someone does before a job can run there.">
              <Textarea rows={2} maxLength={500} {...input("setup")} />
            </Field>
            <div className="grid gap-3 sm:grid-cols-2">
              {LINKS.map(({ key, label }) => (
                <Field key={key} label={label}>
                  <Input type="url" placeholder="https://" {...input(key)} />
                </Field>
              ))}
            </div>
            {!provider.builtIn && (
              <Field label="Logo link" hint="A square image. Leave blank for its initial.">
                <Input type="url" placeholder="https://" {...input("logoUrl")} />
              </Field>
            )}
            <Field
              label="Price file link"
              hint="Read once a day. A change of less than 2x that starts today or later applies on its own; anything else waits for us to look."
            >
              <Input
                type="url"
                spellCheck={false}
                placeholder={`https://example.com${PRICE_FILE_PATH}`}
                {...input("priceUrl")}
              />
            </Field>
            <a
              href={`${DOCS_URL}/providers/publish-prices`}
              className="inline-flex items-center gap-0.5 text-go hover:text-go-hover"
            >
              How to publish a price file
              <ArrowUpRightIcon aria-hidden className="size-3" />
            </a>
            {provider.priceUrl && <CheckStatus account={account} />}
            {account.waiting.length > 0 && <Waiting account={account} />}
            {manager ? (
              <div className="flex flex-wrap items-center gap-2">
                <Button type="submit" disabled={pending || !changed}>
                  Save
                </Button>
                {provider.priceUrl && (
                  <Button type="button" variant="outline" disabled={pending} onClick={check}>
                    Check now
                  </Button>
                )}
              </div>
            ) : (
              <p className="text-muted-foreground">An owner or admin can change this.</p>
            )}
            <NoticeLine notice={notice} />
          </form>
        </CardContent>
      </Card>
    </div>
  );
}

function CheckStatus({ account: { check } }: { account: ProviderAccount }) {
  if (!check) return <p className="text-muted-foreground">Price file not read yet.</p>;
  const when = timeAgo(check.checkedAt);

  return check.error ? (
    <p className="flex items-start gap-1.5 text-destructive">
      <CircleAlertIcon aria-hidden className="mt-0.5 size-4 shrink-0" />
      <span>
        Couldn't read the price file {when}: {check.error}. Prices stay as they were until it reads
        again.
      </span>
    </p>
  ) : (
    <p className="flex items-center gap-1.5 text-muted-foreground">
      <CircleCheckIcon aria-hidden className="size-4 shrink-0 text-go" />
      Read the price file {when}.
    </p>
  );
}

function Waiting({ account }: { account: ProviderAccount }) {
  return (
    <div className="grid gap-1">
      <p>Waiting for us to look:</p>
      <ul className="grid gap-0.5 text-muted-foreground">
        {account.waiting.map(({ rate, usd, from }) => (
          <li key={`${rate}:${from}`}>
            <span className="font-mono text-xs">{rate}</span> at {rateText(usd)} from {from}
          </li>
        ))}
      </ul>
    </div>
  );
}

function VisibilitySection({ account, manager, onChange }: SectionProps) {
  const { pending, notice, run } = useAction(onChange);
  const { provider } = account;
  const live = provider.status === "live";

  const hide = () => {
    if (
      !window.confirm(
        `Take ${provider.name} off the Providers page? Jobs on its labels keep working. To list it again, email us.`,
      )
    )
      return;
    void run(hideListing, () => ({ ok: true, text: "Hidden." }));
  };

  return (
    <div className="grid gap-2 text-sm">
      <h2 className="text-base font-medium">On the Providers page</h2>
      <p className="text-muted-foreground">
        {live
          ? `${provider.name} is listed on the Providers page, where people can add it to their runner order.`
          : `${provider.name} isn't listed on the Providers page. Jobs on its labels still count as it. To list it, email feedback@relayrunner.app.`}
      </p>
      {live && manager && (
        <div>
          <Button variant="outline" disabled={pending} onClick={hide}>
            Hide from the Providers page
          </Button>
        </div>
      )}
      <NoticeLine notice={notice} />
    </div>
  );
}
