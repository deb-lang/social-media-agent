// Run: npx tsx scripts/check-sync-match.mts  (no network, fixtures only)
// Checks lib/sync-match.ts: a live post with no saved Publer id must still
// match, by text or by time, and never steal another row's Publer post.
import type { SyncRow } from "../lib/sync-match";
import type { PublerAnalyticsPost } from "../lib/publer";
const { matchPublerPosts } = await import("../lib/sync-match");

let fails = 0;
const check = (name: string, ok: boolean) => {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}`);
  if (!ok) fails++;
};

const pub = (o: Partial<PublerAnalyticsPost>): PublerAnalyticsPost => ({
  id: "x", old_id: null, post_id: null, post_link: null, state: "published",
  scheduled_at: "2026-12-01T18:00:00.000+00:00", text: "", title: null,
  account_id: "acc", type: "carousel", ...o,
});
const row = (o: Partial<SyncRow>): SyncRow => ({
  id: "r", publer_post_id: null, caption: null, scheduled_for: null, ...o,
});

// 1. No saved id, caption matches (Publer adds hashtags, changes spacing).
{
  const m = matchPublerPosts(
    [row({ id: "a", caption: "35% of patients drop off.\n\nSix weeks to a match." })],
    [pub({ id: "p1", text: "35% of patients drop off.\n\n\nSix weeks to a match.\n\n#Pharma #PatientExperience" })]
  );
  check("no id: matches by caption text", m.get("a")?.post.id === "p1" && m.get("a")?.by === "text");
}

// 2. No saved id, text changed in Publer, time matches (the p-040f case).
{
  const m = matchPublerPosts(
    [row({ id: "b", caption: "Original caption", scheduled_for: "2026-12-23T18:00:00+00:00" })],
    [
      pub({ id: "p2", text: "Edited in Publer", scheduled_at: "2026-12-23T18:00:00.000Z" }),
      pub({ id: "p3", text: "Other post", scheduled_at: "2026-12-23T18:05:00.000Z" }),
    ]
  );
  check("no id: matches by scheduled time", m.get("b")?.post.id === "p2" && m.get("b")?.by === "time");
}

// 3. Saved id still wins, and text/time can't steal that Publer post.
{
  const m = matchPublerPosts(
    [
      row({ id: "c", caption: "Same text", publer_post_id: "old-9" }),
      row({ id: "d", caption: "Same text", scheduled_for: "2026-12-01T18:00:00Z" }),
    ],
    [pub({ id: "p4", old_id: "old-9", text: "Same text" })]
  );
  check("id match wins", m.get("c")?.post.id === "p4" && m.get("c")?.by === "id");
  check("one Publer post, one row", !m.has("d"));
}

// 4. Time window: 2 minutes off is not a match; two candidates is not a match.
{
  const far = matchPublerPosts(
    [row({ id: "e", caption: "zzz", scheduled_for: "2026-12-01T18:00:00Z" })],
    [pub({ id: "p5", text: "aaa", scheduled_at: "2026-12-01T18:02:00Z" })]
  );
  check("2 minutes off: no match", !far.has("e"));
  const two = matchPublerPosts(
    [row({ id: "f", caption: "zzz", scheduled_for: "2026-12-01T18:00:30Z" })],
    [
      pub({ id: "p6", text: "aaa", scheduled_at: "2026-12-01T18:00:00Z" }),
      pub({ id: "p7", text: "bbb", scheduled_at: "2026-12-01T18:01:00Z" }),
    ]
  );
  check("two posts in window: no guess", !two.has("f"));
}

// 5. Not published yet: nothing to match.
{
  const m = matchPublerPosts([row({ id: "g", caption: "future", scheduled_for: "2026-12-30T18:00:00Z" })], []);
  check("future post: no match", !m.has("g"));
}

process.exit(fails ? 1 : 0);
