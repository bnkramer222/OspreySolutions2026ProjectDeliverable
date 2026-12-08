// CONTROLLER - Report Generation (Joshua)
// GET /reports            -> report builder with a live preview
// GET /reports/export.csv -> the same report as a CSV file for Excel
// Everything is in the URL, so a report can be bookmarked or shared
// with another staff member and opens the same way.
// Two modes: ?mode=overview (default) = everything by school, region...
//             ?mode=compare = one specific pre file against one post file
const reports = require("../models/reports");
const surveyModel = require("../models/surveyModel");
const ai = require("../models/scrubber/ai");

const FILTER_KEYS = ["program", "siteType", "school", "cohort", "year", "grade", "location", "from", "to", "surveys", "preFile", "postFile"];
const isDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v);

// Turns the query string into a clean report request
function readRequest(query) {
  const mode = query.mode === "compare" ? "compare" : "overview";
  const template = reports.TEMPLATES.find((t) => t.id === query.template) || reports.TEMPLATES[0];
  // Order matters: sections appear in the order they're listed
  let modules = [...new Set([].concat(query.modules || []))].filter((m) => reports.MODULES.some((x) => x.id === m));
  if (mode === "compare") { if (!query.edited) modules = reports.COMPARE_MODULES; }
  else if (template.modules && !query.edited) modules = template.modules;
  if (!modules.length) modules = ["overview"];
  const filters = {};
  for (const k of FILTER_KEYS) {
    const v = typeof query[k] === "string" ? query[k].trim() : "";
    if (k === "surveys") { if (["prepost", "general"].includes(v)) filters[k] = v; continue; }
    if (k === "preFile" || k === "postFile") { if (mode === "compare" && /^\d+$/.test(v)) filters[k] = v; continue; }
    if (v && ((k !== "from" && k !== "to") || isDate(v))) filters[k] = v;
  }
  const minGroup = [1, 5, 10].includes(Number(query.minGroup)) ? Number(query.minGroup) : 5;
  return {
    mode,
    template,
    modules,
    filters,
    options: { matchedOnly: query.matched !== "0", minGroup },
    title: (query.title || "").trim().slice(0, 120) || (mode === "compare" ? "Pre/post comparison" : `${template.id === "custom" ? "Impact" : template.title} report`),
  };
}

const filterText = (filters) => {
  const parts = reports.FILTERS.filter((f) => filters[f.key]).map((f) => (f.key === "grade" ? `Grade ${filters[f.key]}` : filters[f.key]));
  if (filters.from || filters.to) parts.push(`Surveys ${filters.from || "…"} to ${filters.to || "…"}`);
  if (filters.surveys === "prepost") parts.push("Pre/post surveys only");
  if (filters.surveys === "general") parts.push("General surveys only");
  if (filters.preFileName) parts.push(`Pre: ${filters.preFileName}`);
  if (filters.postFileName) parts.push(`Post: ${filters.postFileName}`);
  return parts.length ? parts.join(" · ") : "All programs, schools and cohorts";
};

// AI summaries, remembered for an hour so the same report doesn't ask twice
const summaryCache = new Map();

// Fills the "In plain words" section. Only asks the AI when the user pressed
// "Write summary" (ai=1) or it's already cached, so pages stay fast.
async function fillSummary(report, request, filterText, ask) {
  const section = report.sections.find((s) => s.id === "summary");
  if (!section) return;
  const key = JSON.stringify([request.filters, request.modules, request.options]);
  const cached = summaryCache.get(key);
  if (cached && Date.now() - cached.at < 60 * 60 * 1000) return (section.points = cached.points);
  if (!ai.available()) return (section.note = "AI is off (no GROQ_API_KEY), so there's no written summary.");
  if (!ask) return (section.needsAsk = true);
  const result = await ai.summarizeReport({
    filters: filterText,
    responses: report.counts,
    sections: report.sections.filter((s) => s.id !== "summary").map((s) => ({ title: s.title, columns: s.table.columns, rows: s.table.rows.slice(0, 15) })),
  });
  if (!result.ok) return (section.note = result.message);
  section.points = result.data.points;
  section.table = { columns: ["Summary"], rows: section.points.map((p) => [p]) };
  summaryCache.set(key, { at: Date.now(), points: section.points });
}

// Compare mode: the file dropdowns, and the best post file for a chosen pre file
async function prepareCompare(request) {
  if (request.mode !== "compare") return [];
  const files = await reports.compareFiles();
  if (request.filters.preFile && !request.filters.postFile) {
    const suggested = await reports.suggestPost(request.filters.preFile);
    if (suggested) {
      request.filters.postFile = String(suggested);
      request.suggestedPost = true;
    }
  }
  const byId = Object.fromEntries(files.map((f) => [String(f.id), f]));
  if (request.filters.preFile) request.filters.preFileName = (byId[request.filters.preFile] || {}).name;
  if (request.filters.postFile) request.filters.postFileName = (byId[request.filters.postFile] || {}).name;
  return files;
}

exports.index = async (req, res, next) => {
  try {
    const request = readRequest(req.query);
    const files = await prepareCompare(request);
    const [report, options] = await Promise.all([
      reports.build(request.filters, request.modules, request.options),
      reports.filterOptions(),
    ]);
    await fillSummary(report, request, filterText(request.filters), req.query.ai === "1");
    // Read the raw query string: new URLSearchParams(req.query) would squash
    // repeated values like modules=a&modules=b into "a,b" and lose sections.
    const rawQuery = req.originalUrl.split("?")[1] || "";
    const exportQuery = new URLSearchParams(rawQuery).toString();
    const params = new URLSearchParams(rawQuery);
    params.delete("ai");
    params.set("ai", "1");
    res.render("reports/index", {
      title: "Reports",
      compareFiles: files,
      summaryUrl: `/reports?${params}#summary`,
      request,
      report,
      filterDefs: reports.FILTERS,
      filterOptions: options,
      templates: reports.TEMPLATES,
      modules: reports.MODULES,
      filterText: filterText(request.filters),
      exportUrl: `/reports/export.csv${exportQuery ? "?" + exportQuery : ""}`,
      fmt: reports.fmt,
      generated: new Date().toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" }),
    });
  } catch (err) {
    next(err);
  }
};

exports.exportCsv = async (req, res, next) => {
  try {
    const request = readRequest(req.query);
    await prepareCompare(request);
    const report = await reports.build(request.filters, request.modules, request.options);
    await fillSummary(report, request, filterText(request.filters), false);
    const csv = reports.toCsv(report, { title: request.title, filterText: filterText(request.filters) });
    const name = request.title.replace(/[^a-z0-9]+/gi, "_").replace(/^_|_$/g, "") || "report";
    res.attachment(`${name}.csv`).type("text/csv").send(csv);
  } catch (err) {
    next(err);
  }
};

// GET /reports/questions -> rename questions, set topics, hide from reports
exports.questions = async (req, res, next) => {
  try {
    res.render("reports/questions", {
      title: "Questions",
      questions: await surveyModel.questions(),
      success: req.query.success || null,
    });
  } catch (err) {
    next(err);
  }
};

// POST /reports/questions -> save every row of the form
exports.saveQuestions = async (req, res, next) => {
  try {
    const keys = [].concat(req.body.key || []);
    for (let i = 0; i < keys.length; i++)
      await surveyModel.updateQuestion(keys[i], {
        label: req.body[`label_${i}`],
        topic: req.body[`topic_${i}`],
        hidden: req.body[`hidden_${i}`] === "1",
      });
    res.redirect("/reports/questions?success=" + encodeURIComponent("Saved. Reports now use these names."));
  } catch (err) {
    next(err);
  }
};
