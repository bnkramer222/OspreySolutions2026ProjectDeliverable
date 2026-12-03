// REPORT MODULE - Answer spread
// For each rating question (1-5 scale): how answers split from the lowest
// to the highest rating. Uses post-survey answers when there are any
// (where students ended up), otherwise general, then pre-survey answers.
module.exports = {
  id: "spread",
  title: "Answer spread",
  description: "How students' ratings split from the lowest to the highest answer.",
  compute(data) {
    const source = data.post.length ? "post" : data.general.length ? "general" : "pre";
    const rows = data[source].map((r) => r.answers);
    const items = data.questions
      .filter((q) => q.kind === "scale")
      .map((q) => {
        const max = Math.round(q.max_value || 5);
        const counts = Array.from({ length: max }, () => 0);
        for (const a of rows) {
          const v = Math.round(a[q.key]);
          if (typeof a[q.key] === "number" && v >= 1 && v <= max) counts[v - 1]++;
        }
        const n = counts.reduce((t, c) => t + c, 0);
        return { q, max, counts, n, shares: counts.map((c) => (n ? (c / n) * 100 : 0)) };
      })
      .filter((i) => i.n > 0);
    const maxScale = Math.max(5, ...items.map((i) => i.max));
    return {
      source,
      sourceText: { post: "post-survey", general: "general survey", pre: "pre-survey" }[source],
      items,
      maxScale,
      table: {
        columns: ["Question", ...Array.from({ length: maxScale }, (_, i) => `Rated ${i + 1}`), "Students"],
        rows: items.map((i) => [i.q.label, ...Array.from({ length: maxScale }, (_, k) => (k < i.max ? `${Math.round(i.shares[k])}%` : "")), i.n]),
      },
    };
  },
};
