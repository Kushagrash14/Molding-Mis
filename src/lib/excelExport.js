import * as XLSX from "xlsx";
import {
  calculateHoursBetween,
  computeMetrics,
  findProduct,
  normalizeReasonsMap,
  pct,
} from "./calculations.js";
import { SHIFTS as DEFAULT_SHIFTS } from "../data/referenceData.js";

// After Total Rejection, then after the downtime totals. Same columns for every role.
const REJECTION_COLUMNS = [
  ["rej_startup", "STARTUP"],
  ["rej_power_cut", "POWER CUT"],
  ["rej_short_mould", "SHORT MOULD"],
  ["rej_pin_mark", "PIN MARK"],
  ["rej_flow_mark", "FLOW MARK"],
  ["rej_shrinkage", "SHRINKAGE"],
  ["rej_silver", "SILVER"],
  ["rej_black_spot", "BLACK SPOT"],
  ["rej_crack", "CRACK"],
  ["rej_barrel_clean", "BARREL CLEAN"],
  ["rej_weld_line", "WELD LINE"],
  ["rej_printing", "PRINTING"],
  ["rej_other", "OTHER"],
];

const DOWNTIME_COLUMNS = [
  ["pdt_no_plan", "NO PLAN"],
  ["pdt_no_load", "NO LOAD"],
  ["udt_power_cut", "POWER CUT"],
  ["udt_rm_short", "R/M SHORT"],
  ["udt_no_manpower", "NO MANPOWER"],
  ["pdt_mould_change", "MOULD CHANGE"],
  ["udt_under_maint", "UNDER MAINT"],
  ["udt_trail", "TRAIL"],
  ["pdt_barrel_clean", "BARREL CLEAN"],
  ["udt_cycle_delay", "CYCLE DELAY"],
  ["udt_packaging_mat", "PACKAGING"],
  ["udt_nozzel_chock", "NOZZEL CHOCK"],
  ["udt_5s", "5S"],
  ["udt_barrel_heating", "BARREL HEATING"],
  ["udt_rm_heating", "R/M HEATING"],
  ["udt_under_tool_room", "UNDER TOOL"],
  ["udt_componet_stick", "COMPONET STICK"],
  ["udt_mc_issue", "M/C ISSUE"],
  ["udt_hrtc_issue", "HRTC ISSUE"],
  ["pdt_preventive", "PREVENTIVE"],
  ["pdt_lunch", "LUNCH"],
  ["udt_others", "OTHERS"],
];

function reasonCells(reasonMap, columns, sums) {
  return columns.map(([id], i) => {
    const n = Number(reasonMap[id]) || 0;
    if (sums) sums[i] += n;
    return n || "";
  });
}

function parseCavityCount(val) {
  if (val === undefined || val === null || val === "") return 0;
  if (typeof val === "number") return isNaN(val) ? 0 : val;
  const str = String(val).trim();
  if (str.includes("+")) {
    return str.split("+").reduce((a, b) => a + (Number(b) || 0), 0);
  }
  const n = Number(str);
  return isNaN(n) ? 0 : n;
}

function findShiftForEntry(entry, shifts = []) {
  const list = Array.isArray(shifts) && shifts.length > 0 ? shifts : DEFAULT_SHIFTS;
  const sid = String(entry?.shift_id ?? "").trim();
  return (
    list.find(
      (s) => String(s.shift_id) === sid || String(s.name || "").trim() === sid
    ) || list[0] || { start_time: "07:00", end_time: "19:00", planned_hours: 12 }
  );
}

function resolveRunSapDisplay(run) {
  const parts = run._displayCavityParts || run.cavity_parts;
  if (run.is_multi_cavity && Array.isArray(parts) && parts.length > 0) {
    const saps = parts.map((cp) => String(cp.sap_code || "").trim()).filter(Boolean);
    if (saps.length > 0) return saps.join(" + ");
  }
  return run.display_sap_code || run.primary_sap_code || run.sap_code || "—";
}

function resolveRunMaterialDesc(run, product) {
  const rawParts = run._displayCavityParts || run.cavity_parts;
  if (run.is_multi_cavity && Array.isArray(rawParts) && rawParts.length > 0) {
    const parts = rawParts.filter(
      (cp) => String(cp.sap_code || "").trim() || Number(cp.ok_prod || 0) > 0
    );
    if (parts.length > 0) {
      return parts
        .map(
          (cp) =>
            `${cp.sap_code || `Cav#${cp.cavity_no}`}: ${cp.material_description || "Part"} (${cp.cavity}C · ${cp.ok_prod || 0}pcs)`
        )
        .join(" | ");
    }
  }
  if (product?.material_description) return product.material_description;
  if (run.material_description) return run.material_description;
  if (String(run.sap_code || "") === "DOWN_12H") return "Full Slot Downtime (No Production)";
  return "—";
}

function normalizeReasonEntries(reasons) {
  if (Array.isArray(reasons)) return reasons;
  return Object.entries(normalizeReasonsMap(reasons)).map(([reason_id, value]) => ({
    reason_id,
    value,
  }));
}

/**
 * Expands a shift entry into individual mold-run records with accurate time slots.
 * Preserves EditModal edits for single-run entries and avoids re-entering multi-run
 * recursion inside computeMetrics by stripping `.runs` on expanded items.
 */
export function expandEntryRuns(entry, shifts = []) {
  if (!entry) return [];
  const shiftObj = findShiftForEntry(entry, shifts);
  const runs = Array.isArray(entry.runs) ? entry.runs : [];

  if (runs.length > 1) {
    return runs.map((r, idx) => {
      const startTime = r.start_time || (idx === 0 ? shiftObj?.start_time : "") || "—";
      const endTime =
        r.end_time || (idx === runs.length - 1 ? shiftObj?.end_time : "") || "—";
      const computedHrs =
        startTime !== "—" && endTime !== "—"
          ? calculateHoursBetween(startTime, endTime, shiftObj?.start_time || startTime)
          : 0;
      const plannedHrs =
        Number(r.planned_hours) || computedHrs || Number(shiftObj?.planned_hours || 12);
      const runHr =
        r.run_hour !== undefined && r.run_hour !== "" && r.run_hour !== null
          ? Number(r.run_hour)
          : 0;

      return {
        ...entry,
        ...r,
        runs: undefined,
        plant_id: r.plant_id || entry.plant_id,
        primary_sap_code: r.sap_code || r.primary_sap_code || "",
        sap_code: r.sap_code || "",
        planned_hours: plannedHrs,
        run_hour: runHr,
        ok_prod: Number(r.ok_prod) || 0,
        running_cavity: r.running_cavity ?? entry.running_cavity,
        hr_mp_declare: r.hr_mp_declare ?? r.manpower ?? entry.hr_mp_declare ?? 0,
        reasons: r.reasons ?? [],
        other_dt_remark: r.other_dt_remark ?? null,
        _moldRunLabel: `Mold ${idx + 1}/${runs.length}`,
        _startTime: startTime,
        _endTime: endTime,
        _plannedHours: plannedHrs,
      };
    });
  }

  // Single-run or legacy entry: top-level `entry` carries any EditModal edits.
  const r0 = runs[0] || {};
  const startTime = r0.start_time || entry.start_time || shiftObj?.start_time || "—";
  const endTime = r0.end_time || entry.end_time || shiftObj?.end_time || "—";
  const plannedHrs =
    Number(entry.planned_hours) ||
    Number(r0.planned_hours) ||
    (startTime !== "—" && endTime !== "—"
      ? calculateHoursBetween(startTime, endTime, shiftObj?.start_time || startTime)
      : 0) ||
    Number(shiftObj?.planned_hours || 12);

  const cavityParts =
    r0.is_multi_cavity && Array.isArray(r0.cavity_parts) && r0.cavity_parts.length > 0
      ? r0.cavity_parts
      : null;

  return [
    {
      ...r0,
      ...entry,
      runs: undefined,
      sap_code: entry.primary_sap_code || r0.sap_code || entry.sap_code || "",
      primary_sap_code: entry.primary_sap_code || r0.sap_code || "",
      display_sap_code: entry.sap_code || r0.sap_code || entry.primary_sap_code || "",
      planned_hours: plannedHrs,
      run_hour: Number(entry.run_hour) || 0,
      ok_prod: Number(entry.ok_prod) || 0,
      is_multi_cavity: Boolean(r0.is_multi_cavity),
      cavity_parts: entry.cavity_parts ?? null,
      _displayCavityParts: cavityParts,
      _moldRunLabel: "Mold 1/1",
      _startTime: startTime,
      _endTime: endTime,
      _plannedHours: plannedHrs,
    },
  ];
}

function productFor(master, e) {
  let sap = e.primary_sap_code || e.sap_code || "";
  if (String(sap).includes("+") && !e.primary_sap_code) {
    sap = String(sap).split("+")[0].trim();
  }
  const parts = e._displayCavityParts || e.cavity_parts;
  if ((!sap || String(sap).startsWith("MULTI")) && Array.isArray(parts)) {
    sap = parts.find((cp) => cp.sap_code)?.sap_code || sap;
  }
  return findProduct(master, sap, e.plant_id);
}

function csvCell(val) {
  const s = String(val ?? "");
  return `"${s.replace(/"/g, '""')}"`;
}

// Operators must not see OEE, its A/P factors, target or target-based loss in exports.
const OPERATOR_HIDDEN_COLUMNS = new Set([
  "Target Qty (Pcs)",
  "Availability (%)",
  "Performance (%)",
  "Overall OEE (%)",
  "Shortfall Loss (₹)",
  "TGT",
  "Availability",
  "Performance",
  "OEE",
  "Shortfall Loss (INR)",
]);

function dropHiddenColumns(rows, headerRow, widths) {
  const hidden = new Set(
    headerRow.map((h, i) => (OPERATOR_HIDDEN_COLUMNS.has(h) ? i : -1)).filter((i) => i >= 0)
  );
  const keep = (_, i) => !hidden.has(i);
  return {
    rows: rows.map((r) => (r.length > 1 ? r.filter(keep) : r)),
    widths: widths ? widths.filter(keep) : widths,
  };
}

/**
 * Builds the 3-sheet workbook structure (pure helper, also used for tests).
 */
export function buildProductionWorkbook({
  entries = [],
  master = [],
  machines = [],
  plants = [],
  locations = [],
  shifts = [],
  reasonCodes = [],
  filterInfo = "All Records",
  viewerRole = "admin",
}) {
  const wb = XLSX.utils.book_new();
  const isOperator = viewerRole === "operator";
  const expandedRuns = entries.flatMap((e) => expandEntryRuns(e, shifts));

  // =========================================================================
  // SHEET 1: PRODUCTION REGISTER (1 ROW PER MOLD RUN WITH TIME)
  // =========================================================================
  const sheet1Data = [
    // Header Banner
    [
      isOperator
        ? "PG ELECTROPLAST LIMITED - SHOP FLOOR PRODUCTION REGISTER"
        : "PG ELECTROPLAST LIMITED - SHOP FLOOR PRODUCTION & OEE REGISTER",
    ],
    [
      `Generated: ${new Date().toLocaleString("en-IN")} | Scope: ${filterInfo} | Shift Entries: ${entries.length} | Mold Runs: ${expandedRuns.length}`,
    ],
    [], // Empty row separator
    // Column Headers
    [
      "Entry ID",
      "Plant Name",
      "Location Hub",
      "Shift Date",
      "Shift",
      "Mold Run",
      "Start Time",
      "End Time",
      "Machine ID",
      "Machine No",
      "SAP Code",
      "Material Description",
      "Running Cavity",
      "Planned Hours (Hrs)",
      "Run Hours (Hrs)",
      "Target Qty (Pcs)",
      "OK Production (Pcs)",
      "Total Rejection (Pcs)",
      ...REJECTION_COLUMNS.map(([, name]) => name),
      "Total Produced (Pcs)",
      "Planned DT (Mins)",
      "Unplanned DT (Mins)",
      ...DOWNTIME_COLUMNS.map(([, name]) => name),
      "Availability (%)",
      "Performance (%)",
      "Quality Rate (%)",
      "Overall OEE (%)",
      "Part Price (₹)",
      "OK Value (₹)",
      "Rejection Loss (₹)",
      "Shortfall Loss (₹)",
      "Raw Mat Consumed (Kg)",
      "Tool Change (Pcs)",
      "Manpower (Alloc/Std)",
      "Status",
      "Entered By",
      "Submission Timestamp",
    ],
  ];

  let sumPlannedHrs = 0;
  let sumRunHrs = 0;
  let sumTgt = 0;
  let sumOk = 0;
  let sumRej = 0;
  let sumPdtMin = 0;
  let sumUdtMin = 0;
  let sumOkVal = 0;
  let sumRejVal = 0;
  let sumShortfall = 0;
  let sumMatKg = 0;
  let sumToolChange = 0;
  let sumOee = 0;
  const rejSums = REJECTION_COLUMNS.map(() => 0);
  const dtSums = DOWNTIME_COLUMNS.map(() => 0);

  const runSnapshots = expandedRuns.map((run) => {
    const m = productFor(master, run);
    const metrics = computeMetrics(run, master, reasonCodes);
    const mcObj = machines.find((x) => x.machine_id === run.machine_id) || {};
    const plantObj = plants.find((p) => p.plant_id === run.plant_id) || {};
    const locObj = locations.find((l) => l.location_id === plantObj.location_id) || {};

    const pdtMins = Math.round((metrics.planned_dt || 0) * 60);
    const udtMins = Math.round((metrics.unplanned_dt || 0) * 60);
    const okProd = Number(run.ok_prod) || 0;
    const totalRej = Number(metrics.total_rej) || 0;
    const totalProd = okProd + totalRej;
    const availPct = Number(((metrics.availability || 0) * 100).toFixed(1));
    const prodPct = Number(((metrics.productivity || 0) * 100).toFixed(1));
    const qualPct = Number(((metrics.quality_rate || 0) * 100).toFixed(1));
    const oeePct = Number(((metrics.oee || 0) * 100).toFixed(1));
    const reasonMap = normalizeReasonsMap(run.reasons);
    const rejCells = reasonCells(reasonMap, REJECTION_COLUMNS, rejSums);
    const dtCells = reasonCells(reasonMap, DOWNTIME_COLUMNS, dtSums);

    const plannedHrs = Number(run._plannedHours || run.planned_hours || 0);
    const runHr = Number(run.run_hour) || 0;
    const sapDisplay = resolveRunSapDisplay(run);
    const materialDesc = resolveRunMaterialDesc(run, m);
    const cavityDisplay = parseCavityCount(run.running_cavity) || parseCavityCount(m?.cavity) || 0;
    const partPrice = m ? Number(m.price || 0) : Number(run.price || 0);

    sumPlannedHrs += plannedHrs;
    sumRunHrs += runHr;
    sumTgt += metrics.tgt || 0;
    sumOk += okProd;
    sumRej += totalRej;
    sumPdtMin += pdtMins;
    sumUdtMin += udtMins;
    sumOkVal += metrics.ok_prod_price || 0;
    sumRejVal += metrics.rej_price || 0;
    sumShortfall += metrics.shortfall_loss || 0;
    sumMatKg += metrics.total_consumption || 0;
    sumToolChange += metrics.tool_change_count || 0;
    sumOee += metrics.oee || 0;

    sheet1Data.push([
      run.entry_id,
      plantObj.name || run.plant_id || "Unit-02",
      locObj.name || "Greater Noida",
      run.shift_date,
      `Shift ${run.shift_id}`,
      run._moldRunLabel,
      run._startTime,
      run._endTime,
      run.machine_id,
      mcObj.machine_no || run.machine_id,
      sapDisplay,
      materialDesc,
      cavityDisplay,
      Number(plannedHrs.toFixed(1)),
      Number(runHr.toFixed(1)),
      isOperator ? "—" : metrics.tgt || 0,
      okProd,
      totalRej,
      ...rejCells,
      totalProd,
      pdtMins,
      udtMins,
      ...dtCells,
      availPct,
      prodPct,
      qualPct,
      oeePct,
      partPrice,
      Math.round(metrics.ok_prod_price || 0),
      Math.round(metrics.rej_price || 0),
      isOperator ? "—" : Math.round(metrics.shortfall_loss || 0),
      Number((metrics.total_consumption || 0).toFixed(2)),
      metrics.tool_change_count || 0,
      `${run.hr_mp_declare || 0} / ${m ? m.manpower : 0}`,
      String(run.status || "submitted").toUpperCase(),
      run.entered_by_name || run.entered_by || "—",
      run.created_at ? new Date(run.created_at).toLocaleString("en-IN") : "—",
    ]);

    return { run, m, mcObj, plantObj, sapDisplay, partPrice };
  });

  // Summary row at bottom of Sheet 1
  const avgOeePct =
    expandedRuns.length > 0 ? Number(((sumOee / expandedRuns.length) * 100).toFixed(1)) : 0;
  sheet1Data.push([
    "TOTAL / SUMMARY",
    "",
    "",
    "",
    "",
    `${expandedRuns.length} Runs`,
    "",
    "",
    "",
    "",
    "",
    "",
    "",
    Number(sumPlannedHrs.toFixed(1)),
    Number(sumRunHrs.toFixed(1)),
    isOperator ? "—" : sumTgt,
    sumOk,
    sumRej,
    ...rejSums.map((n) => n || ""),
    sumOk + sumRej,
    sumPdtMin,
    sumUdtMin,
    ...dtSums.map((n) => n || ""),
    "",
    "",
    "",
    avgOeePct,
    "",
    Math.round(sumOkVal),
    Math.round(sumRejVal),
    isOperator ? "—" : Math.round(sumShortfall),
    Number(sumMatKg.toFixed(2)),
    sumToolChange,
    "",
    "",
    "",
    "",
  ]);

  // Column width calculations so Excel never displays ### or clips
  let sheet1Widths = [
    { wch: 18 }, // Entry ID
    { wch: 16 }, // Plant
    { wch: 14 }, // Location
    { wch: 12 }, // Date
    { wch: 10 }, // Shift
    { wch: 11 }, // Mold Run
    { wch: 11 }, // Start Time
    { wch: 11 }, // End Time
    { wch: 12 }, // Machine ID
    { wch: 18 }, // Machine No
    { wch: 16 }, // SAP Code
    { wch: 32 }, // Material Description
    { wch: 14 }, // Cavity
    { wch: 16 }, // Planned Hours
    { wch: 14 }, // Run Hours
    { wch: 16 }, // Target Qty
    { wch: 18 }, // OK Prod
    { wch: 18 }, // Total Rej
    ...REJECTION_COLUMNS.map(() => ({ wch: 14 })),
    { wch: 18 }, // Total Prod
    { wch: 16 }, // Planned DT
    { wch: 18 }, // Unplanned DT
    ...DOWNTIME_COLUMNS.map(() => ({ wch: 14 })),
    { wch: 16 }, // Availability %
    { wch: 16 }, // Performance %
    { wch: 16 }, // Quality %
    { wch: 16 }, // OEE %
    { wch: 14 }, // Price
    { wch: 18 }, // OK Value
    { wch: 18 }, // Rej Loss
    { wch: 18 }, // Shortfall Loss
    { wch: 20 }, // Mat Consumed
    { wch: 16 }, // Tool Change
    { wch: 18 }, // Manpower
    { wch: 12 }, // Status
    { wch: 20 }, // Entered By
    { wch: 22 }, // Created At
  ];

  let sheet1Rows = sheet1Data;
  if (isOperator) {
    ({ rows: sheet1Rows, widths: sheet1Widths } = dropHiddenColumns(
      sheet1Data,
      sheet1Data[3],
      sheet1Widths
    ));
  }
  const ws1 = XLSX.utils.aoa_to_sheet(sheet1Rows);
  ws1["!cols"] = sheet1Widths;

  XLSX.utils.book_append_sheet(wb, ws1, "Production Register");

  // =========================================================================
  // SHEET 2: REJECTIONS & DOWNTIME BREAKDOWN (PER MOLD RUN & TIME SLOT)
  // =========================================================================
  const sheet2Data = [
    ["PG ELECTROPLAST LIMITED - REJECTIONS & DOWNTIME EVENT LOG"],
    [`Generated: ${new Date().toLocaleString("en-IN")} | Detailed breakdown of shift losses by mold & time`],
    [],
    [
      "Entry ID",
      "Plant Name",
      "Shift Date",
      "Shift",
      "Mold Run",
      "Start Time",
      "End Time",
      "Machine",
      "SAP Code",
      "Loss Classification",
      "Reason Code",
      "Reason Description",
      "Recorded Value",
      "Unit",
      "Estimated Cost Loss (₹)",
    ],
  ];

  let hasReasons = false;
  runSnapshots.forEach(({ run, mcObj, plantObj, sapDisplay, partPrice }) => {
    normalizeReasonEntries(run.reasons).forEach((r) => {
      if (!r.value || Number(r.value) <= 0) return;
      hasReasons = true;
      const rObj = reasonCodes.find((rc) => rc.reason_id === r.reason_id) || {};
      const isRej = rObj.category
        ? rObj.category === "rejection"
        : String(r.reason_id || "").startsWith("rej_");
      const isPdt = rObj.category
        ? rObj.category === "planned_dt"
        : String(r.reason_id || "").startsWith("pdt_");
      const catLabel = isRej
        ? "🔴 Rejection Defect"
        : isPdt
        ? "🔵 Planned Downtime"
        : "🟠 Unplanned Downtime";

      const unit = rObj.unit === "qty" || isRej ? "Pieces" : "Minutes";
      const costLoss = isRej ? Math.round(Number(r.value) * partPrice) : "—";
      const remarkText = r.remark || (r.reason_id === "udt_others" ? run.other_dt_remark : "") || "";

      sheet2Data.push([
        run.entry_id,
        plantObj.name || run.plant_id || "Unit-02",
        run.shift_date,
        `Shift ${run.shift_id}`,
        run._moldRunLabel,
        run._startTime,
        run._endTime,
        mcObj.machine_no || run.machine_id,
        sapDisplay,
        catLabel,
        r.reason_id,
        remarkText ? `${rObj.name || r.reason_id} — "${remarkText}"` : rObj.name || r.reason_id,
        Number(r.value),
        unit,
        costLoss,
      ]);
    });
  });

  if (!hasReasons) {
    sheet2Data.push(["No downtime or rejection events recorded in selected entries."]);
  }

  const ws2 = XLSX.utils.aoa_to_sheet(sheet2Data);
  ws2["!cols"] = [
    { wch: 18 },
    { wch: 16 },
    { wch: 12 },
    { wch: 10 },
    { wch: 11 },
    { wch: 11 },
    { wch: 11 },
    { wch: 18 },
    { wch: 16 },
    { wch: 24 },
    { wch: 18 },
    { wch: 28 },
    { wch: 16 },
    { wch: 12 },
    { wch: 22 },
  ];
  XLSX.utils.book_append_sheet(wb, ws2, "Downtimes & Rejections");

  // =========================================================================
  // SHEET 3: EXECUTIVE KPI ROLLUP
  // =========================================================================
  const totalProduced = sumOk + sumRej;
  const overallQuality = totalProduced > 0 ? Number(((sumOk / totalProduced) * 100).toFixed(2)) : 0;
  const overallRejectionRate =
    totalProduced > 0 ? Number(((sumRej / totalProduced) * 100).toFixed(2)) : 0;
  const overallPerformance = sumTgt > 0 ? Number(((totalProduced / sumTgt) * 100).toFixed(2)) : 0;

  const sheet3Data = [
    ["PG ELECTROPLAST LIMITED - SHOP FLOOR EXECUTIVE KPI ROLLUP"],
    [`Generated: ${new Date().toLocaleString("en-IN")}`],
    [],
    ["METRIC / KPI INDICATOR", "CONSOLIDATED VALUE", "UNIT / BENCHMARK"],
    ["Total Shift Entries Logged", entries.length, "Batches / Shifts"],
    ["Total Mold Runs Executed", expandedRuns.length, "Individual Mold Runs"],
    !isOperator && ["Total Target Quantity (TGT)", sumTgt, "Pieces"],
    ["Total OK Production Accepted", sumOk, "Pieces"],
    ["Total Rejection Quantity", sumRej, "Pieces"],
    ["Total Defect / Rejection Rate", `${overallRejectionRate}%`, "< 2.0% World Class"],
    ["Consolidated Quality Rate", `${overallQuality}%`, "> 98.0% World Class"],
    !isOperator && ["Consolidated Performance Rate", `${overallPerformance}%`, "> 95.0% Benchmark"],
    !isOperator && ["Average Overall OEE", `${avgOeePct}%`, "> 85.0% World Class"],
    [
      "Total Planned Downtime (PDT)",
      `${sumPdtMin} mins (${(sumPdtMin / 60).toFixed(1)} hrs)`,
      "Preventive / Meal / Setup",
    ],
    [
      "Total Unplanned Downtime (UDT)",
      `${sumUdtMin} mins (${(sumUdtMin / 60).toFixed(1)} hrs)`,
      "Breakdowns / Starvation",
    ],
    ["Net Production Value Realized", `₹${Math.round(sumOkVal).toLocaleString("en-IN")}`, "Finished Goods Valuation"],
    ["Rejection Scrap Cost Loss", `₹${Math.round(sumRejVal).toLocaleString("en-IN")}`, "Direct Material Loss"],
    !isOperator && [
      "Target Shortfall Financial Loss",
      `₹${Math.round(sumShortfall).toLocaleString("en-IN")}`,
      "Opportunity Loss vs TGT",
    ],
    ["Total Raw Material Consumed", `${sumMatKg.toFixed(2)} Kg`, "Net Plastic Granules Consumed"],
  ].filter(Boolean);

  const ws3 = XLSX.utils.aoa_to_sheet(sheet3Data);
  ws3["!cols"] = [
    { wch: 36 },
    { wch: 28 },
    { wch: 28 },
  ];
  XLSX.utils.book_append_sheet(wb, ws3, "Executive KPI Rollup");

  return { wb, sheet1Rows, sheet2Data, sheet3Data, expandedRuns };
}

/**
 * Enterprise multi-sheet Excel (.xlsx) generator for PG Electroplast
 */
export function exportProductionToExcel({
  entries = [],
  master = [],
  machines = [],
  plants = [],
  locations = [],
  shifts = [],
  reasonCodes = [],
  filterInfo = "All Records",
  viewerRole = "admin",
}) {
  if (entries.length === 0) {
    alert("No records available to export.");
    return false;
  }

  const isOperator = viewerRole === "operator";
  const { wb } = buildProductionWorkbook({
    entries,
    master,
    machines,
    plants,
    locations,
    shifts,
    reasonCodes,
    filterInfo,
    viewerRole,
  });

  // Trigger browser download of genuine .xlsx binary file
  const dateTag = new Date().toISOString().slice(0, 10);
  const cleanFilterTag = filterInfo.replace(/[^a-zA-Z0-9]/g, "_").slice(0, 20);
  const fileName = `PGEL_${isOperator ? "Production" : "OEE"}_Register_${dateTag}_${cleanFilterTag}.xlsx`;

  XLSX.writeFile(wb, fileName);
  return true;
}

/**
 * Builds CSV rows (1 row per mold run with time) for exportProductionToCSV and tests.
 */
export function buildProductionCSVRows({
  entries = [],
  master = [],
  machines = [],
  plants = [],
  shifts = [],
  reasonCodes = [],
  viewerRole = "admin",
}) {
  const expandedRuns = entries.flatMap((e) => expandEntryRuns(e, shifts));
  const isOperator = viewerRole === "operator";

  const headers = [
    "Entry ID",
    "Plant",
    "Date",
    "Shift",
    "Mold Run",
    "Start Time",
    "End Time",
    "Machine",
    "SAP Code",
    "Material Description",
    "Planned Hours (Hrs)",
    "Run Hours (Hrs)",
    "TGT",
    "OK Prod",
    "Total Rej",
    ...REJECTION_COLUMNS.map(([, name]) => name),
    "Planned DT (Mins)",
    "Unplanned DT (Mins)",
    ...DOWNTIME_COLUMNS.map(([, name]) => name),
    "Availability",
    "Performance",
    "Quality Rate",
    "OEE",
    "OK Prod Value (INR)",
    "Shortfall Loss (INR)",
    "Status",
    "Entered By",
  ];

  const rows = expandedRuns.map((run) => {
    const m = productFor(master, run);
    const res = computeMetrics(run, master, reasonCodes);
    const mc =
      (machines.find((x) => x.machine_id === run.machine_id) || {}).machine_no || run.machine_id;
    const pObj = plants.find((p) => p.plant_id === run.plant_id);
    const plantName = pObj ? pObj.name : run.plant_id || "Unit-02";
    const sapDisplay = resolveRunSapDisplay(run);
    const materialDesc = resolveRunMaterialDesc(run, m);

    const reasonMap = normalizeReasonsMap(run.reasons);
    return [
      csvCell(run.entry_id),
      csvCell(plantName),
      csvCell(run.shift_date),
      csvCell(run.shift_id),
      csvCell(run._moldRunLabel),
      csvCell(run._startTime),
      csvCell(run._endTime),
      csvCell(mc),
      csvCell(sapDisplay),
      csvCell(materialDesc),
      Number(Number(run._plannedHours || run.planned_hours || 0).toFixed(1)),
      Number(Number(run.run_hour || 0).toFixed(1)),
      isOperator ? '"—"' : res.tgt || 0,
      Number(run.ok_prod) || 0,
      res.total_rej || 0,
      ...reasonCells(reasonMap, REJECTION_COLUMNS),
      Math.round((res.planned_dt || 0) * 60),
      Math.round((res.unplanned_dt || 0) * 60),
      ...reasonCells(reasonMap, DOWNTIME_COLUMNS),
      csvCell(pct(res.availability || 0)),
      csvCell(pct(res.productivity || 0)),
      csvCell(pct(res.quality_rate || 0)),
      csvCell(pct(res.oee || 0)),
      Math.round(res.ok_prod_price || 0),
      isOperator ? '"—"' : Math.round(res.shortfall_loss || 0),
      csvCell(run.status),
      csvCell(run.entered_by_name || run.entered_by),
    ];
  });

  return isOperator ? dropHiddenColumns([headers, ...rows], headers).rows : [headers, ...rows];
}

/**
 * Standard CSV export utility using Blob URL (handles large files safely)
 */
export function exportProductionToCSV({
  entries = [],
  master = [],
  machines = [],
  plants = [],
  shifts = [],
  reasonCodes = [],
  viewerRole = "admin",
}) {
  if (entries.length === 0) {
    alert("No records available to export.");
    return false;
  }

  const isOperator = viewerRole === "operator";
  const csvRows = buildProductionCSVRows({
    entries,
    master,
    machines,
    plants,
    shifts,
    reasonCodes,
    viewerRole,
  });
  const csvText = csvRows.map((r) => r.join(",")).join("\r\n");
  const blob = new Blob(["\uFEFF" + csvText], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.setAttribute("href", url);
  link.setAttribute(
    "download",
    `PGEL_${isOperator ? "Production" : "OEE"}_Export_${new Date().toISOString().slice(0, 10)}.csv`
  );
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
  return true;
}
