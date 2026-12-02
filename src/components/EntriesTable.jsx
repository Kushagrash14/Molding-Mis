import { useState, useMemo, useRef, useEffect, useCallback } from "react";
import { computeMetrics, pct, inr, isEntryPastTwelveHours } from "../lib/calculations.js";
import { grantCovers } from "../lib/accessGrants.js";
import { exportProductionToExcel, exportProductionToCSV } from "../lib/excelExport.js";
import Pill from "./Pill.jsx";
import ExcelExportModal from "./ExcelExportModal.jsx";

const PAGE_SIZE = 50;

export default function EntriesTable({
  entries,
  master,
  machines = [],
  shifts = [],
  locations = [],
  plants = [],
  reasonCodes = [],
  viewerRole,
  onEdit,
  scopeToUser,
  accessGrants = [],
  viewerId,
  serverPaging = false,
}) {
  const [searchTerm, setSearchTerm] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [filterPlant, setFilterPlant] = useState("all");
  const [exporting, setExporting] = useState(false);
  const [exportSuccess, setExportSuccess] = useState(false);
  const [showExportModal, setShowExportModal] = useState(false);
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);
  const [pagedRows, setPagedRows] = useState([]);
  const [serverTotal, setServerTotal] = useState(0);
  const [loadingPage, setLoadingPage] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadError, setLoadError] = useState("");
  const fetchSeqRef = useRef(0);

  const tableScrollRef = useRef(null);

  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(searchTerm.trim()), 300);
    return () => clearTimeout(t);
  }, [searchTerm]);

  useEffect(() => {
    setVisibleCount(PAGE_SIZE);
    if (tableScrollRef.current) {
      tableScrollRef.current.scrollTop = 0;
    }
  }, [filterPlant, debouncedSearch]);

  const fetchPaged = useCallback(
    async (offset, { append } = { append: false }) => {
      const seq = ++fetchSeqRef.current;
      if (append) setLoadingMore(true);
      else setLoadingPage(true);
      setLoadError("");
      try {
        const params = new URLSearchParams({
          limit: String(PAGE_SIZE),
          offset: String(offset),
        });
        if (filterPlant !== "all") params.set("plant_id", filterPlant);
        if (debouncedSearch) params.set("q", debouncedSearch);
        if (scopeToUser) params.set("entered_by", String(scopeToUser));

        const res = await fetch(`/api/entries?${params.toString()}`);
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.success === false) {
          throw new Error(data.error || "Failed to load entries.");
        }
        if (seq !== fetchSeqRef.current) return;
        const page = Array.isArray(data.entries) ? data.entries : [];
        setServerTotal(Number(data.total) || page.length);
        setPagedRows((prev) => (append ? [...prev, ...page] : page));
      } catch (err) {
        if (seq !== fetchSeqRef.current) return;
        setLoadError(err.message || "Failed to load entries.");
        if (!append) {
          setPagedRows([]);
          setServerTotal(0);
        }
      } finally {
        if (seq === fetchSeqRef.current) {
          setLoadingPage(false);
          setLoadingMore(false);
        }
      }
    },
    [filterPlant, debouncedSearch, scopeToUser]
  );

  useEffect(() => {
    if (!serverPaging) return undefined;
    fetchPaged(0, { append: false });
    return undefined;
  }, [serverPaging, fetchPaged]);

  // Keep visible server rows in sync after local edit/save in App
  useEffect(() => {
    if (!serverPaging || !Array.isArray(entries) || entries.length === 0) return;
    const byId = new Map(entries.map((e) => [e.entry_id, e]));
    setPagedRows((prev) => {
      let changed = false;
      const next = prev.map((row) => {
        const fresh = byId.get(row.entry_id);
        if (fresh && fresh !== row) {
          changed = true;
          return fresh;
        }
        return row;
      });
      return changed ? next : prev;
    });
  }, [entries, serverPaging]);

  const list = scopeToUser ? entries.filter((e) => e.entered_by === scopeToUser) : entries;

  const filtered = useMemo(() => {
    return list.filter((e) => {
      if (filterPlant !== "all" && e.plant_id !== filterPlant) return false;
      if (!searchTerm.trim()) return true;

      const term = searchTerm.toLowerCase();
      const mc =
        (machines.find((x) => x.machine_id === e.machine_id) || {}).machine_no || e.machine_id;
      const pObj = plants.find((p) => p.plant_id === e.plant_id);
      const plantText = pObj ? `${pObj.name} ${pObj.plant_id}` : (e.plant_id || "");

      const matchesRuns = (e.runs || []).some(
        (r) =>
          (r.sap_code || "").toLowerCase().includes(term) ||
          (r.part_no || "").toLowerCase().includes(term) ||
          (r.material_description || "").toLowerCase().includes(term) ||
          (r.cavity_parts || []).some(
            (cp) =>
              (cp.sap_code || "").toLowerCase().includes(term) ||
              (cp.material_description || "").toLowerCase().includes(term) ||
              (cp.part_no || "").toLowerCase().includes(term)
          )
      );

      return (
        String(e.sap_code || "").toLowerCase().includes(term) ||
        String(e.shift_date || "").toLowerCase().includes(term) ||
        String(e.shift_id || "").toLowerCase().includes(term) ||
        String(mc || "").toLowerCase().includes(term) ||
        plantText.toLowerCase().includes(term) ||
        (e.entered_by_name || "").toLowerCase().includes(term) ||
        matchesRuns
      );
    });
  }, [list, searchTerm, filterPlant, machines, plants]);

  const sorted = useMemo(() => {
    return [...filtered].sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
  }, [filtered]);

  // Level-2: server pages. Level-1 fallback: client slice.
  const visibleRows = serverPaging ? pagedRows : sorted.slice(0, visibleCount);
  const totalMatches = serverPaging ? serverTotal : sorted.length;
  const showingCount = serverPaging
    ? pagedRows.length
    : Math.min(visibleCount, totalMatches);
  const hasMore = showingCount < totalMatches;

  function handleExportExcel() {
    if (sorted.length === 0) {
      alert("No data available in current table view to export.");
      return;
    }
    setExporting(true);
    setTimeout(() => {
      try {
        const pObj = plants.find((p) => p.plant_id === filterPlant);
        const scopeLabel =
          filterPlant !== "all"
            ? `${pObj?.name || filterPlant}`
            : searchTerm
            ? `Filtered_Search`
            : "All_Plants";

        exportProductionToExcel({
          entries: sorted,
          master,
          machines,
          plants,
          locations,
          shifts,
          reasonCodes,
          filterInfo: scopeLabel,
          viewerRole,
        });

        setExportSuccess(true);
        setTimeout(() => setExportSuccess(false), 3500);
      } catch (err) {
        console.error("Failed to export Excel:", err);
        alert("Export failed: " + err.message);
      } finally {
        setExporting(false);
      }
    }, 150);
  }

  function handleExportCSV() {
    if (sorted.length === 0) {
      alert("No data available in current table view to export.");
      return;
    }
    exportProductionToCSV({
      entries: sorted,
      master,
      machines,
      plants,
      shifts,
      reasonCodes,
      viewerRole,
    });
  }

  return (
    <div>
      {/* Quick Search & Export Toolbar */}
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          marginBottom: "12px",
          gap: "12px",
          flexWrap: "wrap",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
          {/* Plant filter */}
          {plants.length === 1 ? (
            <div
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: "5px",
                background: "#f1f5f9",
                border: "1px solid #cbd5e1",
                padding: "4px 10px",
                borderRadius: "6px",
                fontSize: "12px",
                fontWeight: 700,
                color: "#0f172a",
              }}
              title="Viewing entries for your assigned manufacturing unit"
            >
              <span>🔒</span>
              <span>{plants[0].name}</span>
            </div>
          ) : plants.length > 1 ? (
            <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
              <span style={{ fontSize: "12px", color: "var(--ink-faint)", fontWeight: 700 }}>
                PLANT:
              </span>
              <select
                value={filterPlant}
                onChange={(e) => setFilterPlant(e.target.value)}
                style={{ padding: "0 12px", fontSize: "13px", height: "42px", width: "auto", borderRadius: "8px", border: "1.5px solid #cbd5e1" }}
              >
                <option value="all">All Accessible Plants ({plants.length})</option>
                {plants.map((p) => (
                  <option key={p.plant_id} value={p.plant_id}>
                    🏭 {p.name}
                  </option>
                ))}
              </select>
            </div>
          ) : null}

          <div className="search-box-pro">
            <span className="search-icon">🔍</span>
            <input
              type="text"
              placeholder="Search SAP Code, Part Number, Machine, Shift or Date..."
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
            />
            {searchTerm && (
              <button
                type="button"
                className="clear-btn"
                onClick={() => setSearchTerm("")}
                title="Clear search"
              >
                ✕
              </button>
            )}
          </div>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
          {exportSuccess && (
            <span
              style={{
                fontSize: "12px",
                color: "#15803d",
                fontWeight: 700,
                background: "#dcfce7",
                padding: "6px 10px",
                borderRadius: "6px",
                display: "inline-flex",
                alignItems: "center",
                gap: "4px",
              }}
            >
              ✓ Excel Downloaded!
            </span>
          )}

          <button
            type="button"
            className="btn-excel-export"
            onClick={() => setShowExportModal(true)}
            disabled={list.length === 0}
            title="Export tailored Microsoft Excel (.xlsx) workbook with plant and date filters"
          >
            <span style={{ fontSize: "14px" }}>📊</span>
            <span>Export to Excel (.xlsx)</span>
          </button>

          <button
            type="button"
            className="btn-csv-export"
            onClick={() => setShowExportModal(true)}
            disabled={list.length === 0}
            title="Export Comma-Separated Values (.csv) with plant and date filters"
          >
            📄 CSV
          </button>
        </div>
      </div>

      <div className="table-wrap master-table-wrap" ref={tableScrollRef}>
        <table style={{ minWidth: "1360px" }}>
          <thead>
            <tr>
              <th style={{ width: "130px", minWidth: "130px", textAlign: "center" }}>Plant</th>
              <th style={{ width: "100px", minWidth: "100px" }}>Date</th>
              <th style={{ width: "85px", minWidth: "85px" }}>Shift</th>
              <th style={{ minWidth: "140px" }}>Machine</th>
              <th style={{ width: "130px", minWidth: "120px" }}>SAP Code</th>
              {viewerRole !== "operator" && <th style={{ width: "80px", minWidth: "80px", textAlign: "right" }}>TGT</th>}
              <th style={{ width: "90px", minWidth: "90px", textAlign: "right" }}>OK Prod</th>
              <th style={{ width: "90px", minWidth: "90px", textAlign: "right" }}>Total Rej</th>
              {viewerRole !== "operator" && <th style={{ width: "80px", minWidth: "80px", textAlign: "center" }}>Avail</th>}
              {viewerRole !== "operator" && <th style={{ width: "80px", minWidth: "80px", textAlign: "center" }} title="Performance (BB)">Perf</th>}
              <th style={{ width: "80px", minWidth: "80px", textAlign: "center" }}>Quality</th>
              {viewerRole !== "operator" && <th style={{ width: "90px", minWidth: "90px", textAlign: "center" }}>OEE</th>}
              {viewerRole !== "operator" && <th style={{ width: "120px", minWidth: "110px", textAlign: "right" }}>Shortfall Loss</th>}
              <th style={{ width: "90px", minWidth: "90px", textAlign: "center" }}>Status</th>
              {viewerRole === "admin" && <th style={{ width: "110px", minWidth: "100px" }}>Entered By</th>}
              <th style={{ width: "100px", minWidth: "90px", textAlign: "center" }}>Action</th>
            </tr>
          </thead>
          <tbody>
            {loadingPage && visibleRows.length === 0 && (
              <tr className="empty-row">
                <td
                  colSpan={viewerRole === "admin" ? 16 : viewerRole === "operator" ? 10 : 15}
                  style={{ textAlign: "center", padding: "28px", color: "var(--ink-faint)" }}
                >
                  Loading entries…
                </td>
              </tr>
            )}
            {!loadingPage && loadError && visibleRows.length === 0 && (
              <tr className="empty-row">
                <td
                  colSpan={viewerRole === "admin" ? 16 : viewerRole === "operator" ? 10 : 15}
                  style={{ textAlign: "center", padding: "28px", color: "#b91c1c" }}
                >
                  {loadError}
                </td>
              </tr>
            )}
            {!loadingPage && !loadError && totalMatches === 0 && (
              <tr className="empty-row">
                <td
                  colSpan={viewerRole === "admin" ? 16 : viewerRole === "operator" ? 10 : 15}
                  style={{ textAlign: "center", padding: "28px", color: "var(--ink-faint)" }}
                >
                  No matching shift entries found.
                </td>
              </tr>
            )}
            {visibleRows.map((e) => {
              const metrics = computeMetrics(e, master, reasonCodes);
              const isEntryLocked =
                isEntryPastTwelveHours(e, shifts) &&
                !grantCovers(accessGrants, e.entered_by || viewerId, e.plant_id, e.shift_date);
              const canEdit =
                viewerRole === "admin" ||
                (viewerRole === "operator" &&
                  !isEntryLocked &&
                  (!scopeToUser || e.entered_by === scopeToUser));

              // OEE Color Tag
              const oeePercent = metrics.oee * 100;
              let oeeColor = "#10b981";
              if (oeePercent < 65) oeeColor = "#ef4444";
              else if (oeePercent < 85) oeeColor = "#0284c7";

              const mcName =
                (machines.find((x) => x.machine_id === e.machine_id) || {}).machine_no ||
                e.machine_id;

              const pObj = plants.find((p) => p.plant_id === e.plant_id);
              const plantDisplay = pObj ? pObj.name : (e.plant_id || "Unit-02");

              return (
                <tr key={e.entry_id}>
                  <td>
                    <span
                      style={{
                        padding: "2px 8px",
                        borderRadius: "4px",
                        background: "#eff6ff",
                        color: "#1d4ed8",
                        fontWeight: 700,
                        fontSize: "11px",
                      }}
                    >
                      {plantDisplay}
                    </span>
                  </td>
                  <td>{e.shift_date}</td>
                  <td style={{ fontWeight: 600 }}>Shift {e.shift_id}</td>
                  <td>{mcName}</td>
                  <td>
                    {e.runs && e.runs.length > 1 ? (
                      <div>
                        <span
                          style={{
                            display: "inline-flex",
                            alignItems: "center",
                            gap: "4px",
                            padding: "2px 8px",
                            borderRadius: "12px",
                            background: "#e0f2fe",
                            color: "#0369a1",
                            fontWeight: 700,
                            fontSize: "11px",
                            marginBottom: "4px",
                          }}
                        >
                          🔄 {e.runs.length} Molds Run
                        </span>
                        <div style={{ display: "flex", flexDirection: "column", gap: "2px" }}>
                          {e.runs.map((r, rIdx) => (
                            <div
                              key={rIdx}
                              style={{
                                fontSize: "11.5px",
                                color: "#334155",
                                display: "flex",
                                alignItems: "center",
                                gap: "4px",
                              }}
                            >
                              <span style={{ color: "#94a3b8", fontWeight: 700 }}>#{rIdx + 1}</span>
                              <span className="mono" style={{ fontWeight: 700, color: "#0284c7" }}>
                                {r.sap_code}
                              </span>
                              <span style={{ color: "#64748b", fontSize: "10.5px" }}>
                                ({r.start_time}–{r.end_time} · {r.run_hour}h)
                              </span>
                            </div>
                          ))}
                        </div>
                      </div>
                    ) : (
                      <div>
                        <span className="mono" style={{ fontWeight: 600 }}>
                          {e.primary_sap_code || e.sap_code}
                        </span>
                        {e.runs && e.runs[0]?.is_multi_cavity && e.runs[0]?.cavity_parts && (
                          <div style={{ marginTop: "2px" }}>
                            <span className="part-sap-pill">
                              🔀 {e.runs[0].cavity_parts.map((cp) => `${cp.sap_code}(${cp.cavity}C)`).join(" + ")}
                            </span>
                          </div>
                        )}
                      </div>
                    )}
                  </td>
                  {viewerRole !== "operator" && <td>{Number(metrics.tgt || 0).toLocaleString()}</td>}
                  <td style={{ fontWeight: 700, color: "#16a34a" }}>
                    {Number(e.ok_prod || 0).toLocaleString()}
                  </td>
                  <td
                    style={{
                      color: metrics.total_rej > 0 ? "var(--danger, #ef4444)" : "var(--ink-faint)",
                      fontWeight: metrics.total_rej > 0 ? 600 : 400,
                    }}
                  >
                    {metrics.total_rej}
                  </td>
                  {viewerRole !== "operator" && <td>{pct(metrics.availability)}</td>}
                  {viewerRole !== "operator" && <td>{pct(metrics.productivity)}</td>}
                  <td>{pct(metrics.quality_rate)}</td>
                  {viewerRole !== "operator" && (
                  <td>
                    <span
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: "6px",
                        padding: "2px 8px",
                        borderRadius: "6px",
                        fontWeight: 800,
                        color: oeeColor,
                        background: `${oeeColor}15`,
                        border: `1px solid ${oeeColor}30`,
                      }}
                    >
                      <span
                        style={{
                          width: "6px",
                          height: "6px",
                          borderRadius: "50%",
                          background: oeeColor,
                        }}
                      ></span>
                      {pct(metrics.oee)}
                    </span>
                  </td>
                  )}
                  {viewerRole !== "operator" && (
                    <td
                      style={{
                        color:
                          metrics.shortfall_loss > 0 ? "var(--warn, #d97706)" : "var(--ink-faint)",
                        fontWeight: metrics.shortfall_loss > 0 ? 600 : 400,
                      }}
                    >
                      {metrics.shortfall_loss > 0 ? inr(metrics.shortfall_loss) : "—"}
                    </td>
                  )}
                  <td>
                    <Pill status={isEntryLocked ? "locked" : e.status} />
                  </td>
                  {viewerRole === "admin" && <td>{e.entered_by_name}</td>}
                  <td>
                    {canEdit ? (
                      <button className="btn small secondary" onClick={() => onEdit(e)}>
                        {isEntryLocked ? "Admin Edit" : "Edit"}
                      </button>
                    ) : (
                      <span style={{ fontSize: "11px", color: "var(--ink-faint)" }}>Locked</span>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {(totalMatches > 0 || loadingPage || loadError) && (
        <div className="table-pagination entries-load-more">
          <span>
            {loadingPage && showingCount === 0
              ? "Fetching from server…"
              : (
                <>
                  Showing <strong>{showingCount}</strong> of <strong>{totalMatches}</strong> entries
                  {serverPaging ? " · server page" : ""}
                  {hasMore ? ` · next +${Math.min(PAGE_SIZE, totalMatches - showingCount)}` : ""}
                </>
              )}
          </span>
          <div className="pagination-controls">
            {hasMore ? (
              <button
                type="button"
                className="pagination-btn active"
                disabled={loadingMore || loadingPage}
                onClick={() => {
                  if (serverPaging) {
                    fetchPaged(pagedRows.length, { append: true });
                  } else {
                    setVisibleCount((n) => Math.min(n + PAGE_SIZE, totalMatches));
                  }
                }}
              >
                {loadingMore
                  ? "Loading…"
                  : `Load more (${Math.min(PAGE_SIZE, totalMatches - showingCount)})`}
              </button>
            ) : (
              <button type="button" className="pagination-btn" disabled>
                {totalMatches > 0 ? "All loaded" : "—"}
              </button>
            )}
            {showingCount > PAGE_SIZE && (
              <button
                type="button"
                className="pagination-btn"
                disabled={loadingPage || loadingMore}
                onClick={() => {
                  if (tableScrollRef.current) tableScrollRef.current.scrollTop = 0;
                  if (serverPaging) {
                    fetchPaged(0, { append: false });
                  } else {
                    setVisibleCount(PAGE_SIZE);
                  }
                }}
              >
                Show first 50
              </button>
            )}
          </div>
        </div>
      )}

      {showExportModal && (
        <ExcelExportModal
          isOpen={true}
          onClose={() => setShowExportModal(false)}
          entries={list}
          master={master}
          machines={machines}
          plants={plants}
          locations={locations}
          shifts={shifts}
          reasonCodes={reasonCodes}
          viewerRole={viewerRole}
          defaultPlantId={filterPlant !== "all" ? filterPlant : plants.length === 1 ? plants[0].plant_id : "all"}
        />
      )}
    </div>
  );
}
