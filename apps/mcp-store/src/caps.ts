/** Result rows per call; a report grouped by terminal over a year can be far larger than a model should read. */
export const MAX_TOOL_ROWS = 500;

export const capRows = <T extends { rows: readonly unknown[] }>(report: T) => ({
  ...report,
  rows: report.rows.slice(0, MAX_TOOL_ROWS),
  truncated: report.rows.length > MAX_TOOL_ROWS,
});
