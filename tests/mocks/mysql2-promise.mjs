// Fake mysql2/promise for tests that must not touch a real database.
// Rows are supplied through globalThis.__MOCK_DB by the test file;
// only the exact queries exercised by the code under test are handled.
// Anything unexpected throws so a test can never silently pass
// against an unmocked code path.
//
//   globalThis.__MOCK_DB = {
//     sessionRows:  { [tokenHash]: <JOIN row for getConsultantSession> },
//     consultants:  { [id]: <consultants row incl. password_hash> },
//     documents:    { [id]: <application_documents row> },
//     applications: { [id]: <applications row> },
//     versions:     { [documentId]: [<document_versions rows>] },
//     spendCounters:{ ["scope|key"]: {reserved_usd, settled_usd} },
//     spendEvents:  { [id]: <ryne_spend_events row> },
//   };
//
// getConnection() returns a working fake connection sharing the same
// store; beginTransaction snapshots it and rollback restores, which
// gives tests real atomicity semantics for multi-statement flows.

function oneLine(sql) {
  return String(sql).replace(/\s+/g, " ").trim();
}

function db() {
  if (!globalThis.__MOCK_DB) globalThis.__MOCK_DB = {};
  if (!globalThis.__MOCK_DB.spendCounters) globalThis.__MOCK_DB.spendCounters = {};
  if (!globalThis.__MOCK_DB.spendEvents) globalThis.__MOCK_DB.spendEvents = {};
  if (!globalThis.__MOCK_DB.spendOps) globalThis.__MOCK_DB.spendOps = {};
  return globalThis.__MOCK_DB;
}

const clone = (v) => JSON.parse(JSON.stringify(v));
const sortByCreatedDesc = (a, b) => {
  const t = new Date(b.created_at) - new Date(a.created_at);
  return t !== 0 ? t : String(b.id).localeCompare(String(a.id));
};
// DECIMAL(14,6) emulation — real MySQL is exact at 6dp; raw JS floats
// drift (0.06-0.02-0.02 !== 0.02) and would trip the guarded updates.
const r6 = (n) => Math.round(n * 1e6) / 1e6;

function counterKey(scope, key) { return `${scope}|${key}`; }
function getCounter(store, scope, key) {
  return store.spendCounters[counterKey(scope, key)] ?? null;
}
function ensureCounter(store, scope, key) {
  const k = counterKey(scope, key);
  if (!store.spendCounters[k]) {
    store.spendCounters[k] = { reserved_usd: 0, settled_usd: 0 };
    return true;
  }
  return false;
}

async function exec(sql, params = []) {
  const s = oneLine(sql);
  const store = db();
  // failure injection for tests: __MOCK_DB.failExec = true
  if (store.failExec) throw new Error("mock mysql2: injected execute failure");

  // ---- consultant sessions / auth (writing-review-auth tests) ----
  if (/FROM consultant_sessions s JOIN consultants c/.test(s) && /s\.token_hash = \?/.test(s)) {
    const row = store.sessionRows?.[params[0]];
    return [row ? [row] : []];
  }
  // INSERT INTO consultant_sessions — materialize a JOIN-able row so
  // getConsultantSession works right after a mocked login.
  if (/^INSERT INTO consultant_sessions/.test(s)) {
    if (!store.sessionRows) store.sessionRows = {};
    const [id, consultantId, tokenHash, expiresAt] = params;
    const c = store.consultants?.[consultantId] || {};
    store.sessionRows[tokenHash] = {
      session_id: id, expires_at: expiresAt, consultant_id: consultantId,
      email: c.email, name: c.name, role: c.role,
      organization_id: c.organization_id ?? null, is_active: c.is_active ?? 1,
    };
    return [{ affectedRows: 1 }];
  }
  if (/^DELETE FROM consultant_sessions WHERE consultant_id = \?/.test(s)) {
    let n = 0;
    for (const [k, row] of Object.entries(store.sessionRows ?? {})) {
      if (row.consultant_id === params[0]) { delete store.sessionRows[k]; n++; }
    }
    return [{ affectedRows: n }];
  }
  if (/^DELETE FROM consultant_sessions WHERE token_hash = \?/.test(s)) {
    const existed = !!store.sessionRows?.[params[0]];
    if (store.sessionRows) delete store.sessionRows[params[0]];
    return [{ affectedRows: existed ? 1 : 0 }];
  }
  if (/^DELETE FROM consultant_sessions WHERE id = \?/.test(s)) {
    let n = 0;
    for (const [k, row] of Object.entries(store.sessionRows ?? {})) {
      if (row.session_id === params[0]) { delete store.sessionRows[k]; n++; }
    }
    return [{ affectedRows: n }];
  }
  if (/^DELETE FROM consultant_sessions/.test(s)) {
    return [{ affectedRows: 1 }];
  }

  // ---- consultants (admin user-management + login tests) ----
  if (/^SELECT COUNT\(\*\) AS total, COALESCE\(SUM\(is_active\), 0\) AS active FROM consultants/.test(s)) {
    const rows = Object.values(store.consultants ?? {});
    return [[{ total: rows.length, active: rows.filter(r => !!r.is_active).length }]];
  }
  if (/^SELECT id FROM consultants WHERE role = 'ADMIN' AND is_active = TRUE/.test(s)) {
    const rows = Object.values(store.consultants ?? {})
      .filter(r => r.role === "ADMIN" && !!r.is_active)
      .map(r => ({ id: r.id }));
    return [rows];
  }
  if (/FROM consultants WHERE email = \?/.test(s)) {
    const row = Object.values(store.consultants ?? {}).find(r => r.email === params[0]);
    return [row ? [{ ...row }] : []];
  }
  if (/FROM consultants WHERE id = \?/.test(s)) {
    const row = store.consultants?.[params[0]];
    return [row ? [{ ...row }] : []];
  }
  if (/FROM consultants WHERE name LIKE \? OR email LIKE \?/.test(s)) {
    const q = String(params[0]).replace(/%/g, "").toLowerCase();
    const rows = Object.values(store.consultants ?? {})
      .filter(r => r.name.toLowerCase().includes(q) || r.email.toLowerCase().includes(q))
      .sort(sortByCreatedDesc)
      .map(r => ({ ...r }));
    return [rows];
  }
  if (/FROM consultants ORDER BY created_at DESC/.test(s)) {
    const rows = Object.values(store.consultants ?? {})
      .sort(sortByCreatedDesc)
      .map(r => ({ ...r }));
    return [rows];
  }
  if (/^INSERT INTO consultants/.test(s)) {
    if (!store.consultants) store.consultants = {};
    const [id, email, passwordHash, name, role] = params;
    if (Object.values(store.consultants).some(r => r.email === email)) {
      const err = new Error(`Duplicate entry '${email}' for key 'uq_consultants_email'`);
      err.code = "ER_DUP_ENTRY";
      throw err;
    }
    store.consultants[id] = {
      id, email, password_hash: passwordHash, name, role,
      organization_id: null, is_active: 1,
      created_at: new Date(), updated_at: new Date(),
    };
    return [{ affectedRows: 1 }];
  }
  if (/^UPDATE consultants SET /.test(s)) {
    const m = s.match(/^UPDATE consultants SET (.+?) WHERE id = \?$/);
    const cols = m[1].split(",").map(x => x.trim().split(/\s+/)[0]);
    const id = params[params.length - 1];
    const row = store.consultants?.[id];
    if (!row) return [{ affectedRows: 0 }];
    cols.forEach((col, i) => { row[col] = params[i]; });
    row.updated_at = new Date();
    return [{ affectedRows: 1 }];
  }

  if (/^SELECT \* FROM application_documents WHERE id = \?$/.test(s)) {
    const row = store.documents?.[params[0]];
    return [row ? [row] : []];
  }
  if (/^SELECT \* FROM applications WHERE id = \?$/.test(s)) {
    const row = store.applications?.[params[0]];
    return [row ? [row] : []];
  }
  if (/FROM document_versions WHERE document_id = \?/.test(s)) {
    return [store.versions?.[params[0]] ?? []];
  }
  if (/^SELECT \* FROM document_versions WHERE id = \?$/.test(s)) {
    const all = Object.values(store.versions ?? {}).flat();
    const row = all.find(v => v.id === params[0]);
    return [row ? [row] : []];
  }

  // ---- schema DDL is a no-op in the mock (no real schema) ----
  if (/^CREATE TABLE/.test(s)) return [{ affectedRows: 0 }];

  // ---- counselor_settings (WhatsApp number + template) ----
  if (/^INSERT INTO counselor_settings/.test(s)) {
    if (!store.counselorSettings) store.counselorSettings = {};
    const [id, phone, tpl] = params;
    const prev = store.counselorSettings[id];
    store.counselorSettings[id] = { consultant_id: id, whatsapp_phone: phone, whatsapp_template: tpl, created_at: prev?.created_at ?? new Date(), updated_at: new Date() };
    return [{ affectedRows: prev ? 2 : 1 }];
  }
  if (/^SELECT \* FROM counselor_settings WHERE consultant_id = \?$/.test(s)) {
    const row = store.counselorSettings?.[params[0]];
    return [row ? [row] : []];
  }

  // ---- profiler_profiles (Smart Profiler Phase 1) ----
  if (/^INSERT INTO profiler_profiles/.test(s)) {
    if (!store.profilerProfiles) store.profilerProfiles = {};
    const cols = s.match(/\(([^)]+)\)\s*VALUES/)[1].split(",").map(c => c.trim());
    const vals = s.match(/VALUES\s*\(([^)]+)\)/)[1].split(",").map(v => v.trim());
    const row = {};
    let p = 0;
    cols.forEach((c, i) => { row[c] = vals[i] === "?" ? params[p++] : vals[i].replace(/^'|'$/g, ""); });
    row.created_at = new Date(); row.updated_at = new Date();
    store.profilerProfiles[row.id] = row;
    return [{ affectedRows: 1 }];
  }
  if (/^SELECT \* FROM profiler_profiles WHERE id = \?$/.test(s)) {
    const row = store.profilerProfiles?.[params[0]];
    return [row ? [row] : []];
  }
  if (/^SELECT \* FROM profiler_profiles WHERE intake_token = \?$/.test(s)) {
    const row = Object.values(store.profilerProfiles ?? {}).find(r => r.intake_token === params[0]);
    return [row ? [row] : []];
  }
  if (/^SELECT .*FROM profiler_profiles/.test(s)) {
    const q = String(params[0] ?? "%%");
    const rows = Object.values(store.profilerProfiles ?? {})
      .filter(r => q === "%%" || String(r.candidate_name ?? "").toLowerCase().includes(q.replace(/%/g, "").toLowerCase()))
      .sort(sortByCreatedDesc).map(r => ({ ...r }));
    return [rows];
  }
  if (/^UPDATE profiler_profiles SET /.test(s)) {
    const m = s.match(/^UPDATE profiler_profiles SET (.+?) WHERE id = \?$/);
    const cols = m[1].split(",").map(x => x.trim().split(/\s+/)[0]);
    const id = params[params.length - 1];
    const row = store.profilerProfiles?.[id];
    if (!row) return [{ affectedRows: 0 }];
    cols.forEach((col, i) => { row[col] = params[i]; });
    row.updated_at = new Date();
    return [{ affectedRows: 1 }];
  }
  if (/^DELETE FROM profiler_profiles WHERE id = \?$/.test(s)) {
    const existed = !!store.profilerProfiles?.[params[0]];
    if (existed) delete store.profilerProfiles[params[0]];
    return [{ affectedRows: existed ? 1 : 0 }];
  }

  // ---- profiler_university_guidelines (guidelines cache) ----
  if (!store.univGuidelines) store.univGuidelines = {};
  if (/^INSERT INTO profiler_university_guidelines/.test(s)) {
    const cols = s.match(/\(([^)]+)\)\s*VALUES/)[1].split(",").map(c => c.trim());
    const vals = s.match(/VALUES\s*\(([^)]+)\)/)[1].split(",").map(v => v.trim());
    const row = {};
    let p = 0;
    cols.forEach((c, i) => { row[c] = vals[i] === "?" ? params[p++] : vals[i].replace(/^'|'$/g, ""); });
    if (Object.values(store.univGuidelines).some(r => r.domain_key === row.domain_key)) {
      const err = new Error(`Duplicate entry '${row.domain_key}' for key 'domain_key'`);
      err.code = "ER_DUP_ENTRY";
      throw err;
    }
    row.created_at = new Date(); row.updated_at = new Date();
    store.univGuidelines[row.id] = row;
    return [{ affectedRows: 1 }];
  }
  if (/^SELECT \* FROM profiler_university_guidelines WHERE domain_key = \?$/.test(s)) {
    const row = Object.values(store.univGuidelines).find(r => r.domain_key === params[0]);
    return [row ? [row] : []];
  }
  if (/^SELECT \* FROM profiler_university_guidelines WHERE LOWER\(canonical_name\) = LOWER\(\?\)/.test(s)) {
    const row = Object.values(store.univGuidelines)
      .find(r => String(r.canonical_name ?? "").toLowerCase() === String(params[0]).toLowerCase());
    return [row ? [row] : []];
  }
  if (/^SELECT \* FROM profiler_university_guidelines WHERE id = \?$/.test(s)) {
    const row = store.univGuidelines[params[0]];
    return [row ? [row] : []];
  }
  if (/^SELECT \* FROM profiler_university_guidelines/.test(s) && /LIKE \?/.test(s)) {
    const needle = String(params[1] ?? "%%").replace(/%/g, "").toLowerCase();
    // listGuidelines passes 4 LIKE params + 2 country params; searchCachedGuidelines
    // passes 3 LIKE params + a numeric LIMIT as the last param.
    const countryF = params.length >= 6 ? params[4] : null;
    const limit = typeof params[params.length - 1] === "number" ? params[params.length - 1] : 200;
    const rows = Object.values(store.univGuidelines)
      .filter(r => params[0] === "%%" || !needle
        || String(r.canonical_name ?? "").toLowerCase().includes(needle)
        || String(r.official_domain ?? "").toLowerCase().includes(needle)
        || String(r.country ?? "").toLowerCase().includes(needle))
      .filter(r => !countryF || String(r.country ?? "").toLowerCase() === String(countryF).toLowerCase())
      .sort((a, b) => new Date(b.updated_at) - new Date(a.updated_at))
      .slice(0, limit)
      .map(r => ({ ...r }));
    return [rows];
  }
  if (/^SELECT DISTINCT country FROM profiler_university_guidelines/.test(s)) {
    const countries = [...new Set(Object.values(store.univGuidelines)
      .map(r => r.country).filter(c => c != null && c !== ""))].sort();
    return [countries.map(c => ({ country: c }))];
  }
  if (/^DELETE FROM profiler_university_guidelines WHERE id = \?$/.test(s)) {
    const existed = !!store.univGuidelines[params[0]];
    if (existed) delete store.univGuidelines[params[0]];
    return [{ affectedRows: existed ? 1 : 0 }];
  }
  if (/^UPDATE profiler_university_guidelines SET /.test(s)) {
    const m = s.match(/^UPDATE profiler_university_guidelines SET (.+?) WHERE id = \?$/);
    const cols = m[1].split(",").map(x => x.trim().split(/\s+/)[0]);
    const id = params[params.length - 1];
    const row = store.univGuidelines[id];
    if (!row) return [{ affectedRows: 0 }];
    cols.forEach((col, i) => { row[col] = params[i]; });
    row.updated_at = new Date();
    return [{ affectedRows: 1 }];
  }

  // ---- ryne spend ledger (writing-review-spend-ledger tests) ----

  // INSERT IGNORE INTO ryne_spend_counters (scope,scope_key) VALUES ('day', ?), ('total','ALL')
  if (/^INSERT IGNORE INTO ryne_spend_counters/.test(s)) {
    let created = 0;
    if (ensureCounter(store, "day", params[0])) created++;
    if (ensureCounter(store, "total", "ALL")) created++;
    return [{ affectedRows: created }];
  }
  // Serialization locks (uniform order day → total): SELECT ... FOR UPDATE
  if (/SELECT scope_key FROM ryne_spend_counters WHERE scope='day' AND scope_key=\? FOR UPDATE/.test(s)) {
    const c = getCounter(store, "day", params[0]);
    return [c ? [{ scope_key: params[0] }] : []];
  }
  if (/SELECT scope_key FROM ryne_spend_counters WHERE scope='total' AND scope_key='ALL' FOR UPDATE/.test(s)) {
    const c = getCounter(store, "total", "ALL");
    return [c ? [{ scope_key: "ALL" }] : []];
  }
  // event's counter_day lookup (pre-lock read in withEventTxn)
  if (/SELECT counter_day FROM ryne_spend_events WHERE id = \?$/.test(s)) {
    const row = store.spendEvents[params[0]];
    return [row ? [{ counter_day: row.counter_day }] : []];
  }
  // conditional reservation (scope is a SQL literal):
  //   day:   ... WHERE scope='day'   AND scope_key=?     AND reserved_usd + settled_usd + ? <= ?  → [add, key, add, cap]
  //   total: ... WHERE scope='total' AND scope_key='ALL' AND reserved_usd + settled_usd + ? <= ?  → [add, add, cap]
  if (/UPDATE ryne_spend_counters SET reserved_usd = reserved_usd \+ \?/.test(s) && /reserved_usd \+ settled_usd \+ \? <= \?/.test(s)) {
    const isDay = /scope='day'/.test(s);
    const [add, key, add2, cap] = isDay ? params : [params[0], "ALL", params[1], params[2]];
    const c = getCounter(store, isDay ? "day" : "total", key);
    if (c && r6(c.reserved_usd + c.settled_usd + add2) <= cap) {
      c.reserved_usd = r6(c.reserved_usd + add);
      return [{ affectedRows: 1 }];
    }
    return [{ affectedRows: 0 }];
  }
  // unconditional increments when no cap is configured:
  //   day → [add, key]   total → [add]
  if (/UPDATE ryne_spend_counters SET reserved_usd = reserved_usd \+ \?/.test(s)) {
    const isDay = /scope='day'/.test(s);
    const c = getCounter(store, isDay ? "day" : "total", isDay ? params[1] : "ALL");
    if (!c) return [{ affectedRows: 0 }];
    c.reserved_usd = r6(c.reserved_usd + params[0]);
    return [{ affectedRows: 1 }];
  }
  // settle (guarded): reserved_usd = reserved_usd - ?, settled_usd = settled_usd + ?
  //   ... AND reserved_usd >= ?   day → [dec, inc, key, dec]   total → [dec, inc, dec]
  if (/SET reserved_usd = reserved_usd - \?, settled_usd = settled_usd \+ \?/.test(s)) {
    const isDay = /scope='day'/.test(s);
    const [dec, inc, key, guard] = isDay ? params : [params[0], params[1], "ALL", params[2]];
    const c = getCounter(store, isDay ? "day" : "total", key);
    if (!c || r6(c.reserved_usd) < r6(guard)) return [{ affectedRows: 0 }];
    c.reserved_usd = r6(c.reserved_usd - dec);
    c.settled_usd = r6(c.settled_usd + inc);
    return [{ affectedRows: 1 }];
  }
  // refund (guarded): reserved_usd = reserved_usd - ?
  //   ... AND reserved_usd >= ?   day → [dec, key, dec]   total → [dec, dec]
  if (/SET reserved_usd = reserved_usd - \?/.test(s)) {
    const isDay = /scope='day'/.test(s);
    const [dec, key, guard] = isDay ? params : [params[0], "ALL", params[1]];
    const c = getCounter(store, isDay ? "day" : "total", key);
    if (!c || r6(c.reserved_usd) < r6(guard)) return [{ affectedRows: 0 }];
    c.reserved_usd = r6(c.reserved_usd - dec);
    return [{ affectedRows: 1 }];
  }
  // INSERT INTO ryne_spend_operations — PK claim; duplicate id → ER_DUP_ENTRY
  if (/^INSERT INTO ryne_spend_operations/.test(s)) {
    const [operationId, kind, actorId, studentId, appId, docId, verId, unitsKey] = params;
    if (store.spendOps[operationId]) {
      const err = new Error(`Duplicate entry for key 'PRIMARY'`);
      err.code = "ER_DUP_ENTRY";
      throw err;
    }
    store.spendOps[operationId] = {
      operation_id: operationId, request_kind: kind, actor_id: actorId,
      student_id: studentId, application_id: appId, document_id: docId,
      version_id: verId, units_key: unitsKey,
      created_at: new Date().toISOString(),
    };
    return [{ affectedRows: 1 }];
  }
  // SELECT operation identity by id
  if (/SELECT \* FROM ryne_spend_operations WHERE operation_id = \?/.test(s)) {
    const row = store.spendOps[params[0]];
    return [row ? [{ ...row }] : []];
  }
  // INSERT INTO ryne_spend_events — duplicate op+kind+unit → ER_DUP_ENTRY
  if (/^INSERT INTO ryne_spend_events/.test(s)) {
    const [id, operationId, kind, provider, unit, day, actorId, studentId, appId, docId, verId, est, basis, priceUnit, unitPrice, qty, pricingVersion] = params;
    const dup = Object.values(store.spendEvents).find(e =>
      e.operation_id === operationId && e.request_kind === kind && e.request_unit === unit);
    if (dup) {
      const err = new Error(`Duplicate entry for key 'uq_ryne_op_unit'`);
      err.code = "ER_DUP_ENTRY";
      throw err;
    }
    store.spendEvents[id] = {
      id, operation_id: operationId, request_kind: kind, provider, request_unit: unit,
      status: "RESERVED", counter_day: day, actor_id: actorId, student_id: studentId,
      application_id: appId, document_id: docId, version_id: verId,
      estimated_usd: est, settled_usd: null, provider_cost_usd: null, cost_basis: basis,
      price_unit: priceUnit, unit_price_usd: unitPrice, unit_quantity: qty,
      pricing_version: pricingVersion, outcome: null, provider_ref: null,
      reserved_at: new Date().toISOString(), settled_at: null,
    };
    return [{ affectedRows: 1 }];
  }
  // SELECT event by id FOR UPDATE
  if (/SELECT id, status, estimated_usd, counter_day, cost_basis FROM ryne_spend_events WHERE id = \? FOR UPDATE/.test(s)) {
    const row = store.spendEvents[params[0]];
    return [row ? [{ ...row }] : []];
  }
  // SELECT events by operation
  if (/SELECT \* FROM ryne_spend_events WHERE operation_id = \?/.test(s)) {
    return [Object.values(store.spendEvents).filter(e => e.operation_id === params[0])];
  }
  // UPDATE event → SETTLED
  if (/UPDATE ryne_spend_events SET status='SETTLED'/.test(s)) {
    const [settledUsd, outcome, providerRef, providerCost, basis, id] = params;
    const row = store.spendEvents[id];
    if (!row) return [{ affectedRows: 0 }];
    Object.assign(row, {
      status: "SETTLED", settled_usd: settledUsd, outcome, provider_ref: providerRef,
      provider_cost_usd: providerCost, cost_basis: basis, settled_at: new Date().toISOString(),
    });
    return [{ affectedRows: 1 }];
  }
  // UPDATE event → REFUNDED
  if (/UPDATE ryne_spend_events SET status='REFUNDED'/.test(s)) {
    const [outcome, id] = params;
    const row = store.spendEvents[id];
    if (!row) return [{ affectedRows: 0 }];
    Object.assign(row, { status: "REFUNDED", outcome, settled_at: new Date().toISOString() });
    return [{ affectedRows: 1 }];
  }
  // UPDATE event → UNKNOWN (only from RESERVED)
  if (/UPDATE ryne_spend_events SET status='UNKNOWN'/.test(s)) {
    const [outcome, id] = params;
    const row = store.spendEvents[id];
    if (!row || row.status !== "RESERVED") return [{ affectedRows: 0 }];
    row.status = "UNKNOWN";
    row.outcome = outcome;
    return [{ affectedRows: 1 }];
  }
  // counter snapshot read
  if (/SELECT scope, scope_key, reserved_usd, settled_usd FROM ryne_spend_counters/.test(s)) {
    const dayKey = params[0];
    return [Object.entries(store.spendCounters)
      .filter(([k]) => k === `day|${dayKey}` || k === "total|ALL")
      .map(([k, v]) => ({ scope: k.split("|")[0], scope_key: k.split("|")[1], ...v }))];
  }

  // ---- humanizer_runs (per-applicant versioned history) ----
  if (!store.humanizerRuns) store.humanizerRuns = {};
  // Named version locks — serialize per key like real GET_LOCK.
  // Each acquisition pushes its own release onto a FIFO: a second
  // acquirer must not overwrite the first's release handle.
  if (/SELECT GET_LOCK\(/.test(s)) {
    const key = params[0];
    store.lockTails = store.lockTails ?? {};
    store.lockQueues = store.lockQueues ?? {};
    const prev = store.lockTails[key] ?? Promise.resolve();
    let release;
    const tail = prev.then(() => new Promise(r => (release = r)));
    store.lockTails[key] = tail;
    (store.lockQueues[key] = store.lockQueues[key] ?? []).push(() => release?.());
    await prev;
    return [[{ got: 1 }]];
  }
  if (/SELECT RELEASE_LOCK\(/.test(s)) {
    store.lockQueues?.[params[0]]?.shift()?.();
    return [[{ rel: 1 }]];
  }
  if (/SELECT COALESCE\(MAX\(version_number\)/.test(s) && /FROM humanizer_runs/.test(s)) {
    const next = Math.max(0, ...Object.values(store.humanizerRuns)
      .filter(r => r.applicant_key === params[0]).map(r => Number(r.version_number))) + 1;
    return [[{ next_version: next }]];
  }
  if (/^INSERT INTO humanizer_runs/.test(s)) {
    const [id, creator, studentId, profilerId, appId, appKey, appName, uni, prog, country,
      ver, rmode, ftJson, orig, hum, owc, hwc, detJson, qaJson] = params;
    store.humanizerRuns[id] = {
      id, created_by_user_id: creator, student_id: studentId, profiler_profile_id: profilerId,
      application_id: appId, applicant_key: appKey, applicant_name: appName,
      target_university: uni, program: prog, country, version_number: ver,
      ryne_mode: rmode, fine_tune_json: ftJson, original_text: orig, humanized_text: hum,
      original_word_count: owc, humanized_word_count: hwc,
      detection_report_json: detJson, qa_audit_json: qaJson,
      created_at: new Date(), updated_at: new Date(),
    };
    return [{ affectedRows: 1 }];
  }
  if (/FROM humanizer_runs WHERE \(created_by_user_id = \?/.test(s)) {
    const [creatorId, role, ak, ak2, appId, appId2, onlyHumanized, q, like] = params;
    const needle = String(like).replace(/%/g, "").toLowerCase();
    const rows = Object.values(store.humanizerRuns)
      .filter(r => r.created_by_user_id === creatorId || r.student_id
        || r.profiler_profile_id || r.application_id || role === "ADMIN")
      .filter(r => ak === "" || r.applicant_key === ak2)
      .filter(r => appId === "" || r.application_id === appId2)
      .filter(r => Number(onlyHumanized) === 0
        || (r.ryne_mode !== "detection_only" && Number(r.humanized_word_count) > 0
            && String(r.humanized_text ?? "") !== ""))
      .filter(r => q === "" || String(r.applicant_name ?? "").toLowerCase().includes(needle)
        || String(r.target_university ?? "").toLowerCase().includes(needle)
        || String(r.program ?? "").toLowerCase().includes(needle))
      .sort((a, b) => a.applicant_key === b.applicant_key
        ? Number(b.version_number) - Number(a.version_number)
        : String(a.applicant_key).localeCompare(String(b.applicant_key)))
      .map(r => ({ ...r }));
    return [rows];
  }
  if (/^SELECT \* FROM humanizer_runs WHERE id = \?$/.test(s)) {
    const row = store.humanizerRuns[params[0]];
    return [row ? [{ ...row }] : []];
  }
  if (/^UPDATE humanizer_runs SET /.test(s)) {
    const m = s.match(/^UPDATE humanizer_runs SET (.+?) WHERE id = \?$/);
    const cols = m[1].split(",").map(x => x.trim().split(/\s+/)[0]);
    const id = params[params.length - 1];
    const row = store.humanizerRuns[id];
    if (!row) return [{ affectedRows: 0 }];
    cols.forEach((col, i) => { row[col] = params[i]; });
    row.updated_at = new Date();
    return [{ affectedRows: 1 }];
  }
  if (/^DELETE FROM humanizer_runs WHERE id = \?$/.test(s)) {
    const existed = !!store.humanizerRuns[params[0]];
    if (existed) delete store.humanizerRuns[params[0]];
    return [{ affectedRows: existed ? 1 : 0 }];
  }
  if (/^SELECT \* FROM students WHERE id = \?$/.test(s)) {
    const row = store.students?.[params[0]];
    return [row ? [row] : []];
  }

  throw new Error(`mock mysql2: unhandled SQL: ${s}`);
}

// Transactions serialize like contended InnoDB row locks: each
// beginTransaction queues behind the previous commit/rollback, so a
// follower's snapshot always includes the winner's committed state
// and rollback never erases another transaction's writes.
let txnTail = Promise.resolve();
function acquireTxn() {
  let releaseFn;
  const next = new Promise(r => (releaseFn = r));
  const acquired = txnTail.then(() => releaseFn);
  txnTail = txnTail.then(() => next);
  return acquired;
}

function fakeConnection() {
  let snapshot = null;
  let releaseTxn = null;
  return {
    execute: exec,
    async beginTransaction() {
      releaseTxn = await acquireTxn();
      snapshot = clone(db());
    },
    async commit() { snapshot = null; if (releaseTxn) releaseTxn(); },
    async rollback() {
      if (snapshot) { globalThis.__MOCK_DB = snapshot; snapshot = null; }
      if (releaseTxn) releaseTxn();
    },
    release() { if (releaseTxn) releaseTxn(); },
  };
}

export function createPool() {
  return {
    execute: exec,
    async getConnection() {
      if (globalThis.__MOCK_DB?.failConnect) throw new Error("mock mysql2: injected connect failure");
      return fakeConnection();
    },
    async end() {},
  };
}

export default { createPool };
