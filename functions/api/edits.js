const JSON_HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store"
};

function jsonResponse(body, status) {
  return new Response(JSON.stringify(body), {
    status: status || 200,
    headers: JSON_HEADERS
  });
}

let tableReady = null;

function ensureTable(db) {
  if (!tableReady) {
    tableReady = ensureTableOnce(db).catch(error => {
      tableReady = null;
      throw error;
    });
  }
  return tableReady;
}

async function ensureTableOnce(db) {
  await db.prepare(
    "CREATE TABLE IF NOT EXISTS edits (" +
      "original_title TEXT PRIMARY KEY, " +
      "title TEXT NOT NULL, " +
      "description TEXT NOT NULL DEFAULT '', " +
      "sections TEXT NOT NULL DEFAULT '[]', " +
      "updated_at TEXT NOT NULL, " +
      "payload TEXT" +
    ")"
  ).run();
  const info = await db.prepare("PRAGMA table_info(edits)").all();
  const columns = (info.results || []).map(row => row.name);
  if (!columns.includes("payload")) {
    await db.prepare("ALTER TABLE edits ADD COLUMN payload TEXT").run();
  }
  await db.prepare(
    "CREATE TABLE IF NOT EXISTS edit_history (" +
      "id INTEGER PRIMARY KEY AUTOINCREMENT, " +
      "original_title TEXT NOT NULL, " +
      "action TEXT NOT NULL, " +
      "previous_payload TEXT, " +
      "new_payload TEXT, " +
      "created_at TEXT NOT NULL" +
    ")"
  ).run();
}

async function currentPayload(db, originalTitle) {
  const row = await db.prepare(
    "SELECT title, description, sections, updated_at, payload FROM edits WHERE original_title = ?"
  ).bind(originalTitle).first();
  if (!row) return null;
  if (row.payload) return row.payload;
  return JSON.stringify({
    title: row.title,
    description: row.description,
    sections: parseJson(row.sections, []),
    updatedAt: row.updated_at
  });
}

async function recordHistory(db, originalTitle, action, previousPayload, newPayload) {
  await db.prepare(
    "INSERT INTO edit_history (original_title, action, previous_payload, new_payload, created_at) VALUES (?, ?, ?, ?, ?)"
  ).bind(originalTitle, action, previousPayload, newPayload, new Date().toISOString()).run();
}

function parseJson(value, fallback) {
  try {
    const parsed = JSON.parse(value);
    return parsed == null ? fallback : parsed;
  } catch (e) {
    return fallback;
  }
}

function cleanSections(value) {
  if (!Array.isArray(value) || value.length > 100) return null;
  const sections = [];
  for (const section of value) {
    if (!section || typeof section !== "object") return null;
    const title = String(section.title == null ? "" : section.title).trim();
    const text = String(section.text == null ? "" : section.text).trim();
    if (title.length > 200 || text.length > 20000) return null;
    if (text) sections.push({ title: title || "本文", text: text });
  }
  return sections;
}

function cleanStringList(value, maxItems, maxLength) {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > maxItems) return null;
  const items = [];
  const seen = new Set();
  for (const raw of value) {
    const item = String(raw == null ? "" : raw).trim();
    if (!item) continue;
    if (item.length > maxLength) return null;
    if (!seen.has(item)) {
      seen.add(item);
      items.push(item);
    }
  }
  return items;
}

function cleanInfobox(value) {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 50) return null;
  const rows = [];
  for (const row of value) {
    if (!Array.isArray(row) || row.length < 2) return null;
    const key = String(row[0] == null ? "" : row[0]).trim();
    const val = String(row[1] == null ? "" : row[1]).trim();
    if (!key || key.length > 100 || val.length > 2000) return null;
    rows.push([key, val]);
  }
  return rows;
}

export async function onRequestGet(context) {
  const db = context.env && context.env.DB;
  if (!db) return jsonResponse({ error: "DB binding is not configured" }, 500);
  try {
    await ensureTable(db);
    const result = await db.prepare(
      "SELECT original_title, title, description, sections, updated_at, payload FROM edits"
    ).all();
    const edits = {};
    for (const row of result.results || []) {
      const payload = row.payload ? parseJson(row.payload, null) : null;
      if (payload && typeof payload === "object" && !Array.isArray(payload)) {
        edits[row.original_title] = { ...payload, updatedAt: row.updated_at };
      } else {
        const sections = parseJson(row.sections, []);
        edits[row.original_title] = {
          title: row.title,
          description: row.description,
          sections: Array.isArray(sections) ? sections : [],
          updatedAt: row.updated_at
        };
      }
    }
    return jsonResponse({ edits: edits });
  } catch (e) {
    return jsonResponse({ error: "failed to load edits" }, 500);
  }
}

export async function onRequestPost(context) {
  const db = context.env && context.env.DB;
  if (!db) return jsonResponse({ error: "DB binding is not configured" }, 500);
  let body;
  try {
    const text = await context.request.text();
    if (text.length > 300000) return jsonResponse({ error: "request too large" }, 413);
    body = JSON.parse(text);
  } catch (e) {
    return jsonResponse({ error: "invalid JSON" }, 400);
  }
  const originalTitle = body && typeof body.originalTitle === "string" ? body.originalTitle.trim() : "";
  if (!originalTitle || originalTitle.length > 200) {
    return jsonResponse({ error: "originalTitle is required" }, 400);
  }
  try {
    await ensureTable(db);
    if (body.edit === null) {
      const previousPayload = await currentPayload(db, originalTitle);
      await db.prepare("DELETE FROM edits WHERE original_title = ?").bind(originalTitle).run();
      if (previousPayload !== null) {
        await recordHistory(db, originalTitle, "delete", previousPayload, null);
      }
      return jsonResponse({ ok: true, deleted: true });
    }
    const edit = body.edit;
    if (!edit || typeof edit !== "object") {
      return jsonResponse({ error: "edit is required" }, 400);
    }
    const title = String(edit.title == null ? "" : edit.title).trim();
    const description = String(edit.description == null ? "" : edit.description).trim();
    const sections = cleanSections(edit.sections);
    const categories = cleanStringList(edit.categories, 20, 100);
    const related = cleanStringList(edit.related, 50, 200);
    const infobox = cleanInfobox(edit.infobox);
    if (!title || title.length > 200 || description.length > 5000 || sections === null ||
        categories === null || related === null || infobox === null) {
      return jsonResponse({ error: "invalid edit" }, 400);
    }
    const updatedAt = new Date().toISOString();
    const stored = { title: title, description: description, sections: sections, updatedAt: updatedAt };
    if (categories !== undefined) stored.categories = categories;
    if (related !== undefined) stored.related = related;
    if (infobox !== undefined) stored.infobox = infobox;
    const previousPayload = await currentPayload(db, originalTitle);
    await db.prepare(
      "INSERT INTO edits (original_title, title, description, sections, updated_at, payload) VALUES (?, ?, ?, ?, ?, ?) " +
      "ON CONFLICT(original_title) DO UPDATE SET title = excluded.title, description = excluded.description, sections = excluded.sections, updated_at = excluded.updated_at, payload = excluded.payload"
    ).bind(originalTitle, title, description, JSON.stringify(sections), updatedAt, JSON.stringify(stored)).run();
    await recordHistory(db, originalTitle, "save", previousPayload, JSON.stringify(stored));
    return jsonResponse({ ok: true, edit: stored });
  } catch (e) {
    return jsonResponse({ error: "failed to save edit" }, 500);
  }
}
