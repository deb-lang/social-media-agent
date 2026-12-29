// Match our DB post rows to Publer's post-insights rows.
//
// Pure, no I/O, so it can be tested with fixtures
// (scripts/check-sync-match.mts).
//
// Why this exists: approve stores publer_post_id from a best-effort lookup
// (findRecentPostIdByText: exact text, last 20 scheduled posts). When that
// lookup misses, publer_post_id stays null. The sync used to skip every
// row without an id, so those posts never flipped to `published` and never
// got stats, even though they were live on LinkedIn.
//
// Match order, first hit wins:
//   1. publer_post_id = Publer old_id or id
//   2. caption text (whitespace-insensitive; Publer text = caption + hashtags)
//   3. scheduled time: same LinkedIn account, within 59 s. LinkedIn refuses
//      two posts on one account less than a minute apart, so at most one
//      Publer post can sit in that window.
// A Publer row is only ever given to one DB row.

import type { PublerAnalyticsPost } from "./publer";

export interface SyncRow {
  id: string;
  publer_post_id: string | null;
  caption: string | null;
  scheduled_for: string | null;
}

export type MatchedBy = "id" | "text" | "time";

const TIME_WINDOW_MS = 59_000;
const TEXT_PREFIX = 120;

export function normalizeText(s: string | null | undefined): string {
  return (s ?? "").replace(/\s+/g, " ").trim();
}

export function matchPublerPosts(
  rows: SyncRow[],
  publerPosts: PublerAnalyticsPost[]
): Map<string, { post: PublerAnalyticsPost; by: MatchedBy }> {
  const out = new Map<string, { post: PublerAnalyticsPost; by: MatchedBy }>();
  const claimed = new Set<PublerAnalyticsPost>();
  const give = (row: SyncRow, post: PublerAnalyticsPost, by: MatchedBy) => {
    out.set(row.id, { post, by });
    claimed.add(post);
  };

  // Pass 1: ids. Done for every row first so a text/time match can't steal
  // a Publer post that another row owns by id.
  const byId = new Map<string, PublerAnalyticsPost>();
  for (const p of publerPosts) {
    if (p.id) byId.set(String(p.id), p);
    if (p.old_id) byId.set(String(p.old_id), p);
  }
  for (const row of rows) {
    const p = row.publer_post_id ? byId.get(String(row.publer_post_id)) : undefined;
    if (p && !claimed.has(p)) give(row, p, "id");
  }

  // Pass 2: caption text.
  for (const row of rows) {
    if (out.has(row.id)) continue;
    const caption = normalizeText(row.caption);
    if (!caption) continue;
    const prefix = caption.slice(0, TEXT_PREFIX);
    const p = publerPosts.find((x) => {
      if (claimed.has(x)) return false;
      const t = normalizeText(x.text);
      return t === caption || t.startsWith(prefix);
    });
    if (p) give(row, p, "text");
  }

  // Pass 3: scheduled time.
  for (const row of rows) {
    if (out.has(row.id) || !row.scheduled_for) continue;
    const when = new Date(row.scheduled_for).getTime();
    if (Number.isNaN(when)) continue;
    const near = publerPosts.filter((x) => {
      if (claimed.has(x) || !x.scheduled_at) return false;
      const t = new Date(x.scheduled_at).getTime();
      return !Number.isNaN(t) && Math.abs(t - when) <= TIME_WINDOW_MS;
    });
    if (near.length === 1) give(row, near[0], "time");
  }

  return out;
}
