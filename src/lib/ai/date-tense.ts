// ============================================================
// Live-date + tense lock shared by every SOP-writing prompt and the
// post-humanize proofreader. Real bug: a student who graduated in
// June 2026 was written as "I will graduate in June 2026" because the
// model had no idea what "now" was. Every prompt that writes or
// repairs SOP prose must carry the current date and this rule.
// ============================================================

/** e.g. "December 22, 2026" — server-local, en-US long form. */
export function currentDateString(now: Date = new Date()): string {
  return now.toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" });
}

/** The tense rule block injected into generation/proofread prompts. */
export function dateTenseRule(currentDate: string = currentDateString()): string {
  return `DATE & TENSE LOCK — today is ${currentDate}:
- Compare every education or employment end date against today's date before choosing verb tense.
- If an end date is in the past — OR the record shows all credits completed / a degree, class, rank or CGPA already awarded — write strictly in past tense ("I graduated in June 2026", "I completed my internship"), NEVER future tense ("I will graduate", "I am expected to complete").
- Use future or expected-completion phrasing ("Expected June 2027") ONLY when the date is genuinely after ${currentDate} AND the degree is still in progress.`;
}
