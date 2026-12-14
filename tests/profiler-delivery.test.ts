// ============================================================
// Smart Profiler — 1-click student delivery (WhatsApp + email).
// fetch + DB + OpenAI mocked — zero live network calls.
// Run: NODE_OPTIONS="--import ./tests/mysql2-mock-preload.mjs" npx tsx tests/profiler-delivery.test.ts
// ============================================================
import assert from "node:assert/strict";
import { createHash } from "crypto";
import { NextRequest } from "next/server";

import { POST as sendIntake } from "../src/app/api/profiler/profiles/[id]/send-intake/route";
import { GET as getProfile, PATCH as patchProfile } from "../src/app/api/profiler/profiles/[id]/route";
import { POST as mergeDocuments } from "../src/app/api/profiler/profiles/[id]/merge-documents/route";
import { PUT as putWhatsAppSettings } from "../src/app/api/settings/whatsapp/route";
import { createProfilerProfile, getProfilerProfile, updateProfilerIntake, updateProfilerProfile } from "../src/lib/profiler/profiler-store";
import { computeEnglishCalibration } from "../src/lib/profiler/ielts-calibration";
import { getOpenAIClient } from "../src/lib/ai/openai-client";
import { readAutopilot } from "../src/lib/profiler/autopilot-state";
import {
  normalizeWhatsAppPhone, sendWhatsAppIntakeLink, sendEmailIntakeLink, getDeliveryConfigStatus, DeliveryInputError,
} from "../src/lib/profiler/student-delivery";

let pass = 0, fail = 0;
async function check(name: string, fn: () => void | Promise<void>) {
  try { await fn(); pass++; console.log(`PASS  ${name}`); }
  catch (e: any) { fail++; console.log(`FAIL  ${name}: ${e?.stack ?? e}`); }
}

const now = Date.now();
const COUNSELOR = { id: "c-1", email: "kai@dvivid.test", name: "Kai Counselor", role: "CONSULTANT", organization_id: null, is_active: 1 };
const TOKEN = "9".repeat(64);
const tokenHash = (t: string) => createHash("sha256").update(t).digest("hex");
function seedDb() {
  globalThis.__MOCK_DB = {
    consultants: { [COUNSELOR.id]: { ...COUNSELOR, password_hash: "x", created_at: new Date(), updated_at: new Date() } },
    sessionRows: {
      [tokenHash(TOKEN)]: {
        session_id: "sess-dl", expires_at: new Date(now + 3600_000),
        consultant_id: COUNSELOR.id, email: COUNSELOR.email, name: COUNSELOR.name,
        role: COUNSELOR.role, organization_id: null, is_active: 1,
      },
    },
    profilerProfiles: {},
  } as any;
}
const req = (path: string, init: RequestInit = {}) => new NextRequest(`https://sop.adelphostech.com${path}`, init);
const authed = (init: RequestInit = {}) => ({ ...init, headers: { ...(init.headers || {}), cookie: `dvivid_session=${TOKEN}` } });
const idp = (id: string) => ({ params: Promise.resolve({ id }) });
const jsonBody = (b: any, method = "POST"): RequestInit => ({ method, headers: { "content-type": "application/json" }, body: JSON.stringify(b) });

// ---------- fetch mock ----------
type Call = { url: string; init: any; body: any };
let fetchCalls: Call[] = [];
let fetchHandler: (url: string, init: any) => { status: number; json: any } = () => ({ status: 200, json: {} });
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: any, init: any = {}) => {
  const url = String(input?.url ?? input);
  let body: any = init?.body;
  if (typeof body === "string") { try { body = JSON.parse(body); } catch { body = Object.fromEntries(new URLSearchParams(body)); } }
  fetchCalls.push({ url, init, body });
  const r = fetchHandler(url, init);
  return new Response(JSON.stringify(r.json), { status: r.status, headers: { "content-type": "application/json" } });
}) as any;
const okProviders = (url: string) => url.includes("graph.facebook.com") ? { status: 200, json: { messages: [{ id: "wamid.TEST1" }] } }
  : url.includes("api.twilio.com") ? { status: 201, json: { sid: "SM123" } }
  : url.includes("api.resend.com") ? { status: 200, json: { id: "email-1" } }
  : { status: 404, json: {} };

const ENV_KEYS = ["WHATSAPP_PROVIDER", "WHATSAPP_ACCESS_TOKEN", "WHATSAPP_PHONE_NUMBER_ID", "WHATSAPP_API_VERSION", "WHATSAPP_TEMPLATE_INITIAL",
  "WHATSAPP_TEMPLATE_REMINDER", "WHATSAPP_TEMPLATE_LANG", "WHATSAPP_DEFAULT_COUNTRY_CODE", "TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN",
  "TWILIO_WHATSAPP_FROM", "TWILIO_WHATSAPP_CONTENT_SID_INITIAL", "TWILIO_WHATSAPP_CONTENT_SID_REMINDER", "RESEND_API_KEY", "EMAIL_FROM"];
function resetEnv(extra: Record<string, string> = {}) {
  for (const k of ENV_KEYS) delete process.env[k];
  Object.assign(process.env, extra);
}
const META_ENV = { WHATSAPP_ACCESS_TOKEN: "meta-secret-token", WHATSAPP_PHONE_NUMBER_ID: "1112223334" };
const EMAIL_ENV = { RESEND_API_KEY: "re_secret", EMAIL_FROM: "D-Vivid <sop@adelphostech.com>" };

const newProfile = (over: any = {}) => createProfilerProfile({
  createdByConsultantId: COUNSELOR.id,
  candidateName: "Priya Sharma",
  targetProgram: "MEng",
  profile: { name: "Priya Sharma", email: "priya@example.com", phone: "98765 43210", education: [], conflicts: [], fileResults: [], ...over },
  brief: { executiveSummary: "s", strengths: [], gapsAndRisks: [], recommendedSopAngle: { openingHook: "h", narrativeArc: "a", careerGoals: "g" } },
  englishCalibration: computeEnglishCalibration({}),
  questions: [{ id: "q1", prompt: "Why this program?", helperText: null, category: "Program Fit", source: "ai", required: true }],
});

async function main() {
  seedDb();
  process.env.OPENAI_API_KEY = "test-key";

  await check("normalizeWhatsAppPhone: India default, international, invalid → plain-English error", () => {
    resetEnv();
    assert.equal(normalizeWhatsAppPhone("9876543210"), "+919876543210");
    assert.equal(normalizeWhatsAppPhone("98765-43210"), "+919876543210");
    assert.equal(normalizeWhatsAppPhone("098765 43210"), "+919876543210");
    assert.equal(normalizeWhatsAppPhone("919876543210"), "+919876543210");
    assert.equal(normalizeWhatsAppPhone("+1 (415) 555-0100"), "+14155550100");
    assert.equal(normalizeWhatsAppPhone("0044 20 7946 0958"), "+442079460958");
    process.env.WHATSAPP_DEFAULT_COUNTRY_CODE = "61";
    assert.equal(normalizeWhatsAppPhone("4123456789"), "+614123456789");
    resetEnv();
    for (const bad of ["call me", "12345", "", "+0123456789", "98765abc10"]) {
      assert.throws(() => normalizeWhatsAppPhone(bad), DeliveryInputError, bad);
    }
  });

  await check("Meta Cloud API: v27.0 template payload for initial + reminder, [firstName, intakeUrl]", async () => {
    resetEnv(META_ENV);
    fetchCalls = []; fetchHandler = okProviders;
    const r1 = await sendWhatsAppIntakeLink({ to: "+919876543210", studentFirstName: "Priya", intakeUrl: "https://sop.adelphostech.com/intake/abc", purpose: "initial" });
    const r2 = await sendWhatsAppIntakeLink({ to: "+919876543210", studentFirstName: "Priya", intakeUrl: "https://sop.adelphostech.com/intake/abc", purpose: "reminder" });
    assert.ok(r1.ok && r2.ok);
    assert.equal(r1.messageId, "wamid.TEST1");
    const [a, b] = fetchCalls;
    assert.equal(a.url, "https://graph.facebook.com/v27.0/1112223334/messages");
    assert.equal(a.init.headers.Authorization, "Bearer meta-secret-token");
    assert.equal(a.body.messaging_product, "whatsapp");
    assert.equal(a.body.to, "919876543210");
    assert.equal(a.body.type, "template");
    assert.equal(a.body.template.name, "dvivid_sop_intake_link");
    assert.equal(a.body.template.language.code, "en");
    assert.deepEqual(a.body.template.components[0].parameters, [
      { type: "text", text: "Priya" }, { type: "text", text: "https://sop.adelphostech.com/intake/abc" },
    ]);
    assert.equal(b.body.template.name, "dvivid_sop_followup_reminder");
    // provider error surfaces cleanly
    fetchHandler = () => ({ status: 400, json: { error: { message: "Template name does not exist in the translation" } } });
    const bad = await sendWhatsAppIntakeLink({ to: "+919876543210", studentFirstName: "Priya", intakeUrl: "u", purpose: "initial" });
    assert.equal(bad.ok, false);
    assert.match(bad.error!, /Template name does not exist/);
  });

  await check("Twilio: Basic auth, whatsapp: addresses, ContentSid + variables", async () => {
    resetEnv({
      WHATSAPP_PROVIDER: "twilio", TWILIO_ACCOUNT_SID: "AC123", TWILIO_AUTH_TOKEN: "tw-secret",
      TWILIO_WHATSAPP_FROM: "+14155238886", TWILIO_WHATSAPP_CONTENT_SID_INITIAL: "HXinit", TWILIO_WHATSAPP_CONTENT_SID_REMINDER: "HXrem",
    });
    fetchCalls = []; fetchHandler = okProviders;
    const r = await sendWhatsAppIntakeLink({ to: "+14155550100", studentFirstName: "Sam", intakeUrl: "https://x/intake/t", purpose: "reminder" });
    assert.ok(r.ok);
    assert.equal(r.messageId, "SM123");
    const c = fetchCalls[0];
    assert.equal(c.url, "https://api.twilio.com/2010-04-01/Accounts/AC123/Messages.json");
    assert.equal(c.init.headers.Authorization, `Basic ${Buffer.from("AC123:tw-secret").toString("base64")}`);
    assert.equal(c.body.To, "whatsapp:+14155550100");
    assert.equal(c.body.From, "whatsapp:+14155238886");
    assert.equal(c.body.ContentSid, "HXrem");
    assert.deepEqual(JSON.parse(c.body.ContentVariables), { "1": "Sam", "2": "https://x/intake/t" });
  });

  await check("config status never leaks secrets", () => {
    resetEnv({ ...META_ENV, ...EMAIL_ENV });
    const c = getDeliveryConfigStatus();
    assert.deepEqual(c, { whatsappConfigured: true, whatsappProvider: "meta", emailConfigured: true });
    assert.ok(!JSON.stringify(c).includes("secret"));
    resetEnv();
    assert.deepEqual(getDeliveryConfigStatus(), { whatsappConfigured: false, whatsappProvider: null, emailConfigured: false });
  });

  await check("Resend email: polite HTML + text with button link", async () => {
    resetEnv(EMAIL_ENV);
    fetchCalls = []; fetchHandler = okProviders;
    const r = await sendEmailIntakeLink({ to: "priya@example.com", studentFirstName: "Priya", intakeUrl: "https://sop.adelphostech.com/intake/abc", purpose: "initial" });
    assert.ok(r.ok);
    const c = fetchCalls[0];
    assert.equal(c.url, "https://api.resend.com/emails");
    assert.equal(c.init.headers.Authorization, "Bearer re_secret");
    assert.deepEqual(c.body.to, ["priya@example.com"]);
    assert.match(c.body.html, /Hi Priya/);
    assert.match(c.body.html, /href="https:\/\/sop\.adelphostech\.com\/intake\/abc"/);
    assert.match(c.body.text, /https:\/\/sop\.adelphostech\.com\/intake\/abc/);
  });

  await check("send-intake rejects unauthenticated callers (401)", async () => {
    const res = await sendIntake(req("/api/profiler/profiles/x/send-intake", jsonBody({})), idp("x"));
    assert.equal(res.status, 401);
  });

  await check("send-intake: auto-creates link, defaults phone from profile, WhatsApp only (no email when sendEmail false)", async () => {
    resetEnv({ ...META_ENV, ...EMAIL_ENV });
    fetchCalls = []; fetchHandler = okProviders;
    const p = await newProfile();
    assert.equal(p.status, "DRAFT");
    assert.equal(p.intakeToken, null);
    const res = await sendIntake(req(`/api/profiler/profiles/${p.id}/send-intake`, authed(jsonBody({ sendEmail: false }))), idp(p.id));
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.ok, true);
    const saved = await getProfilerProfile(p.id);
    assert.equal(saved!.status, "AWAITING_STUDENT", "link opened automatically");
    assert.ok(saved!.intakeToken);
    assert.equal(data.intakeUrl, `https://sop.adelphostech.com/intake/${saved!.intakeToken}`);
    assert.equal(fetchCalls.length, 1);
    assert.ok(fetchCalls[0].url.includes("graph.facebook.com"), "no Resend call");
    assert.equal(fetchCalls[0].body.to, "919876543210", "extracted phone normalised");
    assert.equal(fetchCalls[0].body.template.components[0].parameters[1].text, data.intakeUrl);
    const wa = readAutopilot(saved!).delivery!.whatsapp!;
    assert.equal(wa.status, "sent");
    assert.equal(wa.to, "+919876543210");
    assert.equal(wa.provider, "meta");
    assert.equal(wa.messageId, "wamid.TEST1");
    assert.ok(wa.sentAt);
    assert.equal(wa.reminderCount, 0);
    assert.equal(readAutopilot(saved!).delivery!.email, undefined);
    assert.equal(saved!.profile.phone, "98765 43210", "extracted phone untouched when not edited");

    // GET exposes deliveryConfig (booleans only)
    const g = await (await getProfile(req(`/api/profiler/profiles/${p.id}`, authed()), idp(p.id))).json();
    assert.deepEqual(g.deliveryConfig, { whatsappConfigured: true, whatsappProvider: "meta", emailConfigured: true });
  });

  await check("send-intake: 60-second WhatsApp cooldown → 429, then reminder increments count", async () => {
    resetEnv(META_ENV);
    fetchCalls = []; fetchHandler = okProviders;
    const p = await newProfile();
    const first = await sendIntake(req(`/api/profiler/profiles/${p.id}/send-intake`, authed(jsonBody({}))), idp(p.id));
    assert.equal(first.status, 200);
    const tokenAfterFirst = (await getProfilerProfile(p.id))!.intakeToken;
    const dup = await sendIntake(req(`/api/profiler/profiles/${p.id}/send-intake`, authed(jsonBody({ mode: "reminder" }))), idp(p.id));
    assert.equal(dup.status, 429);
    assert.equal((await dup.json()).error, "Already sent a moment ago — please wait 1 minute before resending.");
    assert.equal(fetchCalls.length, 1, "no second WhatsApp call");
    // age the last send past the cooldown
    const rec = (await getProfilerProfile(p.id))!;
    const ap = readAutopilot(rec);
    ap.delivery!.whatsapp!.sentAt = new Date(Date.now() - 61_000).toISOString();
    await updateProfilerProfile(p.id, { profile: { ...rec.profile, autopilot: ap } });
    const rem = await sendIntake(req(`/api/profiler/profiles/${p.id}/send-intake`, authed(jsonBody({ mode: "reminder" }))), idp(p.id));
    assert.equal(rem.status, 200);
    assert.equal(fetchCalls[1].body.template.name, "dvivid_sop_followup_reminder");
    const after = (await getProfilerProfile(p.id))!;
    const wa = readAutopilot(after).delivery!.whatsapp!;
    assert.equal(wa.reminderCount, 1);
    assert.ok(wa.lastReminderAt);
    assert.equal(after.intakeToken, tokenAfterFirst, "reminder reuses the live link");
  });

  await check("send-intake: WhatsApp + email — email failure returns partial success transparently; edited contacts saved", async () => {
    resetEnv({ ...META_ENV, ...EMAIL_ENV });
    fetchCalls = [];
    fetchHandler = (url) => url.includes("api.resend.com") ? { status: 422, json: { message: "The from domain is not verified." } } : okProviders(url);
    const p = await newProfile();
    const res = await sendIntake(req(`/api/profiler/profiles/${p.id}/send-intake`, authed(jsonBody({
      sendEmail: true, phone: "+1 (415) 555-0100", email: "priya.new@example.com",
    }))), idp(p.id));
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.ok, true);
    assert.equal(data.partial, true);
    assert.match(data.error, /Email: The from domain is not verified/);
    assert.equal(data.results.whatsapp.ok, true);
    assert.equal(data.results.email.ok, false);
    const saved = (await getProfilerProfile(p.id))!;
    const d = readAutopilot(saved).delivery!;
    assert.equal(d.whatsapp!.status, "sent");
    assert.equal(d.email!.status, "failed");
    assert.equal(d.email!.to, "priya.new@example.com");
    assert.equal(saved.profile.phone, "+14155550100", "edited phone saved back normalised");
    assert.equal(saved.profile.email, "priya.new@example.com");
    // email success path
    fetchCalls = []; fetchHandler = okProviders;
    const p2 = await newProfile();
    const ok = await (await sendIntake(req(`/api/profiler/profiles/${p2.id}/send-intake`, authed(jsonBody({ sendEmail: true }))), idp(p2.id))).json();
    assert.equal(ok.partial, false);
    assert.equal(fetchCalls.length, 2);
    assert.equal(readAutopilot((await getProfilerProfile(p2.id))!).delivery!.email!.status, "sent");
  });

  await check("send-intake: invalid phone 400, unconfigured 503, submitted 409 — no provider calls", async () => {
    resetEnv(META_ENV);
    fetchCalls = []; fetchHandler = okProviders;
    const p = await newProfile();
    const bad = await sendIntake(req(`/api/profiler/profiles/${p.id}/send-intake`, authed(jsonBody({ phone: "call me" }))), idp(p.id));
    assert.equal(bad.status, 400);
    assert.match((await bad.json()).error, /isn't a valid mobile number|doesn't look like a phone number/);
    resetEnv();
    const nc = await sendIntake(req(`/api/profiler/profiles/${p.id}/send-intake`, authed(jsonBody({}))), idp(p.id));
    assert.equal(nc.status, 503);
    assert.match((await nc.json()).error, /WhatsApp API not connected yet/);
    resetEnv(META_ENV);
    await updateProfilerIntake(p.id, { status: "SUBMITTED" });
    const sub = await sendIntake(req(`/api/profiler/profiles/${p.id}/send-intake`, authed(jsonBody({}))), idp(p.id));
    assert.equal(sub.status, 409);
    assert.equal(fetchCalls.length, 0);
  });

  await check("PATCH and merge-documents preserve autopilot.delivery", async () => {
    resetEnv(META_ENV);
    fetchHandler = okProviders;
    const p = await newProfile();
    await sendIntake(req(`/api/profiler/profiles/${p.id}/send-intake`, authed(jsonBody({}))), idp(p.id));
    const before = readAutopilot((await getProfilerProfile(p.id))!).delivery;
    assert.equal(before?.whatsapp?.status, "sent");

    const patch = await patchProfile(req(`/api/profiler/profiles/${p.id}`, authed(jsonBody({ profile: { name: "Priya S.", phone: "98765 43210", email: "priya@example.com" } }, "PATCH"))), idp(p.id));
    assert.equal(patch.status, 200);
    assert.deepEqual(readAutopilot((await getProfilerProfile(p.id))!).delivery, before, "PATCH kept delivery");

    const client: any = getOpenAIClient();
    client.responses = { create: async (o: any) => {
      const isA = o?.text?.format?.name === "profiler_stage_a";
      const text = isA ? JSON.stringify({ documentType: "TRANSCRIPT", summary: "t", education: [], workExperience: [], projects: [], testScores: [], certifications: [], achievements: [], englishTest: null })
        : JSON.stringify({
          candidateProfile: { name: "Priya Sharma", email: null, phone: null, education: [], workExperience: [], projects: [], testScores: [], certifications: [], achievements: [], detectedTargetProgram: null },
          conflicts: [], profileBrief: { executiveSummary: "e", strengths: [], gapsAndRisks: [], recommendedSopAngle: { openingHook: "h", narrativeArc: "a", careerGoals: "g" } },
          suggestedQuestions: [],
        });
      return { status: "completed", output: [], output_text: text, usage: { input_tokens: 1, output_tokens: 1 } };
    } };
    const form = new FormData();
    form.append("files", new File(["transcript"], "t.txt", { type: "text/plain" }));
    const merged = await mergeDocuments(req(`/api/profiler/profiles/${p.id}/merge-documents`, authed({ method: "POST", body: form })), idp(p.id));
    assert.equal(merged.status, 200);
    assert.deepEqual(readAutopilot((await getProfilerProfile(p.id))!).delivery, before, "merge kept delivery");
    const afterMerge = (await getProfilerProfile(p.id))!;
    assert.equal(afterMerge.profile.phone, "98765 43210", "merge keeps saved phone when new docs have none");
    assert.equal(afterMerge.profile.email, "priya@example.com");
  });

  // ================= wa.me (whatsapp_web) mode — no API needed =================
  const webSend = (id: string, body: any) => sendIntake(req(`/api/profiler/profiles/${id}/send-intake`, authed(jsonBody({ deliveryMode: "whatsapp_web", ...body }))), idp(id));

  await check("whatsapp_web: works with NO API configured — auto-creates link, saves typed phone, exact wa.me URL, logs delivery, zero provider calls", async () => {
    resetEnv();
    fetchCalls = [];
    const tpl = "Hi {{student_name}}, your SOP questions: {{link}} (me: {{counselor_phone}})";
    const saved = await putWhatsAppSettings(req("/api/settings/whatsapp", authed(jsonBody({ whatsappPhone: "91234 56789", whatsappTemplate: tpl }, "PUT"))));
    assert.equal(saved.status, 200);
    const p = await newProfile({ phone: null });
    assert.equal(p.intakeToken, null);
    const res = await webSend(p.id, { phone: "+1 (415) 555-0100" });
    assert.equal(res.status, 200);
    const data = await res.json();
    const rec = (await getProfilerProfile(p.id))!;
    assert.equal(rec.status, "AWAITING_STUDENT", "link auto-created");
    const intakeUrl = `https://sop.adelphostech.com/intake/${rec.intakeToken}`;
    assert.equal(data.intakeUrl, intakeUrl);
    const expectedMsg = `Hi Priya, your SOP questions: ${intakeUrl} (me: +919123456789)`;
    assert.equal(data.whatsappMessage, expectedMsg);
    assert.equal(data.whatsappUrl, `https://wa.me/14155550100?text=${encodeURIComponent(expectedMsg)}`);
    assert.equal(rec.profile.phone, "+14155550100", "typed phone persisted");
    const wa = readAutopilot(rec).delivery!.whatsapp!;
    assert.equal(wa.status, "opened_whatsapp");
    assert.equal(wa.to, "+14155550100");
    assert.equal(wa.from, "+919123456789");
    assert.equal(wa.provider, "whatsapp_web");
    assert.ok(wa.sentAt);
    assert.equal(wa.reminderCount, 0);
    assert.equal(fetchCalls.length, 0, "no Meta/Twilio/Resend call");

    // reminder: reminder template, count++, no 60s cooldown in wa.me mode, same link
    const rem = await webSend(p.id, { mode: "reminder", phone: "+14155550100" });
    assert.equal(rem.status, 200);
    const rd = await rem.json();
    assert.match(decodeURIComponent(rd.whatsappUrl.split("?text=")[1]), /gentle reminder/);
    assert.ok(rd.whatsappUrl.includes(encodeURIComponent(intakeUrl)));
    const wa2 = readAutopilot((await getProfilerProfile(p.id))!).delivery!.whatsapp!;
    assert.equal(wa2.reminderCount, 1);
    assert.ok(wa2.lastReminderAt);
  });

  await check("whatsapp_web: missing or invalid student phone → 400 plain English, nothing created", async () => {
    resetEnv();
    const p = await newProfile({ phone: null });
    const none = await webSend(p.id, {});
    assert.equal(none.status, 400);
    assert.match((await none.json()).error, /Add the student's WhatsApp number/);
    const bad = await webSend(p.id, { phone: "12345" });
    assert.equal(bad.status, 400);
    assert.match((await bad.json()).error, /isn't a valid mobile number/);
    assert.equal((await getProfilerProfile(p.id))!.intakeToken, null, "no link created on a rejected send");
  });

  await check("whatsapp_web: falls back to default template and drops the counselor line when no number is saved", async () => {
    resetEnv();
    await putWhatsAppSettings(req("/api/settings/whatsapp", authed(jsonBody({ whatsappPhone: "", whatsappTemplate: "" }, "PUT"))));
    const p = await newProfile();
    const d = await (await webSend(p.id, {})).json();
    assert.match(d.whatsappMessage, /^Hi Priya! This is your D-Vivid counselor/);
    assert.ok(!/Message me on WhatsApp/.test(d.whatsappMessage));
    assert.ok(d.whatsappUrl.startsWith("https://wa.me/919876543210?text="), "extracted profile phone used");
    assert.equal(readAutopilot((await getProfilerProfile(p.id))!).delivery!.whatsapp!.from, null);
  });

  globalThis.fetch = realFetch;
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

main().catch(e => { console.error(e); process.exit(1); });
