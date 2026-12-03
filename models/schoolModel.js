// ============================================================
// MODEL - Schools & sites (one entry per real place)
//
// Survey files write schools many ways: "Lincoln High School", "LHS",
// "lincoln hs ". Each spelling is matched to ONE school here, so reports
// never split a school in two. Site type and region are set once per
// school, so uploads can't mislabel them.
// ============================================================
const db = require("../db/database");
const { SITE_TYPES } = require("./scrubber/fields");

// "Lincoln  H.S." -> "lincoln h s"
const normalize = (name) =>
  String(name || "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

// Looser key for spelling matches: drops generic words, so
// "Lincoln High School", "Lincoln HS" and "lincoln high" all -> "lincoln"
const GENERIC = /\b(the|high school|high|school|hs|h s|senior|sr|academy|of|at|campus)\b/g;
const looseKey = (name) => normalize(name).replace(GENERIC, " ").replace(/\s+/g, "").trim();

// "Lincoln High School" -> "lhs" (to recognise abbreviations)
const initials = (name) => normalize(name).split(" ").filter((w) => w && !["the", "of", "at", "and"].includes(w)).map((w) => w[0]).join("");

// How alike two strings are, 0..1 (edit distance)
function similarity(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const m = a.length;
  const n = b.length;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return 1 - prev[n] / Math.max(m, n);
}

async function list() {
  return db.all(
    `SELECT s.id, s.name, s.site_type, s.region,
            coalesce((SELECT array_agg(a.alias ORDER BY a.alias) FROM school_aliases a WHERE a.school_id = s.id), '{}') AS aliases,
            (SELECT count(*)::int FROM survey_responses r WHERE r.school = s.name) AS students
     FROM schools s ORDER BY s.name`,
  );
}

const get = (id) => db.get("SELECT * FROM schools WHERE id = $1", [id]);

// Matches each spelling to a school.
//   values: ["Lincoln High School", "LHS", ...]
//   -> Map(value -> { school, how, sure })   (school null = no match: new place)
async function matchAll(values) {
  const schools = await db.all("SELECT id, name, site_type, region FROM schools");
  const aliases = await db.all("SELECT alias, school_id FROM school_aliases");
  const byName = new Map(schools.map((s) => [normalize(s.name), s]));
  const byId = new Map(schools.map((s) => [s.id, s]));
  const byAlias = new Map(aliases.map((a) => [a.alias, byId.get(a.school_id)]));
  const out = new Map();
  for (const value of values) {
    const n = normalize(value);
    const key = looseKey(value);
    let match = null;
    if (byName.has(n)) match = { school: byName.get(n), how: "Exact match", sure: true };
    else if (byAlias.has(n)) match = { school: byAlias.get(n), how: "Saved nickname", sure: true };
    else if (key) {
      const same = schools.filter((s) => looseKey(s.name) === key);
      if (same.length === 1) match = { school: same[0], how: "Spelling match", sure: true };
      else {
        let best = null;
        for (const s of schools) {
          const score = similarity(key, looseKey(s.name));
          if (score >= 0.8 && (!best || score > best.score)) best = { s, score };
        }
        if (best) match = { school: best.s, how: "Close spelling", sure: false };
        else {
          const abbrev = n.replace(/ /g, "");
          const hits = abbrev.length >= 2 ? schools.filter((s) => initials(s.name) === abbrev) : [];
          if (hits.length === 1) match = { school: hits[0], how: "Looks like an abbreviation", sure: false };
        }
      }
    }
    out.set(value, match || { school: null, how: "New", sure: false });
  }
  return out;
}

async function create({ name, site_type: siteType, region }) {
  const clean = String(name || "").trim().replace(/\s+/g, " ").slice(0, 120);
  if (!clean) throw new Error("Enter the school's name.");
  const row = await db.get(
    `INSERT INTO schools (name, site_type, region) VALUES ($1, $2, $3)
     ON CONFLICT (name) DO UPDATE SET name = EXCLUDED.name RETURNING *`,
    [clean, SITE_TYPES.includes(siteType) ? siteType : null, String(region || "").trim().slice(0, 80) || null],
  );
  return row;
}

// Changing a school's name, site type or region also updates its saved responses
async function update(id, { name, site_type: siteType, region }) {
  const school = await get(id);
  if (!school) throw new Error("School not found.");
  const newName = String(name || school.name).trim().replace(/\s+/g, " ").slice(0, 120);
  const clash = await db.get("SELECT id FROM schools WHERE name = $1 AND id <> $2", [newName, id]);
  if (clash) throw new Error(`There's already a school called "${newName}". Use Merge instead.`);
  const type = SITE_TYPES.includes(siteType) ? siteType : null;
  const reg = String(region || "").trim().slice(0, 80) || null;
  await db.transaction(async (tx) => {
    await tx.query("UPDATE schools SET name = $2, site_type = $3, region = $4 WHERE id = $1", [id, newName, type, reg]);
    await tx.query("UPDATE survey_responses SET school = $2, site_type = $3, location = $4 WHERE school = $1", [school.name, newName, type, reg]);
    if (newName !== school.name)
      await tx.query("INSERT INTO school_aliases (alias, school_id) VALUES ($1, $2) ON CONFLICT (alias) DO UPDATE SET school_id = $2", [normalize(school.name), id]);
  });
}

async function addAlias(schoolId, alias) {
  const n = normalize(alias);
  if (!n) return;
  await db.run("INSERT INTO school_aliases (alias, school_id) VALUES ($1, $2) ON CONFLICT (alias) DO UPDATE SET school_id = $2", [n, schoolId]);
}

const removeAlias = (schoolId, alias) => db.run("DELETE FROM school_aliases WHERE school_id = $1 AND alias = $2", [schoolId, alias]);

// Merge two entries that are the same place: responses, nicknames and the
// old name all move to the school that's kept
async function merge(fromId, intoId) {
  if (fromId === intoId) return;
  const [from, into] = await Promise.all([get(fromId), get(intoId)]);
  if (!from || !into) throw new Error("School not found.");
  await db.transaction(async (tx) => {
    await tx.query("UPDATE survey_responses SET school = $2, site_type = $3, location = $4 WHERE school = $1", [from.name, into.name, into.site_type, into.region]);
    await tx.query("UPDATE school_aliases SET school_id = $2 WHERE school_id = $1", [fromId, intoId]);
    await tx.query("INSERT INTO school_aliases (alias, school_id) VALUES ($1, $2) ON CONFLICT (alias) DO UPDATE SET school_id = $2", [normalize(from.name), intoId]);
    await tx.query("DELETE FROM schools WHERE id = $1", [fromId]);
  });
  return into;
}

// Pairs of schools that look like the same place (for "Possible duplicate")
async function possibleDuplicates() {
  const schools = await db.all("SELECT id, name FROM schools ORDER BY name");
  const pairs = [];
  for (let i = 0; i < schools.length; i++)
    for (let j = i + 1; j < schools.length; j++) {
      const a = looseKey(schools[i].name);
      const b = looseKey(schools[j].name);
      if (a && (a === b || similarity(a, b) >= 0.85)) pairs.push([schools[i], schools[j]]);
    }
  return pairs.slice(0, 10);
}

module.exports = { normalize, looseKey, list, get, matchAll, create, update, addAlias, removeAlias, merge, possibleDuplicates, SITE_TYPES };
