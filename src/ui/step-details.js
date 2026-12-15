import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const require = createRequire(import.meta.url);

let cachedSqliteModule;
function getSqliteSync() {
  if (cachedSqliteModule !== undefined) return cachedSqliteModule;
  try {
    cachedSqliteModule = require("node:sqlite");
  } catch {
    cachedSqliteModule = null;
  }
  return cachedSqliteModule;
}

const THINKING_INLINE_LIMIT = 180;
const COMMENTARY_INLINE_LIMIT = 600;

/**
 * Strip heavyweight input/output/diff/events payloads from a timeline while extracting
 * a stepId -> full-detail map for lazy on-demand fetching.
 */
export function stripTimelineStepPayloads(timeline) {
  const detailsByStepId = new Map();
  const list = Array.isArray(timeline) ? timeline : [];

  const slimTimeline = list.map((item) => {
    if (!item || item.kind !== "process_group") return item;
    const isSettledGroup = Boolean(item.settled && !item.active);
    const steps = Array.isArray(item.steps) ? item.steps : [];
    const slimSteps = steps.map((step) => {
      if (!step) return step;
      const stepId = String(step.stepId || step.id || "");

      if (step.stepKind === "thinking") {
        const fullText = String(step.text || "");
        const payloadBytes = Buffer.byteLength(fullText, "utf8");
        const inlineLimit = isSettledGroup ? 0 : THINKING_INLINE_LIMIT;
        const preview = step.preview || fullText.slice(0, 120);
        const keepInline = !isSettledGroup && fullText.length <= inlineLimit;
        if (stepId && fullText) {
          detailsByStepId.set(stepId, {
            stepId,
            stepKind: "thinking",
            text: fullText,
            payloadBytes,
          });
        }
        return {
          stepKind: "thinking",
          stepId,
          preview,
          ...(keepInline ? { text: fullText } : {}),
          hasDetail: Boolean(fullText && (!keepInline || fullText.length > String(preview || "").length)),
          payloadBytes,
          time: step.time || "",
        };
      }

      if (step.stepKind === "commentary") {
        const fullText = String(step.text || "");
        const payloadBytes = Buffer.byteLength(fullText, "utf8");
        const inlineLimit = isSettledGroup ? 200 : COMMENTARY_INLINE_LIMIT;
        const previewCap = isSettledGroup ? 240 : 520;
        const minNlBreak = isSettledGroup ? 90 : 180;
        const isLarge = fullText.length > inlineLimit;
        let excerpt = fullText.slice(0, previewCap);
        if (fullText.length > previewCap) {
          const lastNl = excerpt.lastIndexOf("\n");
          if (lastNl > minNlBreak) excerpt = excerpt.slice(0, lastNl);
          const fenceCount = (excerpt.match(/```/g) || []).length;
          if (fenceCount % 2 === 1) excerpt += "\n```";
        }
        if (stepId && fullText) {
          detailsByStepId.set(stepId, {
            stepId,
            stepKind: "commentary",
            text: fullText,
            payloadBytes,
          });
        }
        return {
          stepKind: "commentary",
          stepId,
          preview: excerpt,
          ...(isLarge ? {} : { text: fullText }),
          hasDetail: Boolean(isLarge),
          payloadBytes,
          time: step.time || "",
        };
      }

      if (step.stepKind === "collab") {
        const rawCollab = step.collab || {};
        const events = Array.isArray(rawCollab.events) ? rawCollab.events : [];
        const payloadBytes =
          Number.isFinite(step.payloadBytes) && step.payloadBytes >= 0
            ? step.payloadBytes
            : Buffer.byteLength(JSON.stringify(events), "utf8");
        const hasDetail = events.length > 0;
        if (stepId && hasDetail) {
          detailsByStepId.set(stepId, {
            stepId,
            stepKind: "collab",
            name: step.name || "agent_collab",
            canonicalName: step.canonicalName || "agent_collab",
            category: step.category || "agent",
            durationMs: Number(step.durationMs || 0),
            status: step.status || "ok",
            collab: {
              direction: rawCollab.direction || "outbound",
              peerId: rawCollab.peerId || "",
              peerSessionId: rawCollab.peerSessionId || "",
              peerEngine: rawCollab.peerEngine || "",
              peerTitle: rawCollab.peerTitle || "",
              taskId: rawCollab.taskId || "",
              canNavigate: Boolean(rawCollab.canNavigate),
              callCount: Number(rawCollab.callCount || events.length),
            },
            events,
            payloadBytes,
          });
        }
        const { events: _omittedEvents, ...slimCollab } = rawCollab;
        return {
          stepKind: "collab",
          stepId,
          id: step.id || stepId,
          name: step.name || "agent_collab",
          canonicalName: step.canonicalName || "agent_collab",
          category: step.category || "agent",
          variant: step.variant || "agent",
          title: step.title || slimCollab.peerTitle || "",
          target: step.target || slimCollab.peerTitle || "",
          summary: step.summary || slimCollab.peerTitle || "",
          suffix: step.suffix || "",
          stats: step.stats || {},
          durationMs: Number(step.durationMs || 0),
          status: step.status || "ok",
          ...(step.recovered ? { recovered: true } : {}),
          hasDetail,
          payloadBytes,
          collab: slimCollab,
          time: step.time || "",
        };
      }

      // Standard tool step: strip inputPreview & outputPreview while keeping lightweight metadata
      const inputPreview = String(step.inputPreview || "");
      const outputPreview = String(step.outputPreview || "");
      const payloadBytes =
        Buffer.byteLength(inputPreview, "utf8") + Buffer.byteLength(outputPreview, "utf8");
      const hasDetail = Boolean(inputPreview || outputPreview);

      if (stepId && hasDetail) {
        detailsByStepId.set(stepId, {
          stepId,
          stepKind: "tool",
          name: step.name || "tool",
          canonicalName: step.canonicalName || step.name || "tool",
          category: step.category || step.variant || "others",
          variant: step.variant || step.category || "others",
          title: step.title || step.name || "",
          target: step.target || step.summary || "",
          isDiff: Boolean(step.isDiff),
          diffAdded: Number(step.diffAdded || 0),
          diffRemoved: Number(step.diffRemoved || 0),
          exitCode: step.exitCode ?? null,
          durationMs: Number(step.durationMs || 0),
          status: step.status || "ok",
          ...(step.openFilePath ? { openFilePath: step.openFilePath } : {}),
          inputPreview,
          outputPreview,
          payloadBytes,
        });
      }

      const hasStats = step.stats && typeof step.stats === "object" && Object.keys(step.stats).length > 0;
      return {
        stepKind: "tool",
        stepId,
        id: step.id || stepId,
        name: step.name || "tool",
        canonicalName: step.canonicalName || step.name || "tool",
        category: step.category || step.variant || "others",
        variant: step.variant || step.category || "others",
        title: step.title || step.name || "",
        target: step.target || step.summary || "",
        summary: step.summary || step.target || step.name || "",
        ...(step.suffix ? { suffix: step.suffix } : {}),
        ...(hasStats ? { stats: step.stats } : {}),
        ...(step.openFilePath ? { openFilePath: step.openFilePath } : {}),
        ...(Number(step.diffAdded || 0) > 0 ? { diffAdded: Number(step.diffAdded) } : {}),
        ...(Number(step.diffRemoved || 0) > 0 ? { diffRemoved: Number(step.diffRemoved) } : {}),
        ...(step.exitCode !== null && step.exitCode !== undefined ? { exitCode: step.exitCode } : {}),
        durationMs: Number(step.durationMs || 0),
        status: step.status || "ok",
        ...(step.recovered ? { recovered: true } : {}),
        ...(step.isDiff ? { isDiff: true } : {}),
        hasDetail,
        payloadBytes,
        time: step.time || "",
      };
    });

    const { tools: _omitTools, ...restGroup } = item;
    return {
      ...restGroup,
      steps: slimSteps,
    };
  });

  return { timeline: slimTimeline, detailsByStepId };
}

/**
 * Memory LRU + optional SQLite WAL cache for step details.
 * Opens and closes file-backed SQLite handles per cold-storage operation so Windows temp cleanups never hit EBUSY.
 */
export function createStepDetailStore({ dbPath = "", maxMemorySessions = 160 } = {}) {
  const memCache = new Map(); // sessionId -> { version, steps: Map<stepId, object> }
  const persistedStateBySession = new Map(); // sessionId -> { version, stepJsonById: Map<stepId, string>, lastSavedAt: number }
  const pendingCoalescedWrites = new Map(); // sessionId -> { timer, version, steps }
  let inMemoryDb = null; // Kept only if dbPath === ":memory:"
  let schemaReady = false;
  let closed = false;

  function withDb(fn) {
    if (closed || !dbPath) return undefined;
    const sqlite = getSqliteSync();
    if (!sqlite?.DatabaseSync) return undefined;

    if (dbPath === ":memory:") {
      if (!inMemoryDb) {
        inMemoryDb = new sqlite.DatabaseSync(":memory:");
        inMemoryDb.exec(`
          CREATE TABLE IF NOT EXISTS step_details (
            session_id TEXT NOT NULL,
            step_id TEXT NOT NULL,
            version TEXT NOT NULL DEFAULT '',
            detail_json TEXT NOT NULL,
            updated_at INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (session_id, step_id)
          ) WITHOUT ROWID;
        `);
      }
      try {
        return fn(inMemoryDb);
      } catch {
        return undefined;
      }
    }

    let db = null;
    try {
      mkdirSync(path.dirname(dbPath), { recursive: true });
      db = new sqlite.DatabaseSync(dbPath);
      db.exec("PRAGMA busy_timeout = 3000;");
      if (!schemaReady) {
        db.exec(`
          PRAGMA journal_mode = WAL;
          PRAGMA synchronous = NORMAL;
          PRAGMA journal_size_limit = 8388608;
          CREATE TABLE IF NOT EXISTS step_details (
            session_id TEXT NOT NULL,
            step_id TEXT NOT NULL,
            version TEXT NOT NULL DEFAULT '',
            detail_json TEXT NOT NULL,
            updated_at INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (session_id, step_id)
          ) WITHOUT ROWID;
        `);
        schemaReady = true;
      }
      return fn(db);
    } catch {
      return undefined;
    } finally {
      if (db) {
        try {
          db.close();
        } catch {}
      }
    }
  }

  function touchMemoryEntry(sessionId, entry) {
    if (memCache.has(sessionId)) {
      memCache.delete(sessionId);
    }
    memCache.set(sessionId, entry);
    while (memCache.size > maxMemorySessions) {
      const oldestKey = memCache.keys().next().value;
      if (oldestKey === undefined) break;
      memCache.delete(oldestKey);
    }
  }

  function flushSessionStepsToDb(sessionId, verStr, stepsMap) {
    if (closed || !dbPath || !sessionId || !(stepsMap instanceof Map) || stepsMap.size === 0) return false;
    const nextJsonById = new Map();
    for (const [sid, detail] of stepsMap.entries()) {
      nextJsonById.set(sid, JSON.stringify(detail));
    }

    const prevPersisted = persistedStateBySession.get(sessionId);
    if (prevPersisted) {
      let sameAll = prevPersisted.stepJsonById.size === nextJsonById.size;
      if (sameAll) {
        for (const [sid, json] of nextJsonById.entries()) {
          if (prevPersisted.stepJsonById.get(sid) !== json) {
            sameAll = false;
            break;
          }
        }
      }
      if (sameAll) {
        prevPersisted.version = verStr;
        return false;
      }
    }

    let wrote = false;
    withDb((sqlDb) => {
      let baseline = prevPersisted?.stepJsonById || null;
      if (!baseline) {
        const existingRows = sqlDb
          .prepare("SELECT step_id, version, detail_json FROM step_details WHERE session_id = ?")
          .all(sessionId);
        if (existingRows.length > 0) {
          baseline = new Map();
          for (const r of existingRows) {
            baseline.set(String(r.step_id), String(r.detail_json || ""));
          }
        }
      }

      const toDelete = [];
      const toUpsert = [];
      if (baseline) {
        for (const oldId of baseline.keys()) {
          if (!nextJsonById.has(oldId)) toDelete.push(oldId);
        }
        for (const [sid, json] of nextJsonById.entries()) {
          if (baseline.get(sid) !== json) toUpsert.push([sid, json]);
        }
      } else {
        for (const [sid, json] of nextJsonById.entries()) {
          toUpsert.push([sid, json]);
        }
      }

      if (toDelete.length === 0 && toUpsert.length === 0) {
        persistedStateBySession.set(sessionId, {
          version: verStr,
          stepJsonById: nextJsonById,
          lastSavedAt: Date.now(),
        });
        return;
      }

      const now = Date.now();
      const stmtDelOne = sqlDb.prepare("DELETE FROM step_details WHERE session_id = ? AND step_id = ?");
      const stmtIns = sqlDb.prepare(
        "INSERT OR REPLACE INTO step_details (session_id, step_id, version, detail_json, updated_at) VALUES (?, ?, ?, ?, ?)"
      );
      sqlDb.exec("BEGIN IMMEDIATE");
      try {
        for (const sid of toDelete) {
          stmtDelOne.run(sessionId, sid);
        }
        for (const [sid, json] of toUpsert) {
          stmtIns.run(sessionId, sid, verStr, json, now);
        }
        sqlDb.exec("COMMIT");
        wrote = true;
        persistedStateBySession.set(sessionId, {
          version: verStr,
          stepJsonById: nextJsonById,
          lastSavedAt: now,
        });
      } catch {
        try {
          sqlDb.exec("ROLLBACK");
        } catch {}
      }
    });
    return wrote;
  }

  function saveSessionSteps(sessionId, version, detailsByStepId, { coalesceMs = 0 } = {}) {
    if (closed || !sessionId || !(detailsByStepId instanceof Map)) return;
    const verStr = String(version || "");
    const existing = memCache.get(sessionId);
    if (existing && verStr && existing.version === verStr && existing.steps.size === detailsByStepId.size) {
      touchMemoryEntry(sessionId, existing);
      return;
    }

    const cloned = new Map(detailsByStepId);
    touchMemoryEntry(sessionId, { version: verStr, steps: cloned });

    if (!dbPath || cloned.size === 0) return;

    const pending = pendingCoalescedWrites.get(sessionId);
    const prevSavedAt = persistedStateBySession.get(sessionId)?.lastSavedAt || 0;
    const now = Date.now();
    if (coalesceMs > 0 && now - prevSavedAt < coalesceMs) {
      if (pending) {
        pending.version = verStr;
        pending.steps = cloned;
        return;
      }
      const waitMs = Math.max(250, coalesceMs - (now - prevSavedAt));
      const timer = setTimeout(() => {
        const entry = pendingCoalescedWrites.get(sessionId);
        pendingCoalescedWrites.delete(sessionId);
        if (entry && !closed) {
          flushSessionStepsToDb(sessionId, entry.version, entry.steps);
        }
      }, waitMs);
      timer.unref?.();
      pendingCoalescedWrites.set(sessionId, { timer, version: verStr, steps: cloned });
      return;
    }

    if (pending) {
      clearTimeout(pending.timer);
      pendingCoalescedWrites.delete(sessionId);
    }
    flushSessionStepsToDb(sessionId, verStr, cloned);
  }

  function getStepDetail(sessionId, stepId, expectedVersion = "") {
    if (closed || !sessionId || !stepId) return null;
    const verStr = String(expectedVersion || "");

    const mem = memCache.get(sessionId);
    if (mem && (!verStr || !mem.version || mem.version === verStr)) {
      const hit = mem.steps.get(stepId);
      if (hit) {
        touchMemoryEntry(sessionId, mem);
        return { ...hit, cached: "memory" };
      }
    }

    if (dbPath) {
      const hit = withDb((sqlDb) => {
        const row = sqlDb
          .prepare("SELECT version, detail_json FROM step_details WHERE session_id = ? AND step_id = ?")
          .get(sessionId, stepId);
        if (!row || (verStr && row.version && row.version !== verStr)) return null;
        const parsed = JSON.parse(row.detail_json);
        return parsed && typeof parsed === "object" ? { parsed, version: row.version } : null;
      });
      if (hit?.parsed) {
        const bucket = memCache.get(sessionId) || { version: hit.version || verStr, steps: new Map() };
        if (verStr && bucket.version && bucket.version !== verStr) {
          bucket.version = hit.version || verStr;
          bucket.steps.clear();
        }
        bucket.steps.set(stepId, hit.parsed);
        touchMemoryEntry(sessionId, bucket);
        return { ...hit.parsed, cached: "sqlite" };
      }
    }

    return null;
  }

  function getSessionVersion(sessionId) {
    if (closed || !sessionId) return "";
    const mem = memCache.get(sessionId);
    if (mem?.version) return mem.version;
    if (dbPath) {
      const ver = withDb((sqlDb) => {
        const row = sqlDb.prepare("SELECT version FROM step_details WHERE session_id = ? LIMIT 1").get(sessionId);
        return String(row?.version || "");
      });
      if (ver) return ver;
    }
    return "";
  }

  function clearSession(sessionId) {
    if (!sessionId) return;
    memCache.delete(sessionId);
    persistedStateBySession.delete(sessionId);
    const pending = pendingCoalescedWrites.get(sessionId);
    if (pending) {
      clearTimeout(pending.timer);
      pendingCoalescedWrites.delete(sessionId);
    }
    if (dbPath) {
      withDb((sqlDb) => {
        sqlDb.prepare("DELETE FROM step_details WHERE session_id = ?").run(sessionId);
      });
    }
  }

  function close() {
    if (closed) return;
    for (const [sessionId, pending] of pendingCoalescedWrites.entries()) {
      clearTimeout(pending.timer);
      try {
        flushSessionStepsToDb(sessionId, pending.version, pending.steps);
      } catch {}
    }
    pendingCoalescedWrites.clear();
    closed = true;
    memCache.clear();
    persistedStateBySession.clear();
    if (inMemoryDb) {
      try {
        inMemoryDb.close();
      } catch {}
      inMemoryDb = null;
    }
  }

  return {
    saveSessionSteps,
    getStepDetail,
    getSessionVersion,
    clearSession,
    close,
  };
}
