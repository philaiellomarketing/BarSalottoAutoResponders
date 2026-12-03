/**
 * Cloudflare Pages Function — Bar Salotto Google reviews
 * POST /api/reviews
 *
 * Actions:
 *   list     → { answered, unanswered, meta }   (unanswered carry a quick draft + any cached AI draft)
 *   reply    → posts a reply to a review  { reviewName, comment }
 *   suggest  → AI draft in Phil's voice   { reviewId, reviewer, stars, comment, regenerate?, previous? }
 *   locations / set_location → pick which business location to read
 *
 * Draft engine (v2) — learns from Phil's own replies:
 *   1. `list` stores Phil's genuine past review→reply pairs in KV (bs:gbp:corpus),
 *      excluding replies written by the old template engine.
 *   2. `suggest` retrieves the ~8 most similar real pairs (same star band, similar
 *      length, same themes: staff shout-out, occasion, regulars, takeout…) and has
 *      Claude write the draft by example, with a length target taken from Phil's own
 *      numbers and a rotating opener/closer drawn from his real inventory.
 *   3. Drafts are cached per review in KV (bs:draft:v2:<reviewId>).
 *   Without an Anthropic key, `list` still returns a quick draft built from Phil's
 *   real opener/closer inventory.
 *
 * Required KV (BS_KV):
 *   bs:gbp:credentials = {"client_id","client_secret","refresh_token"}
 *   bs:anthropic:key   = Anthropic API key (optional bs:anthropic:model)
 */

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const ACCT_API  = 'https://mybusinessaccountmanagement.googleapis.com/v1';
const INFO_API  = 'https://mybusinessbusinessinformation.googleapis.com/v1';
const MB_V4     = 'https://mybusiness.googleapis.com/v4';

const ENGINE_VERSION = 'v2';
const CORPUS_KEY = 'bs:gbp:corpus';
const draftKey = id => `bs:draft:${ENGINE_VERSION}:${id}`;

export async function onRequestPost(context) {
  const { request, env } = context;
  const cors = corsHeaders(request);

  let body;
  try { body = await request.json(); }
  catch { return json({ error: 'invalid_json' }, 400, cors); }

  // AI draft — independent of Google Business Profile; needs only the Anthropic key.
  if (body.action === 'suggest') return handleSuggest(body, env, cors);

  const creds = await getCredentials(env);
  if (!creds) return json({ error: 'gbp_not_configured', fallback: true }, 503, cors);

  let token;
  try { token = await refreshAccessToken(creds); }
  catch (e) { return json({ error: 'token_refresh_failed', detail: e.message }, 502, cors); }

  if (body.action === 'locations') {
    try { return json({ locations: await listAllLocations(token) }, 200, cors); }
    catch (e) { return json({ error: 'locations_failed', detail: e.message }, 502, cors); }
  }
  if (body.action === 'set_location') {
    if (!body.locationPath) return json({ error: 'missing_location' }, 400, cors);
    if (env.BS_KV) await env.BS_KV.put('bs:gbp:location', body.locationPath);
    return json({ ok: true, locationPath: body.locationPath }, 200, cors);
  }

  let locationPath;
  try { locationPath = await resolveLocation(env, token); }
  catch (e) { return json({ error: 'location_lookup_failed', detail: e.message }, 502, cors); }

  switch (body.action) {
    case 'list':  return listReviews(token, locationPath, cors, env);
    case 'reply': return replyToReview(token, body.reviewName, body.comment, cors, env);
    default:      return json({ error: 'unknown_action' }, 400, cors);
  }
}

export async function onRequestOptions(context) {
  return new Response(null, { status: 204, headers: corsHeaders(context.request) });
}

// ── List ─────────────────────────────────────────────────────────────────────

async function listReviews(token, locationPath, cors, env) {
  const all = [];
  let pageToken = '';
  do {
    const url = `${MB_V4}/${locationPath}/reviews?pageSize=50` + (pageToken ? `&pageToken=${pageToken}` : '');
    const res = await gfetch(url, { headers: { Authorization: `Bearer ${token}` } });
    if (!res.ok) {
      const detail = await res.text();
      return json({ error: 'reviews_fetch_failed', status: res.status, detail }, res.status, cors);
    }
    const data = await res.json();
    (data.reviews || []).forEach(r => all.push(normalizeReview(r, locationPath)));
    pageToken = data.nextPageToken || '';
  } while (pageToken);

  const answered   = all.filter(r => r.ownerReply);
  const unanswered = all.filter(r => !r.ownerReply);

  // Phil's genuine replies are the style corpus for the draft engine.
  const corpus = answered.filter(isGenuine).map(r => ({
    id: r.reviewId, stars: r.stars, reviewer: r.reviewer,
    comment: r.comment || '', reply: r.ownerReply, t: r.createTime || '',
  }));
  if (env.BS_KV) {
    try { await env.BS_KV.put(CORPUS_KEY, JSON.stringify(corpus)); } catch {}
  }

  // Quick draft (no AI) + any cached AI draft, so the page can show drafts instantly.
  await Promise.all(unanswered.map(async r => {
    r.suggested = quickDraft(r);
    r.care = (r.stars || 5) <= 3;
    if (env.BS_KV) {
      try {
        const c = await env.BS_KV.get(draftKey(r.reviewId));
        if (c) r.aiDraft = JSON.parse(c);
      } catch {}
    }
  }));

  return json({
    answered, unanswered,
    meta: { total: all.length, answered: answered.length, unanswered: unanswered.length,
            locationPath, corpusSize: corpus.length, engine: ENGINE_VERSION },
  }, 200, cors);
}

// ── Suggest (AI draft in Phil's voice) ───────────────────────────────────────

async function handleSuggest(body, env, cors) {
  const apiKey = env.ANTHROPIC_API_KEY || (env.BS_KV && await env.BS_KV.get('bs:anthropic:key'));
  if (!apiKey) return json({ error: 'ai_not_configured' }, 503, cors);

  const review = {
    reviewId: body.reviewId || '', reviewer: body.reviewer || '',
    stars: body.stars == null ? null : Number(body.stars), comment: body.comment || '',
  };
  const isEval = !!body.excludeReviewId;

  if (review.reviewId && !body.regenerate && !isEval && env.BS_KV) {
    try {
      const c = await env.BS_KV.get(draftKey(review.reviewId));
      if (c) return json({ ok: true, cached: true, ...JSON.parse(c) }, 200, cors);
    } catch {}
  }

  let corpus = [];
  if (env.BS_KV) { try { corpus = JSON.parse(await env.BS_KV.get(CORPUS_KEY) || '[]'); } catch {} }
  if (Array.isArray(body.examples) && !corpus.length) corpus = body.examples; // legacy fallback
  if (isEval) corpus = corpus.filter(c => c.id !== body.excludeReviewId);

  try {
    const model = (env.BS_KV && await env.BS_KV.get('bs:anthropic:model')) || 'claude-opus-4-8';
    const seed = hash(review.reviewId + (body.regenerate ? ':' + Date.now() : ''));
    const exemplars = pickExemplars(review, corpus, seed);
    const out = await draftWithClaude(review, exemplars, apiKey, model, seed, body.previous || '');
    const record = { text: out.reply, confidence: out.confidence, detail: out.detail,
                     examples: exemplars.length, engine: ENGINE_VERSION };
    if (review.reviewId && !isEval && env.BS_KV) {
      try { await env.BS_KV.put(draftKey(review.reviewId), JSON.stringify(record), { expirationTtl: 86400 * 60 }); } catch {}
    }
    return json({ ok: true, ...record, exemplars: isEval ? exemplars : undefined }, 200, cors);
  } catch (e) {
    return json({ error: 'ai_failed', detail: e.message, fallback: quickDraft(review) }, 502, cors);
  }
}

// ── Voice guide (distilled from 479 of Phil's real replies) ──────────────────

const VOICE_GUIDE =
`You are Phil, manager of Bar Salotto — a family-owned Italian restaurant and pizza bar in Arlington Heights, IL — replying to a Google review.

You will be shown real replies Phil has written to similar reviews. Those examples ARE the voice. Match their length, warmth, word choice and rhythm. Your draft should be indistinguishable from one of them.

What Phil's own replies show (381 authentic replies, 2023 to today):
- They are SHORT. Median 15–16 words for a positive review. Rating-only reviews get 2–8 words ("Thank you, Mark!", "Grazie, Bianca! ⭐️⭐️⭐️⭐️⭐️", or just "⭐️⭐️⭐️⭐️⭐️"). Even long, glowing reviews usually get one or two sentences.
- First name in the opening almost every time. The most common opener by far is simply "Thank you, {Name}!" Others: "Thank you so much, {Name}!", "Grazie, {Name}!", "Thank you for the ⭐️⭐️⭐️⭐️⭐️ review, {Name}!", "Thank you for the wonderful review, {Name}!", "Thanks for stopping in, {Name}!", "We appreciate you taking the time to share your review with us, {Name}."
- Specifics are RARE. When a guest names dishes, Phil mentions food only about 1 time in 16. When a guest names a server, Phil names them about 1 time in 20, and only when the review is mostly about that person ("Emily is the backbone of our entire operation", "Olimpio and the rest of our team can't wait to welcome you back"). Most replies are a warm, varied thank-you plus an invitation back. He NEVER lists dishes and never recites the order back.
- Ideas he returns to (at most one per reply, often none): pride in the food, service and atmosphere ("We pride ourselves on our high level of customer service and quality"); family-owned business; high-quality, imported ingredients; thanks for stopping in or for taking the time to write; "We know there are many excellent dining choices around town, and we hope you choose to dine with us again."
- Closers rotate: "Grazie!", "We hope to host you again soon!", "We look forward to hosting you again soon.", "We hope to see you again soon!", "Come back soon! 🖤💛", "We can't wait to have you back. 🖤💛", or an emoji tag ⭐️⭐️⭐️⭐️⭐️ or 🖤💛 (the brand colors). Sometimes no closer.
- Tone: gracious, warm, confident, plain. A friendly owner, not a copywriter. Never gushing, never corporate.

Phil does NOT write like this (it reads as AI — never do it):
- No em-dashes (—). Use a period or comma instead.
- Never use: "genuinely", "truly", "made our day", "means the world", "exactly why we love what we do", "warmed our hearts", "highlight", "thrilled", "delighted", "that's what we're all about", "culinary", "elevate", "nothing short of", "it was our pleasure", "let's talk", "that's not who we are".
- Don't lean on "We're so glad you enjoyed your visit" — it is a crutch. Prefer Phil's simpler moves: thanks plus an invitation back.
- No rhetorical questions, semicolons, hashtags, or lists of menu items. No more than two exclamation points.

Mixed and negative reviews (1–3 stars):
- Sincere, brief, never defensive and never arguing facts in public. Name the actual issue in plain words, mention that as a family-owned business we strive for a five-star experience, and invite them to reach out at ciao@barsalotto.com so we can make it right.
- A detailed 1–2 star complaint may use Phil's short letter format: "Hi {Name}," then 2–3 short paragraphs. Keep it under about 70 words.
- NEVER name, blame or describe a staff member in a negative or mixed reply, even if the guest names them. Don't confirm or debate what happened. Don't list every complaint back to them.
- A 3-star rating with no text: one or two sentences — sorry we couldn't provide the five star experience we strive for, plus the email.

Hard rules:
- Never sign off with a name, a title, or "The Bar Salotto Team". (Emoji closers are fine.)
- Never offer discounts, comps or freebies publicly. Never promise specific actions about a named staff member.
- Never invent details that are not in the review. Never carry details over from the example replies.
- Use the guest's first name exactly as given (capitalize it properly). If the guest is anonymous, open without a name.
- If you mention a staff member, use the correct spelling: Cengiz (guests also write Gengiz/Gengis), Olimpio (Olympio), Abriella (Abviella), Shaan. Owners: Tommy and Emily. Events: Debbie. Manager: Phil.
- If you mention a dish, use the menu spelling: Wagyu-Veal Meatballs, Imported Burrata, Garlic Puffs, Butcher Board, Little Gem Caesar, La Salotto Chopped, Spicy Vodka, Classic Bolognese, Broccolini Pesto, Truffle Tortellacci, Grandma's Pie, Margherita, Florentine, The Salotto, Fig & Pig, Pepperoni (pan pizzas too), Tiramisu, Kiki Skillet, Espresso Martini, Bar Salotto Old Fashioned, Hugo Spritz, Negroni.`;

const REPLY_SCHEMA = {
  type: 'object',
  properties: {
    reply: { type: 'string', description: "The reply exactly as Phil would post it." },
    confidence: { type: 'integer', description: "1-10: how well this fits THIS review and sounds like Phil's examples." },
    detail_used: { type: 'string', description: "The one specific detail from the review the reply responds to, or empty string if none." },
  },
  required: ['reply', 'confidence', 'detail_used'],
  additionalProperties: false,
};

async function draftWithClaude(review, exemplars, apiKey, model, seed, previous) {
  const first = firstNameOf(review.reviewer);
  const b = band(review.stars);
  const target = lengthTarget(review);
  const opener = b === 'pos' ? fillName(pickWeighted(OPENERS, seed), first) : '';
  const closer = b === 'pos' ? pickWeighted(CLOSERS, seed >>> 3) : '';

  const ex = exemplars.map(e =>
    `<example>\nGuest (${e.stars ?? '?'}★): ${e.comment ? `"${clip(e.comment, 500)}"` : '(rating only, no text)'}\nPhil: "${e.reply}"\n</example>`
  ).join('\n');

  const user =
`Real replies Phil wrote to reviews similar to this one:

${ex || '(no examples available)'}

Write Phil's reply to this review:
<review stars="${review.stars ?? '?'}" guest_first_name="${first || '(anonymous)'}">
${review.comment ? clip(review.comment, 2500) : '(rating only, no text)'}
</review>

Target length: ${target}.
${opener ? `Opening to use unless it reads awkwardly: "${opener}"\n` : ''}${closer !== undefined && b === 'pos' ? `Closing: ${closer ? `"${closer}"` : 'none — end on the last sentence'}\n` : ''}${previous ? `Write a noticeably different reply from this earlier draft: "${previous}"\n` : ''}
Phil rarely references specifics (about 1 reply in 15). Only mention a dish or staff member if the review is clearly centered on it, and then in a few plain words. Otherwise write a warm, varied thank-you and invitation back, like most of the examples. No em-dashes.`;

  const call = async (content) => {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({
        model,
        max_tokens: 600,
        system: [{ type: 'text', text: VOICE_GUIDE, cache_control: { type: 'ephemeral' } }],
        messages: [{ role: 'user', content }],
        output_config: { format: { type: 'json_schema', schema: REPLY_SCHEMA } },
      }),
    });
    if (!res.ok) throw new Error('anthropic ' + res.status + ': ' + (await res.text()).slice(0, 200));
    const data = await res.json();
    if (data.stop_reason === 'refusal') throw new Error('model_refused');
    const raw = (data.content || []).filter(c => c.type === 'text').map(c => c.text).join('');
    try { return JSON.parse(raw); } catch { return { reply: raw, confidence: 5, detail_used: '' }; }
  };

  const exNames = [...new Set(exemplars.map(e => firstNameOf(e.reviewer)).filter(n => n && n !== first))];
  const problems = (reply) => {
    const p = [];
    const tell = reply.match(AI_TELLS);
    if (tell) p.push(`it uses "${tell[0]}", which Phil never writes`);
    if (/we'?re so glad you enjoyed/i.test(reply)) p.push('it leans on "We\'re so glad you enjoyed"');
    if (b !== 'pos') {
      const hits = (reply.match(new RegExp(STAFF_RE.source, 'gi')) || [])
        .filter(h => h.toLowerCase() !== (first || '').toLowerCase() && !/^phil$/i.test(h));
      if (hits.length) p.push(`it names a staff member (${hits[0]}) in a negative reply`);
    }
    for (const n of exNames) {
      if (new RegExp(`\\b${escapeRe(n)}\\b`).test(reply) && !new RegExp(`\\b${escapeRe(n)}\\b`, 'i').test(review.comment)) p.push(`it mentions ${n}, a name from another review`);
    }
    if (b === 'pos' && reply.split(/\s+/).length > 45) p.push('it is far longer than Phil writes');
    return p;
  };

  let parsed = await call(user);
  let reply = cleanReply(parsed.reply || '');
  let issues = problems(reply);
  if (issues.length) { // one automatic self-correction before Phil ever sees it
    parsed = await call(`${user}\n\nYour previous draft was: "${reply}"\nRewrite it: ${issues.join('; ')}.`);
    reply = cleanReply(parsed.reply || '');
    issues = problems(reply);
  }

  let confidence = Math.max(1, Math.min(10, parseInt(parsed.confidence, 10) || 5));
  if (issues.length) confidence = Math.min(confidence, 4);
  if ((review.stars || 5) <= 2) confidence = Math.min(confidence, 7);

  return { reply, confidence, detail: (parsed.detail_used || '').trim() };
}

// ── Exemplar retrieval ───────────────────────────────────────────────────────

const STAFF_RE = /\b(cengiz|gengiz|gengis|olimpio|olympio|abriella|abviella|shaan|kendall|abbie|brett|matt|debbie|emily|tommy|phil)\b/i;
const FOOD_RE  = /\b(pizza|pie|pasta|vodka|bolognese|meatballs?|salad|caesar|burrata|tiramisu|skillet|margherita|pepperoni|fig|garlic puffs?|calamari|sandwich|dessert|gnocchi|tortellacci|pesto|scampi|board)\b/;

function features(text, stars) {
  const t = (text || '').toLowerCase();
  const f = new Set();
  const w = t.split(/\s+/).filter(Boolean).length;
  f.add('len:' + (w === 0 ? 'none' : w < 15 ? 'short' : w < 60 ? 'med' : 'long'));
  if (STAFF_RE.test(t) || /\b(server|waiter|waitress|bartender|hostess|host)\b/.test(t)) f.add('staff');
  if (FOOD_RE.test(t)) f.add('food');
  if (/\b(cocktails?|drinks?|old fashioned|martini|negroni|spritz|wine|beer|bar)\b/.test(t)) f.add('drinks');
  if (/(birthday|anniversary|shower|wedding|rehearsal|graduation|celebrat|party|event|mother'?s day)/.test(t)) f.add('occasion');
  if (/\b(always|every time|go-to|go to spot|regulars?|weekly|our spot|keep coming|favorite|again and again)\b/.test(t)) f.add('regular');
  if (/\b(first time|first visit|finally tried|new spot)\b/.test(t)) f.add('first');
  if (/\b(visiting|in town|out of town|road trip|from [a-z]+ and)\b/.test(t)) f.add('visiting');
  if (/\b(take ?out|pick ?up|carry ?out|delivery|catering|ordered online|to go)\b/.test(t)) f.add('takeout');
  if (/\b(atmosphere|vibe|ambiance|ambience|decor|music|space|cozy)\b/.test(t)) f.add('vibe');
  if (/\b(kids|family|children|daughter|son|parents|mom|dad)\b/.test(t)) f.add('family');
  if (/\b(price|prices|overpriced|expensive|pricey|value)\b|\$/.test(t)) f.add('price');
  if (/\b(wait|waited|slow|rude|cold|forgot|never checked|loud|noise|noisy|disappoint)/.test(t)) f.add('complaint');
  f.add('band:' + band(stars));
  return f;
}

function pickExemplars(review, corpus, seed) {
  if (!corpus.length) return [];
  const tf = features(review.comment, review.stars);
  const tTok = new Set(tokenize(review.comment));
  const tb = band(review.stars);
  const noText = !(review.comment || '').trim();
  const byTime = [...corpus].sort((a, b) => (a.t || '').localeCompare(b.t || ''));
  const rank = new Map(byTime.map((c, i) => [c.id, i / Math.max(1, byTime.length - 1)]));

  const scored = corpus.map(c => {
    const cf = features(c.comment, c.stars);
    let s = 0;
    const cb = band(c.stars);
    if (cb === tb) s += 4; else if (tb !== 'pos' && cb !== 'pos') s += 1.5;
    if (noText !== !(c.comment || '').trim()) s -= 3;
    for (const k of tf) if (!k.startsWith('band:')) { if (cf.has(k)) s += k.startsWith('len:') ? 1.5 : 1; }
    const cTok = tokenize(c.comment);
    if (tTok.size && cTok.length) {
      let inter = 0; for (const w of cTok) if (tTok.has(w)) inter++;
      s += 4 * inter / (tTok.size + cTok.length - inter);
    }
    s += 0.5 * (rank.get(c.id) || 0); // slight preference for recent replies
    if (AI_TELLS.test(c.reply)) s -= 3;  // the em-dash / "genuinely" era is not Phil's own voice
    if (band(c.stars) === 'pos' && c.reply.split(/\s+/).length > 45) s -= 1.5;
    return { c, s };
  }).sort((a, b) => b.s - a.s);

  const picked = [];
  const seenStarts = new Set();
  for (const { c } of scored) {
    const start = c.reply.split(/\s+/).slice(0, 4).join(' ').toLowerCase();
    if (seenStarts.has(start) && picked.length >= 3) continue; // keep openers varied
    picked.push(c); seenStarts.add(start);
    if (picked.length >= 6) break;
  }
  // Two seeded picks from Phil's recent same-band replies, for variety.
  const pool = byTime.filter(c => band(c.stars) === tb && !picked.includes(c) && !AI_TELLS.test(c.reply)
    && (noText === !(c.comment || '').trim()));
  for (let i = 0; i < 2 && pool.length; i++) picked.push(pool.splice((seed >>> (i * 5)) % pool.length, 1)[0]);
  return picked.map(c => ({ id: c.id, stars: c.stars, reviewer: c.reviewer, comment: c.comment, reply: c.reply }));
}

function lengthTarget(review) {
  const b = band(review.stars);
  const w = (review.comment || '').split(/\s+/).filter(Boolean).length;
  if (b === 'neg') return w > 60 ? '40–90 words (letter format "Hi {Name}," is fine)' : '25–55 words';
  if (b === 'neu') return w === 0 ? '15–30 words' : '20–45 words';
  if (w === 0) return '2–10 words';
  if (w < 15) return '6–20 words';
  if (w < 60) return '10–28 words';
  return '15–40 words';
}

// Phrasing Phil never used before 2025 and that reads as AI.
const AI_TELLS = /—|\bgenuinely\b|\btruly\b|made our day|means the world|exactly why we (?:love|do)|warmed (?:all of )?our hearts|\bhighlight\b|\bthrilled\b|\bdelighted\b|\bculinary\b|\belevate|let['’]?s talk|that['’]?s not who we are/i;

// Phil's real opener / closer inventory for positive reviews, weighted by how often he uses each.
const OPENERS = [
  ['Thank you, {N}!', 30], ['Thank you so much, {N}!', 8], ['Grazie, {N}!', 8],
  ['Thank you for the ⭐️⭐️⭐️⭐️⭐️ review, {N}!', 8], ['Thank you for the wonderful review, {N}!', 5],
  ['Thank you for the incredible review, {N}!', 4], ['Thank you for the kind words, {N}!', 3],
  ['Thanks for stopping in, {N}!', 3], ['Thank you for the review, {N}!', 3],
  ['We appreciate you taking the time to share your review with us, {N}.', 3],
];
const CLOSERS = [
  ['Grazie!', 24], ['', 24], ['⭐️⭐️⭐️⭐️⭐️', 6], ['🖤💛', 7],
  ['We hope to host you again soon!', 5], ['We look forward to hosting you again soon.', 5],
  ['We hope to see you again soon!', 5], ['Come back soon! 🖤💛', 3],
  ["We can't wait to have you back. 🖤💛", 3], ['We hope you choose to dine with us again soon!', 3],
];
const MIDDLES = [
  'We pride ourselves on our high level of customer service and quality.',
  'We take pride in the food, service, and atmosphere we provide.',
  'We know there are many excellent dining choices around town, and we hope you choose to dine with us again.',
  'Our commitment to high-quality ingredients is what drives us.',
];

// ── Quick draft (no AI) from Phil's real inventory ───────────────────────────

function quickDraft(review) {
  const first = firstNameOf(review.reviewer);
  const b = band(review.stars);
  const seed = hash(review.reviewId || review.comment || review.reviewer || 'x');
  const text = (review.comment || '').trim();
  const words = text.split(/\s+/).filter(Boolean).length;
  const N = s => fillName(s, first);

  if (b === 'neg') {
    return `Hi ${first || 'there'},\n\nWe're very sorry to hear about your experience. As a family-owned business we take every guest's visit seriously, and this isn't the five star experience we strive for. Please email us at ciao@barsalotto.com — we'd love to understand what happened and make it right.`;
  }
  if (b === 'neu') {
    return text
      ? N(`Thank you for the honest feedback, {N}. We're sorry your visit wasn't the five star experience we strive for — please reach out to us at ciao@barsalotto.com so we can make it right. Grazie!`)
      : N(`We're sorry we couldn't provide you with the five star experience we strive for, {N}. If you ever have any feedback, please don't hesitate to reach out to us directly at ciao@barsalotto.com.`);
  }
  const opener = N(pickWeighted(OPENERS, seed));
  if (!words) return seed % 3 === 0 ? `${opener} ⭐️⭐️⭐️⭐️⭐️` : opener;
  const closer = pickWeighted(CLOSERS, seed >>> 3);
  const staff = (text.match(STAFF_RE) || [])[0];
  let middle = '';
  if (staff && words < 25 && seed % 4 === 0) middle = `${fixStaff(staff)} and the rest of our team can't wait to welcome you back.`;
  else if (words >= 40 && seed % 3 === 0) middle = MIDDLES[(seed >>> 6) % MIDDLES.length];
  return [opener, middle, closer].filter(Boolean).join(' ');
}

function fixStaff(n) {
  const k = n.toLowerCase();
  if (/^(gengiz|gengis|cengiz)$/.test(k)) return 'Cengiz';
  if (k === 'olympio' || k === 'olimpio') return 'Olimpio';
  if (k === 'abviella' || k === 'abriella') return 'Abriella';
  return n.charAt(0).toUpperCase() + n.slice(1).toLowerCase();
}

// ── Helpers: text ────────────────────────────────────────────────────────────

// Replies written by the old (v1) template engine — never learn from these.
const ENGINE_WRITTEN = /\b(were|was) a highlight\b|pass your kind words along|so glad you enjoyed your visit to Bar Salotto|so glad we could be part of your|isn't the standard we hold ourselves to|We've noted your feedback and would love the chance|pending on Google/i;
function isGenuine(r) { return !!r.ownerReply && !ENGINE_WRITTEN.test(r.ownerReply); }

const STOP = new Set(('the a an and or but for to of in on at is was were are be been have has had ' +
  'we our you your i it this that they them so very really just with my me as also got out their there ' +
  'here what when from than then too not no yes will would can could about into over great good place food').split(/\s+/));
function tokenize(s) {
  return [...new Set(String(s || '').toLowerCase().replace(/[^a-z\s]/g, ' ').split(/\s+/)
    .filter(w => w.length > 2 && !STOP.has(w)))];
}
function firstNameOf(n) {
  if (!n || /^a google user$/i.test(n)) return '';
  const f = n.trim().split(/\s+/)[0];
  if (!/[a-z]/i.test(f) || f.length < 2) return '';
  return f.charAt(0).toUpperCase() + f.slice(1).toLowerCase();
}
function band(stars) {
  if (stars == null) return 'pos';
  if (stars >= 4) return 'pos';
  if (stars === 3) return 'neu';
  return 'neg';
}
function cleanReply(t) {
  return String(t || '').trim()
    .replace(/^["“]|["”]$/g, '')
    .replace(/\n+\s*(?:—\s*)?(?:phil|the bar salotto team|bar salotto team|management)\s*$/i, '')
    .trim();
}
// "Thank you, {N}!" → "Thank you, Mark!"  or, for an anonymous guest, "Thank you!"
function fillName(s, first) {
  if (first) return s.replace(/\{N\}/g, first);
  return s.replace(/,\s*\{N\}/g, '').replace(/\{N\},?\s*/g, '').replace(/\s{2,}/g, ' ').trim();
}
function clip(s, n) { s = String(s || ''); return s.length > n ? s.slice(0, n) + '…' : s; }
function escapeRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
function hash(s) { let h = 2166136261; for (const ch of String(s)) { h ^= ch.charCodeAt(0); h = Math.imul(h, 16777619); } return h >>> 0; }
function pickWeighted(list, seed) {
  const total = list.reduce((a, [, w]) => a + w, 0);
  let r = seed % total;
  for (const [v, w] of list) { if (r < w) return v; r -= w; }
  return list[0][0];
}

// ── Locations ────────────────────────────────────────────────────────────────

async function listAllLocations(token) {
  const out = [];
  const acctRes = await fetch(`${ACCT_API}/accounts`, { headers: { Authorization: `Bearer ${token}` } });
  if (!acctRes.ok) throw new Error(`accounts ${acctRes.status}: ${await acctRes.text()}`);
  const accounts = (await acctRes.json()).accounts || [];
  for (const acct of accounts) {
    const accountId = acct.name.split('/')[1];
    let pageToken = '';
    do {
      const url = `${INFO_API}/accounts/${accountId}/locations?readMask=name,title,storefrontAddress&pageSize=100`
        + (pageToken ? `&pageToken=${pageToken}` : '');
      const locRes = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
      if (!locRes.ok) break;
      const data = await locRes.json();
      for (const loc of (data.locations || [])) {
        const locId = loc.name.split('/').pop();
        const addr = loc.storefrontAddress
          ? [loc.storefrontAddress.locality, loc.storefrontAddress.administrativeArea].filter(Boolean).join(', ')
          : '';
        out.push({ path: `accounts/${accountId}/locations/${locId}`, title: loc.title || '(unnamed location)',
                   address: addr, account: acct.accountName || accountId });
      }
      pageToken = data.nextPageToken || '';
    } while (pageToken);
  }
  return out;
}

// ── Reply ────────────────────────────────────────────────────────────────────

async function replyToReview(token, reviewName, comment, cors, env) {
  if (!reviewName || !comment) return json({ error: 'missing_fields', need: ['reviewName', 'comment'] }, 400, cors);
  const res = await gfetch(`${MB_V4}/${reviewName}/reply`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ comment }),
  });
  if (!res.ok) {
    const detail = await res.text();
    const msg = res.status === 503
      ? 'Google is temporarily busy (503). We retried automatically — please try posting again in a moment.'
      : `reply_failed (${res.status})`;
    return json({ error: 'reply_failed', status: res.status, message: msg, detail }, res.status, cors);
  }
  if (env && env.BS_KV) { try { await env.BS_KV.delete(draftKey(reviewName.split('/').pop())); } catch {} }
  return json({ ok: true }, 200, cors);
}

// ── Helpers: Google ──────────────────────────────────────────────────────────

// Google's My Business v4 API intermittently returns 503/429/5xx under load.
async function gfetch(url, opts = {}, tries = 4) {
  let last;
  for (let i = 0; i < tries; i++) {
    last = await fetch(url, opts);
    if (last.status !== 503 && last.status !== 429 && last.status < 500) return last;
    if (i < tries - 1) await new Promise(r => setTimeout(r, 400 * Math.pow(2, i)));
  }
  return last;
}

const STAR_MAP = { ONE: 1, TWO: 2, THREE: 3, FOUR: 4, FIVE: 5 };

function normalizeReview(r, locationPath) {
  return {
    reviewName: `${locationPath}/reviews/${r.reviewId}`,
    reviewId:   r.reviewId,
    reviewer:   r.reviewer?.displayName || 'A Google user',
    stars:      STAR_MAP[r.starRating] || null,
    comment:    r.comment || '',
    createTime: r.createTime,
    ownerReply: r.reviewReply ? r.reviewReply.comment : null,
  };
}

async function getCredentials(env) {
  if (!env.BS_KV) return null;
  try {
    const raw = await env.BS_KV.get('bs:gbp:credentials');
    return raw ? JSON.parse(raw) : null;
  } catch { return null; }
}

async function resolveLocation(env, token) {
  if (env.BS_KV) {
    const cached = await env.BS_KV.get('bs:gbp:location');
    if (cached) return cached;
  }
  const acctRes = await fetch(`${ACCT_API}/accounts`, { headers: { Authorization: `Bearer ${token}` } });
  if (!acctRes.ok) throw new Error(`accounts ${acctRes.status}: ${await acctRes.text()}`);
  const accounts = (await acctRes.json()).accounts || [];
  if (!accounts.length) throw new Error('no_accounts');
  const accountId = accounts[0].name.split('/')[1];
  const locRes = await fetch(`${INFO_API}/accounts/${accountId}/locations?readMask=name,title&pageSize=10`,
    { headers: { Authorization: `Bearer ${token}` } });
  if (!locRes.ok) throw new Error(`locations ${locRes.status}: ${await locRes.text()}`);
  const locations = (await locRes.json()).locations || [];
  if (!locations.length) throw new Error('no_locations');
  const path = `accounts/${accountId}/locations/${locations[0].name.split('/').pop()}`;
  if (env.BS_KV) await env.BS_KV.put('bs:gbp:location', path, { expirationTtl: 86400 });
  return path;
}

async function refreshAccessToken({ client_id, client_secret, refresh_token }) {
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'refresh_token', client_id, client_secret, refresh_token }),
  });
  if (!res.ok) throw new Error(await res.text());
  return (await res.json()).access_token;
}

function corsHeaders(request) {
  const origin = request.headers.get('Origin') || '';
  const allowed = ['https://barsalottoautoresponders.pages.dev', 'http://localhost', 'http://127.0.0.1'];
  return {
    'Access-Control-Allow-Origin': allowed.includes(origin) ? origin : allowed[0],
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  };
}

function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', ...extra } });
}
