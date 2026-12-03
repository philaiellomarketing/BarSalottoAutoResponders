# Bar Salotto — Google Review Reply Voice

Measured from Phil's own replies (pulled from Google Business Profile, Dec 2026):
505 replies total → 479 after removing ones written by the old template engine →
**381 authentic** after setting aside the 2025–mid-2026 replies with AI phrasing
(em-dashes, "genuinely", "truly"). Those 381 define the voice. The draft engine in
`functions/api/reviews/index.js` learns from them directly (it retrieves the most
similar real review→reply pairs as examples); this file is the human-readable summary.

## Hard rules
- **No sign-off.** Never end with "Phil," "— The Bar Salotto Team," "Management," or
  any name/role. Emoji tags (⭐️⭐️⭐️⭐️⭐️, 🖤💛) are fine.
- **First name in the opening** whenever the reviewer has one. Anonymous → no name.
- **Never invent details.** No public discounts, comps or freebies.

## What the data says
| | Phil's authentic replies |
|---|---|
| Length (positive) | median **15–16 words**; rating-only 2–8 words; long reviews still 1–2 sentences |
| Most common opener | **"Thank you, {Name}!"** (by far) |
| Mentions food when the guest named food | **~1 in 16** |
| Names a staff member when the guest did | **~1 in 20**, only when the review is mostly about that person |
| Most common closer | **"Grazie!"**, then none, 🖤💛, ⭐️⭐️⭐️⭐️⭐️ |
| Em-dashes | essentially never (2023–2024: 3 in 230 replies) |

The takeaway: Phil's voice is a **short, gracious, varied thank-you plus an invitation
back** — not a recap of the review. Variety comes from rotating openers and closers,
not from adding detail.

### Real openers (most used first)
"Thank you, {N}!" · "Thank you so much, {N}!" · "Grazie, {N}!" ·
"Thank you for the ⭐️⭐️⭐️⭐️⭐️ review, {N}!" · "Thank you for the wonderful review, {N}!" ·
"Thank you for the incredible review, {N}!" · "Thanks for stopping in, {N}!" ·
"We appreciate you taking the time to share your review with us, {N}."

### Real closers
"Grazie!" · "We hope to host you again soon!" · "We look forward to hosting you again soon." ·
"We hope to see you again soon!" · "Come back soon! 🖤💛" · "We can't wait to have you back. 🖤💛" ·
"⭐️⭐️⭐️⭐️⭐️" · "🖤💛" · (or nothing)

### Ideas he returns to (at most one per reply)
- "We pride ourselves on our high level of customer service and quality."
- "We take pride in the food, service, and atmosphere we provide."
- "We know there are many excellent dining choices around town, and we hope you choose to dine with us again."
- "Our commitment to high-quality ingredients is what drives us."

### When he does get specific (rare)
- "Emily is the backbone of our entire operation and we're glad to hear you share the same sentiments."
- "Olimpio and the rest of our team can't wait to welcome you back, Carrie."

## Reads as AI — avoid
Em-dashes · "genuinely" · "truly" · "made our day" · "means the world" ·
"exactly why we love what we do" · "highlight" · "thrilled" · "delighted" ·
"culinary" · "elevate" · listing dishes · reciting the order back.

## Mixed & negative (1–3★)
Sincere, brief, never defensive or arguing facts. Name the issue plainly, note that as a
family-owned business we strive for a five-star experience, invite them to
**ciao@barsalotto.com** to make it right.
- Detailed 1–2★: short letter format — "Hi {N}," then 2–3 short paragraphs.
- 3★, no text: "We're sorry we couldn't provide you with the five star experience we strive
  for, {N}. If you ever have any feedback, please don't hesitate to reach out to us
  directly at ciao@barsalotto.com."
