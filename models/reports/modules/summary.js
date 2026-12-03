// REPORT MODULE - AI summary ("In plain words")
// The text is written by the AI in the report controller (it needs to wait
// for the AI), from the report's own tables only: totals, averages and
// percentages, never individual students. This file just reserves the slot.
module.exports = {
  id: "summary",
  title: "In plain words",
  description: "A short AI-written summary of this report. Check it before sharing.",
  compute() {
    return { points: [], note: "", table: { columns: ["Summary"], rows: [] } };
  },
};
