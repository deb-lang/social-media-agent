// Claude API client — content generation with prompt caching.
//
// Key design points:
// - Model: claude-opus-4-7 (latest Opus, 1M context, adaptive thinking)
// - Prompt cache: VOICE_SYSTEM_PROMPT (~5K tokens) cached on system block
//   with 1h TTL. Volatile context (recent posts, stats, rejection feedback)
//   goes in `messages`, NOT system, so the cache holds.
// - Structured output: Zod schemas validate + narrow Claude's JSON.
// - Streaming for carousel generation (larger output).

import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { z } from "zod";
import { CLAUDE_MODEL, VOICE_SYSTEM_PROMPT, type ContentCategory, type PostFormat } from "./constants";
import type { ApprovedStat } from "./approved-stats";

// ─── Zod schemas (shape of Claude's structured output) ─────

export const StatCardSchema = z.object({
  value: z.string().min(1).max(20),
  label: z.string().min(1).max(80),
});

// Demo-focused CTA. The bold line is the action ("Schedule a free demo",
// "Book a demo this week", "Get a 20-minute walkthrough"). The supporting
// line is optional value-prop or URL. Never first-person, never bare
// "Learn more" — see CTA RULES in VOICE_SYSTEM_PROMPT.
export const CtaSchema = z.object({
  bold: z.string().min(1).max(80),
  supporting: z.string().max(80).optional(),
});

// Dense fill required: every dark_navy stats image must populate
// 3 problem + 3 solution cards. Headline + subhead both required.
export const DarkNavyImageSchema = z.object({
  template: z.literal("dark_navy"),
  headline: z.string().min(1).max(120),
  subhead: z.string().min(1).max(120),
  problemLabel: z.string().min(1).max(40),
  problemStats: z.array(StatCardSchema).length(3),
  solutionLabel: z.string().min(1).max(40),
  solutionStats: z.array(StatCardSchema).length(3),
  cta: CtaSchema,
  footer: z.string().max(60).optional(),
});

// Quote variant: third-party source only.
//   attribution = real source name (Accenture, BMC Medicine, JAMA, etc.)
//   role = publication / study context (required, holds the citation detail)
// Announcement / feature variants must populate all 3 feature cards.
export const LightTealImageSchema = z.object({
  template: z.literal("light_teal"),
  kind: z.enum(["quote", "announcement", "feature"]),
  headline: z.string().max(80).optional(),
  subhead: z.string().max(120).optional(),
  quote: z
    .object({
      text: z.string().min(1).max(240),
      attribution: z.string().min(1).max(80),
      role: z.string().min(1).max(80),
    })
    .optional(),
  features: z
    .array(z.object({ title: z.string().min(1).max(40), body: z.string().min(1).max(140) }))
    .max(3)
    .optional(),
  bottomStats: z.array(StatCardSchema).max(2).optional(),
  cta: CtaSchema,
  footer: z.string().max(60).optional(),
});

export const ImageInputSchema = z.discriminatedUnion("template", [
  DarkNavyImageSchema,
  LightTealImageSchema,
]);

const PostShared = {
  caption: z.string().min(150).max(1800),
  hashtags: z.array(z.string().startsWith("#")).min(2).max(5),
  chosen_stat_ids: z.array(z.string()).max(5),
  stat_summary: z
    .object({
      value: z.string(),
      source: z.string(),
      url: z.string().optional(),
      verified: z.boolean(),
    })
    .optional(),
};

export const ImagePostSchema = z.object({
  ...PostShared,
  format: z.literal("image"),
  image: ImageInputSchema,
});

export const CarouselPostSchema = z.object({
  ...PostShared,
  format: z.literal("carousel"),
  carousel_title: z.string().min(1).max(80),
  // 3-5 slides for fast LinkedIn load + simpler grammar compilation.
  // Lower bound 3 = enough for hook → insight → CTA. Upper bound 5
  // keeps the structured-output schema small enough to avoid Anthropic
  // grammar-compilation timeouts.
  slides: z.array(ImageInputSchema).min(3).max(5),
});

export type ImagePost = z.infer<typeof ImagePostSchema>;
export type CarouselPost = z.infer<typeof CarouselPostSchema>;
export type GeneratedPost = ImagePost | CarouselPost;

// ─── V2 Template Schemas (Claude Design template system) ─────
// These drive the new lib/templates/* HTML rendering path. The legacy
// ImagePostSchema / CarouselPostSchema above stay in place for the
// recycle.ts and regenerate route which still use Resvg/SVG until
// they're migrated separately.

// Static template content shapes — match lib/templates/* component props 1:1.
export const StaticQuoteContentSchema = z.object({
  template: z.literal("static-quote"),
  tone: z.enum(["dark", "teal", "light"]),
  eyebrow: z.string().min(1).max(40),
  quote: z.string().min(20).max(220),
  author: z.string().min(1).max(60),
  role: z.string().min(1).max(80),
});

export const StaticStatContentSchema = z.object({
  template: z.literal("static-stat"),
  tone: z.enum(["dark", "light", "split"]),
  eyebrow: z.string().min(1).max(40),
  prefix: z.string().max(8).optional(),
  value: z.string().min(1).max(12),
  suffix: z.string().max(8).optional(),
  headline: z.string().min(20).max(180),
  source: z.string().min(1).max(120),
});

export const StaticInsightContentSchema = z.object({
  template: z.literal("static-insight"),
  eyebrow: z.string().min(1).max(40),
  headline: z.string().min(1).max(120),
  emphasis: z.string().min(1).max(60),
  trail: z.string().min(1).max(120),
  bullets: z
    .array(z.object({ value: z.string().min(1).max(12), label: z.string().min(1).max(80) }))
    .length(3),
  source: z.string().min(1).max(120),
});

// ─── V2 static schemas (added 2026-05-22) ───────────────
// Kept INTENTIONALLY MINIMAL — Anthropic's structured-output grammar
// compiler rejects schemas above a complexity threshold with "Schema is
// too complex". v2 templates have 10+ optional masthead/byline/etc fields;
// we omit them here and let the template TS code (lib/templates/*.ts) fill
// defaults at render time. Claude only fills the editorial/dashboard
// essentials.

export const StaticEditorialContentSchema = z.object({
  template: z.literal("static-editorial"),
  preHeadline: z.string().min(1).max(40),
  headline: z.string().min(8).max(120),
  headlineEmphasisWord: z.string().min(1).max(30),
  dek: z.string().min(40).max(420),
  authorName: z.string().min(1).max(60),
});

const TickerMetricSchema = z.object({
  label: z.string().min(1).max(60),
  value: z.string().min(1).max(20),
  delta: z.string().min(1).max(20),
});

export const StaticTickerContentSchema = z.object({
  template: z.literal("static-ticker"),
  heroValue: z.string().min(1).max(16),
  heroDelta: z.string().min(1).max(20),
  headline: z.string().min(20).max(180),
  metrics: z.array(TickerMetricSchema).length(4),
});

const DiptychTileSchema = z.object({
  tone: z.enum(["dark", "light"]),
  eyebrow: z.string().min(1).max(40),
  stat: z.string().min(1).max(12),
  statLabel: z.string().min(1).max(60),
  headline: z.string().min(10).max(120),
});

export const StaticDiptychContentSchema = z.object({
  template: z.literal("static-diptych"),
  left: DiptychTileSchema,
  right: DiptychTileSchema,
  source: z.string().min(1).max(120),
});

export const StaticTemplateContentSchema = z.discriminatedUnion("template", [
  StaticQuoteContentSchema,
  StaticStatContentSchema,
  StaticInsightContentSchema,
  StaticEditorialContentSchema,
  StaticTickerContentSchema,
  StaticDiptychContentSchema,
]);

// Carousel slide content — 5 distinct slide types in fixed order.
export const Slide1ContentSchema = z.object({
  kind: z.literal("cover"),
  eyebrow: z.string().min(1).max(60),
  title: z.string().min(8).max(80),
  subtitle: z.string().min(8).max(140),
});
export const Slide2ContentSchema = z.object({
  kind: z.literal("problem"),
  eyebrow: z.string().min(1).max(40).optional(),
  question: z.string().min(8).max(140),
  body: z.string().min(20).max(220),
  stat: z.string().min(1).max(12),
  statLabel: z.string().min(1).max(80),
});
export const Slide3ContentSchema = z.object({
  kind: z.literal("stat"),
  eyebrow: z.string().min(1).max(40).optional(),
  stat: z.string().min(1).max(12),
  headline: z.string().min(8).max(120),
  context: z.string().min(8).max(160),
  bars: z
    .array(
      z.object({
        label: z.string().min(1).max(40),
        a: z.number().int().min(0).max(100),
        b: z.number().int().min(0).max(100),
      })
    )
    .min(2)
    .max(4),
});
export const Slide4ContentSchema = z.object({
  kind: z.literal("mechanism"),
  eyebrow: z.string().min(1).max(40).optional(),
  title: z.string().min(8).max(120),
  steps: z
    .array(
      z.object({
        n: z.string().min(1).max(4),
        h: z.string().min(4).max(60),
        b: z.string().min(8).max(160),
      })
    )
    .length(3),
});
export const Slide5ContentSchema = z.object({
  kind: z.literal("cta"),
  eyebrow: z.string().min(1).max(40).optional(),
  title: z.string().min(8).max(140),
  gradientWord: z.string().min(2).max(20).optional(),
  body: z.string().min(8).max(180),
  cta: z.string().min(4).max(40),
  url: z.string().min(4).max(80),
});

// Slides: discriminated by `kind` so order is enforced AT BUILD TIME by
// build-post.ts (which reads slides[0]..[4] directly). The .length(5) keeps
// the array exactly 5 items but is friendlier to Claude's grammar compiler
// than z.tuple([...]) which produced a too-strict prefixItems schema.
export const SlideContentSchema = z.discriminatedUnion("kind", [
  Slide1ContentSchema,
  Slide2ContentSchema,
  Slide3ContentSchema,
  Slide4ContentSchema,
  Slide5ContentSchema,
]);

export const CarouselContentSchema = z.object({
  template: z.literal("carousel"),
  slides: z.array(SlideContentSchema).length(5),
});

// V2 wrapper schemas — caption + hashtags + template content.
// The "open" image schema lets type inference work everywhere — actual
// per-call schemas are built via imagePostSchemaFor() to keep Anthropic's
// compiled grammar small (a 6-way union of optional fields blows past the
// "grammar too large" limit).
export const ImagePostV2Schema = z.object({
  ...PostShared,
  format: z.literal("image"),
  content: StaticTemplateContentSchema,
});

// Per-template image schemas — used at generation time so Claude only sees
// the ONE schema it's expected to fill. Keeps the compiled grammar tiny
// and dodges Anthropic's "grammar too large" 400.
const STATIC_TEMPLATE_SCHEMAS = {
  "static-quote": StaticQuoteContentSchema,
  "static-stat": StaticStatContentSchema,
  "static-insight": StaticInsightContentSchema,
  "static-editorial": StaticEditorialContentSchema,
  "static-ticker": StaticTickerContentSchema,
  "static-diptych": StaticDiptychContentSchema,
} as const;

export function imagePostSchemaFor(
  template: keyof typeof STATIC_TEMPLATE_SCHEMAS
) {
  return z.object({
    ...PostShared,
    format: z.literal("image"),
    content: STATIC_TEMPLATE_SCHEMAS[template],
  });
}

export const CarouselPostV2Schema = z.object({
  ...PostShared,
  format: z.literal("carousel"),
  carousel_title: z.string().min(1).max(80),
  content: CarouselContentSchema,
});

export type ImagePostV2 = z.infer<typeof ImagePostV2Schema>;
export type CarouselPostV2 = z.infer<typeof CarouselPostV2Schema>;
export type StaticTemplateContent = z.infer<typeof StaticTemplateContentSchema>;
export type CarouselContent = z.infer<typeof CarouselContentSchema>;

// ─── Client ─────────────────────────────────────────────

let _client: Anthropic | null = null;
function client(): Anthropic {
  if (_client) return _client;
  if (!process.env.ANTHROPIC_API_KEY) {
    throw new Error("Missing ANTHROPIC_API_KEY");
  }
  // maxRetries=5 handles transient 5xx + 429 + grammar-compilation
  // overloads. SDK does exponential backoff between attempts.
  // timeout=600s allows long thinking + carousel streams. Defaults are
  // too aggressive for our long-running structured-output calls.
  _client = new Anthropic({
    apiKey: process.env.ANTHROPIC_API_KEY,
    maxRetries: 5,
    timeout: 600_000,
  });
  return _client;
}

// ─── Generation context types ──────────────────────────

export interface RecentPostSummary {
  category: ContentCategory;
  caption: string;
  hashtags: string[];
  chosen_stat_ids: string[];
  scheduled_for: string | null;
}

export interface GenerationContext {
  category: ContentCategory;
  format: PostFormat;
  approvedStats: ApprovedStat[];
  recentPosts: RecentPostSummary[];
  externalStats?: Array<{
    value: string;
    context: string;
    source_name: string;
    source_url?: string;
    publication_date?: string;
  }>;
  rejectionFeedback?: string;
  /**
   * Manual context for ad-hoc posts (lead magnets, events, webinars).
   * When present, Claude is told to *prioritize* this brief over the
   * usual category-rotation framing — but still respects voice + stats rules.
   */
  manualContext?: {
    context: string;
    reference_urls?: string[];
    winner_seed?: {
      caption: string;
      engagement_rate: number;
      impressions: number;
      category: string;
      format: string;
    };
  };
}

// ─── Prompt builders ────────────────────────────────────

function buildUserMessage(ctx: GenerationContext): string {
  const parts: string[] = [];

  parts.push(`# TASK`);
  parts.push(
    `Generate ONE ${ctx.format === "carousel" ? "LinkedIn document carousel" : "LinkedIn image post"} in the ${ctx.category} category.`
  );

  // Manual context takes priority — when set, the post must be ABOUT this brief
  // (not about a generic category angle). Stats + voice rules still apply.
  if (ctx.manualContext) {
    parts.push(`\n# MANUAL BRIEF (this post is about this specifically — top priority)`);
    parts.push(ctx.manualContext.context);
    if (ctx.manualContext.reference_urls && ctx.manualContext.reference_urls.length) {
      parts.push(`\n## REFERENCE URLS (cite or link these in the post)`);
      parts.push(ctx.manualContext.reference_urls.map((u) => `- ${u}`).join("\n"));
    }
    // Winner seed — embed the high-performing reference post so Claude can
    // mirror its opener style + stat-led structure without duplicating it.
    if (ctx.manualContext.winner_seed) {
      const w = ctx.manualContext.winner_seed;
      parts.push(`\n## WINNER INSPIRATION (use as a model, don't copy)`);
      parts.push(
        `This past ${w.category}/${w.format} post performed well — ${w.engagement_rate}% engagement on ${w.impressions} impressions:`
      );
      parts.push("```\n" + w.caption + "\n```");
      parts.push(
        `Write a NEW ${w.category}/${w.format} post in the same opener style (same rhythm, same kind of hook) and same stat-led approach — but on a DIFFERENT angle. Don't reuse the exact stat or the exact framing. Pick a fresh stat from APPROVED STATS or EXTERNAL STATS and a fresh angle the brand hasn't covered.`
      );
    }
  }

  parts.push(`\n# APPROVED STATS (use only these — never invent numbers)`);
  parts.push(
    ctx.approvedStats
      .map((s) => `- id=${s.id} · ${s.value} — ${s.context} · source: ${s.source}`)
      .join("\n")
  );

  if (ctx.externalStats && ctx.externalStats.length) {
    parts.push(`\n# FRESH EXTERNAL STATS (verified URL, may also be used)`);
    parts.push(
      ctx.externalStats
        .map(
          (s) =>
            `- ${s.value} — ${s.context} · ${s.source_name}${s.source_url ? ` (${s.source_url})` : ""}`
        )
        .join("\n")
    );
  }

  if (ctx.recentPosts.length) {
    parts.push(`\n# RECENT POSTS (avoid repeating stats, hashtags, angles)`);
    parts.push(
      ctx.recentPosts
        .map(
          (p, i) =>
            `${i + 1}. [${p.category}] stats: ${p.chosen_stat_ids.join(", ") || "—"} · hashtags: ${p.hashtags.join(" ")} · opening: "${p.caption.slice(0, 120)}…"`
        )
        .join("\n")
    );
  }

  if (ctx.rejectionFeedback) {
    parts.push(`\n# REVIEWER FEEDBACK (regeneration — address this)`);
    parts.push(ctx.rejectionFeedback);
  }

  parts.push(`\n# OUTPUT`);
  parts.push(
    `Return structured JSON matching the provided schema. For carousels, produce 3-5 slides that mix the two templates (dark_navy for stats, light_teal for quotes/insight). Reference only stat IDs from the approved list above. Set stat_verified=true only when the source has a URL.`
  );

  return parts.join("\n");
}

function systemBlocks(): Anthropic.TextBlockParam[] {
  // The 5K-token deterministic prompt gets the cache_control marker.
  // Anything that changes per-request goes into `messages`, not here.
  return [
    {
      type: "text",
      text: VOICE_SYSTEM_PROMPT,
      cache_control: { type: "ephemeral", ttl: "1h" },
    },
  ];
}

// ─── Length limits ──────────────────────────────────────
// zodOutputFormat() can't give string maxLength to Anthropic's grammar: it
// strips the limit and only leaves it as a hint in the field description.
// So Claude can write past a limit, and Zod then rejects the WHOLE post
// after the fact ("Too big: expected string to have <=220 characters").
// Three layers keep one long field from failing a post:
//   1. every limit is stated plainly in the prompt (lengthLimitLines),
//   2. if a field still runs long, Claude shortens just those fields once,
//   3. if it is STILL long, prose fields are cut at a sentence/word break
//      and the cut is logged. Stats, URLs and sources are never cut: those
//      fail loudly as before, because a cut number or citation is worse.

type JsonNode = { [key: string]: unknown };
type Path = PropertyKey[];

/** Lines like "- content.slides[problem].body: at most 220 characters". */
export function lengthLimitLines(schema: z.ZodType): string[] {
  const out: string[] = [];
  const walk = (node: unknown, path: string) => {
    if (!node || typeof node !== "object") return;
    const n = node as JsonNode;
    if (n.type === "string" && typeof n.maxLength === "number" && path) {
      out.push(`- ${path}: at most ${n.maxLength} characters`);
    }
    const props = n.properties as Record<string, unknown> | undefined;
    if (props) {
      for (const [k, v] of Object.entries(props)) walk(v, path ? `${path}.${k}` : k);
    }
    if (n.items) walk(n.items, `${path}[]`);
    for (const key of ["anyOf", "oneOf"]) {
      const branches = n[key];
      if (!Array.isArray(branches)) continue;
      for (const b of branches) {
        // Name each union branch by its literal tag (kind / template).
        const bp = (b as JsonNode)?.properties as Record<string, JsonNode> | undefined;
        const tag = bp ? Object.values(bp).find((p) => typeof p?.const === "string")?.const : undefined;
        const label = typeof tag === "string"
          ? path.endsWith("[]") ? `${path.slice(0, -2)}[${tag}]` : `${path}(${tag})`
          : path;
        walk(b, label);
      }
    }
  };
  walk(z.toJSONSchema(schema, { target: "draft-2020-12" }), "");
  return [...new Set(out)];
}

function getAt(obj: unknown, path: Path): unknown {
  return path.reduce<unknown>(
    (o, k) => (o && typeof o === "object" ? (o as Record<PropertyKey, unknown>)[k] : undefined),
    obj
  );
}

function setAt(obj: unknown, path: Path, value: unknown): void {
  const parent = getAt(obj, path.slice(0, -1));
  if (parent && typeof parent === "object") {
    (parent as Record<PropertyKey, unknown>)[path[path.length - 1]] = value;
  }
}

interface TooLong { path: Path; max: number; text: string }

/** The issues, if EVERY one is a too-long string; otherwise null. */
function tooLongFields(issues: z.core.$ZodIssue[], raw: unknown): TooLong[] | null {
  const out: TooLong[] = [];
  for (const i of issues) {
    if (i.code !== "too_big" || i.origin !== "string") return null;
    const text = getAt(raw, i.path);
    if (typeof text !== "string") return null;
    out.push({ path: i.path, max: Number(i.maximum), text });
  }
  return out.length ? out : null;
}

/** Layer 2: one cheap call that rewrites only the too-long fields. */
async function shortenFields(raw: unknown, fields: TooLong[], label: string): Promise<void> {
  const list = fields
    .map((f, n) => `${n + 1}. Limit ${f.max} characters (now ${f.text.length}):\n${f.text}`)
    .join("\n\n");
  try {
    const res = await client().messages.create({
      model: CLAUDE_MODEL,
      max_tokens: 2048,
      thinking: { type: "adaptive" },
      output_config: {
        effort: "low",
        format: {
          type: "json_schema",
          schema: {
            type: "object",
            properties: { fields: { type: "array", items: { type: "string" } } },
            required: ["fields"],
            additionalProperties: false,
          },
        },
      },
      system: systemBlocks(),
      messages: [{
        role: "user",
        content:
          `These fields from a LinkedIn post are too long for the slide. Rewrite each one so it fits its limit, counting every character including spaces. Aim for 10% under the limit. Keep the meaning, and keep every number, name, source and URL exactly as written. Same voice. Return the rewritten fields in the same order.\n\n${list}`,
      }],
    } as Anthropic.MessageCreateParamsNonStreaming);
    const block = res.content.find((b) => b.type === "text");
    const parsed = block && block.type === "text" ? JSON.parse(block.text) : null;
    const rewritten: unknown[] = Array.isArray(parsed?.fields) ? parsed.fields : [];
    fields.forEach((f, n) => {
      const t = rewritten[n];
      if (typeof t === "string" && t.trim().length > 0) setAt(raw, f.path, t.trim());
    });
    console.log(`[claude:${label}] shortened ${fields.length} long field(s): ${fields.map((f) => f.path.join(".")).join(", ")}`);
  } catch (err) {
    console.warn(`[claude:${label}] shorten pass failed (falling back to trim):`, err);
  }
}

// Factual fields: never cut. A cut stat, link or citation must fail loudly.
const NEVER_TRIM = new Set([
  "url", "source", "author", "authorName", "attribution", "role",
  "stat", "value", "prefix", "suffix", "heroValue", "heroDelta", "delta", "n",
]);

/** Layer 3: cut at the last sentence end, else the last word break. */
export function trimToLimit(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const floor = Math.floor(max * 0.6);
  const sentenceEnd = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("! "), cut.lastIndexOf("? "));
  if (sentenceEnd >= floor) return cut.slice(0, sentenceEnd + 1);
  if (/[.!?]$/.test(cut) && text[max] === " ") return cut;
  const space = cut.lastIndexOf(" ");
  if (space >= floor) return cut.slice(0, space).replace(/[\s,;:\-–—(]+$/, "");
  return cut.trimEnd();
}

function formatIssues(issues: z.core.$ZodIssue[]): string {
  return issues.map((i) => `  - ${i.path.map(String).join(".")}: ${i.message}`).join("\n");
}

/**
 * Structured-output call that survives over-long fields. Same request as
 * messages.parse() with zodOutputFormat(), but we validate ourselves so a
 * too-long field can be repaired instead of failing the whole post.
 */
async function generateStructured<S extends z.ZodType>(opts: {
  label: string;
  schema: S;
  maxTokens: number;
  userMessage: string;
}): Promise<{ data: z.infer<S>; usage: Anthropic.Usage }> {
  const { label, schema } = opts;
  const limits = lengthLimitLines(schema);
  const content = limits.length
    ? `${opts.userMessage}\n\n# LENGTH LIMITS (hard: a field over its limit gets the post rejected; count every character, spaces included)\n${limits.join("\n")}`
    : opts.userMessage;

  const t0 = Date.now();
  const res = await client().messages.create({
    model: CLAUDE_MODEL,
    max_tokens: opts.maxTokens,
    thinking: { type: "adaptive" },
    output_config: {
      effort: "high",
      format: { type: "json_schema", schema: zodOutputFormat(schema).schema },
    },
    system: systemBlocks(),
    messages: [{ role: "user", content }],
  } as Anthropic.MessageCreateParamsNonStreaming);
  console.log(`[claude:${label}] returned in ${((Date.now() - t0) / 1000).toFixed(1)}s · stop=${res.stop_reason} · in=${res.usage?.input_tokens} out=${res.usage?.output_tokens}`);

  const block = res.content.find((b) => b.type === "text");
  if (!block || block.type !== "text") {
    throw new Error(`Claude returned no parsed_output for ${label} (stop_reason=${res.stop_reason})`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(block.text);
  } catch (err) {
    throw new Error(`Failed to parse structured output as JSON for ${label} (stop_reason=${res.stop_reason}): ${err instanceof Error ? err.message : String(err)}`);
  }

  let result = schema.safeParse(raw);

  // Layer 2: Claude shortens just the long fields.
  let long = result.success ? null : tooLongFields(result.error.issues, raw);
  if (long) {
    await shortenFields(raw, long, label);
    result = schema.safeParse(raw);
  }

  // Layer 3: trim prose fields that are still long.
  long = result.success ? null : tooLongFields(result.error.issues, raw);
  if (long && long.every((f) => !NEVER_TRIM.has(String(f.path[f.path.length - 1])) && f.max >= 40)) {
    for (const f of long) {
      setAt(raw, f.path, trimToLimit(f.text, f.max));
      console.warn(`[claude:${label}] trimmed ${f.path.join(".")} from ${f.text.length} to ${f.max} max chars`);
    }
    result = schema.safeParse(raw);
  }

  if (!result.success) {
    throw new Error(
      `Failed to parse structured output: ${label}\nValidation issues:\n${formatIssues(result.error.issues)}`
    );
  }
  return { data: result.data, usage: res.usage };
}

function cacheHitsOf(usage: Anthropic.Usage) {
  return {
    read: usage.cache_read_input_tokens ?? 0,
    create: usage.cache_creation_input_tokens ?? 0,
  };
}

// ─── Generation ─────────────────────────────────────────

export async function generateImagePost(ctx: GenerationContext): Promise<{
  post: ImagePost;
  cacheHits: { read: number; create: number };
}> {
  if (ctx.format !== "image") throw new Error("generateImagePost requires format='image'");
  console.log(`[claude:image] starting · category=${ctx.category} · approved_stats=${ctx.approvedStats.length} · external=${ctx.externalStats?.length ?? 0}`);
  const { data, usage } = await generateStructured({
    label: "image",
    schema: ImagePostSchema,
    maxTokens: 4096,
    userMessage: buildUserMessage(ctx),
  });
  return { post: data, cacheHits: cacheHitsOf(usage) };
}

export async function generateCarouselPost(ctx: GenerationContext): Promise<{
  post: CarouselPost;
  cacheHits: { read: number; create: number };
}> {
  if (ctx.format !== "carousel") throw new Error("generateCarouselPost requires format='carousel'");
  // Non-streaming. max_tokens 8192 covers 3-5 slides + caption + hashtags +
  // thinking. SDK's auto-retry (5x) covers transient 5xx.
  console.log(`[claude:carousel] starting · category=${ctx.category} · approved_stats=${ctx.approvedStats.length} · external=${ctx.externalStats?.length ?? 0}`);
  const { data, usage } = await generateStructured({
    label: "carousel",
    schema: CarouselPostSchema,
    maxTokens: 8192,
    userMessage: buildUserMessage(ctx),
  });
  return { post: data, cacheHits: cacheHitsOf(usage) };
}

// ─── V2 generation (template-driven HTML rendering) ──────
// These wrap messages.parse() against the new V2 schemas. The template
// name is selected by the caller (lib/category-map.ts) and passed as
// preselectedTemplate so Claude knows which discriminator branch to fill.

export interface GenerateImageV2Opts extends GenerationContext {
  preselectedTemplate:
    | "static-quote"
    | "static-stat"
    | "static-insight"
    | "static-editorial"
    | "static-ticker"
    | "static-diptych";
  preselectedTone?: "dark" | "teal" | "light" | "split";
}

function buildV2UserMessage(ctx: GenerateImageV2Opts | GenerationContext, isCarousel = false): string {
  const base = buildUserMessage(ctx);
  const v2 = "preselectedTemplate" in ctx ? ctx as GenerateImageV2Opts : null;
  const lines: string[] = [base];
  if (v2) {
    lines.push("");
    lines.push(`# TEMPLATE`);
    lines.push(`The image will render via the "${v2.preselectedTemplate}" template${v2.preselectedTone ? ` (tone="${v2.preselectedTone}")` : ""}. Fill the discriminated-union "content" field with that template's exact shape.`);
  }
  if (isCarousel) {
    lines.push("");
    lines.push(`# CAROUSEL STRUCTURE (5 slides, fixed order)`);
    lines.push(`1. cover — eyebrow + title + subtitle (the hook)`);
    lines.push(`2. problem — question + body + a stat callout`);
    lines.push(`3. stat — hero number + headline + context + 2-4 comparative bars (industry baseline vs PatientPartner)`);
    lines.push(`4. mechanism — title + 3 steps (n=01/02/03, h=headline, b=body) explaining HOW the result happens`);
    lines.push(`5. cta — title (with one word for gradient highlight, default 'mentorship'), body, cta='Schedule a free demo' style action, url='patientpartner.com/demo'`);
  }
  return lines.join("\n");
}

export async function generateImagePostV2(opts: GenerateImageV2Opts): Promise<{
  post: ImagePostV2;
  cacheHits: { read: number; create: number };
}> {
  if (opts.format !== "image") throw new Error("generateImagePostV2 requires format='image'");
  console.log(`[claude:imageV2] starting · template=${opts.preselectedTemplate} · tone=${opts.preselectedTone ?? "—"} · category=${opts.category}`);
  // Single-template schema instead of the full discriminated union — keeps
  // Anthropic's compiled JSON-schema grammar small. The caller already knows
  // which template to fill, so the union adds no value here.
  const { data, usage } = await generateStructured({
    label: "imageV2",
    schema: imagePostSchemaFor(opts.preselectedTemplate),
    maxTokens: 4096,
    userMessage: buildV2UserMessage(opts),
  });
  return { post: data as ImagePostV2, cacheHits: cacheHitsOf(usage) };
}

export async function generateCarouselPostV2(ctx: GenerationContext): Promise<{
  post: CarouselPostV2;
  cacheHits: { read: number; create: number };
}> {
  if (ctx.format !== "carousel") throw new Error("generateCarouselPostV2 requires format='carousel'");
  console.log(`[claude:carouselV2] starting · category=${ctx.category}`);
  const { data, usage } = await generateStructured({
    label: "carouselV2",
    schema: CarouselPostV2Schema,
    maxTokens: 8192,
    userMessage: buildV2UserMessage(ctx, true),
  });
  return { post: data, cacheHits: cacheHitsOf(usage) };
}

// ─── Self-review pass ─────────────────────────────────
// Second Claude call that scores caption 0-100 for human-likeness and flags
// AI-sounding sentences. If score < 60, we trigger a rewrite (max 1 rewrite).

const ReviewResultSchema = z.object({
  originality_score: z.number().int().min(0).max(100),
  flagged_sentences: z
    .array(z.object({ sentence: z.string(), reason: z.string() }))
    .max(10),
  rewritten_caption: z.string().optional(),
});

export type ReviewResult = z.infer<typeof ReviewResultSchema>;

const REVIEW_SYSTEM = `You are a content editor reviewing LinkedIn posts for a pharma company. Score this post 0-100 for human-likeness.

FLAG any sentence that sounds AI-generated:
- Repetitive sentence structures ("In today's... In our... In the...")
- Generic transitions ("Moreover", "Furthermore", "At the end of the day")
- Overly balanced arguments (every positive has a matching negative)
- Formulaic CTAs ("Contact us to learn more", "Reach out today")
- Vague platitudes without specifics
- Parallel structure across paragraphs

If score < 60, REWRITE the flagged sentences with:
- More varied rhythm (mix 5-word and 25-word sentences)
- Specific, concrete examples
- Original phrasing — the way a smart human strategist would write it
- One unexpected angle or contrarian take

Return JSON: { originality_score, flagged_sentences: [{sentence, reason}], rewritten_caption? }`;

export async function reviewPost(caption: string): Promise<ReviewResult> {
  const resp = await client().messages.create({
    model: CLAUDE_MODEL,
    max_tokens: 3072,
    thinking: { type: "adaptive" },
    output_config: {
      effort: "medium",
      format: {
        type: "json_schema",
        name: "review_result",
        schema: {
          type: "object",
          properties: {
            originality_score: { type: "integer", minimum: 0, maximum: 100 },
            flagged_sentences: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  sentence: { type: "string" },
                  reason: { type: "string" },
                },
                required: ["sentence", "reason"],
                additionalProperties: false,
              },
            },
            rewritten_caption: { type: "string" },
          },
          required: ["originality_score", "flagged_sentences"],
          additionalProperties: false,
        },
      },
    },
    system: REVIEW_SYSTEM,
    messages: [{ role: "user", content: caption }],
  } as Anthropic.MessageCreateParamsNonStreaming);
  const textBlock = resp.content.find((b) => b.type === "text");
  if (!textBlock || textBlock.type !== "text") {
    return { originality_score: 50, flagged_sentences: [] };
  }
  try {
    return ReviewResultSchema.parse(JSON.parse(textBlock.text));
  } catch {
    return { originality_score: 50, flagged_sentences: [] };
  }
}

// ─── Regenerate with rejection feedback ───────────────
// Same signature as the generateX functions but accepts a rejectionFeedback
// that's passed through as volatile context (stays in messages, preserves cache).

export async function regeneratePost(
  ctx: GenerationContext & { rejectionFeedback: string }
): Promise<{ post: GeneratedPost; cacheHits: { read: number; create: number } }> {
  // The rejectionFeedback is part of GenerationContext already — buildUserMessage
  // appends it. Just route to the right generator by format.
  if (ctx.format === "image") {
    const out = await generateImagePost(ctx);
    return { post: out.post, cacheHits: out.cacheHits };
  }
  const out = await generateCarouselPost(ctx);
  return { post: out.post, cacheHits: out.cacheHits };
}

// ─── Zod → JSON Schema ──────────────────────────────────
// Zod 4 ships z.toJSONSchema() natively. The previous hand-rolled converter
// read schema._def.typeName which Zod 4 removed — every conversion silently
// returned {} → Claude rejected with 400 → buildOnePost failed in <1s →
// the orchestrator logged "0 posts generated" with no error. Use the native
// converter, which produces a fully spec-compliant JSON Schema.

function zodToJsonSchema(schema: z.ZodType): unknown {
  // Anthropic's output_config.format wants Draft 2020-12 with no $ref unwrapping.
  return z.toJSONSchema(schema, { target: "draft-2020-12" });
}
