interface Finding {
  summary: string;
  severity: "low" | "medium" | "high";
}
interface Review {
  findings: Finding[];
}

phase("Collect changes");
const base = typeof args.base === "string" ? args.base : undefined;
const changed = await git.changedFiles(base);
const batch = changed.slice(0, 20);

phase("Review");
const findings = await Promise.all(batch.map(async (file) => {
  const review = await agent("review:" + file).ask<Review>(
    "Review the changes to " + JSON.stringify(file) + " for regressions. Read only.",
  );
  for (const finding of review.findings) report({ file, ...finding });
  return { file, findings: review.findings };
}));

phase("Verify");
const check = args.runTests === true
  ? await world.run("npm", ["test"], { timeoutMs: 180000, output: { tail: 4000 } })
  : null;
return { reviewed: batch.length, remaining: changed.length - batch.length, findings, check };
