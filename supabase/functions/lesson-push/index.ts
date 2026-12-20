// StudyFlow Web Push scheduler
// Supabase Edge Function: lesson-push
// Runs from Supabase Cron. It never trusts a user_id supplied by the caller.

import { withSupabase } from "npm:@supabase/server@^1";
import * as webpush from "jsr:@negrel/webpush@0.5.0";

type AdminContext = {
  supabaseAdmin: any;
};

type PushSubscriptionRow = {
  id: string;
  user_id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  timezone: string;
};

type Lesson = {
  name: string;
  start: string;
  end: string;
  startSeconds: number;
  endSeconds: number;
};

type DueEvent = {
  eventKey: string;
  eventType: "lesson_start" | "lesson_end";
  threshold: number;
  lessonDate: string;
  lesson: Lesson;
  title: string;
  body: string;
};

const THRESHOLDS = [30, 15, 5, 2] as const;
// A cron invocation can start slightly late. We never send before a threshold,
// but allow up to 3 minutes of lateness so a transient scheduler delay is not lost.
const LATE_GRACE_SECONDS = 180;
const MAX_ATTEMPTS = 3;
const CLAIM_LEASE_SECONDS = 90;
const RETRY_DELAY_SECONDS = 30;
const PAGE_SIZE = 500;
const USER_BATCH_SIZE = 100;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function requiredEnv(name: string): string {
  const value = Deno.env.get(name)?.trim();
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

function parseJsonObject(value: unknown): Record<string, unknown> | null {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Invalid JSON is treated as an absent schedule.
    }
  }
  return null;
}

function getUserPushData(payloadValue: unknown): {
  enabled: boolean;
  schedule: Record<string, string[]>;
} {
  const payload = parseJsonObject(payloadValue);
  if (!payload) return { enabled: false, schedule: {} };

  // Match the existing StudyFlow settings stored in user_data.payload.
  // ep_notif defaults to false in the app; ep_lesson_notif defaults to true.
  const systemNotificationsEnabled = payload.ep_notif === "true" || payload.ep_notif === true;
  const lessonNotificationsEnabled = payload.ep_lesson_notif !== "false" &&
    payload.ep_lesson_notif !== false;

  const rawSchedule = parseJsonObject(payload.ep_sched);
  const schedule: Record<string, string[]> = {};
  if (rawSchedule) {
    for (const day of ["1", "2", "3", "4", "5", "6"]) {
      const entries = rawSchedule[day];
      if (!Array.isArray(entries)) continue;
      schedule[day] = entries.filter((entry): entry is string =>
        typeof entry === "string" && entry.trim().length > 0
      );
    }
  }

  return {
    enabled: systemNotificationsEnabled && lessonNotificationsEnabled,
    schedule,
  };
}

function parseLessonEntry(raw: string): Lesson | null {
  // Matches StudyFlow's saved format: "предмет (08:30-09:15)".
  // The app accepts hyphen, en dash and em dash between times.
  const match = raw.trim().match(
    /^(.+?)\s*\((\d{1,2})[:.](\d{2})\s*[-–—]\s*(\d{1,2})[:.](\d{2})\)\s*$/u,
  );
  if (!match) return null;

  const name = match[1].trim();
  const startHour = Number(match[2]);
  const startMinute = Number(match[3]);
  const endHour = Number(match[4]);
  const endMinute = Number(match[5]);

  if (!name || name.length > 200) return null;
  if (
    startHour > 23 || endHour > 23 ||
    startMinute > 59 || endMinute > 59
  ) return null;

  const startSeconds = startHour * 3600 + startMinute * 60;
  const endSeconds = endHour * 3600 + endMinute * 60;
  if (endSeconds <= startSeconds) return null;

  return {
    name,
    start: `${String(startHour).padStart(2, "0")}:${String(startMinute).padStart(2, "0")}:00`,
    end: `${String(endHour).padStart(2, "0")}:${String(endMinute).padStart(2, "0")}:00`,
    startSeconds,
    endSeconds,
  };
}

function getZonedClock(now: Date, timezone: string) {
  // Construction throws RangeError for an invalid IANA timezone.
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);

  const values: Record<string, string> = {};
  for (const part of parts) {
    if (part.type !== "literal") values[part.type] = part.value;
  }

  const year = Number(values.year);
  const month = Number(values.month);
  const day = Number(values.day);
  const hour = Number(values.hour);
  const minute = Number(values.minute);
  const second = Number(values.second);

  if (![year, month, day, hour, minute, second].every(Number.isFinite)) {
    throw new Error(`Could not read local time for timezone ${timezone}`);
  }

  // Weekday is calculated from the local calendar date, not the server's UTC date.
  const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  return {
    date: `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`,
    weekday,
    secondsOfDay: hour * 3600 + minute * 60 + second,
  };
}

function pluralMinutes(value: number): string {
  const last = value % 10;
  const lastTwo = value % 100;
  if (last === 1 && lastTwo !== 11) return `${value} минуту`;
  if (last >= 2 && last <= 4 && (lastTwo < 12 || lastTwo > 14)) {
    return `${value} минуты`;
  }
  return `${value} минут`;
}

function matchingThreshold(deltaSeconds: number): number | null {
  for (const threshold of THRESHOLDS) {
    const thresholdSeconds = threshold * 60;
    if (
      deltaSeconds > 0 &&
      deltaSeconds <= thresholdSeconds &&
      deltaSeconds > thresholdSeconds - LATE_GRACE_SECONDS
    ) {
      return threshold;
    }
  }
  return null;
}

function buildDueEvents(
  schedule: Record<string, string[]>,
  timezone: string,
  now: Date,
): DueEvent[] {
  const local = getZonedClock(now, timezone);
  if (local.weekday < 1 || local.weekday > 6) return [];

  const entries = (schedule[String(local.weekday)] || [])
    .map(parseLessonEntry)
    .filter((lesson): lesson is Lesson => lesson !== null)
    .sort((a, b) => a.startSeconds - b.startSeconds);

  const events: DueEvent[] = [];
  const current = entries.find((lesson) =>
    local.secondsOfDay >= lesson.startSeconds && local.secondsOfDay < lesson.endSeconds
  );

  if (current) {
    // End reminders apply only to the lesson currently in session; never spam
    // start reminders for the next lesson while this lesson is still running.
    const endDelta = current.endSeconds - local.secondsOfDay;
    const threshold = matchingThreshold(endDelta);
    if (threshold !== null) {
      const nextAfterCurrent = entries.find((lesson) => lesson.startSeconds >= current.endSeconds);
      events.push({
        eventKey: [local.date, "lesson_end", current.start, current.end, threshold, current.name].join("|"),
        eventType: "lesson_end",
        threshold,
        lessonDate: local.date,
        lesson: current,
        title: `До конца урока ${pluralMinutes(threshold)} ⏰`,
        body: `${current.name} завершится в ${current.end.slice(0, 5)}` +
          (nextAfterCurrent ? ` · далее: ${nextAfterCurrent.name}` : ""),
      });
    }
    return events;
  }

  const next = entries.find((lesson) => lesson.startSeconds > local.secondsOfDay);
  if (next) {
    const startDelta = next.startSeconds - local.secondsOfDay;
    const threshold = matchingThreshold(startDelta);
    if (threshold !== null) {
      events.push({
        eventKey: [local.date, "lesson_start", next.start, next.end, threshold, next.name].join("|"),
        eventType: "lesson_start",
        threshold,
        lessonDate: local.date,
        lesson: next,
        title: `До начала урока ${pluralMinutes(threshold)} 🔔`,
        body: `${next.name} · ${next.start.slice(0, 5)}–${next.end.slice(0, 5)}`,
      });
    }
  }

  return events;
}

function safeErrorMessage(error: unknown): string {
  const message = error instanceof webpush.PushMessageError
    ? error.toString()
    : (error instanceof Error ? error.message : String(error));
  // Do not write full responses, subscription endpoints, or secrets to the DB.
  return message.replace(/https?:\/\/\S+/gi, "[url]").slice(0, 1500);
}

async function fetchAllSubscriptions(supabase: any): Promise<PushSubscriptionRow[]> {
  const result: PushSubscriptionRow[] = [];
  for (let offset = 0; ; offset += PAGE_SIZE) {
    const { data, error } = await supabase
      .from("push_subscriptions")
      .select("id,user_id,endpoint,p256dh,auth,timezone")
      .order("created_at", { ascending: true })
      .range(offset, offset + PAGE_SIZE - 1);

    if (error) throw new Error(`push_subscriptions query failed: ${error.message}`);
    const page = (data || []) as PushSubscriptionRow[];
    result.push(...page);
    if (page.length < PAGE_SIZE) break;
  }
  return result;
}

async function fetchUserPayloads(supabase: any, userIds: string[]) {
  const payloads = new Map<string, unknown>();
  const uniqueIds = [...new Set(userIds)];

  for (let i = 0; i < uniqueIds.length; i += USER_BATCH_SIZE) {
    const batch = uniqueIds.slice(i, i + USER_BATCH_SIZE);
    const { data, error } = await supabase
      .from("user_data")
      .select("user_id,payload")
      .in("user_id", batch);

    if (error) throw new Error(`user_data query failed: ${error.message}`);
    for (const row of data || []) payloads.set(row.user_id, row.payload);
  }

  return payloads;
}

async function claimDelivery(
  supabase: any,
  subscriptionId: string,
  event: DueEvent,
  now: Date,
): Promise<{ id: string; attempt: number } | null> {
  const nowIso = now.toISOString();
  const lockedUntil = new Date(now.getTime() + CLAIM_LEASE_SECONDS * 1000).toISOString();

  const newRow = {
    subscription_id: subscriptionId,
    event_key: event.eventKey,
    event_type: event.eventType,
    threshold_minutes: event.threshold,
    lesson_date: event.lessonDate,
    lesson_name: event.lesson.name,
    lesson_start: event.lesson.start,
    lesson_end: event.lesson.end,
    status: "sending",
    attempt_count: 1,
    locked_until: lockedUntil,
  };

  const { data: inserted, error: insertError } = await supabase
    .from("push_delivery_log")
    .insert(newRow)
    .select("id")
    .maybeSingle();

  if (!insertError && inserted?.id) return { id: inserted.id, attempt: 1 };
  if (insertError?.code !== "23505") {
    throw new Error(`push_delivery_log insert failed: ${insertError?.message || "unknown error"}`);
  }

  // The event already exists. Retry only failed or expired in-flight attempts.
  const { data: existing, error: lookupError } = await supabase
    .from("push_delivery_log")
    .select("id,status,attempt_count,locked_until")
    .eq("subscription_id", subscriptionId)
    .eq("event_key", event.eventKey)
    .maybeSingle();

  if (lookupError) throw new Error(`push_delivery_log lookup failed: ${lookupError.message}`);
  if (!existing || existing.status === "sent") return null;

  const currentAttempt = Number(existing.attempt_count) || 0;
  if (currentAttempt >= MAX_ATTEMPTS) return null;
  if (existing.locked_until && Date.parse(existing.locked_until) > now.getTime()) return null;
  if (!["pending", "failed", "sending"].includes(existing.status)) return null;

  const nextAttempt = currentAttempt + 1;
  const nextLock = new Date(now.getTime() + CLAIM_LEASE_SECONDS * 1000).toISOString();
  const { data: claimed, error: claimError } = await supabase
    .from("push_delivery_log")
    .update({
      status: "sending",
      attempt_count: nextAttempt,
      locked_until: nextLock,
      last_error: null,
    })
    .eq("id", existing.id)
    .eq("status", existing.status)
    .or(`locked_until.is.null,locked_until.lte.${nowIso}`)
    .select("id")
    .maybeSingle();

  if (claimError) throw new Error(`push_delivery_log claim failed: ${claimError.message}`);
  return claimed?.id ? { id: claimed.id, attempt: nextAttempt } : null;
}

async function markDeliverySent(supabase: any, deliveryId: string, now: Date) {
  const { error } = await supabase
    .from("push_delivery_log")
    .update({
      status: "sent",
      sent_at: now.toISOString(),
      locked_until: null,
      last_error: null,
    })
    .eq("id", deliveryId);
  if (error) throw new Error(`could not mark push as sent: ${error.message}`);
}

async function markDeliveryFailed(
  supabase: any,
  deliveryId: string,
  error: unknown,
  attempt: number,
  now: Date,
) {
  const retryAt = attempt < MAX_ATTEMPTS
    ? new Date(now.getTime() + RETRY_DELAY_SECONDS * 1000).toISOString()
    : null;

  const { error: updateError } = await supabase
    .from("push_delivery_log")
    .update({
      status: "failed",
      locked_until: retryAt,
      last_error: safeErrorMessage(error),
    })
    .eq("id", deliveryId);

  if (updateError) {
    console.error("could not mark push delivery as failed:", updateError.message);
  }
}

async function processSubscription(
  supabase: any,
  subscription: PushSubscriptionRow,
  schedule: Record<string, string[]>,
  appServer: webpush.ApplicationServer,
  now: Date,
  dryRun: boolean,
  stats: Record<string, number>,
) {
  let events: DueEvent[];
  try {
    events = buildDueEvents(schedule, subscription.timezone, now);
  } catch (error) {
    stats.invalid_timezones++;
    console.warn(`skipping subscription ${subscription.id}: invalid timezone`);
    return;
  }

  for (const event of events) {
    stats.events_found++;
    if (dryRun) continue;

    let claim: { id: string; attempt: number } | null;
    try {
      claim = await claimDelivery(supabase, subscription.id, event, now);
    } catch (error) {
      stats.database_errors++;
      console.error("could not claim push event:", safeErrorMessage(error));
      continue;
    }

    if (!claim) {
      stats.duplicates_or_locked++;
      continue;
    }

    const pushSubscription = {
      endpoint: subscription.endpoint,
      keys: { p256dh: subscription.p256dh, auth: subscription.auth },
    };

    const notification = {
      title: event.title,
      body: event.body,
      tag: event.eventKey,
      data: { url: "./" },
      timestamp: now.getTime(),
    };

    try {
      await appServer.subscribe(pushSubscription).pushTextMessage(
        JSON.stringify(notification),
        { ttl: 120, urgency: webpush.Urgency.High },
      );
      await markDeliverySent(supabase, claim.id, now);
      stats.sent++;
    } catch (error) {
      const statusCode = error instanceof webpush.PushMessageError
        ? error.response.status
        : 0;
      if (statusCode === 404 || statusCode === 410) {
        const { error: deleteError } = await supabase
          .from("push_subscriptions")
          .delete()
          .eq("id", subscription.id);
        if (deleteError) {
          console.error("could not remove expired subscription:", deleteError.message);
        } else {
          stats.expired_subscriptions++;
        }
      } else {
        await markDeliveryFailed(supabase, claim.id, error, claim.attempt, now);
      }
      stats.failed++;
      console.warn(`push delivery failed (${statusCode || "network"}):`, safeErrorMessage(error));
    }
  }
}

export default {
  // Supabase Dashboard / config.toml must have verify_jwt = false for this function.
  // withSupabase({ auth: "secret" }) validates the server-only Supabase API secret
  // supplied in the request's `apikey` header (for example, by pg_cron + pg_net).
  fetch: withSupabase({ auth: "secret" }, async (req: Request, ctx: AdminContext) => {
    if (req.method !== "POST") {
      return jsonResponse({ error: "method_not_allowed" }, 405);
    }

    try {
      const vapidKeysRaw = requiredEnv("VAPID_KEYS_JSON");
      const vapidSubject = requiredEnv("VAPID_SUBJECT");
      if (!vapidSubject.startsWith("mailto:") && !vapidSubject.startsWith("https://")) {
        return jsonResponse({ error: "VAPID_SUBJECT must be mailto:... or https://..." }, 500);
      }

      // @negrel/webpush uses Web Crypto and is compatible with Deno Edge Runtime.
      // VAPID_KEYS_JSON is a JWK pair generated by the included Node helper.
      let exportedVapidKeys: webpush.ExportedVapidKeys;
      try {
        exportedVapidKeys = JSON.parse(vapidKeysRaw) as webpush.ExportedVapidKeys;
      } catch {
        return jsonResponse({ error: "VAPID_KEYS_JSON must contain a valid exported JWK key pair" }, 500);
      }
      if (!exportedVapidKeys?.publicKey || !exportedVapidKeys?.privateKey) {
        return jsonResponse({ error: "VAPID_KEYS_JSON is missing publicKey or privateKey" }, 500);
      }
      const vapidKeys = await webpush.importVapidKeys(exportedVapidKeys);
      const appServer = await webpush.ApplicationServer.new({
        contactInformation: vapidSubject,
        vapidKeys,
      });

      const requestBody = await req.json().catch(() => ({}));
      const dryRun = requestBody?.dry_run === true;
      const supabase = ctx.supabaseAdmin;
      const now = new Date();

      const stats: Record<string, number> = {
        subscriptions: 0,
        users_with_schedule: 0,
        events_found: 0,
        sent: 0,
        failed: 0,
        duplicates_or_locked: 0,
        invalid_timezones: 0,
        expired_subscriptions: 0,
        database_errors: 0,
      };

      const subscriptions = await fetchAllSubscriptions(supabase);
      stats.subscriptions = subscriptions.length;
      if (subscriptions.length === 0) {
        return jsonResponse({ ok: true, dry_run: dryRun, ...stats, message: "no_push_subscriptions" });
      }

      const payloads = await fetchUserPayloads(
        supabase,
        subscriptions.map((item) => item.user_id),
      );

      const userPushData = new Map<string, { enabled: boolean; schedule: Record<string, string[]> }>();
      for (const [userId, payload] of payloads.entries()) {
        const pushData = getUserPushData(payload);
        userPushData.set(userId, pushData);
        if (pushData.enabled && Object.values(pushData.schedule).some((day) => day.length > 0)) {
          stats.users_with_schedule++;
        }
      }

      // A single invocation uses one VAPID configuration and a single timestamp.
      // @negrel/webpush performs Web Push encryption and VAPID signing for each endpoint.
      for (const subscription of subscriptions) {
        const pushData = userPushData.get(subscription.user_id);
        // Respect both existing StudyFlow notification toggles even if a stale
        // subscription row remains after the user changes settings.
        if (!pushData?.enabled) continue;
        await processSubscription(
          supabase,
          subscription,
          pushData.schedule,
          appServer,
          now,
          dryRun,
          stats,
        );
      }

      return jsonResponse({
        ok: true,
        dry_run: dryRun,
        checked_at: now.toISOString(),
        ...stats,
      });
    } catch (error) {
      console.error("lesson-push failed:", safeErrorMessage(error));
      return jsonResponse({
        ok: false,
        error: "lesson_push_failed",
        message: safeErrorMessage(error),
      }, 500);
    }
  }),
};
