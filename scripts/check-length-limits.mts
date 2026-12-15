// Run: npx tsx scripts/check-length-limits.mts  (no network, fakes the API)
// Fake Anthropic API: replays the run cd93ebe1 failure (slide 2 body + statLabel too long).
process.env.ANTHROPIC_API_KEY = "test-key";
const calls: any[] = [];
let scenario = "";
const long = (n: number, word = "patients ") => word.repeat(Math.ceil(n / word.length)).slice(0, n).trim() + ".";
function post(body: string, statLabel: string, stat = "38%") {
  return {
    caption: "x".repeat(200), hashtags: ["#a", "#b"], chosen_stat_ids: ["s1"],
    format: "carousel", carousel_title: "Title here",
    content: { template: "carousel", slides: [
      { kind: "cover", eyebrow: "E", title: "Cover title", subtitle: "Cover subtitle text" },
      { kind: "problem", question: "Why do patients drop off?", body, stat, statLabel },
      { kind: "stat", stat: "2x", headline: "Headline ok", context: "Context is fine", bars: [{label:"a",a:1,b:2},{label:"b",a:3,b:4}] },
      { kind: "mechanism", title: "How it works", steps: [1,2,3].map(i => ({ n: "0"+i, h: "Step head", b: "Step body text" })) },
      { kind: "cta", title: "Book a demo today", body: "Body for the CTA", cta: "Schedule a demo", url: "patientpartner.com/demo" },
    ]},
  };
}
const reply = (obj: unknown) => new Response(JSON.stringify({
  id: "m", type: "message", role: "assistant", model: "x", stop_reason: "end_turn", stop_sequence: null,
  usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 7, cache_creation_input_tokens: 0 },
  content: [{ type: "text", text: JSON.stringify(obj) }],
}), { status: 200, headers: { "content-type": "application/json" } });
globalThis.fetch = (async (_url: any, init: any) => {
  const body = JSON.parse(init.body); calls.push(body);
  const isShorten = body.output_config.effort === "low";
  if (!isShorten) {
    if (scenario === "stat") return reply(post("Short enough body text for slide two.", "fine label", "1,234,567,890%"));
    return reply(post(long(262), long(97, "abandon therapy early ")));
  }
  if (scenario === "repair") return reply({ fields: ["Most patients who stop a new therapy do it in the first weeks, before anyone checks in.", "stop therapy in the first 90 days"] });
  if (scenario === "repair-still-long") return reply({ fields: [long(240), long(90)] });
  return new Response(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "boom" } }), { status: 400, headers: { "content-type": "application/json" } });
}) as any;

const { generateCarouselPostV2, lengthLimitLines, trimToLimit, CarouselPostV2Schema } = await import("../lib/claude");
const ctx: any = { category: "stat_post", format: "carousel", approvedStats: [], recentPosts: [] };
let fails = 0;
const check = (name: string, ok: boolean, extra = "") => { console.log(`${ok ? "PASS" : "FAIL"} ${name} ${extra}`); if (!ok) fails++; };

const lines = lengthLimitLines(CarouselPostV2Schema);
check("prompt lists slide 2 body limit", lines.includes("- content.slides[problem].body: at most 220 characters"));
check("prompt lists slide 2 statLabel limit", lines.includes("- content.slides[problem].statLabel: at most 80 characters"));

for (const sc of ["repair", "repair-still-long", "repair-fails"]) {
  scenario = sc; calls.length = 0;
  const { post, cacheHits } = await generateCarouselPostV2(ctx);
  const s2 = post.content.slides[1] as any;
  check(`${sc}: post returned`, s2.body.length <= 220 && s2.statLabel.length <= 80, `(body ${s2.body.length}, label ${s2.statLabel.length})`);
  check(`${sc}: prompt carried LENGTH LIMITS`, calls[0].messages[0].content.includes("# LENGTH LIMITS"));
  check(`${sc}: cache hits passed through`, cacheHits.read === 7);
}
scenario = "repair"; const r = await generateCarouselPostV2(ctx);
check("repair: uses Claude's rewrite, not a cut", (r.post.content.slides[1] as any).body.startsWith("Most patients"));

scenario = "stat";
try { await generateCarouselPostV2(ctx); check("stat too long: still fails loudly", false); }
catch (e: any) { check("stat too long: still fails loudly", /Failed to parse structured output/.test(e.message) && /slides\.1\.stat/.test(e.message)); }

check("trim at sentence end", trimToLimit("One two three four. Five six seven eight nine ten.", 30) === "One two three four.");
check("trim at word break", trimToLimit("alpha beta gamma delta epsilon zeta", 20) === "alpha beta gamma");
check("short text untouched", trimToLimit("ok", 10) === "ok");
process.exit(fails ? 1 : 0);
