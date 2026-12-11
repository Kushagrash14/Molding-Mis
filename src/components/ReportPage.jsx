import { useState } from "react";

export function useReportPage(count) {
  const [requested, setPage] = useState(0);
  const pages = Math.max(1, Math.ceil(count / 50));
  const page = Math.min(requested, pages - 1);
  return { page, pages, setPage, start: page * 50, end: (page + 1) * 50 };
}

export function ReportPage({ page, pages, setPage }) {
  if (pages <= 1) return null;
  return <nav className="table-pagination" aria-label="Report pages">
    <button disabled={page === 0} onClick={() => setPage(page - 1)}>Previous</button>
    <span>Page {page + 1} of {pages}</span>
    <button disabled={page + 1 === pages} onClick={() => setPage(page + 1)}>Next</button>
  </nav>;
}
