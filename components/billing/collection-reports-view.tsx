"use client";

import { formatINR, toPaise } from "@/lib/money";
import React, { useState, useTransition } from "react";
import {
  IndianRupee,
  Coins,
  QrCode,
  CreditCard,
  FileSpreadsheet,
  Printer,
  Calendar,
  Receipt,
  Search,
  RefreshCw,
  AlertCircle,
} from "lucide-react";
import Link from "next/link";
import { Button, buttonClassName } from "@/components/ui/button";
import {
  CollectionReportData,
  getDailyCollectionReport,
} from "@/features/billing/reports-actions";
import { ReceiptModal } from "./receipt-modal";
import { addDaysYmd, startOfMonthYmd, todayInTz } from "@/lib/datetime";
import { useClinicTimeZone } from "@/lib/datetime/client";
import { formatCount } from "@/lib/datetime/format";

export interface CollectionReportsViewProps {
  initialData: CollectionReportData;
}

export function CollectionReportsView({ initialData }: CollectionReportsViewProps) {
  const timeZone = useClinicTimeZone();
  const [data, setData] = useState<CollectionReportData>(initialData);
  const [startDate, setStartDate] = useState<string>(initialData.dateRange.start || todayInTz(timeZone));
  const [endDate, setEndDate] = useState<string>(initialData.dateRange.end || todayInTz(timeZone));
  const [searchQuery, setSearchQuery] = useState<string>("");
  const [methodFilter, setMethodFilter] = useState<"all" | "cash" | "upi" | "card">("all");
  const [selectedInvoiceId, setSelectedInvoiceId] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);

  const handleDatePreset = (preset: "today" | "yesterday" | "7days" | "month") => {
    // Clinic dates in the clinic's zone (V2-03 03-05); the server turns them into clinic-day windows.
    const today = todayInTz(timeZone);

    let start = today;
    let end = today;

    if (preset === "yesterday") {
      start = addDaysYmd(today, -1);
      end = start;
    } else if (preset === "7days") {
      start = addDaysYmd(today, -6);
    } else if (preset === "month") {
      start = startOfMonthYmd(today);
    }

    setStartDate(start);
    setEndDate(end);
    fetchReport(start, end);
  };

  const fetchReport = (start: string, end: string) => {
    setError(null);
    startTransition(async () => {
      const res = await getDailyCollectionReport(start, end);
      if (res.success) {
        setData(res.data);
      } else {
        setError(res.error);
      }
    });
  };

  // V2-10 10-06 (independent review 2, adversarial L-1): the CSV is the server's export of EVERY row of the range (and the method chosen), through the same
  // database read as the register (`/api/billing/collections/csv`: CSV-injection-safe cells, `private, no-store`, audited), never a file built here from
  // the listed page (at most 1,000 rows).
  const csvParams = new URLSearchParams({ from: data.dateRange.start, to: data.dateRange.end });
  if (methodFilter !== "all") csvParams.set("method", methodFilter);
  const csvHref = `/api/billing/collections/csv?${csvParams.toString()}`;

  const handlePrint = () => {
    window.print();
  };

  const filteredPayments = data.payments.filter((p) => {
    if (methodFilter !== "all" && p.payment_method !== methodFilter) return false;
    if (!searchQuery.trim()) return true;
    const q = searchQuery.toLowerCase();
    return (
      p.patient_name.toLowerCase().includes(q) ||
      p.invoice_number.toLowerCase().includes(q) ||
      (p.reference_number && p.reference_number.toLowerCase().includes(q))
    );
  });

  return (
    <div className="space-y-6">
      {/* Top Header & Actions Bar */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="text-xl sm:text-2xl font-bold text-slate-900 tracking-tight">
            Financial Collections & Billing Register
          </h1>
          <p className="text-sm text-slate-500 mt-1">
            Real-time daily collection ledger, payment method breakdowns, and accounting exports.
          </p>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          <Link href="/billing/collections" className={buttonClassName({ variant: "secondary", size: "sm" })}>
            Collections register
          </Link>
          <a
            href={csvHref}
            download
            data-collections-csv=""
            className={buttonClassName({ variant: "outline", size: "sm", className: "gap-1.5 text-xs font-medium text-slate-700 bg-white border-slate-200 hover:bg-slate-50" })}
          >
            <FileSpreadsheet className="w-3.5 h-3.5 text-emerald-600" />
            <span>Export CSV</span>
          </a>

          <Button
            variant="outline"
            size="sm"
            onClick={handlePrint}
            className="gap-1.5 text-xs font-medium text-slate-700 bg-white border-slate-200 hover:bg-slate-50 print:hidden"
          >
            <Printer className="w-3.5 h-3.5 text-slate-600" />
            <span>Print Register</span>
          </Button>
        </div>
      </div>

      {/* Date Filter Bar */}
      <div className="p-4 bg-white border border-slate-200 rounded-xl shadow-xs space-y-3 print:hidden">
        <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3">
          {/* Quick Preset Buttons */}
          <div className="flex items-center gap-1.5 flex-wrap">
            <span className="text-xs font-medium text-slate-500 mr-1">Period:</span>
            <button
              type="button"
              onClick={() => handleDatePreset("today")}
              className={`px-3 py-1.5 text-xs font-medium rounded-lg transition-colors ${
                startDate === endDate && startDate === todayInTz(timeZone)
                  ? "bg-blue-50 text-blue-700 border border-blue-200 font-semibold"
                  : "bg-slate-100 text-slate-700 hover:bg-slate-200"
              }`}
            >
              Today
            </button>
            <button
              type="button"
              onClick={() => handleDatePreset("yesterday")}
              className="px-3 py-1.5 text-xs font-medium rounded-lg bg-slate-100 text-slate-700 hover:bg-slate-200 transition-colors"
            >
              Yesterday
            </button>
            <button
              type="button"
              onClick={() => handleDatePreset("7days")}
              className="px-3 py-1.5 text-xs font-medium rounded-lg bg-slate-100 text-slate-700 hover:bg-slate-200 transition-colors"
            >
              Last 7 Days
            </button>
            <button
              type="button"
              onClick={() => handleDatePreset("month")}
              className="px-3 py-1.5 text-xs font-medium rounded-lg bg-slate-100 text-slate-700 hover:bg-slate-200 transition-colors"
            >
              This Month
            </button>
          </div>

          {/* Custom Date Pickers */}
          <div className="flex items-center gap-2 flex-wrap">
            <div className="flex items-center gap-1.5 text-xs text-slate-600">
              <Calendar className="w-3.5 h-3.5 text-slate-400" />
              <span>From:</span>
              <input
                type="date"
                value={startDate}
                onChange={(e) => setStartDate(e.target.value)}
                className="px-2.5 py-1 text-xs border border-slate-200 rounded-lg bg-white focus:outline-none focus:ring-1 focus:ring-blue-500"
              />
            </div>

            <div className="flex items-center gap-1.5 text-xs text-slate-600">
              <span>To:</span>
              <input
                type="date"
                value={endDate}
                onChange={(e) => setEndDate(e.target.value)}
                className="px-2.5 py-1 text-xs border border-slate-200 rounded-lg bg-white focus:outline-none focus:ring-1 focus:ring-blue-500"
              />
            </div>

            <Button
              size="sm"
              variant="secondary"
              onClick={() => fetchReport(startDate, endDate)}
              disabled={isPending}
              className="gap-1 h-7 text-xs bg-slate-800 text-white hover:bg-slate-700"
            >
              <RefreshCw className={`w-3 h-3 ${isPending ? "animate-spin" : ""}`} />
              <span>Apply</span>
            </Button>
          </div>
        </div>

        {error && (
          <div className="flex items-center gap-2 p-2.5 bg-red-50 border border-red-200 rounded-lg text-xs text-red-700">
            <AlertCircle className="w-4 h-4 text-red-500 shrink-0" />
            <span>{error}</span>
          </div>
        )}
      </div>

      {/* Metric Cards Grid */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3.5">
        {/* Total Collections */}
        <div className="p-4 bg-white border border-slate-200 rounded-xl shadow-xs">
          <div className="flex items-center justify-between text-slate-500 mb-2">
            <span className="text-xs font-medium uppercase tracking-wider">Net Collection</span>
            <div className="w-7 h-7 rounded-lg bg-blue-50 flex items-center justify-center text-blue-600">
              <IndianRupee className="w-4 h-4" />
            </div>
          </div>
          <div className="text-xl sm:text-2xl font-bold text-slate-900 tracking-tight">
            {formatINR(toPaise(data.summary.totalCollection))}
          </div>
          <p className="text-[11px] text-slate-500 mt-1">
            {data.summary.paymentsCount} payments and refunds · {data.summary.invoicesCount} bills created
          </p>
        </div>

        {/* Cash in Hand */}
        <div className="p-4 bg-white border border-slate-200 rounded-xl shadow-xs">
          <div className="flex items-center justify-between text-slate-500 mb-2">
            <span className="text-xs font-medium uppercase tracking-wider">Cash in Hand</span>
            <div className="w-7 h-7 rounded-lg bg-emerald-50 flex items-center justify-center text-emerald-600">
              <Coins className="w-4 h-4" />
            </div>
          </div>
          <div className="text-xl sm:text-2xl font-bold text-slate-900 tracking-tight">
            {formatINR(toPaise(data.summary.cashTotal))}
          </div>
          <p className="text-[11px] text-slate-500 mt-1">
            {data.summary.totalCollection > 0
              ? `${Math.round((data.summary.cashTotal / data.summary.totalCollection) * 100)}% of total`
              : "0%"}
          </p>
        </div>

        {/* UPI Payments */}
        <div className="p-4 bg-white border border-slate-200 rounded-xl shadow-xs">
          <div className="flex items-center justify-between text-slate-500 mb-2">
            <span className="text-xs font-medium uppercase tracking-wider">UPI Collections</span>
            <div className="w-7 h-7 rounded-lg bg-purple-50 flex items-center justify-center text-purple-600">
              <QrCode className="w-4 h-4" />
            </div>
          </div>
          <div className="text-xl sm:text-2xl font-bold text-slate-900 tracking-tight">
            {formatINR(toPaise(data.summary.upiTotal))}
          </div>
          <p className="text-[11px] text-slate-500 mt-1">Direct bank settlements</p>
        </div>

        {/* Card Payments */}
        <div className="p-4 bg-white border border-slate-200 rounded-xl shadow-xs">
          <div className="flex items-center justify-between text-slate-500 mb-2">
            <span className="text-xs font-medium uppercase tracking-wider">Card Payments</span>
            <div className="w-7 h-7 rounded-lg bg-indigo-50 flex items-center justify-center text-indigo-600">
              <CreditCard className="w-4 h-4" />
            </div>
          </div>
          <div className="text-xl sm:text-2xl font-bold text-slate-900 tracking-tight">
            {formatINR(toPaise(data.summary.cardTotal))}
          </div>
          <p className="text-[11px] text-slate-500 mt-1">POS swipe / chip</p>
        </div>
      </div>

      {/* Secondary Highlights */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5 print:hidden">
        <div className="p-3.5 bg-slate-50 border border-slate-200 rounded-xl flex items-center justify-between">
          <div>
            <span className="text-xs font-medium text-slate-500">Average Invoice Value</span>
            <p className="text-lg font-bold text-slate-900">
              {formatINR(toPaise(data.summary.averageInvoiceValue))}
            </p>
          </div>
          <span className="text-xs text-slate-500">Per patient consultation</span>
        </div>

        <div className="p-3.5 bg-amber-50/60 border border-amber-200 rounded-xl flex items-center justify-between">
          <div>
            <span className="text-xs font-medium text-amber-800">Outstanding Balance Due</span>
            <p className="text-lg font-bold text-amber-900">
              {formatINR(toPaise(data.summary.outstandingReceivables))}
            </p>
          </div>
          <span className="text-xs text-amber-700">Pending front desk settlement</span>
        </div>
      </div>

      {/* Payment Transactions Register Table */}
      <div className="bg-white border border-slate-200 rounded-xl shadow-xs overflow-hidden">
        {/* Table Controls */}
        <div className="p-4 border-b border-slate-200 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 print:hidden">
          <div className="flex items-center gap-2">
            <h2 className="text-sm font-semibold text-slate-900">Transaction Register</h2>
            <span className="px-2 py-0.5 text-[11px] font-medium bg-slate-100 text-slate-600 rounded-full">
              {filteredPayments.length} records
            </span>
          </div>

          <div className="flex items-center gap-2 flex-wrap">
            {/* Search */}
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                placeholder="Search patient, invoice, UTR..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                className="pl-8 pr-3 py-1.5 text-xs border border-slate-200 rounded-lg bg-slate-50 focus:bg-white focus:outline-none focus:ring-1 focus:ring-blue-500 w-56"
              />
            </div>

            {/* Method Filter */}
            <select
              value={methodFilter}
              onChange={(e) => setMethodFilter(e.target.value as "all" | "cash" | "upi" | "card")}
              className="px-2.5 py-1.5 text-xs border border-slate-200 rounded-lg bg-slate-50 text-slate-700 focus:outline-none focus:ring-1 focus:ring-blue-500"
            >
              <option value="all">All Methods</option>
              <option value="cash">Cash Only</option>
              <option value="upi">UPI Only</option>
              <option value="card">Card Only</option>
            </select>
          </div>
        </div>

        {/* 10-06: the list is the newest 1,000 of a long range; the search and the method filter apply to the listed rows only, and say so. */}
        {data.listing.truncated && (
          <p role="status" data-collections-truncated="" className="px-4 py-2.5 text-xs text-amber-800 bg-amber-50 border-b border-amber-200 print:hidden">
            Showing the newest {formatCount(data.listing.listed)} of {formatCount(data.listing.total)} payments and refunds; search and
            the method filter look at these only. The totals above cover the whole range, and Export CSV has every row.{" "}
            <Link href="/billing/collections" className="font-semibold underline">
              Open the Collections register
            </Link>
          </p>
        )}

        {/* Table Body */}
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="bg-slate-50/75 border-b border-slate-200 text-slate-500 font-medium uppercase tracking-wider">
              <tr>
                <th className="py-2.5 px-4">Date & Time</th>
                <th className="py-2.5 px-4">Invoice #</th>
                <th className="py-2.5 px-4">Patient</th>
                <th className="py-2.5 px-4">Method</th>
                <th className="py-2.5 px-4">Reference / UTR</th>
                <th className="py-2.5 px-4 text-right">Amount</th>
                <th className="py-2.5 px-4 text-center print:hidden">Receipt</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-slate-700">
              {filteredPayments.length === 0 ? (
                <tr>
                  <td colSpan={7} className="py-10 text-center text-slate-400">
                    No payment transactions recorded for the selected period.
                  </td>
                </tr>
              ) : (
                filteredPayments.map((p) => (
                  <tr key={p.id} className="hover:bg-slate-50/60 transition-colors">
                    <td className="py-3 px-4 tabular-nums text-[11px] text-slate-500">
                      {new Date(p.recorded_at).toLocaleDateString([], {
                        month: "short",
                        day: "numeric",
                      })}{" "}
                      •{" "}
                      {new Date(p.recorded_at).toLocaleTimeString([], {
                        hour: "2-digit",
                        minute: "2-digit",
                      })}
                    </td>
                    <td className="py-3 px-4 tabular-nums font-medium text-slate-900">
                      {p.invoice_number}
                    </td>
                    <td className="py-3 px-4">
                      <div className="font-medium text-slate-900">{p.patient_name}</div>
                    </td>
                    <td className="py-3 px-4">
                      <span
                        className={`inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-semibold uppercase tracking-wider ${
                          p.payment_method === "cash"
                            ? "bg-emerald-50 text-emerald-700 border border-emerald-200"
                            : p.payment_method === "upi"
                              ? "bg-purple-50 text-purple-700 border border-purple-200"
                              : "bg-indigo-50 text-indigo-700 border border-indigo-200"
                        }`}
                      >
                        {p.kind === "payment" ? p.payment_method : `${p.kind === "void" ? "void refund" : "refund"} · ${p.payment_method}`}
                      </span>
                    </td>
                    <td className="py-3 px-4 tabular-nums text-[11px] text-slate-500">
                      {p.reference_number || "—"}
                    </td>
                    <td className="py-3 px-4 text-right font-semibold text-slate-900">
                      {formatINR(toPaise(p.amount))}
                    </td>
                    <td className="py-3 px-4 text-center print:hidden">
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => setSelectedInvoiceId(p.invoice_id)}
                        className="h-7 px-2 text-xs text-blue-600 hover:text-blue-700 hover:bg-blue-50 gap-1"
                        title="View PDF Receipt"
                      >
                        <Receipt className="w-3.5 h-3.5" />
                        <span className="hidden sm:inline">Receipt</span>
                      </Button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Branded PDF Receipt Modal */}
      {selectedInvoiceId && (
        <ReceiptModal
          isOpen={!!selectedInvoiceId}
          onClose={() => setSelectedInvoiceId(null)}
          invoiceId={selectedInvoiceId}
        />
      )}
    </div>
  );
}
