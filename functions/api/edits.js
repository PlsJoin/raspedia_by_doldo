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

async function ensureTable(db) {
  await db.prepare(
    "CREATE TABLE IF NOT EXISTS edits (" +
      "original_title TEXT PRIMARY KEY, " +
      "title TEXT NOT NULL, " +
      "description TEXT NOT NULL DEFAULT '', " +
      "sections TEXT NOT NULL DEFAULT '[]', " +
      "updated_at TEXT NOT NULL" +
    ")"
  ).run();
}

function parseSections(value) {
  try {
    const sections = JSON.parse(value);
    return Array.isArray(sections) ? sections : [];
  } catch (e) {
    return [];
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

export async function onRequestGet(context) {
  const db = context.env && context.env.DB;
  if (!db) return jsonResponse({ error: "DB binding is not configured" }, 500);
  try {
    await ensureTable(db);
    const result = await db.prepare(
      "SELECT original_title, title, description, sections, updated_at FROM edits"
    ).all();
    const edits = {};
    for (const row of result.results || []) {
      edits[row.original_title] = {
        title: row.title,
        description: row.description,
        sections: parseSections(row.sections),
        updatedAt: row.updated_at
      };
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
    if (text.length > 200000) return jsonResponse({ error: "request too large" }, 413);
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
      await db.prepare("DELETE FROM edits WHERE original_title = ?").bind(originalTitle).run();
      return jsonResponse({ ok: true, deleted: true });
    }
    const edit = body.edit;
    if (!edit || typeof edit !== "object") {
      return jsonResponse({ error: "edit is required" }, 400);
    }
    const title = String(edit.title == null ? "" : edit.title).trim();
    const description = String(edit.description == null ? "" : edit.description).trim();
    const sections = cleanSections(edit.sections);
    if (!title || title.length > 200 || description.length > 5000 || sections === null) {
      return jsonResponse({ error: "invalid edit" }, 400);
    }
    const updatedAt = new Date().toISOString();
    await db.prepare(
      "INSERT INTO edits (original_title, title, description, sections, updated_at) VALUES (?, ?, ?, ?, ?) " +
      "ON CONFLICT(original_title) DO UPDATE SET title = excluded.title, description = excluded.description, sections = excluded.sections, updated_at = excluded.updated_at"
    ).bind(originalTitle, title, description, JSON.stringify(sections), updatedAt).run();
    return jsonResponse({
      ok: true,
      edit: { title: title, description: description, sections: sections, updatedAt: updatedAt }
    });
  } catch (e) {
    return jsonResponse({ error: "failed to save edit" }, 500);
  }
}
