// CONTROLLER - Dashboard (Jude)
const dashboardModel = require("../models/dashboardModel");
const { fmt } = require("../models/reports");

// Filters both data pages understand. Most use the same names as the
// Reports page, so "Report" links can pass them straight through.
const FILTER_KEYS = ["program", "siteType", "school", "cohort", "year", "grade", "location", "state", "from", "to"];
const isDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v);

// Turns the query string into a clean filters object (blank values dropped)
function readFilters(query, keys = FILTER_KEYS) {
  const filters = {};
  for (const k of keys) {
    const v = typeof query[k] === "string" ? query[k].trim().slice(0, 120) : "";
    if (!v) continue;
    if ((k === "from" || k === "to") && !isDate(v)) continue;
    if (k === "type" && !["pre", "post", "general"].includes(v)) continue;
    if (k === "matched" && !["yes", "no"].includes(v)) continue;
    filters[k] = v;
  }
  return filters;
}

// Builds a query string from filters, e.g. for "Report" and "Responses" links
const qs = (obj) => new URLSearchParams(Object.entries(obj).filter(([, v]) => v)).toString();

// Data for an inline <script>: JSON with "<" escaped so it can't close the tag
const safeJson = (data) => JSON.stringify(data).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");

// GET /dashboard - headline numbers, quick results, recent imports
exports.index = async (req, res, next) => {
  try {
    res.render("dashboard/index", { title: "Dashboard", ...(await dashboardModel.summary()), fmt });
  } catch (err) {
    next(err);
  }
};

// GET /dashboard/schools?state=GA&program=...&cohort=... - compare schools side by side
exports.schools = async (req, res, next) => {
  try {
    const filters = readFilters(req.query);
    const [options, schools] = await Promise.all([dashboardModel.filterOptions(), dashboardModel.getSchools(filters)]);
    res.render("dashboard/schools", { title: "Schools", schools, options, filters, qs, fmt });
  } catch (err) {
    next(err);
  }
};

// GET /dashboard/data?type=pre&school=...&matched=no - browse survey responses
exports.data = async (req, res, next) => {
  try {
    const filters = readFilters(req.query, [...FILTER_KEYS, "type", "matched", "student"]);
    const [options, result] = await Promise.all([dashboardModel.filterOptions(), dashboardModel.getRecords(filters)]);
    // Rows go to the browser as JSON; DataTables draws the table from it
    const rows = result.rows.map((r) => ({
      type: r.survey_type,
      id: r.participant_id,
      school: r.school,
      siteType: r.site_type,
      location: r.location,
      program: r.program,
      grade: r.grade_level,
      cohort: r.cohort,
      year: r.year,
      date: r.survey_date,
      matched: r.matched,
      file: r.file_name,
      a: r.answers || {},
    }));
    res.render("dashboard/data", {
      title: "Survey data",
      ...result,
      rowsJson: safeJson(rows),
      questionsJson: safeJson(result.questions),
      maxRows: dashboardModel.MAX_ROWS,
      options,
      filters,
      qs,
      fmt,
    });
  } catch (err) {
    next(err);
  }
};
