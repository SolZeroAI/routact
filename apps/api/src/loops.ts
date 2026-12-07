/**
 * Adds people who sign up to Loops (loops.so), where campaign email (product updates, launches) is
 * written and sent. Transactional email stays on Cloudflare Email Sending (src/email.ts).
 *
 * Only the contact is sent: email, first and last name and our user id, so Loops can match later updates.
 * `subscribed` is never sent, so someone who unsubscribed in Loops stays unsubscribed. Like
 * sendEmail it never throws: without LOOPS_API_KEY (local dev, tests, previews) it does nothing,
 * and a failed call only logs, so sign-in never fails because of Loops.
 */
import type { Env } from "./env.ts";
import { log } from "./log.ts";

const LOOPS_UPDATE_CONTACT_URL = "https://app.loops.so/api/v1/contacts/update";

/**
 * The Loops `userGroup` new signups join: the cohort they signed up in. Change it when a new era
 * starts, so campaigns can still single out the people who came before.
 */
export const LOOPS_USER_GROUP = "early-users";

export type LoopsContact = { id: string; email: string; name?: string | null };

/**
 * A GitHub display name split at its first space: the first word, then the rest. GitHub has one
 * name field, which can be a login or empty, so either part can be missing.
 */
export function splitName(name: string | null | undefined) {
  const [first, ...rest] = name?.trim().split(/\s+/).filter(Boolean) ?? [];

  return { firstName: first || undefined, lastName: rest.join(" ") || undefined };
}

/**
 * Creates the contact, or updates it when it exists (by user id, then email), tagged
 * `source: "signup"` and the current cohort as `userGroup`.
 */
export async function addLoopsContact(
  env: Pick<Env, "LOOPS_API_KEY">,
  contact: LoopsContact,
  fetcher: typeof fetch = fetch,
) {
  if (!env.LOOPS_API_KEY) return;

  try {
    const response = await fetcher(LOOPS_UPDATE_CONTACT_URL, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${env.LOOPS_API_KEY}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        email: contact.email,
        userId: contact.id,
        ...splitName(contact.name),
        source: "signup",
        userGroup: LOOPS_USER_GROUP,
      }),
    });

    if (!response.ok) {
      log.error("loops.contact_failed", "Loops contact not added", {
        status: response.status,
        body: (await response.text().catch(() => "")).slice(0, 300),
      });

      return;
    }

    log.info("loops.contact_added", "Loops contact added");
  } catch (error) {
    log.error("loops.contact_failed", "Loops contact not added", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
