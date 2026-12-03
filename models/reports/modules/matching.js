// REPORT MODULE - Who is included
// How many students took both surveys (and count toward before/after
// change), only the pre-survey, or only the post-survey. A post-survey
// with no matching pre-survey is reported like a one-time survey.
const { fmt } = require("../data");

module.exports = {
  id: "matching",
  title: "Who is included",
  description: "Students who took both surveys, and those who took only one.",
  compute(data) {
    const key = (r) => [r.participant_id, r.program || "", r.cohort || ""].join("|");
    const preIds = new Set(data.pre.filter((r) => r.participant_id).map(key));
    const postIds = new Set(data.post.filter((r) => r.participant_id).map(key));
    const both = data.pairs.length;
    const preOnly = [...preIds].filter((k) => !postIds.has(k)).length;
    const postOnly = [...postIds].filter((k) => !preIds.has(k)).length;
    const noId = [...data.pre, ...data.post].filter((r) => !r.participant_id).length;
    const total = both + preOnly + postOnly;
    const parts = [
      { label: "Took both surveys", value: both, color: "var(--post)" },
      { label: "Pre-survey only", value: preOnly, color: "var(--pre)" },
      { label: "Post-survey only", value: postOnly, color: "#cfc8c1" },
    ];
    return {
      parts,
      total,
      noId,
      bothPct: total ? (both / total) * 100 : null,
      table: {
        columns: ["Group", "Students", "Share"],
        rows: [...parts.map((p) => [p.label, p.value, fmt.pct(total ? (p.value / total) * 100 : null)]), ...(noId ? [["Responses without a student ID (can't be matched)", noId, ""]] : [])],
      },
    };
  },
};
