// ============================================================
// CONTROLLER - Schools & sites page
//   GET  /schools                 -> every school, its site type, region and nicknames
//   POST /schools                 -> add a school
//   POST /schools/:id             -> change name / site type / region
//   POST /schools/:id/alias       -> add a nickname
//   POST /schools/:id/alias/delete-> remove a nickname
//   POST /schools/:id/merge       -> merge into another school (same place)
// ============================================================
const schoolModel = require("../models/schoolModel");

const back = (res, key, text, anchor = "") => res.redirect(`/schools?${key}=${encodeURIComponent(text)}${anchor}`);
const known = (err) => /school|Enter|already|not found/i.test(err.message);

exports.index = async (req, res, next) => {
  try {
    const q = typeof req.query.q === "string" ? req.query.q.trim().toLowerCase() : "";
    const [all, duplicates] = await Promise.all([schoolModel.list(), schoolModel.possibleDuplicates()]);
    const schools = q ? all.filter((s) => s.name.toLowerCase().includes(q) || s.aliases.some((a) => a.includes(q))) : all;
    res.render("schools/index", {
      title: "Schools & sites",
      section: "schools",
      schools,
      allSchools: all,
      total: all.length,
      duplicates,
      q,
      siteTypes: schoolModel.SITE_TYPES,
      regions: [...new Set(all.map((s) => s.region).filter(Boolean))].sort(),
      success: req.query.success || null,
      error: req.query.error || null,
    });
  } catch (err) {
    next(err);
  }
};

exports.create = async (req, res, next) => {
  try {
    const s = await schoolModel.create(req.body);
    back(res, "success", `Added "${s.name}".`);
  } catch (err) {
    if (known(err)) return back(res, "error", err.message);
    next(err);
  }
};

exports.update = async (req, res, next) => {
  try {
    await schoolModel.update(Number(req.params.id), req.body);
    back(res, "success", "Saved. Responses from this school were updated too.", `#school-${req.params.id}`);
  } catch (err) {
    if (known(err)) return back(res, "error", err.message);
    next(err);
  }
};

exports.addAlias = async (req, res, next) => {
  try {
    await schoolModel.addAlias(Number(req.params.id), req.body.alias);
    back(res, "success", "Nickname saved. Uploads that use it will match this school.", `#school-${req.params.id}`);
  } catch (err) {
    next(err);
  }
};

exports.removeAlias = async (req, res, next) => {
  try {
    await schoolModel.removeAlias(Number(req.params.id), String(req.body.alias || ""));
    back(res, "success", "Nickname removed.", `#school-${req.params.id}`);
  } catch (err) {
    next(err);
  }
};

exports.merge = async (req, res, next) => {
  try {
    const into = await schoolModel.merge(Number(req.params.id), Number(req.body.into));
    back(res, "success", into ? `Merged into "${into.name}". Its responses and nicknames moved too.` : "Nothing to merge.");
  } catch (err) {
    if (known(err)) return back(res, "error", err.message);
    next(err);
  }
};
