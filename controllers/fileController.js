// ============================================================
// CONTROLLER - File Management (Brandon)
// The controller is the "middle man": a route sends a request
// here, the controller gets data from the model, then sends back
// a page (view) or a file.
// Upload flow (with the data scrubber):
//   upload -> scrub -> REVIEW page -> admin approves -> rows saved
// Model calls hit the database, so they're async: every one uses
// "await", and errors go to next(err) (the error page in app.js).
// ============================================================

const path = require("path");
const fileModel = require("../models/fileModel");
const surveyModel = require("../models/surveyModel");
const schoolModel = require("../models/schoolModel");
const F = require("../models/scrubber/fields");

// Heading text for each section. Add a line here to add a new section.
const LABELS = { pre: "Pre-Survey", post: "Post-Survey", general: "General survey" };

// Data every version of the files page needs
const pageData = async (req) => ({
  schoolNames: (await schoolModel.list()).map((s) => s.name), // suggestions for "one place"
  programs: fileModel.PROGRAMS, // dropdown choices (story #41)
  siteTypes: fileModel.SITE_TYPES,
  years: fileModel.YEARS,
  labels: LABELS,
  aiUsage: await surveyModel.aiUsage(),
  success: req.query.success || null, // green banner text
  error: req.query.error || null, // red banner text
});

// Sends the user back to a page with a green or red message.
const sendBack = (res, url, key, text) => res.redirect(`${url}${url.includes("?") ? "&" : "?"}${key}=${encodeURIComponent(text)}`);

// Only send people back to a /files page (never to another site)
const safeBack = (v, fallback = "/files") => (typeof v === "string" && /^\/files(\/status)?(\?|$)/.test(v) ? v : fallback);

// GET /files -> one list of every file, with a simple filter row:
//   ?type=pre|post|general  ?q=search  ?program=  ?year=  ?status=review|imported|not-imported
// GET /files/pre (old links) -> the same list filtered to that type
exports.index = async (req, res, next) => {
  if (req.params.type && !fileModel.TYPES.includes(req.params.type)) return res.status(404).send("Page not found");
  const type = req.params.type || (fileModel.TYPES.includes(req.query.type) ? req.query.type : "");
  const clean = (v) => (typeof v === "string" ? v.trim().slice(0, 100) : "");
  const filters = {
    type,
    q: clean(req.query.q),
    program: fileModel.PROGRAMS.includes(req.query.program) ? req.query.program : "",
    year: fileModel.YEARS.includes(req.query.year) ? req.query.year : "",
    status: ["review", "imported", "not-imported"].includes(req.query.status) ? req.query.status : "",
  };
  try {
    const [files, counts] = await Promise.all([fileModel.list(filters), fileModel.counts()]);
    // Link that keeps the other filters but changes one of them
    const linkWith = (changes) => {
      const params = new URLSearchParams();
      for (const [k, v] of Object.entries({ ...filters, ...changes })) if (v) params.set(k, v);
      const qs = params.toString();
      return `/files${qs ? "?" + qs : ""}`;
    };
    res.render("files/index", {
      title: "Survey files",
      basePath: linkWith({}),
      current: type || "all",
      files,
      counts,
      filters,
      moreFiltersOn: Boolean(filters.program || filters.year || filters.status),
      linkWith,
      ...(await pageData(req)),
    });
  } catch (err) {
    next(err);
  }
};
exports.section = exports.index;

// POST /files/12/type -> fix the survey type the AI picked
exports.changeType = async (req, res, next) => {
  const back = safeBack(req.body.returnTo);
  try {
    const type = req.body.type;
    if (!fileModel.TYPES.includes(type)) return sendBack(res, back, "error", "Choose pre, post or general.");
    const file = await surveyModel.changeType(Number(req.params.id), type);
    sendBack(res, back, "success", `"${file.name}" is now marked as ${LABELS[type]}.`);
  } catch (err) {
    if (/already has|can't|couldn't|survey type column|not found/i.test(err.message)) return sendBack(res, back, "error", err.message);
    next(err);
  }
};

// POST /files/pre/upload  or  POST /files/post/upload
// multer (routes file) has ALREADY checked the tags and read the files
// into memory (req.files[i].buffer). Here we save each one, run the
// scrubber, and send the admin to review them one after another.
exports.upload = async (req, res, next) => {
  const back = safeBack(req.body.returnTo);
  const files = req.files || [];
  const skipped = req.skipped || [];

  if (req.uploadError) return sendBack(res, back, "error", req.uploadError);
  if (!files.length)
    return sendBack(res, back, "error", skipped.length ? `Nothing uploaded: ${skipped.join("; ")}.` : "Please choose a CSV or Excel file to upload.");

  // Every file gets the same tags. Each one is checked, scrubbed and
  // parked for review; then the admin reviews them one after another.
  const chosen = req.params.type || (fileModel.TYPES.includes(req.body.survey) ? req.body.survey : null);
  // School: one place for everyone (where=one), or read from each row (default)
  const oneSchool = req.body.where === "one" ? String(req.body.school || "").trim() : "";
  const tags = { program: req.body.program, school: oneSchool, cohort: (req.body.cohort || "").trim(), year: req.body.year, site_type: "" };
  const queue = [];
  const failed = [...skipped];
  for (const f of files) {
    const name = path.basename(f.originalname);
    try {
      // Duplicate check 1: the exact same file (same bytes), even under another name -> skip it
      const dupes = await fileModel.findDuplicates(name, f.buffer);
      if (dupes.exact) {
        failed.push(`"${name}" is the exact same file as "${dupes.exact.name}", which is already uploaded, so it was skipped`);
        continue;
      }
      // Pre, post or general: chosen on the form, or worked out from the file
      // (survey type column, file name, sheet name, title row, then AI).
      let type = chosen;
      let detection = { source: "chosen", detail: "Chosen when uploading." };
      if (!chosen) {
        detection = await surveyModel.detectSurveyType(f.buffer, name);
        type = detection.type || "pre"; // unknown: the admin chooses on the review page
      }
      // Duplicate check 2: same name as a file already imported in another section
      // -> treat it as a new version of that file (the old one keeps working until approved)
      if (dupes.sameName && dupes.sameName.status !== "new" && dupes.sameName.type !== type && detection.source !== "column") {
        type = dupes.sameName.type;
        detection = { source: "same name", detail: `A file called "${name}" was already imported here, so this upload is treated as a new version of it.` };
      }
      const id = await fileModel.save(type, name, f.buffer, tags, req.session.user.id, detection);
      try {
        await surveyModel.prepare(id);
        queue.push(id);
      } catch (err) {
        await surveyModel.discard(id).catch(() => {});
        failed.push(`"${name}" couldn't be read: ${err.message}`);
      }
    } catch (err) {
      failed.push(`"${name}" couldn't be read: ${err.message}`);
    }
  }

  if (!queue.length) return sendBack(res, back, "error", failed.join(". ") + ".");
  req.session.reviewQueue = queue;
  await saveSession(req);
  const note = queue.length > 1 ? `${queue.length} files uploaded. Review each one, then approve it.` : "";
  const problems = failed.length ? ` Not uploaded: ${failed.join("; ")}.` : "";
  const params = new URLSearchParams();
  if (note || problems) params.set(problems ? "error" : "success", (note + problems).trim());
  res.redirect(`/files/review/${queue[0]}${params.toString() ? "?" + params : ""}`);
};

// After approving or cancelling: the next file from the same upload that
// still needs review, or null when the batch is done.
async function nextInQueue(req, doneId) {
  const queue = (req.session.reviewQueue || []).filter((id) => id !== doneId);
  let next = null;
  for (const id of queue) {
    const f = await surveyModel.getStaged(id);
    if (f && f.staging) {
      next = id;
      break;
    }
  }
  req.session.reviewQueue = next ? queue : [];
  await saveSession(req);
  return next;
}

// Saves the session before redirecting, so the next page sees the queue
const saveSession = (req) => new Promise((resolve) => req.session.save(() => resolve()));

// POST /files/import/:id -> scrub a file that was uploaded before the scrubber existed
exports.importStored = async (req, res, next) => {
  try {
    await surveyModel.prepare(Number(req.params.id));
    res.redirect(`/files/review/${req.params.id}`);
  } catch (err) {
    if (err.message === "File not found") return res.status(404).send("File not found");
    sendBack(res, "/files", "error", `That file couldn't be read: ${err.message}`);
  }
};

// GET /files/review/:id -> what the scrubber found, before anything is saved
exports.review = async (req, res, next) => {
  try {
    const file = await surveyModel.getStaged(Number(req.params.id));
    if (!file) return res.status(404).send("File not found");
    if (!file.staging) return sendBack(res, `/files/${file.type}`, "success", `"${file.name}" has no changes waiting for review.`);
    const { result, overrides } = file.staging;
    const queue = req.session.reviewQueue || [];
    const position = queue.indexOf(file.id);
    // Duplicate check 3: students in this file whose response is already saved from another file
    const existing = await surveyModel.alreadyImported(file.id, result.rows);
    const saved = (req.session.schoolChoices || {})[file.id] || {};
    const schools = (await schoolSummary(result.rows)).map((item) => ({ ...item, choice: saved[item.value] || { choice: defaultChoice(item), newType: "", newRegion: "" } }));
    res.render("files/review", {
      schools,
      allSchools: await schoolModel.list(),
      siteTypes: fileModel.SITE_TYPES,
      duplicates: { overlap: existing.size, total: result.rows.length },
      batch: position >= 0 && queue.length > 1 ? { index: position + 1, total: queue.length, next: queue[position + 1] || null } : null,
      detection: file.type_detection || { source: "chosen", detail: "" },
      title: `Review ${file.name}`,
      file,
      label: LABELS[file.type],
      result,
      rejected: new Set((overrides && overrides.rejected) || []),
      fieldChoices: F.ALL_FIELDS.map(({ key, label, kind }) => ({ key, label, group: kind ? "Survey questions" : "Student / session details" })),
      error: req.query.error || null,
      success: req.query.success || null,
    });
  } catch (err) {
    next(err);
  }
};

// ---------- Schools in a file: match each spelling to one real school ----------
// -> [{ value ("" = blank), count, match: { school, how, sure } }], most students first
async function schoolSummary(rows) {
  const counts = new Map();
  for (const r of rows) counts.set(r.school || "", (counts.get(r.school || "") || 0) + 1);
  const values = [...counts.keys()].filter(Boolean);
  const matches = await schoolModel.matchAll(values);
  return [...counts.entries()]
    .map(([value, count]) => ({ value, count, match: value ? matches.get(value) : { school: null, how: "—", sure: false } }))
    .sort((a, b) => (a.value === "") - (b.value === "") || b.count - a.count);
}
// What the form sends per spelling: school_<i> = "id:12" | "new" | "" and schoolval_<i> = the spelling
function readSchoolChoices(body) {
  const out = {};
  for (let i = 0; i < 1000 && `schoolval_${i}` in body; i++)
    out[body[`schoolval_${i}`]] = { choice: body[`school_${i}`] || "", newType: body[`newtype_${i}`] || "", newRegion: body[`newregion_${i}`] || "" };
  return out;
}
const defaultChoice = (item) => (item.match.school ? `id:${item.match.school.id}` : item.value ? "new" : "");
// Turns the choices into { spelling: { name, site_type, region } } for approve(),
// adding new schools and (if ticked) remembering spellings as nicknames
async function buildSchoolMap(rows, choices, remember) {
  const map = {};
  for (const item of await schoolSummary(rows)) {
    const c = choices[item.value] || { choice: defaultChoice(item) };
    let school = null;
    if (/^id:\d+$/.test(c.choice)) school = await schoolModel.get(Number(c.choice.slice(3)));
    else if (c.choice === "new" && item.value)
      school = await schoolModel.create({ name: item.value, site_type: c.newType || F.inferSiteType(item.value), region: c.newRegion });
    if (!school) continue;
    map[item.value] = { name: school.name, site_type: school.site_type, region: school.region };
    if (remember && item.value && schoolModel.normalize(item.value) !== schoolModel.normalize(school.name)) await schoolModel.addAlias(school.id, item.value);
  }
  return map;
}

// Reads the admin's choices from the review form into "overrides"
function readOverrides(body, result) {
  const columns = {};
  for (const col of result.columns) {
    const choice = body[`col_${col.index}`];
    if (choice && choice !== col.field) columns[col.header] = choice;
    else if (col.source === "admin") columns[col.header] = col.field; // keep earlier choices
  }
  const rejected = result.changes.filter((c) => c.source !== "rule" && !body[`keep_${c.id}`]).map((c) => c.id);
  return { columns, rejected };
}
const sameOverrides = (a, b) => JSON.stringify(a || {}) === JSON.stringify({ columns: (b || {}).columns || {}, rejected: (b || {}).rejected || [] });

// POST /files/review/:id -> re-run the scrubber with the admin's changes
// POST /files/review/:id/approve -> (re-run if needed, then) save the rows
exports.saveReview = async (req, res, next) => {
  const id = Number(req.params.id);
  const approving = req.path.endsWith("/approve");
  try {
    const file = await surveyModel.getStaged(id);
    if (!file || !file.staging) return res.redirect("/files");
    const overrides = readOverrides(req.body, file.staging.result);
    // Pre/Post chosen (or corrected) on the review page
    const picked = fileModel.TYPES.includes(req.body.surveyType) ? req.body.surveyType : null;
    const unknown = file.type_detection && file.type_detection.source === "unknown";
    let typeChanged = false;
    if (picked && (picked !== file.type || unknown)) {
      const detection = { source: "admin", detail: "Chosen on the review page." };
      if (picked !== file.type) await surveyModel.moveSection(id, picked, detection);
      else await require("../db/database").run("UPDATE files SET type_detection = $2 WHERE id = $1", [id, JSON.stringify(detection)]);
      typeChanged = picked !== file.type;
    }
    // School choices survive a "Re-check"
    const schoolChoices = readSchoolChoices(req.body);
    req.session.schoolChoices = { ...(req.session.schoolChoices || {}), [id]: schoolChoices };
    if (typeChanged || !sameOverrides(overrides, file.staging.overrides)) await surveyModel.prepare(id, { ...overrides, reuseAi: true });
    if (!approving) return sendBack(res, `/files/review/${id}`, "success", "Updated. Check the preview below.");
    const fresh = await surveyModel.getStaged(id);
    const schoolMap = await buildSchoolMap(fresh.staging.result.rows, schoolChoices, req.body.rememberSchools === "1");
    const count = await surveyModel.approve(id, req.session.user.id, { skipExisting: req.body.skipExisting === "1", schoolMap });
    if (req.session.schoolChoices) delete req.session.schoolChoices[id];
    const finalType = picked || file.type;
    const message = `✓ "${file.name}" imported: ${count} ${count === 1 ? "response" : "responses"} added to ${LABELS[finalType]} data.`;
    const next = await nextInQueue(req, id);
    if (next) return sendBack(res, `/files/review/${next}`, "success", `${message} Next file:`);
    sendBack(res, `/files/${finalType}`, "success", message);
  } catch (err) {
    if (/couldn't|can't|isn't|No survey answers|empty|already has|Choose whether/.test(err.message)) return sendBack(res, `/files/review/${id}`, "error", err.message);
    next(err);
  }
};

// POST /files/review/:id/cancel -> nothing is saved
exports.cancelReview = async (req, res, next) => {
  try {
    const file = await surveyModel.getStaged(Number(req.params.id));
    if (!file) return res.redirect("/files");
    await surveyModel.discard(file.id);
    const message = file.status === "new" ? `Upload of "${file.name}" cancelled. Nothing was saved.` : `The new version of "${file.name}" was discarded. The previous version is unchanged.`;
    const next = await nextInQueue(req, file.id);
    if (next) return sendBack(res, `/files/review/${next}`, "success", `${message} Next file:`);
    sendBack(res, `/files/${file.type}`, "success", message);
  } catch (err) {
    next(err);
  }
};

// GET /files/pre/survey.csv  (View/Download button) -> the original file
exports.view = async (req, res, next) => {
  const { type, name } = req.params;
  if (!fileModel.TYPES.includes(type)) return res.status(404).send("Page not found");
  try {
    const file = await fileModel.getFile(type, path.basename(name));
    if (!file || !file.content) return res.status(404).send("File not found");
    res.type(path.extname(file.name));
    res.attachment(file.name);
    res.send(file.content);
  } catch (err) {
    next(err);
  }
};

// POST /files/pre/survey.csv/delete
// STORY #17: delete a file.  STORY #18: confirm it was deleted.
exports.remove = async (req, res, next) => {
  const { type } = req.params;
  const name = path.basename(req.params.name);
  if (!fileModel.TYPES.includes(type)) return res.status(404).send("Page not found");
  const back = safeBack(req.body.returnTo);

  // Double-check the typed word here too, in case the page's JavaScript was skipped
  if ((req.body.confirmText || "").trim() !== "DELETE")
    return sendBack(res, back, "error", `"${name}" was not deleted. Type DELETE to confirm.`);

  let result;
  try {
    result = await fileModel.remove(type, name);
  } catch (err) {
    return next(err);
  }
  if (result === "deleted") return sendBack(res, back, "success", `✓ "${name}" and its survey responses were deleted.`);
  if (result === "missing") return sendBack(res, back, "error", `"${name}" was not found. It may already be deleted.`);
  return sendBack(res, back, "error", `"${name}" could not be deleted. Please try again.`);
};

// CSV helpers for the fixes exports
const csvCell = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
const sendCsv = (res, name, rows) => res.attachment(name).type("text/csv").send("\ufeff" + rows.map((r) => r.map(csvCell).join(",")).join("\r\n"));
const SOURCE_TEXT = { rule: "Rule", saved: "Saved fix", ai: "AI suggestion", admin: "Staff choice", auto: "New question", empty: "Empty" };

// GET /files/review/12/fixes.csv -> every fix the scrubber made to this file
exports.fileFixesCsv = async (req, res, next) => {
  try {
    const file = await surveyModel.getStaged(Number(req.params.id));
    if (!file || !file.staging) return res.status(404).send("File not found");
    const changes = [...file.staging.result.changes].sort((a, b) => b.count - a.count);
    const name = `fixes_${file.name.replace(/\.[a-z]+$/i, "")}`.replace(/[^a-z0-9]+/gi, "_");
    sendCsv(res, `${name}.csv`, [["Field", "Before", "After", "Rows", "Source"], ...changes.map((c) => [c.field, c.from, c.to, c.count, SOURCE_TEXT[c.source] || c.source])]);
  } catch (err) {
    next(err);
  }
};

// GET /files/fixes.csv -> the most common fixes across every imported file,
// so PTAT can see which mistakes keep coming up and fix the survey forms
exports.commonFixesCsv = async (req, res, next) => {
  try {
    const rows = await surveyModel.commonFixes();
    sendCsv(res, "most_common_fixes.csv", [["Field", "Before", "After", "Times fixed", "Files", "Source"], ...rows.map((r) => [r.field, r.from, r.to, r.count, r.files, SOURCE_TEXT[r.source] || r.source])]);
  } catch (err) {
    next(err);
  }
};

// GET /files/status -> which groups still need post-surveys
exports.status = async (req, res, next) => {
  try {
    const groups = await surveyModel.completion();
    res.render("files/status", {
      title: "Pre/post status",
      groups,
      current: "status",
      success: req.query.success || null,
      error: req.query.error || null,
    });
  } catch (err) {
    next(err);
  }
};

// GET /files/status/missing.csv?school=..&program=..&cohort=.. -> student IDs with a pre but no post
exports.missingCsv = async (req, res, next) => {
  try {
    const want = (v) => String(v || "");
    const group = (await surveyModel.completion()).find(
      (g) => want(g.school) === want(req.query.school) && want(g.program) === want(req.query.program) && want(g.cohort) === want(req.query.cohort),
    );
    if (!group) return res.status(404).send("Group not found");
    const lines = ["Student ID,School / site,Program,Cohort", ...group.preOnly.map((id) => [id, group.school, group.program, group.cohort].map((v) => `"${String(v || "").replace(/"/g, '""')}"`).join(","))];
    const name = `missing_post_${[group.school, group.cohort].filter(Boolean).join("_")}`.replace(/[^a-z0-9]+/gi, "_");
    res.attachment(`${name}.csv`).type("text/csv").send("\ufeff" + lines.join("\r\n"));
  } catch (err) {
    next(err);
  }
};

// POST /files/expects-post/12 -> tick/untick "Post-survey planned" on a pre file
exports.setExpectsPost = async (req, res, next) => {
  try {
    await fileModel.setExpectsPost(Number(req.params.id), req.body.expectsPost === "1");
    const back = safeBack(req.body.returnTo);
    res.redirect(back);
  } catch (err) {
    next(err);
  }
};
