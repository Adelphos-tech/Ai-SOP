// ============================================================
// Security hardening — P2-1 CSV formula injection, P2-2 counselor
// upload magic-byte parity, P2-7 TOEFL 1–6 scale detection.
// Mocked DB preload — zero network.
// Run: NODE_OPTIONS="--import ./tests/mysql2-mock-preload.mjs" npx tsx tests/security-hardening.test.ts
// ============================================================
import assert from "node:assert/strict";
import { studentsToCsv, type StudentRow } from "../src/lib/admin/student-database";
import { preflightProfilerFiles } from "../src/lib/profiler/document-analysis";
import { scoreRowsFor } from "../src/components/profiler/ProfilerActionRail";

let pass = 0, fail = 0;
async function check(name: string, fn: () => void | Promise<void>) {
  try { await fn(); pass++; console.log(`PASS  ${name}`); }
  catch (e: any) { fail++; console.log(`FAIL  ${name}: ${e?.stack ?? e}`); }
}

const row = (over: Partial<StudentRow>): StudentRow => ({
  id: "r1", studentName: "Normal Name", email: "a@b.co", phone: "+9199",
  targetUniversity: "U", targetProgram: "MS CS", englishTier: null,
  englishTierLabel: null, englishTestSummary: null,
  fileCount: 0, studentUploadedFileCount: 0,
  autopilotStage: "NEW", autopilotLabel: "New",
  counselorId: "c1", counselorName: "Kai",
  whatsappSentAt: null, createdAt: "2026-01-01", updatedAt: "2026-01-02",
  ...over,
});

const csvSecondCell = (r: StudentRow) => studentsToCsv([r]).split("\n")[1];
// The neutralizing ' sits inside the CSV quotes when the value itself
// contains ", \n or \r — unwrap before asserting.
const cellBody = (cell: string) => cell.startsWith('"') ? cell.slice(1) : cell;

async function main() {
  // ---------- P2-1: CSV formula-injection neutralization ----------
  await check("csv: leading tab before = neutralized", () => {
    const cell = csvSecondCell(row({ studentName: "\t=cmd|' /C calc" }));
    assert.ok(cell.startsWith("'"), `expected ' prefix, got ${JSON.stringify(cell.slice(0, 12))}`);
  });
  await check("csv: leading CR before + neutralized", () => {
    const cell = csvSecondCell(row({ studentName: "\r+1+1" }));
    assert.ok(cellBody(cell).startsWith("'"), JSON.stringify(cell.slice(0, 12)));
  });
  await check("csv: spaces before @SUM neutralized", () => {
    const cell = csvSecondCell(row({ studentName: "  @SUM(A1)" }));
    assert.ok(cell.startsWith("'"));
  });
  await check("csv: plain formula char still neutralized", () => {
    const cell = csvSecondCell(row({ studentName: "=HYPERLINK(\"http://x\")" }));
    assert.ok(cellBody(cell).startsWith("'"), JSON.stringify(cell.slice(0, 12)));
  });
  await check("csv: normal text unchanged", () => {
    const cell = csvSecondCell(row({ studentName: "Priya Sharma" }));
    assert.equal(cell.split(",")[0], "Priya Sharma");
  });
  await check("csv: mid-string = untouched + comma quoting intact", () => {
    const cell = csvSecondCell(row({ studentName: "Grade: A=B, ok" }));
    assert.equal(cell.split(",")[0], '"Grade: A=B');
  });

  // ---------- P2-2: counselor upload magic-byte parity ----------
  const f = (fileName: string, buffer: Buffer, mime = "") =>
    ({ index: 0, fileName, mime, size: buffer.length, buffer });

  await check("upload: text bytes renamed .pdf rejected", () => {
    const { warnings, analyzable } = preflightProfilerFiles([f("marks.pdf", Buffer.from("just some prose, not a pdf"), "application/pdf")]);
    assert.equal(analyzable.length, 0);
    assert.match(warnings[0].warning ?? "", /doesn't match/);
  });
  await check("upload: NUL-y binary renamed .png rejected", () => {
    const { analyzable } = preflightProfilerFiles([f("photo.png", Buffer.from([0x01, 0x02, 0x00, 0x03, 0x04]), "image/png")]);
    assert.equal(analyzable.length, 0);
  });
  await check("upload: valid pdf/png/jpg/docx accepted", () => {
    const { analyzable, warnings } = preflightProfilerFiles([
      f("a.pdf", Buffer.concat([Buffer.from([0x25, 0x50, 0x44, 0x46]), Buffer.from("-1.7 body")]), "application/pdf"),
      f("b.png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]), "image/png"),
      f("c.jpg", Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x10]), "image/jpeg"),
      f("d.docx", Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14]), "application/vnd.openxmlformats-officedocument.wordprocessingml.document"),
    ]);
    assert.equal(warnings.length, 0);
    assert.equal(analyzable.length, 4);
  });
  await check("upload: real .webp accepted, WAV-in-.webp rejected", () => {
    const webp = Buffer.concat([Buffer.from("RIFF"), Buffer.from([0x10, 0, 0, 0]), Buffer.from("WEBPVP8 ")]);
    const wav = Buffer.concat([Buffer.from("RIFF"), Buffer.from([0x10, 0, 0, 0]), Buffer.from("WAVEfmt ")]);
    assert.equal(preflightProfilerFiles([f("a.webp", webp, "image/webp")]).analyzable.length, 1);
    assert.equal(preflightProfilerFiles([f("b.webp", wav, "image/webp")]).analyzable.length, 0);
  });
  await check("upload: plain .txt still allowed (no magic bytes exist)", () => {
    const { analyzable } = preflightProfilerFiles([f("notes.txt", Buffer.from("transcript text"), "text/plain")]);
    assert.equal(analyzable.length, 1);
  });

  // ---------- P2-7: TOEFL 1–6 scale without overall ----------
  await check("toefl: sections-only 1–6 scale renders /6", () => {
    const rows = scoreRowsFor({ test: "TOEFL iBT", listening: 6, reading: 5, writing: 5, speaking: 4.5 });
    assert.ok(rows && rows.every(r => r.max === 6), JSON.stringify(rows));
  });
  await check("toefl: 0–120 sections still render /30 + overall /120", () => {
    const rows = scoreRowsFor({ test: "TOEFL iBT", listening: 25, reading: 22, writing: 24, speaking: 23, overall: 94 });
    assert.ok(rows && rows.slice(0, 4).every(r => r.max === 30));
    assert.equal(rows?.[4].max, 120);
  });
  await check("toefl: all-zero sections fall back to 0–120 scale", () => {
    const rows = scoreRowsFor({ test: "TOEFL iBT", listening: 0, reading: 0 });
    assert.ok(rows && rows.every(r => r.max === 30));
  });
  await check("ielts: unchanged /9 bars", () => {
    const rows = scoreRowsFor({ test: "IELTS Academic", listening: 7, overall: 7.5 });
    assert.ok(rows && rows.every(r => r.max === 9));
  });

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

main().catch(e => { console.error(e); process.exit(1); });
