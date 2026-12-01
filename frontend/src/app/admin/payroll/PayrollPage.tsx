import { useEffect, useMemo, useState } from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Link, useSearchParams } from "react-router-dom"
import { apiFetch, getAuthUser } from "@/lib/api"
import type { PayrollResponse, PayrollRun, PayrollVA, Settings, VA } from "@/lib/types"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Input, Label, Select } from "@/components/ui/input"
import { StatCard } from "@/components/magicui/stat-card"
import { approvalOpeningWindow, halfMonthRange, type HalfMonth } from "@/lib/payrollPeriod"
import { calendarHalf, halfMonthLabel, moneyEq, resolvePackagePay, type PackageChoice } from "@/lib/packageHalf"
import { cn, formatCurrency, formatDate, payrollPdfFilename } from "@/lib/utils"
import { parseUsdPhpRate } from "@/lib/pesoEstimate"
import { PayrollDocument } from "@/components/pdf/PayrollDocument"
import { PdfPreviewModal } from "@/components/pdf-viewer/PdfPreviewModal"
import { PayslipPaperModal } from "@/components/payroll/PayslipPaperModal"
import { PersonTimesheet } from "@/components/payroll/PersonTimesheet"
import { TimesheetReviewPanel } from "@/components/payroll/TimesheetReviewPanel"
import { buildPayslip, type PayslipClient } from "@/lib/payslip"
import { TimeEntryModeFields, durationError, splitStoredHours, timingBody, type EntryMode } from "@/components/logs/TimeEntryModeFields"
import { renderPayslipHtml } from "@/lib/payslipHtml"
import { generatePdfBlob } from "@/lib/pdf"
import { Bar, BarChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts"
import { AlertTriangle, ArrowDownRight, ArrowUpRight, BadgeCheck, Banknote, CheckCircle2, ClipboardCheck, FileDown, FileSpreadsheet, Trash2, Wallet } from "lucide-react"
import { useCssVar } from "@/hooks/useCssVar"

const PERIODS = [
  { id: "this_week", label: "This Week" },
  { id: "last_week", label: "Last Week" },
  { id: "this_month", label: "This Month" },
  { id: "last_month", label: "Last Month" },
  { id: "first_half", label: "1st – 15th" },
  { id: "second_half", label: "16th – end" },
  { id: "custom", label: "Custom Range" },
]

function payrollRequestWindow(period: string, dateFrom: string, dateTo: string) {
  if (period === "first_half" || period === "second_half") {
    const range = halfMonthRange(period as HalfMonth)
    return { period: "custom", date_from: range.from, date_to: range.to }
  }
  if (period === "custom") {
    return { period: "custom", date_from: dateFrom || null, date_to: dateTo || null }
  }
  return { period, date_from: null, date_to: null }
}
function initials(name: string) { return name.split(/\s+/).map(w => w[0]).slice(0, 2).join("").toUpperCase() }
const n = (v?: string | number | null) => Number(v ?? 0)

function canOfferPay(va: PayrollVA) {
  return n(va.total_hours) > 0 || n(va.total_pay) > 0
}

function markPaidTitle(va: PayrollVA) {
  if (!va.timesheet_submitted) return "VA must submit timesheet first"
  if (va.timesheet_status !== "reviewed") return "Approve the timesheet in Timesheet Review first"
  return undefined
}

type PackageDraft = { skipped: boolean; mode: "amount" | "deduction"; amount: string; deduction: string; note: string; choice?: PackageChoice }

function packageResolution(row: NonNullable<PayrollVA["by_client"]>[number], draft: PackageDraft | undefined, periodStart: string, periodEnd: string) {
  const calculated = n(row.calculated_pay ?? row.pay)
  const monthly = n(row.monthly_amount)
  return resolvePackagePay({
    monthly,
    calculated,
    periodStart,
    periodEnd,
    skipped: draft ? draft.skipped : !!row.skipped,
    overrideAmount: draft || row.override_amount == null || row.override_amount === "" ? null : n(row.override_amount),
    choice: draft?.choice ?? (draft ? "custom" : null),
    customAmount: draft && draft.mode === "amount" && draft.amount.trim() !== "" ? n(draft.amount) : null,
  })
}

function overlayVa(va: PayrollVA, drafts: Record<string, PackageDraft>, periodStart = "", periodEnd = ""): PayrollVA {
  if (!va.by_client?.length) return va
  let changed = false
  const by_client = va.by_client.map((row) => {
    if (row.pay_type !== "package" || !row.client_id) return row
    const draft = drafts[`${va.va_id}:${row.client_id}`]
    const calculated = n(row.calculated_pay ?? row.pay)
    const deductionMode = draft ? draft.mode === "deduction" : n(row.deduction) > 0
    if (deductionMode) {
      if (!draft && !(n(row.deduction) > 0)) return row
      changed = true
      const skipped = draft ? draft.skipped : !!row.skipped
      let effective = calculated
      let deduction: number | null = null
      const deductionRaw = draft ? draft.deduction : String(row.deduction ?? "")
      if (!skipped) {
        const parsed = Number(deductionRaw)
        if (Number.isFinite(parsed) && parsed >= 0 && parsed <= calculated + 0.001) {
          deduction = Math.round(parsed * 100) / 100
          effective = Math.round((calculated - deduction) * 100) / 100
        }
      }
      if (skipped) effective = 0
      return {
        ...row,
        pay: effective.toFixed(2),
        skipped,
        adjusted: false,
        deduction: deduction != null && deduction > 0 ? deduction.toFixed(2) : null,
        note: (draft ? draft.note : row.note || "").trim() || null,
      }
    }
    const resolved = packageResolution(row, draft, periodStart, periodEnd)
    const effective = resolved.skipped ? 0 : resolved.amount
    const serverPay = n(row.pay)
    const same = !draft && resolved.skipped === !!row.skipped && moneyEq(effective, serverPay)
    if (same) return row
    changed = true
    const standard = resolved.choice === "half" || resolved.choice === "full" || resolved.choice === "skip"
    return {
      ...row,
      pay: effective.toFixed(2),
      skipped: resolved.skipped,
      adjusted: !resolved.skipped && !standard && !moneyEq(effective, calculated),
      deduction: null,
      note: (draft?.note ?? row.note ?? "").trim() || null,
    }
  })
  if (!changed) return va
  const total = by_client.reduce((sum, row) => sum + n(row.pay), 0)
  return { ...va, by_client, total_pay: total.toFixed(2) }
}

type PaydayRateView = {
  period_start: string
  period_end: string
  usd_php_rate: string | null
  confirmed: boolean
  prefill_rate: string | null
  confirmed_label: string | null
}

function rateText(value: string | number | null | undefined) {
  const num = typeof value === "number" ? value : parseFloat(String(value ?? ""))
  if (!Number.isFinite(num)) return ""
  return num.toFixed(2)
}

function confirmedRateNumber(payday: PaydayRateView | undefined) {
  if (!payday?.confirmed) return null
  return parseUsdPhpRate(payday.usd_php_rate)
}

/** Future Mark Paid keeps the confirmed rate until she confirms a new one. */
function rateForRun(payday: PaydayRateView | undefined, dirty: boolean, typed: number | null) {
  const saved = confirmedRateNumber(payday)
  if (saved != null && dirty) return saved
  return typed
}

function paydayNote(payday: PaydayRateView | undefined, dirty: boolean, typedText: string, typed: number | null) {
  const saved = confirmedRateNumber(payday)
  if (saved != null && dirty) {
    return `Confirmed rate is still ${rateText(saved)} PHP per 1 USD. Confirm the new rate above before future pay uses it. This run keeps the confirmed rate.`
  }
  if (saved != null) {
    return `Payday rate for all VAs: ${rateText(saved)} PHP per 1 USD. Confirm saves this on the run.`
  }
  if (typed != null) {
    return `This payday rate is not confirmed yet. Confirm it above, or continue and this run will use ${typedText.trim() || rateText(typed)}.`
  }
  return "Set a payday rate above. You can confirm it, or mark paid without a rate."
}

function overlayPayroll<T extends { vas: PayrollVA[]; period_start: string; period_end: string; total_php?: string | null; total_usd?: string | null }>(
  payroll: T | undefined,
  drafts: Record<string, PackageDraft>,
): T | undefined {
  if (!payroll) return payroll
  const vas = payroll.vas.map((va) => overlayVa(va, drafts, payroll.period_start, payroll.period_end))
  let php = 0
  let usd = 0
  for (const va of vas) {
    const pay = n(va.total_pay)
    if (va.currency === "USD") usd += pay
    else php += pay
  }
  return { ...payroll, vas, total_php: php.toFixed(2), total_usd: usd.toFixed(2) }
}

function draftForChoice(choice: "half" | "full" | "skip", client: PayslipClient, periodStart: string, periodEnd: string, note: string): PackageDraft {
  const resolved = resolvePackagePay({
    monthly: client.monthlyAmount ?? 0,
    calculated: client.originalAmount ?? client.amount,
    periodStart,
    periodEnd,
    choice,
  })
  const shown = choice === "skip" ? (resolved.half || resolved.monthly || client.originalAmount || client.amount) : resolved.amount
  return {
    skipped: choice === "skip",
    mode: "amount",
    amount: shown.toFixed(2),
    deduction: "",
    note,
    choice,
  }
}

function PackagePeriodFields({
  client,
  currency,
  locked,
  periodStart,
  periodEnd,
  draft,
  onDraft,
  onCommit,
}: {
  client: PayslipClient
  currency: "PHP" | "USD"
  locked: boolean
  periodStart: string
  periodEnd: string
  draft?: PackageDraft
  onDraft: (next: PackageDraft) => void
  onCommit: (next: PackageDraft) => void
}) {
  const mode = draft?.mode ?? (client.deduction ? "deduction" : "amount")
  const noteValue = draft ? draft.note : (client.note || "")
  const deductionValue = draft ? draft.deduction : (client.deduction ? client.deduction.toFixed(2) : "")
  const monthly = client.monthlyAmount ?? 0
  const calculated = client.originalAmount ?? client.amount
  const resolved = resolvePackagePay({
    monthly,
    calculated,
    periodStart,
    periodEnd,
    skipped: draft ? draft.skipped : !!client.skipped,
    overrideAmount: draft || client.overrideAmount == null ? null : client.overrideAmount,
    choice: mode === "deduction" ? "custom" : (draft?.choice ?? null),
    customAmount: draft && mode === "amount" && draft.amount.trim() !== "" ? n(draft.amount) : null,
  })
  const skipped = mode === "deduction" ? (draft ? draft.skipped : !!client.skipped) : resolved.skipped
  const amountValue = draft && mode === "amount"
    ? draft.amount
    : (skipped ? (resolved.half || monthly || calculated) : resolved.amount).toFixed(2)
  const choice: PackageChoice | null = mode === "deduction" ? null : (draft?.choice === "custom" ? resolved.choice : (draft?.choice ?? resolved.choice))
  const current = (): PackageDraft => ({
    skipped,
    mode,
    amount: amountValue,
    deduction: deductionValue,
    note: noteValue,
    choice: choice ?? "custom",
  })
  const packageAmount = monthly > 0 ? monthly : calculated
  const deductionNumber = Number(deductionValue)
  const deductionOk = Number.isFinite(deductionNumber) && deductionNumber >= 0 && deductionNumber <= packageAmount + 0.001
  const payPreview = deductionOk ? Math.round((packageAmount - deductionNumber) * 100) / 100 : null
  const apply = (next: PackageDraft, commit = false) => {
    onDraft(next)
    if (commit) onCommit(next)
  }
  const pick = (nextChoice: "half" | "full" | "skip") => {
    const next = draftForChoice(nextChoice, client, periodStart, periodEnd, noteValue)
    apply(next, true)
  }
  return (
    <div className="mt-2 space-y-2">
      <p className="text-[11px] font-semibold text-muted-foreground">
        Fixed Package {formatCurrency(packageAmount, currency)}{monthly > 0 ? " monthly" : ""}
      </p>
      <div className="grid grid-cols-3 gap-1.5" role="group" aria-label={`${client.name} package pay`}>
        {([
          ["half", "Half month"],
          ["full", "Full month"],
          ["skip", "Skip"],
        ] as const).map(([id, label]) => (
          <button
            key={id}
            type="button"
            aria-pressed={choice === id}
            disabled={locked || (monthly <= 0 && id !== "skip")}
            className={cn(
              "min-h-11 rounded-full px-1.5 text-[13px] font-semibold leading-tight",
              choice === id ? "bg-primary text-primary-foreground" : "border border-border bg-card text-foreground",
            )}
            onClick={() => pick(id)}
          >
            {label}
          </button>
        ))}
      </div>
      <label className="flex min-h-11 items-center gap-2 text-[13px] font-semibold">
        <input
          type="checkbox"
          className="h-5 w-5 accent-primary"
          checked={!skipped}
          disabled={locked}
          onChange={(e) => {
            if (!e.target.checked) {
              pick("skip")
              return
            }
            pick(calendarHalf(periodStart, periodEnd) ? "half" : "full")
          }}
        />
        Pay this period
      </label>
      {!skipped && (
        <div className="flex gap-3 text-[11px] font-semibold">
          <label className="flex min-h-11 items-center gap-1">
            <input type="radio" name={`${client.clientId}-mode`} checked={mode === "amount"} disabled={locked} onChange={() => apply({ ...current(), mode: "amount", choice: choice ?? "custom" })} />
            New amount
          </label>
          <label className="flex min-h-11 items-center gap-1">
            <input type="radio" name={`${client.clientId}-mode`} checked={mode === "deduction"} disabled={locked} onChange={() => apply({ ...current(), mode: "deduction", choice: "custom", skipped: false })} />
            Deduction
          </label>
        </div>
      )}
      {mode === "amount" || skipped ? (
        <div className="flex flex-wrap items-center gap-2">
          <Input
            type="number"
            min="0"
            step="0.01"
            inputMode="decimal"
            className="h-11 w-full max-w-[9rem] text-base"
            aria-label={`${client.name} amount this period`}
            disabled={locked || skipped}
            value={amountValue}
            onChange={(e) => apply({ ...current(), mode: "amount", skipped: false, choice: "custom", amount: e.target.value })}
            onBlur={() => onCommit(draft ?? current())}
          />
          {choice === "half" && monthly > 0 && (
            <span className="text-[13px] font-semibold text-primary">{halfMonthLabel(monthly, currency)}</span>
          )}
          {skipped && <span className="text-[13px] font-semibold text-amber-800">Skipped · {formatCurrency(0, currency)}</span>}
          {!skipped && choice === "custom" && client.adjusted && client.originalAmount != null && (
            <span className="text-[11px] font-semibold text-primary">Adjusted · was {formatCurrency(client.originalAmount, currency)}</span>
          )}
        </div>
      ) : (
        <div className="space-y-1">
          <Input
            type="number"
            min="0"
            step="0.01"
            inputMode="decimal"
            className="h-11 w-full max-w-[9rem] text-base"
            aria-label={`${client.name} deduction this period`}
            disabled={locked}
            value={deductionValue}
            onChange={(e) => apply({ ...current(), mode: "deduction", choice: "custom", deduction: e.target.value })}
            onBlur={() => onCommit(draft ?? current())}
          />
          {payPreview != null && deductionNumber > 0 && (
            <div className="text-[11px] leading-5">
              <p>Fixed Package {formatCurrency(packageAmount, currency)}</p>
              <p>Deduction{noteValue.trim() ? ` (${noteValue.trim()})` : ""} -{formatCurrency(deductionNumber, currency)}</p>
              <p className="font-semibold">Pay {formatCurrency(payPreview, currency)}</p>
            </div>
          )}
        </div>
      )}
      <Input
        className="h-11 text-base"
        placeholder={mode === "deduction" ? "Reason, such as days off" : "Reason (optional)"}
        aria-label={`${client.name} reason`}
        disabled={locked}
        value={noteValue}
        onChange={(e) => apply({ ...current(), note: e.target.value })}
        onBlur={() => onCommit(draft ?? current())}
      />
      {locked && <p className="text-[11px] text-muted-foreground">This period is paid. Undo Paid to change it.</p>}
    </div>
  )
}

export function PayrollPage() {
  const qc = useQueryClient()
  const isAdmin = getAuthUser()?.role === "admin"
  // Payroll money is always visible to Admin. Project Managers (auditor) never see it,
  // even if the company "hide pricing" toggle is off elsewhere.
  const showPricing = isAdmin
  const chartColor = useCssVar("--chart", "#ec4899")
  const opening = useMemo(() => approvalOpeningWindow(), [])
  const [period, setPeriod] = useState(opening.period)
  const [vaId, setVaId] = useState("")
  const [dateFrom, setDateFrom] = useState(opening.from)
  const [dateTo, setDateTo] = useState(opening.to)
  const [openVa, setOpenVa] = useState<string>("")
  const [pdfBlob, setPdfBlob] = useState<Blob | null>(null)
  const [pdfFilename, setPdfFilename] = useState("va-payroll.pdf")
  const [payslipHtml, setPayslipHtml] = useState<string | null>(null)
  const [editing, setEditing] = useState<{ id: string; description: string; start_time: string; end_time: string; va_rate: string; va_name: string; work_date: string; mode: EntryMode; durationHours: number; durationMinutes: number } | null>(null)
  const [markPaidError, setMarkPaidError] = useState("")
  const [pdfError, setPdfError] = useState("")
  const [searchParams] = useSearchParams()
  const [openSheetId, setOpenSheetId] = useState<string | null>(null)
  const [returnVa, setReturnVa] = useState<PayrollVA | null>(null)
  const [returnNote, setReturnNote] = useState("")
  const [payReview, setPayReview] = useState<PayrollVA | null>(null)
  const [usdPhpRate, setUsdPhpRate] = useState("")
  const [rateDirty, setRateDirty] = useState(false)
  const [applyNote, setApplyNote] = useState("")
  const parsedRate = parseUsdPhpRate(usdPhpRate)

  const { data: vas = [] } = useQuery({ queryKey: ["vas"], queryFn: () => apiFetch<VA[]>("/vas") })
  const { data: settings } = useQuery({ queryKey: ["settings"], queryFn: () => apiFetch<Settings>("/settings") })

  type PendingSheet = {
    id: string
    va_id: string
    va_name?: string | null
    period_start: string
    period_end: string
    status: string
    total_hours: string
    entry_count: number
    submitted_at?: string
  }

  // Always-visible inbox of timesheets waiting for approval (independent of period filter)
  const { data: pendingSheets = [] } = useQuery({
    queryKey: ["payroll-timesheets-pending"],
    queryFn: () => apiFetch<PendingSheet[]>("/payroll/timesheets?status_filter=submitted"),
    refetchInterval: 30_000,
  })

  useEffect(() => {
    const id = searchParams.get("timesheet")
    if (id) setOpenSheetId(id)
  }, [searchParams])
  // One submitted timesheet used to stay open for every VA. With several waiting,
  // open none until she clicks. A single waiting timesheet can stay on screen.
  const shownSheetId = openSheetId ?? (pendingSheets.length === 1 ? pendingSheets[0].id : null)
  const openTimesheet = (nextVaId: string, timesheetId: string | null) => {
    setOpenVa(nextVaId)
    setOpenSheetId(timesheetId)
  }

  // Auto-computes whenever a filter changes — no Calculate button needed
  const requestWindow = payrollRequestWindow(period, dateFrom, dateTo)
  const { data: payrollSource, isLoading } = useQuery({
    queryKey: ["payroll", vaId, period, requestWindow.date_from, requestWindow.date_to],
    queryFn: () => apiFetch<PayrollResponse>("/payroll/calculate", {
      method: "POST",
      body: JSON.stringify({ va_id: vaId || null, ...requestWindow }),
    }),
    enabled: period !== "custom" || (!!dateFrom && !!dateTo),
  })
  const [drafts, setDrafts] = useState<Record<string, PackageDraft>>({})
  const [overrideError, setOverrideError] = useState("")
  useEffect(() => {
    setDrafts({})
    setOverrideError("")
  }, [vaId, period, dateFrom, dateTo])
  const payroll = useMemo(
    () => overlayPayroll(payrollSource, drafts),
    [payrollSource, drafts],
  )
  const { data: payday } = useQuery({
    queryKey: ["payday-rate", payroll?.period_start, payroll?.period_end],
    queryFn: () => apiFetch<PaydayRateView>(`/payroll/payday-rate?period_start=${payroll?.period_start}&period_end=${payroll?.period_end}`),
    enabled: isAdmin && !!payroll?.period_start && !!payroll?.period_end,
  })
  useEffect(() => {
    setRateDirty(false)
    setApplyNote("")
  }, [payroll?.period_start, payroll?.period_end])
  useEffect(() => {
    if (rateDirty) return
    const saved = payday?.confirmed ? payday.usd_php_rate : payday?.prefill_rate
    if (saved) {
      setUsdPhpRate(rateText(saved))
      return
    }
    if (settings?.usd_php_rate) setUsdPhpRate(rateText(settings.usd_php_rate))
  }, [payday, settings, rateDirty])
  const previewRate = confirmedRateNumber(payday) ?? parsedRate
  useEffect(() => {
    if (!openVa || !payroll) return
    if (!payroll.vas.some((va) => va.va_id === openVa)) setOpenVa("")
  }, [payroll, openVa])
  useEffect(() => {
    if (openSheetId) {
      document.getElementById(`timesheet-${openSheetId}`)?.scrollIntoView({ behavior: "smooth", block: "start" })
      return
    }
    if (!openVa) return
    document.getElementById("va-week-detail")?.scrollIntoView({ behavior: "smooth", block: "start" })
  }, [openVa, openSheetId])
  const { data: runs = [] } = useQuery({
    queryKey: ["payroll-runs"],
    queryFn: () => apiFetch<PayrollRun[]>("/payroll/runs"),
    enabled: isAdmin,
  })

  const invalidate = () => {
    qc.invalidateQueries({ queryKey: ["payroll"] })
    qc.invalidateQueries({ queryKey: ["payroll-runs"] })
    qc.invalidateQueries({ queryKey: ["payroll-timesheets-pending"] })
  }
  const markPaid = useMutation({
    mutationFn: (body: Record<string, unknown>) => apiFetch("/payroll/runs", { method: "POST", body: JSON.stringify(body) }),
    onSuccess: () => { setMarkPaidError(""); invalidate() },
    onError: (err: Error) => setMarkPaidError(err.message),
  })
  const confirmPayday = useMutation({
    mutationFn: (body: { period_start: string; period_end: string; usd_php_rate: number }) =>
      apiFetch<PaydayRateView>("/payroll/payday-rate", { method: "POST", body: JSON.stringify(body) }),
    onSuccess: (res) => {
      setMarkPaidError("")
      setRateDirty(false)
      qc.setQueryData(["payday-rate", res.period_start, res.period_end], res)
      if (res.usd_php_rate) setUsdPhpRate(rateText(res.usd_php_rate))
    },
    onError: (err: Error) => setMarkPaidError(err.message),
  })
  const applyRate = useMutation({
    mutationFn: (body: { period_start: string; period_end: string; usd_php_rate: number }) =>
      apiFetch<{ updated: number; unchanged: number }>("/payroll/runs/apply-rate", {
        method: "POST",
        body: JSON.stringify(body),
      }),
    onSuccess: (res) => {
      setMarkPaidError("")
      setApplyNote(
        res.updated === 0
          ? "Paid runs in this period already use this rate."
          : `Updated ${res.updated} paid run${res.updated === 1 ? "" : "s"} to this rate.`,
      )
      invalidate()
    },
    onError: (err: Error) => setMarkPaidError(err.message),
  })
  const approveSheet = useMutation({
    mutationFn: (id: string) => apiFetch(`/payroll/timesheets/${id}/review`, { method: "POST" }),
    onSuccess: () => { setMarkPaidError(""); invalidate() },
    onError: (err: Error) => setMarkPaidError(err.message),
  })
  const returnSheet = useMutation({
    mutationFn: (body: { id: string; reason: string }) => apiFetch(`/payroll/timesheets/${body.id}/reject`, {
      method: "POST",
      body: JSON.stringify({ reason: body.reason.trim() || null }),
    }),
    onSuccess: () => { setMarkPaidError(""); setReturnVa(null); setReturnNote(""); invalidate() },
    onError: (err: Error) => setMarkPaidError(err.message),
  })
  const saveOverride = async (va: PayrollVA, clientId: string, draft: PackageDraft, calculated: number) => {
    if (va.is_paid || !payroll?.period_start || !payroll.period_end) return false
    let amount: number | null = null
    let deduction: number | null = null
    if (!draft.skipped && draft.mode === "deduction") {
      const parsed = Number(draft.deduction)
      if (!Number.isFinite(parsed) || parsed < 0) {
        setOverrideError("Deduction cannot be negative.")
        return false
      }
      if (parsed > calculated + 0.001) {
        setOverrideError("Deduction cannot be more than the package amount.")
        return false
      }
      if (parsed > 0 && !draft.note.trim()) {
        setOverrideError("Add a reason for the deduction.")
        return false
      }
      deduction = Math.round(parsed * 100) / 100
      if (deduction === 0) deduction = null
    } else {
      const raw = draft.amount.trim()
      if (raw !== "") {
        const parsed = Number(raw)
        if (!Number.isFinite(parsed) || parsed < 0) {
          setOverrideError("Amount cannot be negative.")
          return false
        }
        amount = Math.round(parsed * 100) / 100
        if (amount === Math.round(calculated * 100) / 100) amount = null
      }
    }
    const key = `${va.va_id}:${clientId}`
    try {
      await apiFetch("/payroll/package-overrides", {
        method: "PUT",
        body: JSON.stringify({
          va_id: va.va_id,
          client_id: clientId,
          period_start: payroll.period_start,
          period_end: payroll.period_end,
          skipped: draft.skipped,
          amount,
          deduction,
          note: draft.note.trim() || null,
        }),
      })
      setOverrideError("")
      setDrafts((prev) => {
        const cur = prev[key]
        if (!cur || cur.amount !== draft.amount || cur.deduction !== draft.deduction || cur.mode !== draft.mode || cur.skipped !== draft.skipped || cur.note !== draft.note || cur.choice !== draft.choice) return prev
        const next = { ...prev }
        delete next[key]
        return next
      })
      invalidate()
      return true
    } catch (err) {
      setOverrideError(err instanceof Error ? err.message : "Could not save this period")
      return false
    }
  }
  const persistDisplayedPackages = async (va: PayrollVA) => {
    const source = payrollSource?.vas.find((item) => item.va_id === va.va_id)
    for (const row of va.by_client ?? []) {
      if (row.pay_type !== "package" || !row.client_id) continue
      const src = source?.by_client?.find((item) => item.client_id === row.client_id)
      const serverSkipped = !!src?.skipped
      const serverPay = serverSkipped ? 0 : n(src?.pay)
      if (serverSkipped === !!row.skipped && moneyEq(serverPay, n(row.pay))) continue
      const key = `${va.va_id}:${row.client_id}`
      const existing = drafts[key]
      const draft: PackageDraft = existing?.mode === "deduction"
        ? { ...existing, skipped: !!row.skipped }
        : {
            skipped: !!row.skipped,
            mode: "amount",
            amount: row.skipped ? "" : n(row.pay).toFixed(2),
            deduction: "",
            note: existing?.note ?? row.note ?? "",
            choice: row.skipped ? "skip" : existing?.choice,
          }
      const saved = await saveOverride(va, row.client_id, draft, n(src?.calculated_pay ?? src?.pay))
      if (!saved) return false
    }
    return true
  }
  const setAllPackages = async (va: PayrollVA, choice: "half" | "full") => {
    if (!payroll) return
    const slip = buildPayslip(va, payroll.period_start, payroll.period_end, settings)
    const rows = slip.clients.filter((client) => client.payType === "package" && client.clientId && (client.monthlyAmount ?? 0) > 0)
    const next: Record<string, PackageDraft> = {}
    for (const client of rows) {
      next[`${va.va_id}:${client.clientId}`] = draftForChoice(choice, client, payroll.period_start, payroll.period_end, client.note || "")
    }
    setDrafts((prev) => ({ ...prev, ...next }))
    for (const client of rows) {
      const draft = next[`${va.va_id}:${client.clientId}`]
      if (!draft || !client.clientId) continue
      const saved = await saveOverride(va, client.clientId, draft, client.originalAmount ?? client.amount)
      if (!saved) return
    }
  }
  const voidRun = useMutation({ mutationFn: (id: string) => apiFetch(`/payroll/runs/${id}`, { method: "DELETE" }), onSuccess: invalidate })
  const saveEntry = useMutation({
    mutationFn: () =>
      apiFetch(`/work-logs/${editing!.id}`, {
        method: "PATCH",
        body: JSON.stringify({
          description_plain: editing!.description,
          ...timingBody(editing!.mode, editing!.start_time, editing!.end_time, editing!.durationHours, editing!.durationMinutes),
          ...(showPricing ? { va_rate: parseFloat(editing!.va_rate) } : {}),
        }),
      }),
    onSuccess: () => {
      invalidate()
      qc.invalidateQueries({ queryKey: ["work-logs"] })
      setEditing(null)
    },
  })

  const teamDaily = useMemo(() => {
    const map = new Map<string, number>()
    for (const va of payroll?.vas ?? []) for (const d of va.daily ?? []) map.set(d.work_date, (map.get(d.work_date) ?? 0) + n(d.hours))
    return [...map.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([work_date, hours]) => ({ work_date, hours, label: new Date(work_date + "T00:00:00").toLocaleDateString("en-US", { weekday: "narrow" }) + " " + new Date(work_date + "T00:00:00").getDate() }))
  }, [payroll])
  const teamClients = useMemo(() => {
    const map = new Map<string, { label: string; currency: "PHP" | "USD"; hours: number; pay: number }>()
    for (const va of payroll?.vas ?? []) {
      const currency: "PHP" | "USD" = va.currency === "USD" ? "USD" : "PHP"
      for (const row of va.by_client ?? []) {
        const key = `${row.label}::${currency}`
        const cur = map.get(key) ?? { label: row.label, currency, hours: 0, pay: 0 }
        cur.hours += n(row.hours)
        cur.pay += n(row.pay)
        map.set(key, cur)
      }
    }
    return [...map.values()].sort((a, b) => b.hours - a.hours || a.label.localeCompare(b.label))
  }, [payroll])

  const paidCount = (payroll?.vas ?? []).filter(v => v.is_paid).length
  const tasksDone = (payroll?.vas ?? []).reduce((s, v) => s + (v.tasks_done ?? 0), 0)

  const exportPdf = async (onlyVa?: string) => {
    if (!payroll || !settings) return
    const candidates = onlyVa ? payroll.vas.filter(v => v.va_id === onlyVa) : payroll.vas
    const ready = candidates.filter(v => v.timesheet_status === "reviewed")
    if (ready.length === 0) {
      setPdfError(
        onlyVa
          ? "Approve this VA’s submitted timesheet in Timesheet Review before generating the Payroll PDF."
          : "No VA in this period has an approved timesheet yet. Open Timesheet Review, approve, then export.",
      )
      return
    }
    if (!onlyVa && ready.length < candidates.length) {
      setPdfError(`PDF includes ${ready.length} of ${candidates.length} VAs with approved timesheets. Others still need review.`)
    } else {
      setPdfError("")
    }
    const doc = { ...payroll, vas: ready }
    const nameForFile = onlyVa
      ? (doc.vas[0]?.va_name || "VA")
      : doc.vas.length === 1
        ? doc.vas[0].va_name
        : "Team"
    setPdfFilename(payrollPdfFilename(nameForFile, payroll.period_start, payroll.period_end))
    if (isAdmin) {
      const slips = doc.vas.map((va) => buildPayslip(va, payroll.period_start, payroll.period_end, settings))
      setPayslipHtml(renderPayslipHtml(slips))
      return
    }
    setPdfBlob(await generatePdfBlob(
      <PayrollDocument payroll={doc} settings={settings} showPricing={false} usdPhpRate={null} />,
    ))
  }
  const exportCsv = () => {
    if (!payroll) return
    const rows = showPricing
      ? [["VA", "Date", "Client", "Project", "Task", "Description", "Source", "Status", "Hours", "Rate", "Pay", "Currency"],
        ...payroll.vas.flatMap(va => va.entries.map(e => [va.va_name, e.work_date, e.client_name, e.project_name ?? "", e.task_name || e.task_title || "", `"${(e.description || "").replace(/"/g, '""')}"`, e.source ?? "", e.status ?? "", e.hours, e.rate ?? "", e.pay ?? "", va.currency]))]
      : [["VA", "Date", "Client", "Project", "Task", "Description", "Source", "Status", "Hours"],
        ...payroll.vas.flatMap(va => va.entries.map(e => [va.va_name, e.work_date, e.client_name, e.project_name ?? "", e.task_name || e.task_title || "", `"${(e.description || "").replace(/"/g, '""')}"`, e.source ?? "", e.status ?? "", e.hours]))]
    const blob = new Blob([rows.map(r => r.join(",")).join("\n")], { type: "text/csv" })
    const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = "va-payroll.csv"; a.click(); URL.revokeObjectURL(a.href)
  }

  return (
    <div className="space-y-5 animate-fade-in">
      <div className="flex flex-wrap items-end justify-between gap-3 px-1 pt-1">
        <div>
          <h1 className="font-display text-xl font-bold">{isAdmin ? "Timesheets & pay" : "Timesheet review"}</h1>
          <p className="text-xs text-muted-foreground">
            {isAdmin
              ? "VA submits timesheet, then you review entries, approve or return for fixes, then payslip and Mark Paid."
              : "Project Manager review. Approve a timesheet or return it for fixes. You see the VA name, dates, tasks, hours, and status. Rates, pay, and payroll totals stay hidden."}
          </p>
        </div>
        {payroll && <p className="rounded-full border bg-card px-3 py-1.5 text-xs font-semibold">{formatDate(payroll.period_start)} – {formatDate(payroll.period_end)}</p>}
      </div>
      {markPaidError && <p className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">{markPaidError}</p>}
      {overrideError && <p className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">{overrideError}</p>}
      {pdfError && <p className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">{pdfError}</p>}

      {/* Same period buttons, with Select VA and the saved USD to PHP rate beside them. */}
      <div id="payroll-top" className="grid min-w-0 gap-3 rounded-2xl border bg-card p-4 sm:grid-cols-2 lg:grid-cols-4">
        <div className="min-w-0 sm:col-span-2 lg:col-span-4">
          <Label>Period</Label>
          <div className="mt-1 flex flex-wrap gap-1.5" role="group" aria-label="Period">
            {PERIODS.map((item) => (
              <button
                key={item.id}
                type="button"
                aria-pressed={period === item.id}
                onClick={() => setPeriod(item.id)}
                className={cn(
                  "rounded-full border px-3 py-1.5 text-xs font-semibold transition",
                  period === item.id ? "border-primary bg-primary text-primary-foreground" : "bg-card hover:bg-muted/60",
                )}
              >
                {item.label}
              </button>
            ))}
          </div>
        </div>
        <div className="min-w-0">
          <Label htmlFor="select-va">Select VA</Label>
          <Select id="select-va" aria-label="Select VA" value={vaId} onChange={(e) => setVaId(e.target.value)}>
            <option value="">All VAs</option>
            {vas.map(v => <option key={v.id} value={v.id}>{v.name}</option>)}
          </Select>
        </div>
        {isAdmin && (
          <div className="min-w-0">
            <Label htmlFor="usd-php-rate">Payday rate for all VAs (USD to PHP)</Label>
            <Input
              id="usd-php-rate"
              aria-label="Payday rate for all VAs (USD to PHP)"
              type="number"
              step="0.01"
              min="0"
              placeholder="e.g. 58.50"
              value={usdPhpRate}
              onChange={(e) => { setApplyNote(""); setRateDirty(true); setUsdPhpRate(e.target.value) }}
            />
            {payroll && (!payday?.confirmed || rateDirty) && (
              <Button
                type="button"
                variant="gold"
                className="mt-2 h-auto min-h-11 w-full whitespace-normal px-3 py-2 text-left leading-snug"
                disabled={parsedRate == null || confirmPayday.isPending}
                onClick={() => confirmPayday.mutate({
                  period_start: payroll.period_start,
                  period_end: payroll.period_end,
                  usd_php_rate: parsedRate as number,
                })}
              >
                Confirm payday rate
              </Button>
            )}
            {payday?.confirmed && !rateDirty && payday.confirmed_label && (
              <div className="mt-2 space-y-2">
                <p data-testid="payday-confirmed" className="text-[11px] font-semibold text-primary">{payday.confirmed_label}</p>
                <Button
                  type="button"
                  variant="outline"
                  className="h-auto min-h-11 w-full whitespace-normal px-3 py-2 text-left leading-snug"
                  onClick={() => {
                    setRateDirty(true)
                    document.getElementById("usd-php-rate")?.focus()
                  }}
                >
                  Change rate
                </Button>
              </div>
            )}
            <p className="mt-1 text-[10px] text-muted-foreground">One rate for every VA in this period. Confirm it once, then change it any time.</p>
            {payroll && (
              <Button
                type="button"
                variant="outline"
                className="mt-2 h-auto min-h-11 w-full whitespace-normal px-3 py-2 text-left leading-snug"
                disabled={parsedRate == null || applyRate.isPending}
                onClick={() => applyRate.mutate({
                  period_start: payroll.period_start,
                  period_end: payroll.period_end,
                  usd_php_rate: parsedRate as number,
                })}
              >
                Apply to all paid runs in this period
              </Button>
            )}
            {applyNote && <p className="mt-1 text-[10px] text-muted-foreground">{applyNote}</p>}
          </div>
        )}
        {period === "custom" && <><div><Label>From</Label><Input type="date" value={dateFrom} onChange={(e) => setDateFrom(e.target.value)} /></div><div><Label>To</Label><Input type="date" value={dateTo} onChange={(e) => setDateTo(e.target.value)} /></div></>}
        {opening.period === "custom" && period === opening.period && dateFrom === opening.from && dateTo === opening.to && (
          <p className="min-w-0 text-[11px] text-muted-foreground sm:col-span-2 lg:col-span-4">Showing the period paid today, {formatDate(dateFrom)} to {formatDate(dateTo)}. The new period starts today.</p>
        )}
        <div className="flex items-end gap-2">
          <Button variant="outline" onClick={exportCsv} disabled={!payroll}><FileSpreadsheet className="h-4 w-4" /> CSV</Button>
          <Button variant="gold" onClick={() => exportPdf()} disabled={!payroll}><FileDown className="h-4 w-4" /> {isAdmin ? "Payroll PDF" : "Hours PDF"}</Button>
        </div>
      </div>
      {showPricing && payroll && (
        <p data-testid="pay-totals" className="px-1 text-sm font-semibold">
          To pay {formatCurrency(payroll.total_php, "PHP")} and {formatCurrency(payroll.total_usd, "USD")}
          {previewRate != null && `. Combined ${formatCurrency(n(payroll.total_php) + n(payroll.total_usd) * previewRate, "PHP")}`}
        </p>
      )}

      {isLoading && <p className="text-sm text-muted-foreground">Computing payroll…</p>}
      {period === "custom" && (!dateFrom || !dateTo) && <p className="rounded-xl border bg-card p-4 text-sm text-muted-foreground">Pick a From and To date to compute the custom period.</p>}

      {payroll && (<>
        {/* VA cards */}
        <div>
          <p className="mb-2 text-[11px] font-bold uppercase tracking-[0.14em] text-muted-foreground">Per person. Click a card for entries</p>
          <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
            {[...payroll.vas].sort((a, b) => {
              const rank = (va: PayrollVA) => va.is_paid ? 3 : va.timesheet_status === "submitted" ? 0 : va.timesheet_status === "reviewed" ? 1 : 2
              return rank(a) - rank(b) || a.va_name.localeCompare(b.va_name)
            }).map(va => (
              <div
                key={va.va_id}
                data-va={va.va_name}
                className={cn(
                  "monday-card rounded-2xl border bg-card p-4",
                  openVa === va.va_id && "border-primary ring-2 ring-primary/25",
                  va.timesheet_submitted && va.timesheet_status !== "reviewed" && "border-amber-300 ring-2 ring-amber-200/60",
                )}
              >
                <button
                  className="w-full text-left"
                  onClick={() => {
                    if (openVa === va.va_id) {
                      setOpenVa("")
                      setOpenSheetId(null)
                      return
                    }
                    openTimesheet(va.va_id, va.timesheet_id || null)
                  }}
                >
                  <div className="flex items-start gap-3">
                    <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-sm font-extrabold text-primary">{initials(va.va_name)}</span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm font-bold">{va.va_name}{va.role_label === "Project Manager" ? <span className="ml-1 rounded-full bg-primary/10 px-1.5 py-0.5 text-[10px] font-bold text-primary">Project Manager</span> : null}{showPricing ? <span className="text-[11px] font-semibold text-muted-foreground"> ({va.currency})</span> : null}</span>
                      {showPricing && <span className="block truncate text-[11px] text-muted-foreground">{va.payment_label ?? "No payment details on profile"}</span>}
                    </span>
                    {va.change_pct != null && n(va.prev_hours) > 0 && (
                      <span className={cn("flex items-center gap-0.5 rounded-full px-2 py-0.5 text-[10px] font-bold", va.change_pct >= 0 ? "bg-green-100 text-green-700" : "bg-red-100 text-red-700")}>
                        {va.change_pct >= 0 ? <ArrowUpRight className="h-3 w-3" /> : <ArrowDownRight className="h-3 w-3" />}{Math.abs(va.change_pct).toFixed(0)}% vs prev
                      </span>
                    )}
                  </div>
                  <div className="mt-3 flex items-end justify-between">
                    <div>
                      <p className="text-2xl font-extrabold leading-none">{showPricing ? formatCurrency(va.total_pay, va.currency) : `${va.total_hours} hrs`}</p>
                      <p className="mt-1 text-[11px] font-semibold text-primary">{formatDate(payroll.period_start)} to {formatDate(payroll.period_end)}</p>
                      {showPricing && previewRate && va.currency === "USD" && (
                        <p data-testid="peso-equivalent" className="mt-0.5 text-xs font-semibold text-muted-foreground">
                          To pay about {formatCurrency(n(va.total_pay) * previewRate, "PHP")} at the payday rate
                        </p>
                      )}
                      <p className="mt-1 text-[11px] text-muted-foreground">{va.total_hours} hrs · {va.entry_count} entries · {va.days_worked} days · avg {va.avg_hours_per_day}/day</p>
                    </div>
                    {va.is_paid
                      ? <span className="flex items-center gap-1 rounded-full bg-green-100 px-2 py-1 text-[10px] font-bold text-green-700"><BadgeCheck className="h-3.5 w-3.5" /> Paid</span>
                      : <span className="rounded-full bg-amber-100 px-2 py-1 text-[10px] font-bold text-amber-700">Unpaid</span>}
                  </div>
                  <div className="mt-2.5 flex flex-wrap gap-1.5 text-[10px] font-semibold text-muted-foreground">
                    <span className="rounded-full bg-green-50 px-2 py-0.5 text-green-700">⏱ Clock {va.clock_hours}h</span>
                    <span className="rounded-full bg-slate-100 px-2 py-0.5">✍ Manual {va.manual_hours}h</span>
                    <span className="rounded-full bg-violet-50 px-2 py-0.5 text-violet-700">✓ {va.tasks_done} tasks done</span>
                    {n(va.pending_hours) > 0 && <span className="rounded-full bg-amber-100 px-2 py-0.5 text-amber-700">⚠ {va.pending_hours}h pending</span>}
                    {va.timesheet_status === "reviewed" ? (
                      <span className="rounded-full bg-green-100 px-2 py-0.5 text-green-700">Timesheet approved</span>
                    ) : va.timesheet_status === "rejected" ? (
                      <span className="rounded-full bg-rose-100 px-2 py-0.5 font-extrabold text-rose-800">Returned for fixes</span>
                    ) : va.timesheet_submitted ? (
                      <span className="rounded-full bg-amber-200 px-2 py-0.5 font-extrabold uppercase tracking-wide text-amber-900">Pending Approval</span>
                    ) : (
                      <span className="rounded-full bg-rose-100 px-2 py-0.5 text-rose-700">Timesheet not submitted</span>
                    )}
                  </div>
                </button>
                {showPricing && va.entries.some((entry) => entry.rate_warning) && (
                  <p data-testid="rate-warning" className="mt-2 rounded-lg border border-amber-200 bg-amber-50 px-2 py-1 text-[11px] text-amber-950">
                    A saved rate on this timesheet does not match the approved rate, or still has $75.00. Check the entries before you pay.
                  </p>
                )}
                <div className="mt-3 grid grid-cols-2 gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    className={cn("h-11 min-h-11 w-full", openVa === va.va_id && "border-primary bg-primary/10")}
                    aria-expanded={openVa === va.va_id}
                    aria-controls="va-week-detail"
                    aria-label={`View timesheet for ${va.va_name}`}
                    onClick={() => openTimesheet(va.va_id, va.timesheet_id || null)}
                  >
                    <ClipboardCheck className="h-3.5 w-3.5" /> View timesheet
                  </Button>
                  {va.timesheet_id && va.timesheet_status === "submitted" && va.va_id !== getAuthUser()?.vaId && (
                    <Button
                      variant="gold"
                      className="h-11 min-h-11 w-full"
                      disabled={approveSheet.isPending}
                      aria-label={`Approve ${va.va_name}`}
                      onClick={() => approveSheet.mutate(va.timesheet_id!)}
                    >
                      <ClipboardCheck className="h-3.5 w-3.5" /> Approve
                    </Button>
                  )}
                  {va.timesheet_id && !va.is_paid && (va.timesheet_status === "submitted" || va.timesheet_status === "reviewed") && va.va_id !== getAuthUser()?.vaId && (
                    <Button
                      type="button"
                      variant="danger"
                      className="h-11 min-h-11 w-full"
                      aria-label={`Return timesheet ${va.va_name}`}
                      onClick={() => { setReturnNote(""); setReturnVa(va) }}
                    >
                      Return timesheet
                    </Button>
                  )}
                  {isAdmin && !va.is_paid && canOfferPay(va) && (
                    <Button
                      variant="success"
                      className="h-11 min-h-11 w-full"
                      disabled={markPaid.isPending || va.timesheet_status !== "reviewed"}
                      title={markPaidTitle(va)}
                      aria-label={`Mark Paid ${va.va_name}`}
                      onClick={() => setPayReview(va)}
                    >
                      <Wallet className="h-3.5 w-3.5" /> Mark Paid
                    </Button>
                  )}
                  {isAdmin && !va.is_paid && canOfferPay(va) && va.timesheet_status !== "reviewed" && (
                    <p className="col-span-2 text-[11px] text-muted-foreground">Approve first to mark paid</p>
                  )}
                  {isAdmin && va.is_paid && va.run_id && <Button variant="outline" className="h-11 min-h-11 w-full" onClick={() => { if (confirm(`Undo paid status for ${va.va_name}?`)) voidRun.mutate(va.run_id!) }}>Undo Paid</Button>}
                  {isAdmin && (
                    <Button
                      variant="outline"
                      className="h-11 min-h-11 w-full"
                      disabled={va.timesheet_status !== "reviewed"}
                      title={va.timesheet_status !== "reviewed" ? "Approve timesheet first" : "Payslip arranged per client"}
                      onClick={() => exportPdf(va.va_id)}
                    >
                      <FileDown className="h-3.5 w-3.5" /> Payslip
                    </Button>
                  )}
                </div>
              </div>
            ))}
          </div>
          {payroll.vas.length === 0 && <p className="rounded-2xl border bg-card p-6 text-center text-sm text-muted-foreground">No approved or pending work in this period. Approved logs appear here automatically.</p>}
        </div>

        {openVa && payroll.vas.filter(v => v.va_id === openVa).map(va => {
          const slip = showPricing ? buildPayslip(va, payroll.period_start, payroll.period_end, settings) : null
          const packages = slip?.clients.filter((client) => client.payType === "package" && client.clientId) ?? []
          return (
          <Card key={va.va_id} id="va-week-detail" className="scroll-mt-24">
            <CardHeader className="pb-2">
              <CardTitle>{va.va_name} — by week</CardTitle>
              <p className="text-[11px] text-muted-foreground">
                {showPricing
                  ? "Each week is split by client so the hours, rate, and pay are easy to add up. Edit a row to change the minutes."
                  : "Each week is split by client so the hours are easy to add up. Edit a row to change the minutes."}
              </p>
            </CardHeader>
            <CardContent className="space-y-4 p-4">
              <PersonTimesheet
                va={va}
                showMoney={showPricing}
                onEdit={(entry) => {
                  const split = splitStoredHours(entry.hours)
                  const duration = entry.entry_mode === "duration" || (!entry.start_time && !entry.end_time)
                  setEditing({
                    id: entry.id,
                    description: entry.description || "",
                    start_time: entry.start_time?.slice(0, 5) || "09:00",
                    end_time: entry.end_time?.slice(0, 5) || "17:00",
                    va_rate: String(entry.rate ?? ""),
                    va_name: va.va_name,
                    work_date: entry.work_date,
                    mode: duration ? "duration" : "range",
                    durationHours: split.hours,
                    durationMinutes: split.minutes,
                  })
                }}
              />
              {showPricing && packages.length > 0 && !va.is_paid && (
                <div className="flex flex-col gap-2 sm:flex-row">
                  <Button type="button" variant="gold" className="min-h-11 flex-1" onClick={() => void setAllPackages(va, "half")}>
                    Set all packages to half
                  </Button>
                  <Button type="button" variant="outline" className="min-h-11 flex-1" onClick={() => void setAllPackages(va, "full")}>
                    Set all to full
                  </Button>
                </div>
              )}
              {showPricing && packages.map((client) => (
                <div key={client.clientId} className={cn("rounded-2xl border p-3", client.skipped && "opacity-70")}>
                  <p className="font-display text-sm font-bold text-primary">{client.name}</p>
                  <p className="text-[11px] text-muted-foreground">Fixed package for this whole period. It is not split across the weeks above.</p>
                  <PackagePeriodFields
                    client={client}
                    currency={va.currency === "USD" ? "USD" : "PHP"}
                    locked={!!va.is_paid}
                    periodStart={payroll.period_start}
                    periodEnd={payroll.period_end}
                    draft={drafts[`${va.va_id}:${client.clientId}`]}
                    onDraft={(next) => setDrafts((prev) => ({ ...prev, [`${va.va_id}:${client.clientId}`]: next }))}
                    onCommit={(next) => saveOverride(va, client.clientId!, next, client.originalAmount ?? client.amount)}
                  />
                </div>
              ))}
              {showPricing && !va.is_paid && canOfferPay(va) && (
                <div className="flex flex-wrap items-center justify-end gap-2 border-t pt-3">
                  <Button
                    size="sm"
                    variant="success"
                    disabled={markPaid.isPending || va.timesheet_status !== "reviewed"}
                    title={markPaidTitle(va)}
                    onClick={() => setPayReview(va)}
                  >
                    <Wallet className="h-3.5 w-3.5" /> Mark Paid
                  </Button>
                </div>
              )}
              {showPricing && va.is_paid && va.run_id && (
                <div className="flex justify-end border-t pt-3">
                  <Button size="sm" variant="outline" onClick={() => { if (confirm(`Undo paid status for ${va.va_name}?`)) voidRun.mutate(va.run_id!) }}>Undo Paid</Button>
                </div>
              )}
              {showPricing && !va.is_paid && canOfferPay(va) && va.timesheet_status !== "reviewed" && (
                <p className="text-right text-[11px] text-muted-foreground">{markPaidTitle(va)}</p>
              )}
            </CardContent>
          </Card>
          )
        })}

        {pendingSheets.length > 0 && (
          <div className="rounded-2xl border-2 border-amber-300 bg-amber-50/90 p-4 shadow-sm">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <div>
                <p className="text-[11px] font-bold uppercase tracking-[0.14em] text-amber-800">Pending Approval</p>
                <h2 className="font-display text-base font-bold text-amber-950">
                  {pendingSheets.length} timesheet{pendingSheets.length === 1 ? "" : "s"} waiting for review
                </h2>
                <p className="text-xs text-amber-900/80">Choose a VA to open that submitted timesheet. The payslip stays locked until it is approved.</p>
              </div>
            </div>
            <div className="space-y-2">
              {pendingSheets.map((s) => (
                <button
                  key={s.id}
                  type="button"
                  aria-pressed={shownSheetId === s.id}
                  aria-label={`Open submitted timesheet for ${s.va_name || "VA"}`}
                  className={cn(
                    "flex min-h-11 w-full flex-col items-start rounded-xl border bg-white px-3 py-2 text-left",
                    shownSheetId === s.id ? "border-primary ring-2 ring-primary/25" : "border-amber-200 hover:bg-amber-100/60",
                  )}
                  onClick={() => openTimesheet(s.va_id, s.id)}
                >
                  <span className="text-sm font-bold">{s.va_name || "VA"}</span>
                  <span className="text-[11px] text-muted-foreground">
                    {formatDate(s.period_start)} to {formatDate(s.period_end)} · {s.total_hours} hrs · Submitted
                  </span>
                </button>
              ))}
            </div>
            {shownSheetId && (
              <div className="mt-4">
                <TimesheetReviewPanel
                  key={shownSheetId}
                  timesheetId={shownSheetId}
                  variant="inline"
                  payPeriod={payroll ? { start: payroll.period_start, end: payroll.period_end } : undefined}
                />
              </div>
            )}
          </div>
        )}

        {/* KPIs */}
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          <StatCard title="Payable Hours" value={`${payroll.total_hours ?? 0} hrs`} subtitle={`${payroll.vas.reduce((s, v) => s + v.entry_count, 0)} approved entries · ${payroll.vas.length} VA(s)`} />
          {showPricing
            ? <StatCard title="Total Pay Due" value={`${formatCurrency(payroll.total_php, "PHP")} + ${formatCurrency(payroll.total_usd, "USD")}`} subtitle="Across both currencies" className="border-primary/30" />
            : <StatCard title="Tasks Completed" value={tasksDone} subtitle="Marked done in this period" />}
          <StatCard title="Pending Approval" value={`${payroll.total_pending_hours ?? 0} hrs`} subtitle="Not payable until approved" className="border-amber-200/70" />
          <StatCard title="Paid This Period" value={`${paidCount}/${payroll.vas.length}`} subtitle="VAs marked paid below" className="border-green-200/70" />
        </div>

        {n(payroll.total_pending_hours) > 0 && (
          <p className="flex items-center gap-2 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2.5 text-xs text-amber-800"><AlertTriangle className="h-4 w-4 shrink-0" /> {payroll.total_pending_hours} hrs are still <b>submitted</b> and not counted in pay yet. <Link to="/admin/logs" className="font-bold underline">Approve them in Review logs</Link></p>
        )}

        {/* Charts row */}
        <div className="grid gap-4 lg:grid-cols-3">
          <Card className="min-w-0 lg:col-span-2"><CardHeader className="pb-2"><CardTitle>Team Hours by Day</CardTitle></CardHeader><CardContent>
            <ResponsiveContainer width="100%" height={200}><BarChart data={teamDaily}><XAxis dataKey="label" tick={{ fontSize: 10 }} interval={0} /><YAxis tick={{ fontSize: 10 }} width={30} /><Tooltip formatter={(v) => [`${v} hrs`, "Hours"]} /><Bar dataKey="hours" fill={chartColor} radius={[5, 5, 0, 0]} /></BarChart></ResponsiveContainer>
          </CardContent></Card>
          <Card className="min-w-0"><CardHeader className="pb-2"><CardTitle>Hours by Client</CardTitle></CardHeader><CardContent className="space-y-2.5">
            {teamClients.map(c => { const pct = n(payroll.total_hours) ? (c.hours / n(payroll.total_hours)) * 100 : 0; return (
              <div key={`${c.label}-${c.currency}`} className="text-xs"><div className="flex justify-between gap-2"><span className="truncate font-semibold">{c.label}</span><span className="whitespace-nowrap text-muted-foreground">{c.hours.toFixed(2)} hrs{showPricing ? ` · ${formatCurrency(c.pay, c.currency)}` : ""}</span></div>
              <div className="mt-1 h-2 rounded-full bg-slate-100"><div className="h-2 rounded-full bg-emerald-400 transition-all" style={{ width: `${pct}%` }} /></div></div>) })}
            {teamClients.length === 0 && <p className="text-xs text-muted-foreground">No approved hours in this period.</p>}
          </CardContent></Card>
        </div>


        {/* Payment history — admin only (amounts) */}
        {isAdmin && <Card>
          <CardHeader className="pb-2"><CardTitle className="flex items-center gap-2"><Banknote className="h-4 w-4 text-primary" /> Payment History</CardTitle></CardHeader>
          <CardContent className="overflow-x-auto p-0">
            <table className="w-full text-xs">
              <thead><tr className="border-b bg-muted/40 text-left text-muted-foreground"><th className="p-3">Paid On</th><th className="p-3">VA</th><th className="p-3">Period</th><th className="p-3">Hours</th>{showPricing && <th className="p-3">Amount</th>}{showPricing && <th className="p-3">USD→PHP</th>}<th className="p-3">Method</th><th className="p-3 text-right">Actions</th></tr></thead>
              <tbody>{runs.map(r => {
                const rate = r.usd_php_rate ? Number(r.usd_php_rate) : null
                const phpEq = showPricing && rate && r.currency === "USD" ? n(r.total_pay) * rate : null
                return (
                <tr key={r.id} className="border-b last:border-0 hover:bg-muted/30">
                  <td className="whitespace-nowrap p-3">{formatDate(r.paid_at.slice(0, 10))}</td>
                  <td className="p-3 font-semibold">{r.va_name}</td>
                  <td className="whitespace-nowrap p-3 text-muted-foreground">{formatDate(r.period_start)} – {formatDate(r.period_end)}</td>
                  <td className="p-3">{r.total_hours} hrs</td>
                  {showPricing && (
                    <td className="p-3 font-semibold">
                      {formatCurrency(r.total_pay, r.currency as "PHP" | "USD")}
                      {phpEq != null && <span className="block text-[10px] font-medium text-muted-foreground">{formatCurrency(phpEq, "PHP")}</span>}
                    </td>
                  )}
                  {showPricing && <td className="p-3 text-muted-foreground">{rate ? rate.toFixed(2) : "—"}</td>}
                  <td className="p-3 capitalize">{r.method?.replace("_", " ") ?? "—"}</td>
                  <td className="p-3"><div className="flex justify-end"><Button size="sm" variant="ghost" title="Void this payment record" onClick={() => { if (confirm("Void this payment record? The VA will show as unpaid for that period.")) voidRun.mutate(r.id) }}><Trash2 className="h-3.5 w-3.5 text-red-600" /></Button></div></td>
                </tr>
              )})}
                {runs.length === 0 && <tr><td colSpan={showPricing ? 8 : 6} className="p-6 text-center text-muted-foreground"><CheckCircle2 className="mr-1 inline h-4 w-4" /> No payments recorded yet — use “Mark Paid” on a VA card after you send payroll.</td></tr>}
              </tbody>
            </table>
          </CardContent>
        </Card>}
      </>)}

      {editing && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={() => setEditing(null)}>
          <div className="w-full max-w-md rounded-2xl bg-card p-5 shadow-xl" onClick={(e) => e.stopPropagation()}>
            <h2 className="mb-1 text-sm font-semibold">Edit payroll entry</h2>
            <p className="mb-3 text-[11px] text-muted-foreground">{editing.va_name} · {formatDate(editing.work_date)}</p>
            <div className="space-y-3">
              <div><Label>Description</Label><Input value={editing.description} onChange={(e) => setEditing({ ...editing, description: e.target.value })} /></div>
              <TimeEntryModeFields
                mode={editing.mode}
                onMode={(mode) => setEditing({ ...editing, mode })}
                start={editing.start_time}
                end={editing.end_time}
                onStart={(start_time) => setEditing({ ...editing, start_time })}
                onEnd={(end_time) => setEditing({ ...editing, end_time })}
                hours={editing.durationHours}
                minutes={editing.durationMinutes}
                onHours={(durationHours) => setEditing({ ...editing, durationHours })}
                onMinutes={(durationMinutes) => setEditing({ ...editing, durationMinutes })}
              />
              {showPricing && <div><Label>VA Rate</Label><Input type="number" step="0.01" value={editing.va_rate} onChange={(e) => setEditing({ ...editing, va_rate: e.target.value })} /></div>}
              <p className="text-[11px] text-muted-foreground">{showPricing ? "Hours and pay follow the time method above and the rate." : "Hours follow the time method above. Rates stay hidden."}</p>
              <div className="flex gap-2">
                <Button variant="gold" className="flex-1" disabled={saveEntry.isPending || !editing.description || (editing.mode === "duration" && !!durationError(editing.durationHours, editing.durationMinutes))} onClick={() => saveEntry.mutate()}>Save</Button>
                <Button variant="outline" onClick={() => setEditing(null)}>Cancel</Button>
              </div>
            </div>
          </div>
        </div>
      )}

      {payReview && payroll && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={() => setPayReview(null)}>
          <div className="max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-2xl bg-card p-5 shadow-xl" onClick={(e) => e.stopPropagation()}>
            <p className="text-[11px] font-bold uppercase tracking-[0.14em] text-primary">Review before Mark Paid</p>
            <h2 className="font-display text-lg font-bold">{payReview.va_name}</h2>
            <p className="mb-3 text-xs text-muted-foreground">{formatDate(payroll.period_start)} – {formatDate(payroll.period_end)}</p>
            {buildPayslip(payReview, payroll.period_start, payroll.period_end, settings).clients.map((client) => (
              <div key={client.name} className="flex items-start justify-between gap-3 border-b py-2 text-xs">
                <div>
                  <p className="font-bold">{client.name}</p>
                  <p className="text-[11px] text-muted-foreground">{client.tasks.length} task{client.tasks.length === 1 ? "" : "s"} · {client.hours.toFixed(2)} hrs{client.skipped ? " · Skipped" : client.deduction ? ` · Fixed Package ${formatCurrency(client.originalAmount ?? client.amount + client.deduction, payReview.currency)} · Deduction${client.note ? ` (${client.note})` : ""} -${formatCurrency(client.deduction, payReview.currency)} · Pay ${formatCurrency(client.amount, payReview.currency)}` : client.payType === "package" ? (client.adjusted ? " · Fixed Package, Adjusted" : " · Fixed Package") : client.rate != null ? ` × ${formatCurrency(client.rate, payReview.currency)}/hr` : ""}</p>
                </div>
                <p className="font-bold">{client.skipped ? "Skipped · " : ""}{formatCurrency(client.amount, payReview.currency)}</p>
              </div>
            ))}
            <p className="mt-3 text-right font-display text-2xl font-bold text-primary">
              {formatCurrency(buildPayslip(payReview, payroll.period_start, payroll.period_end, settings).totalPay, payReview.currency)}
            </p>
            <p className="text-right text-[11px] text-muted-foreground">
              Grand total {buildPayslip(payReview, payroll.period_start, payroll.period_end, settings).totalHours.toFixed(2)} hrs
            </p>
            <p data-testid="payday-rate-used" className="mt-3 text-xs text-muted-foreground">
              {paydayNote(payday, rateDirty, usdPhpRate, parsedRate)}
            </p>
            <div className="mt-4 flex gap-2">
              <Button
                variant="success"
                className="flex-1"
                disabled={markPaid.isPending}
                onClick={() => {
                  void (async () => {
                    const saved = await persistDisplayedPackages(payReview)
                    if (!saved) return
                    const slip = buildPayslip(payReview, payroll.period_start, payroll.period_end, settings)
                    const viewingHalf = calendarHalf(payroll.period_start, payroll.period_end)
                    markPaid.mutate({
                      va_id: payReview.va_id,
                      period_start: viewingHalf ? payroll.period_start : (payReview.timesheet_period_start || payroll.period_start),
                      period_end: viewingHalf ? payroll.period_end : (payReview.timesheet_period_end || payroll.period_end),
                      total_hours: slip.totalHours,
                      total_pay: slip.totalPay,
                      currency: payReview.currency,
                      method: payReview.payment_label?.startsWith("Wise") ? "wise" : "bank_transfer",
                      usd_php_rate: rateForRun(payday, rateDirty, parsedRate),
                    })
                    setPayReview(null)
                  })()
                }}
              >
                <Wallet className="h-3.5 w-3.5" /> Confirm &amp; mark paid
              </Button>
              <Button variant="outline" onClick={() => setPayReview(null)}>Back</Button>
            </div>
          </div>
        </div>
      )}

      {returnVa && (
        <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/40 p-0 sm:items-center sm:p-4" onClick={() => setReturnVa(null)}>
          <div
            role="dialog"
            aria-label={`Return timesheet ${returnVa.va_name}`}
            data-testid="return-sheet"
            className="w-full max-w-md rounded-t-2xl bg-card p-5 shadow-xl sm:rounded-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <p className="text-[11px] font-bold uppercase tracking-[0.14em] text-primary">Return for fixes</p>
            <h2 className="font-display text-lg font-bold">{returnVa.va_name}</h2>
            <div className="mt-3 flex flex-wrap gap-2">
              {["Missing entries", "Wrong hours", "Add task details", "Please fix and resubmit"].map((item) => (
                <button
                  key={item}
                  type="button"
                  aria-pressed={returnNote === item}
                  className={cn(
                    "min-h-11 rounded-full border px-3 text-xs font-semibold",
                    returnNote === item ? "border-primary bg-primary text-primary-foreground" : "bg-card hover:bg-muted/60",
                  )}
                  onClick={() => setReturnNote(item)}
                >
                  {item}
                </button>
              ))}
            </div>
            <label className="mt-3 block text-[11px] font-medium" htmlFor="return-note">Note for the VA (optional)</label>
            <textarea
              id="return-note"
              value={returnNote}
              onChange={(e) => setReturnNote(e.target.value)}
              rows={2}
              className="mt-1 min-h-11 w-full rounded-xl border bg-card px-3 py-2 text-base"
            />
            <div className="mt-3 grid grid-cols-2 gap-2">
              <Button
                variant="danger"
                className="h-11 min-h-11 w-full"
                disabled={returnSheet.isPending || !returnNote.trim() || !returnVa.timesheet_id}
                onClick={() => returnVa.timesheet_id && returnSheet.mutate({ id: returnVa.timesheet_id, reason: returnNote.trim() })}
              >
                {returnSheet.isPending ? "Sending" : "Send back"}
              </Button>
              <Button variant="outline" className="h-11 min-h-11 w-full" onClick={() => setReturnVa(null)}>Cancel</Button>
            </div>
          </div>
        </div>
      )}

      <PdfPreviewModal blob={pdfBlob} filename={pdfFilename} onClose={() => setPdfBlob(null)} />
      {payslipHtml && (
        <PayslipPaperModal html={payslipHtml} filename={pdfFilename} onClose={() => setPayslipHtml(null)} />
      )}
    </div>
  )
}
