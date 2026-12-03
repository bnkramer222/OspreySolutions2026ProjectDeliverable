// MODEL - Dashboard (Jude)
// Reads live numbers from the survey database (see models/surveyModel.js).
// All functions are async: call them with "await".
const db = require("../db/database");
const surveyModel = require("./surveyModel");
const reports = require("./reports");

// Most rows the Survey responses page sends to the browser at once.
// DataTables then sorts, searches and pages them instantly in the browser.
// If a filter matches more than this, the page asks the user to narrow it.
const MAX_ROWS = 5000;

// Two-letter state pulled out of "Atlanta, GA" (Postgres regex, \y = word boundary)
const STATE_SQL = "substring(r.location from ',\\s*([A-Z]{2})\\y')";

// A pre row is "matched" when the same student ID has a post row in the same
// program + cohort (and the other way round). Same rule as the reports.
const MATCHED_SQL = `(r.survey_type IN ('pre', 'post') AND r.participant_id IS NOT NULL AND EXISTS (
  SELECT 1 FROM survey_responses o
  WHERE o.participant_id = r.participant_id
    AND coalesce(o.program, '') = coalesce(r.program, '')
    AND coalesce(o.cohort, '') = coalesce(r.cohort, '')
    AND o.survey_type = CASE r.survey_type WHEN 'pre' THEN 'post' ELSE 'pre' END))`;

// Builds the WHERE parts shared by both pages. Every value goes in as a $1, $2...
// parameter, never pasted into the SQL. "r" is survey_responses, "f" is files.
function filterSql(filters, params) {
  const where = [];
  for (const f of reports.FILTERS) if (filters[f.key]) where.push(`r.${f.column} = $${params.push(filters[f.key])}`);
  if (filters.state) where.push(`${STATE_SQL} = $${params.push(filters.state)}`);
  if (filters.from) where.push(`r.survey_date >= $${params.push(filters.from)}`);
  if (filters.to) where.push(`r.survey_date <= $${params.push(filters.to)}`);
  // Survey responses page only
  if (filters.type) where.push(`r.survey_type = $${params.push(filters.type)}`);
  if (filters.matched === "yes") where.push(MATCHED_SQL);
  if (filters.matched === "no") where.push(`r.survey_type IN ('pre', 'post') AND NOT ${MATCHED_SQL}`);
  if (filters.student) where.push(`r.participant_id ILIKE $${params.push(`%${filters.student}%`)}`);
  return where;
}

// Values for every filter dropdown (same lists the Reports page uses, plus state)
async function filterOptions() {
  const [options, states] = await Promise.all([
    reports.filterOptions(),
    db.all(`SELECT DISTINCT ${STATE_SQL} AS v FROM survey_responses r WHERE r.location IS NOT NULL ORDER BY 1`),
  ]);
  return { ...options, state: states.map((s) => s.v).filter(Boolean) };
}

module.exports = {
  MAX_ROWS,
  filterOptions,

  // Headline numbers + recent imports for the main dashboard
  async summary() {
    const [overview, recent, report] = await Promise.all([
      surveyModel.overview(),
      surveyModel.recentImports(6),
      reports.build({}, ["knowledge", "behavior"], { matchedOnly: true, minGroup: 5 }),
    ]);
    const [knowledge, behavior] = report.sections;
    return { overview, recent, knowledge, behavior };
  },

  // One row per school / site, so sites can be compared side by side.
  // Filters (program, cohort, dates...) apply BEFORE counting, so picking
  // "Fall 2026" shows each school's Fall 2026 numbers only.
  //   expected     = students with a pre-survey who should get a post-survey
  //   followed     = how many of those also have a post-survey
  //   matched      = students with both surveys
  async getSchools(filters = {}) {
    const params = [];
    const where = ["r.school IS NOT NULL", ...filterSql(filters, params)];
    return db.all(
      `WITH r AS (
         SELECT r.*, f.expects_post, coalesce(r.program, '') AS p, coalesce(r.cohort, '') AS c
         FROM survey_responses r JOIN files f ON f.id = r.file_id
         WHERE ${where.join(" AND ")}
       ), pre AS (
         SELECT DISTINCT ON (participant_id, p, c) school, participant_id, p, c, expects_post
         FROM r WHERE survey_type = 'pre' AND participant_id IS NOT NULL ORDER BY participant_id, p, c, id DESC
       ), post AS (
         SELECT DISTINCT ON (participant_id, p, c) participant_id, p, c
         FROM r WHERE survey_type = 'post' AND participant_id IS NOT NULL ORDER BY participant_id, p, c, id DESC
       ), follow AS (
         SELECT pre.school,
                count(*) FILTER (WHERE pre.expects_post)::int AS expected,
                count(post.participant_id) FILTER (WHERE pre.expects_post)::int AS followed,
                count(post.participant_id)::int AS matched
         FROM pre LEFT JOIN post USING (participant_id, p, c) GROUP BY pre.school
       ), s AS (
         SELECT school, max(location) AS location, max(site_type) AS site_type,
                count(*) FILTER (WHERE survey_type = 'pre')::int AS pre_count,
                count(*) FILTER (WHERE survey_type = 'post')::int AS post_count,
                count(*) FILTER (WHERE survey_type = 'general')::int AS general_count,
                count(DISTINCT participant_id)::int AS students,
                array_agg(DISTINCT program) FILTER (WHERE program IS NOT NULL) AS programs,
                array_agg(DISTINCT cohort) FILTER (WHERE cohort IS NOT NULL) AS cohorts,
                to_char(min(survey_date), 'YYYY-MM-DD') AS first_date,
                to_char(max(survey_date), 'YYYY-MM-DD') AS last_date
         FROM r GROUP BY school
       )
       SELECT s.*, coalesce(follow.expected, 0) AS expected, coalesce(follow.followed, 0) AS followed,
              coalesce(follow.matched, 0) AS matched
       FROM s LEFT JOIN follow USING (school)
       ORDER BY s.school`,
      params,
    );
  },

  // Individual survey responses for the data browser (newest first, up to MAX_ROWS)
  // plus totals for the whole filtered set and the questions to offer as columns.
  async getRecords(filters = {}) {
    const params = [];
    const where = filterSql(filters, params);
    const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const [totals, rows, questions] = await Promise.all([
      db.get(
        `SELECT count(*)::int AS total,
                count(DISTINCT r.participant_id)::int AS students,
                count(*) FILTER (WHERE r.survey_type = 'pre')::int AS pre,
                count(*) FILTER (WHERE r.survey_type = 'post')::int AS post,
                count(*) FILTER (WHERE r.survey_type = 'general')::int AS general,
                count(*) FILTER (WHERE r.survey_type = 'pre' AND ${MATCHED_SQL})::int AS matched
         FROM survey_responses r ${clause}`,
        params,
      ),
      db.all(
        `SELECT r.id, r.survey_type, r.participant_id, r.program, r.school, r.site_type, r.location, r.grade_level,
                r.cohort, r.year, to_char(r.survey_date, 'YYYY-MM-DD') AS survey_date, r.answers, f.name AS file_name,
                ${MATCHED_SQL} AS matched
         FROM survey_responses r JOIN files f ON f.id = r.file_id ${clause}
         ORDER BY r.id DESC LIMIT ${MAX_ROWS}`,
        params,
      ),
      // Hidden questions (Question manager) and quiz scores aren't offered as columns
      db.all("SELECT key, label, kind, max_value::float AS max_value FROM survey_questions WHERE NOT hidden AND kind <> 'score' ORDER BY created_at, key"),
    ]);
    // Only questions that actually appear in these rows
    const present = new Set(rows.flatMap((r) => Object.keys(r.answers || {})));
    return { totals, rows, questions: questions.filter((q) => present.has(q.key)) };
  },
};
