// ===========================================================================
// flag.dol.gov content script (isolated world).
//
// A separate entry point from the myUSCIS one, not a branch inside it. The two
// portals share the value-setter and nothing else: different navigation model,
// different payload endpoint, different refusals. Folding FLAG into
// runner/content.ts would mean a page walk with no slugs and a toolbar whose
// every action needed a portal check.
//
// Glue and UI only. Form knowledge lives in the descriptor, DOM work in the
// engine, ordering and refusals in the fill chain.
// ===========================================================================

import { dbg, resetDebugLog } from "../engine/logger";
import { apiGet, apiPost } from "../runner/api-transport";
import {
  FieldOutcome,
  fillAll,
  fillCurrentSection,
  isSpecial,
  openReview,
  RowValues,
  SectionOutcome,
  WalkReport,
} from "./fill-chain";
import { describeField, unanswered } from "./modal";
import { flushUnmappedFields } from "../engine/telemetry";
import { expireCaseData, keepCaseDataAlive, touchCaseData, watchCaseActivity } from "../engine/case-data";
import { ACCESS_TOKEN_KEY, PREFERENCE_KEYS } from "../engine/storage-keys";
import { FLAG_CONFIGS, FLAG_KEYS } from "./registry";
import { FlagDocument, FlagFormConfig } from "./types";
import { readSection, scrapeReviewFields } from "./review";
import { goToSection, reviewPageErrors, reviewPageLoaded } from "./nav";
import { loadFormMaps } from "../engine/form-maps";

const KEYS = {
  ...FLAG_KEYS,
  accessToken: ACCESS_TOKEN_KEY,
  apiBaseUrl: PREFERENCE_KEYS.apiBaseUrl,
} as const;

const DEFAULT_API_BASE_URL = "http://localhost:8001/api/v1";

function currentConfig(): FlagFormConfig | null {
  return FLAG_CONFIGS.find((c) => c.urlPattern.test(window.location.pathname)) ?? null;
}

// ── payload ─────────────────────────────────────────────────────────────────

interface Loaded {
  fieldValues: Record<string, string>;
  /** Worksites past the first, in the order the case holds them. */
  extraRows: RowValues[];
  documents: FlagDocument[];
  appendixRows: Record<string, RowValues[]>;
  report: Record<string, unknown>;
  /** Case id (for health telemetry). Empty when loaded from cache without one. */
  caseId: string;
}

/**
 * Is this content script still attached to a live extension?
 *
 * Reloading the extension ORPHANS every content script already injected into an
 * open tab. The `chrome` object survives but its APIs do not: `chrome.storage`
 * becomes undefined, so the first thing the fill touches dies with
 * "Cannot read properties of undefined (reading 'local')" — a message that says
 * nothing about the actual cause and sends you looking at the storage permission,
 * which is fine. The myUSCIS side already guards this; this one did not, and the
 * first live run on FLAG hit it immediately.
 */
function contextAlive(): boolean {
  try {
    // Reading an id on a dead context throws; on a live one it is a string.
    return typeof chrome.runtime?.id === "string" && !!chrome.storage?.local;
  } catch {
    return false;
  }
}

/**
 * The values for the case the popup selected: what it stored, or a fresh fetch.
 *
 * Any fetch goes through the service worker, never a direct one: a content script
 * runs at the page's origin and under MV3 `host_permissions` do not exempt it from
 * CORS, so a direct call to the family API has its preflight refused. That is
 * documented at length in runner/api-transport, and reusing it is the whole reason
 * this file has no fetch of its own.
 */
async function loadValues(config: FlagFormConfig): Promise<Loaded | null> {
  await expireCaseData();
  const stored = await chrome.storage.local.get([
    KEYS.fieldValues,
    KEYS.extraRows,
    KEYS.documents,
    KEYS.appendixRows,
    KEYS.formType,
    KEYS.caseId,
    KEYS.accessToken,
    KEYS.apiBaseUrl,
  ]);

  // What the popup already loaded wins.
  //
  // The popup is where a caseworker chooses the case and reads the report of
  // what will NOT be filled, so re-fetching here would let the two disagree —
  // fill one set of values while the popup showed another. It also means the fill
  // can be exercised without a login at all, by writing flagFieldValues straight
  // into storage, which is how this gets tested against a live FLAG draft before
  // the backend branch is deployed anywhere.
  const cached = stored[KEYS.fieldValues] as Record<string, string> | undefined;
  const cachedForm = stored[KEYS.formType] as string | undefined;
  if (cached && Object.keys(cached).length) {
    if (cachedForm && cachedForm !== config.formType) {
      setStatus(
        `Loaded data is for ${cachedForm}, but this is the ${config.formType}. ` +
          `Open the popup and load a case for ${config.formType}.`,
      );
      return null;
    }
    await touchCaseData("flag");
    return {
      fieldValues: cached,
      extraRows: (stored[KEYS.extraRows] as RowValues[]) ?? [],
      documents: (stored[KEYS.documents] as FlagDocument[]) ?? [],
      appendixRows: (stored[KEYS.appendixRows] as Record<string, RowValues[]>) ?? {},
      report: {},
      caseId: (stored[KEYS.caseId] as string) ?? "",
    };
  }

  const caseId = stored[KEYS.caseId] as string | undefined;
  const accessToken = (stored[KEYS.accessToken] as string) ?? "";
  const apiBaseUrl = (stored[KEYS.apiBaseUrl] as string) ?? DEFAULT_API_BASE_URL;

  if (!caseId) {
    setStatus(`No case loaded — open the popup and pick a case for the ${config.formType}.`);
    return null;
  }

  const path =
    `/forms/eta-autofill/${encodeURIComponent(caseId)}/` +
    `?form=${encodeURIComponent(config.formType)}`;
  const res = await apiGet<{
    field_values: Record<string, string>;
    additional_worksites?: RowValues[];
    appendix_rows?: Record<string, RowValues[]>;
    documents?: FlagDocument[];
    autofill_report: Record<string, unknown>;
  }>(path, { apiBaseUrl, accessToken });

  if (!res.ok || !res.data) {
    setStatus(`Could not load ${config.formType}: ${res.error ?? "unknown error"}`);
    return null;
  }
  const fieldValues = res.data.field_values ?? {};
  const extraRows = res.data.additional_worksites ?? [];
  const documents = res.data.documents ?? [];
  const appendixRows = res.data.appendix_rows ?? {};
  await chrome.storage.local.set({
    [KEYS.fieldValues]: fieldValues,
    [KEYS.extraRows]: extraRows,
    [KEYS.documents]: documents,
    [KEYS.appendixRows]: appendixRows,
    [KEYS.formType]: config.formType,
    [KEYS.loadedAt]: Date.now(),
  });
  await chrome.storage.local.remove(KEYS.extraRowsDone);
  return { fieldValues, extraRows, documents, appendixRows, report: res.data.autofill_report ?? {}, caseId };
}

function fromBase64(b64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(b64);
  const out = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

const TYPE_BY_EXT: Record<string, string> = {
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
};

/** A feed document's bytes as a File, fetched by the service worker. */
async function downloadDocument(doc: FlagDocument): Promise<File | string> {
  const stored = await chrome.storage.local.get([KEYS.accessToken, KEYS.apiBaseUrl]);
  const accessToken = (stored[KEYS.accessToken] as string) ?? "";
  const base = ((stored[KEYS.apiBaseUrl] as string) ?? DEFAULT_API_BASE_URL).replace(/\/+$/, "");
  let url = doc.url;
  if (!/^https?:\/\//i.test(url)) {
    url = url.startsWith("/api/") ? new URL(base).origin + url : `${base}/${url.replace(/^\/+/, "")}`;
  }
  let res: { success?: boolean; error?: string; dataBase64?: string; contentType?: string } | undefined;
  try {
    res = await chrome.runtime.sendMessage({ type: "DOWNLOAD_FILE", url, accessToken });
  } catch (err) {
    return `download failed: ${err instanceof Error ? err.message : String(err)}`;
  }
  if (res?.error === "HTTP 403") {
    return "link expired. Pick the case again in the extension popup, then Fill again";
  }
  if (!res?.success || !res.dataBase64) return `download failed: ${res?.error ?? "no data"}`;
  const bytes = fromBase64(res.dataBase64);
  if (!bytes.length) return "the download was empty";
  const ext = doc.filename.slice(doc.filename.lastIndexOf(".")).toLowerCase();
  const type = (res.contentType ?? "").split(";")[0].trim() || TYPE_BY_EXT[ext] || "application/pdf";
  return new File([bytes], doc.filename, { type });
}

// ── toolbar ─────────────────────────────────────────────────────────────────

const TOOLBAR_ID = "mk-flag-toolbar";
const STATUS_ID = "mk-flag-status";
const STALE_ID = "mk-flag-stale";
const REVIEW_PANEL_ID = "mk-flag-review-panel";
const REPORT_ID = "mk-flag-report";
const LOADED_ID = "mk-flag-loaded";

/** Which case's values a Fill would type, read fresh from storage. */
async function showLoadedCase(config: FlagFormConfig): Promise<void> {
  const el = document.getElementById(LOADED_ID);
  if (!el || !contextAlive()) return;
  await expireCaseData();
  const stored = await chrome.storage.local.get([KEYS.caseLabel, KEYS.caseId, KEYS.formType, KEYS.fieldValues]);
  const values = stored[KEYS.fieldValues] as Record<string, string> | undefined;
  const form = stored[KEYS.formType] as string | undefined;
  const label = (stored[KEYS.caseLabel] as string) || (stored[KEYS.caseId] as string) || "";
  if (!values || !Object.keys(values).length || !label) {
    el.textContent = "No case loaded. Pick one in the extension popup.";
    el.style.color = "#7c2d12";
  } else if (form && form !== config.formType) {
    el.textContent = `Loaded: ${label}, but for ${form}, not ${config.formType}.`;
    el.style.color = "#7c2d12";
  } else {
    el.textContent = `Loaded: ${label}`;
    el.style.color = "#14532d";
  }
}

/** `logged` replaces `msg` in the debug log when `msg` can quote a case value. */
function setStatus(msg: string, logged: string = msg): void {
  const el = document.getElementById(STATUS_ID);
  if (el) el.textContent = msg;
  dbg(`status: ${logged}`);
}

function button(label: string, onClick: () => void): HTMLButtonElement {
  const b = document.createElement("button");
  b.textContent = label;
  b.style.cssText =
    "margin:2px;padding:6px 10px;border:0;border-radius:4px;cursor:pointer;" +
    "background:#1f4e79;color:#fff;font:12px system-ui";
  b.addEventListener("click", onClick);
  return b;
}

function buildToolbar(config: FlagFormConfig): void {
  if (document.getElementById(TOOLBAR_ID)) return;

  const bar = document.createElement("div");
  bar.id = TOOLBAR_ID;
  bar.style.cssText =
    "position:fixed;right:16px;bottom:16px;z-index:2147483647;background:#fff;" +
    "border:1px solid #ccd;border-radius:6px;padding:8px;box-shadow:0 2px 8px rgba(0,0,0,.2);" +
    "font:12px system-ui;max-width:320px;max-height:calc(100vh - 32px);overflow-y:auto";

  const title = document.createElement("div");
  title.style.cssText = "font-weight:600;margin-bottom:4px;display:flex;justify-content:space-between;gap:8px";
  const name = document.createElement("span");
  name.textContent = config.label;
  const fold = document.createElement("button");
  fold.textContent = "Hide";
  fold.style.cssText = "border:0;background:none;color:#1f4e79;cursor:pointer;font:12px system-ui;padding:0";
  fold.addEventListener("click", () => {
    const hide = fold.textContent === "Hide";
    for (const child of Array.from(bar.children)) if (child !== title) (child as HTMLElement).style.display = hide ? "none" : "";
    fold.textContent = hide ? "Show" : "Hide";
  });
  title.append(name, fold);
  bar.appendChild(title);

  const loaded = document.createElement("div");
  loaded.id = LOADED_ID;
  loaded.style.cssText = "margin-bottom:4px;line-height:1.35";
  bar.appendChild(loaded);

  bar.appendChild(button("Fill this section", () => void onFillSection(config)));
  bar.appendChild(button("Fill all sections", () => void onFillAll(config)));
  bar.appendChild(button("Review Summary", () => void onReviewSummary(config)));

  const status = document.createElement("div");
  status.id = STATUS_ID;
  status.style.cssText = "margin-top:6px;color:#334;line-height:1.35";
  status.textContent = "Ready.";
  bar.appendChild(status);

  const reviewPanel = document.createElement("div");
  reviewPanel.id = REVIEW_PANEL_ID;
  bar.appendChild(reviewPanel);

  const report = document.createElement("div");
  report.id = REPORT_ID;
  bar.appendChild(report);

  // The fields this extension will not fill, said up front rather than left
  // as blanks a caseworker finds at DOL with the application open.
  if (config.notAutofilled?.length) {
    const manual = document.createElement("div");
    manual.style.cssText =
      "margin-top:6px;padding-top:6px;border-top:1px solid #eee;color:#663;white-space:pre-line";
    manual.textContent =
      "Type by hand:\n" +
      config.notAutofilled.map((f) => `${f.box} ${f.label} — ${f.reason}`).join("\n");
    bar.appendChild(manual);
  }

  document.body.appendChild(bar);
  void showLoadedCase(config);
}

// ── actions ─────────────────────────────────────────────────────────────────

let running = false;

async function withLock(what: string, body: () => Promise<void>): Promise<void> {
  if (running) {
    setStatus(`Busy — ${what} ignored.`);
    return;
  }
  running = true;
  try {
    await keepCaseDataAlive("flag", body);
  } catch (err) {
    // Never let this escape: the click handlers fire these as `void`, so an
    // escaping rejection ends the run with nothing written to the log — the exact
    // failure mode that hid a CORS error on the myUSCIS side for a whole session.
    setStatus(`${what} failed: ${err instanceof Error ? err.message : String(err)}`);
    dbg(`${what} threw: ${String(err)}`);
  } finally {
    running = false;
  }
}

/**
 * A box and WHY it did not take.
 *
 * The toolbar used to print bare field names — "2 failed
 * (_section_f_f8_work_state_id, _section_f_f10a_nonimmigrant_wage_per)" — which
 * is the one thing a caseworker cannot act on. The reason is already in the
 * outcome; it was only ever being dropped on the way to the screen.
 */
function withReason(f: FieldOutcome): string {
  return f.message ? `${f.name}: ${f.message}` : f.name;
}

/**
 * What the OES calculator and the worksite row did, in a caseworker's words.
 *
 * Said out loud rather than left in the log, because both are steps where the
 * run can do everything else right and still leave the section unfiled: a
 * calculator that did not open means no prevailing wage, and a row that was
 * not added means FLAG answers "Please enter in at least one row" however much
 * was typed above it.
 */
function sectionNotes(outcome: SectionOutcome): string {
  const notes: string[] = [];
  if (outcome.pwd && outcome.pwd.status !== "skipped" && outcome.pwd.message) {
    notes.push(`F.12a: ${outcome.pwd.message}`);
  }
  const modal = outcome.modal;
  if (modal && modal.status !== "skipped") {
    if (modal.status === "applied") {
      notes.push(`OES Wage Calculator: ${modal.result} — check it before you file.`);
    } else {
      notes.push(`OES Wage Calculator: ${modal.message ?? modal.status}`);
    }
    // WHICH of its inputs did not land. This was in the debug log and nowhere
    // else, so the live run of 2026-10-27 reported "no prevailing wage" with
    // no hint that the one empty box was Area — and Area is the box FLAG makes
    // Calculate wait on, so it was the whole story.
    const missed = unanswered(modal.fields);
    if (missed.length) {
      notes.push(
        `Its ${missed.length === 1 ? "input" : "inputs"} ` +
          `${missed.map(describeField).join(", ")} ` +
          `${missed.length === 1 ? "was" : "were"} not answered.`,
      );
    }
    if (modal.stillOpen) {
      notes.push("Its dialog is still open over the section — close it yourself.");
    }
  }
  for (const w of outcome.worksites ?? []) {
    if (w.status === "added") notes.push(`Worksite ${w.city} added.`);
    else if (w.status === "failed") notes.push(`Worksite ${w.city} NOT added: ${w.message ?? "unknown"}.`);
  }
  for (const a of outcome.appendix ?? []) {
    if (a.status === "added") notes.push(`${outcome.title}: added ${a.label}.`);
    else if (a.status === "failed") notes.push(`${outcome.title}: ${a.label} NOT added: ${a.message ?? "unknown"}.`);
  }
  for (const d of outcome.documents ?? []) {
    if (d.status === "uploaded") notes.push(`Uploaded ${d.filename}${d.message ? ` (${d.message})` : ""}.`);
    else if (d.status === "failed") notes.push(`${d.filename} NOT uploaded: ${d.message ?? "unknown"}.`);
  }
  if (outcome.skipped && /yourself/.test(outcome.skipped)) {
    notes.push(`${outcome.title}: ${outcome.skipped}.`);
  }
  const rows = outcome.rows ?? [];
  const added = rows.filter((r) => r.status === "added").length;
  if (rows.length) {
    const last = rows[rows.length - 1];
    if (last.status === "added") {
      notes.push(
        `${added} worksite(s) added — FLAG's table now holds ${last.rows}.`,
      );
    } else if (last.status === "disabled") {
      notes.push(
        `Worksite ${rows.length} was NOT added — FLAG has the Add button greyed out` +
          (last.errors.length ? `: ${last.errors.join("; ")}` : ". Read the errors on the page") +
          ". Nothing was saved for it.",
      );
    } else if (last.status === "refused") {
      notes.push(
        `Pressed Add for worksite ${rows.length}, but the table still reads ${last.rows}` +
          (last.errors.length ? ` — ${last.errors.join("; ")}` : "") +
          ". Add it yourself before pressing Continue.",
      );
    } else {
      notes.push("No 'Add Place of Employment' button found — add the worksite yourself.");
    }
  }
  return notes.join(" ");
}

function summarise(report: WalkReport): string {
  const all = report.sections.flatMap((s) => s.fields);
  const refused = all.filter((f) => f.status === "refused");
  const locked = all.filter((f) => f.status === "locked");
  const unreached = report.sections.filter((s) => !s.reached).map((s) => s.title);
  const parts = [`${report.filled} filled`];
  if (report.failed) parts.push(`${report.failed} failed`);
  if (locked.length) parts.push(`${locked.length} greyed out by FLAG`);
  if (refused.length) parts.push(`${refused.length} refused`);
  if (unreached.length) parts.push(`${unreached.length} section(s) not reached`);
  if (report.unclaimed.length) parts.push(`${report.unclaimed.length} value(s) unclaimed`);
  return parts.join(", ") + ".";
}

/**
 * The extra worksites, unless they have already been typed for this load.
 *
 * The guard is the old extension's `lcaExtrasFilled` and exists for its
 * reason: a second press of Fill must not restart the loop, because it would
 * type worksite 2 over worksite 1's boxes while FLAG's table already holds
 * worksite 1 — leaving the application with the same site twice and one
 * missing. It is recorded AFTER the run rather than before it (see
 * `recordExtraRows`), so a fill of some OTHER section cannot spend them.
 */
async function pendingExtraRows(loaded: Loaded): Promise<RowValues[]> {
  if (!loaded.extraRows.length) return [];
  const stored = await chrome.storage.local.get(KEYS.extraRowsDone);
  if (stored[KEYS.extraRowsDone] === true) return [];
  return loaded.extraRows;
}

/** Mark the extra worksites spent, once a run has actually typed rows. */
async function recordExtraRows(sections: SectionOutcome[]): Promise<void> {
  const rows = sections.flatMap((s) => s.rows ?? []);
  if (rows.length > 1) await chrome.storage.local.set({ [KEYS.extraRowsDone]: true });
}

/** What happened to each box, without the messages: those can quote a case value. */
function logSection(s: SectionOutcome): void {
  const steps = [
    s.reached ? "" : "not reached",
    s.commit ? `commit ${s.commit}` : "",
    s.modal ? `calculator ${s.modal.status}` : "",
    s.pwd ? `PWD lookup ${s.pwd.status}` : "",
    ...(s.rows ?? []).map((r, i) => `row ${i + 1} ${r.status}`),
    ...(s.worksites ?? []).map((w, i) => `worksite ${i + 1} ${w.status}`),
    ...(s.appendix ?? []).map((a, i) => `appendix row ${i + 1} ${a.status}`),
    ...(s.documents ?? []).map((d, i) => `document ${i + 1} ${d.status}`),
  ].filter(Boolean);
  dbg(`section ${s.title}${steps.length ? `: ${steps.join(", ")}` : ""}`);
  for (const f of s.fields) dbg(`  ${f.name}: ${f.status}`);
  const missed = s.modal ? unanswered(s.modal.fields) : [];
  if (missed.length) dbg(`  calculator inputs not answered: ${missed.map((f) => f.name).join(", ")}`);
}

async function onFillSection(config: FlagFormConfig): Promise<void> {
  await withLock("Fill section", async () => {
    resetDebugLog();
    const loaded = await loadValues(config);
    if (!loaded) return;
    const outcome = await fillCurrentSection(
      config, loaded.fieldValues, await pendingExtraRows(loaded),
      { documents: loaded.documents, download: downloadDocument, appendixRows: loaded.appendixRows },
    );
    if (!outcome) {
      setStatus(`This is not a section the ${config.formType} descriptor knows.`);
      return;
    }
    void flushUnmappedFields(config.formType, loaded.caseId);
    await recordExtraRows([outcome]);
    const filled = outcome.fields.filter((f) => f.status === "filled").length;
    const failed = outcome.fields.filter((f) => f.status === "failed");
    const locked = outcome.fields.filter((f) => f.status === "locked");
    const skipped = outcome.fields.filter((f) => f.status === "skipped");
    const notes = sectionNotes(outcome);
    setStatus(
      `${outcome.title}: ${filled} filled` +
        (failed.length ? `, ${failed.length} failed (${failed.map(withReason).join("; ")})` : "") +
        (locked.length
          ? `, ${locked.length} greyed out by FLAG (${locked.map(withReason).join("; ")})`
          : "") +
        (skipped.length ? `, ${skipped.length} left for a reason (see the log)` : "") +
        ". Press FLAG's own Continue to save." +
        (notes ? ` ${notes}` : ""),
      `${outcome.title}: ${filled} filled, ${failed.length} failed, ${locked.length} locked, ${skipped.length} skipped`,
    );
    logSection(outcome);
  });
}

async function onFillAll(config: FlagFormConfig): Promise<void> {
  await withLock("Fill all", async () => {
    resetDebugLog();
    const loaded = await loadValues(config);
    if (!loaded) return;
    setStatus("Filling…");
    renderReport([], "");
    const report = await fillAll(
      config, loaded.fieldValues, await pendingExtraRows(loaded),
      { documents: loaded.documents, download: downloadDocument, appendixRows: loaded.appendixRows },
    );
    void flushUnmappedFields(config.formType, loaded.caseId);
    await recordExtraRows(report.sections);
    const committed = report.sections.filter((s) => s.commit === "committed").length;
    const open = report.reviewErrors?.length ?? 0;
    const notes = report.sections.map(sectionNotes).filter(Boolean).join(" ");
    setStatus(
      summarise(report) +
        submitNote(report) +
        (notes ? ` ${notes}` : "") +
        (open
          ? ` ${committed} section(s) passed Continue, but FLAG still lists ${open} error(s) — the form is NOT complete. See the list below.`
          : ` ${committed} section(s) saved with FLAG's own Continue.`) +
        (report.blockedAt
          ? ` STOPPED at "${report.blockedAt}" — FLAG would not accept it. Read the ` +
            "errors it is showing, fix them, and press Continue yourself; the " +
            "sections after it were not touched."
          : " Nothing was submitted — the walk never presses Submit, Sign or Certify. " +
            "Check every value before you file."),
      summarise(report) +
        ` ${committed} section(s) committed, ${open} FLAG error(s) left.` +
        (report.blockedAt ? ` STOPPED at "${report.blockedAt}".` : ""),
    );
    renderReport(problemLines(report), reviewHeading(report));
    for (const section of report.sections) logSection(section);
    if (report.unclaimed.length) dbg(`unclaimed: ${report.unclaimed.join(", ")}`);
  });
}

/** Every box that did not take, in one list, so nothing hides in the status line. */
function problemLines(report: WalkReport): string[] {
  const lines: string[] = [];
  for (const s of report.sections) {
    for (const f of s.fields) {
      if (f.status === "failed" || f.status === "locked") lines.push(`${s.title}: ${withReason(f)}`);
      if (f.status === "refused") lines.push(`${s.title}: ${f.name} left for you: ${f.message ?? ""}`);
    }
    for (const a of s.appendix ?? []) {
      if (a.status === "failed") lines.push(`${s.title}: ${a.label} NOT added (${a.message ?? "unknown"})`);
    }
    if (!s.reached) lines.push(`${s.title}: section not reached${s.skipped ? ` (${s.skipped})` : ""}`);
  }
  if (report.unclaimed.length) lines.push(`Sent by the case but not on this form: ${report.unclaimed.join(", ")}`);
  return lines;
}

function submitNote(report: WalkReport): string {
  const submit = report.submit;
  if (!submit?.found) return "";
  if (submit.enabled) return " FLAG will let you submit.";
  return ` Submit is still greyed out${submit.incomplete.length ? `: ${submit.incomplete.join(", ")} not complete` : ""}.`;
}

function reviewHeading(report: WalkReport): string {
  if (report.reviewReached === undefined) return "";
  if (!report.reviewReached) return "Could not open Review & Submit. Open it and read FLAG's errors yourself.";
  const errors = report.reviewErrors ?? [];
  return errors.length
    ? `Review & Submit still lists ${errors.length} error(s):\n${errors.map((e) => `- ${e}`).join("\n")}`
    : "Review & Submit lists no errors. Check every value before you submit.";
}

function renderReport(problems: string[], review: string): void {
  const panel = document.getElementById(REPORT_ID);
  if (!panel) return;
  panel.replaceChildren();
  if (!problems.length && !review) return;
  panel.style.cssText =
    "margin-top:8px;padding-top:6px;border-top:1px solid #eee;max-height:260px;overflow:auto;" +
    "white-space:pre-line;color:#334;line-height:1.35";
  const parts: string[] = [];
  if (problems.length) parts.push(`Did not fill:\n${problems.map((p) => `- ${p}`).join("\n")}`);
  if (review) parts.push(review);
  panel.textContent = parts.join("\n\n");
}

// ── LCA summary review (SOF-2191, porting the old portal's SOF-643) ────────

interface LcaDiscrepancy {
  field: string;
  label: string;
  questionnaire_value: string;
  flag_value: string;
}

interface ReviewContext {
  apiBaseUrl: string;
  caseId: string;
  accessToken: string;
}

async function reviewContext(): Promise<ReviewContext | null> {
  await expireCaseData();
  const stored = await chrome.storage.local.get([
    KEYS.caseId, KEYS.accessToken, KEYS.apiBaseUrl,
  ]);
  const caseId = stored[KEYS.caseId] as string | undefined;
  if (!caseId) return null;
  await touchCaseData("flag");
  return {
    apiBaseUrl: (stored[KEYS.apiBaseUrl] as string) ?? DEFAULT_API_BASE_URL,
    caseId,
    accessToken: (stored[KEYS.accessToken] as string) ?? "",
  };
}

function renderFlagErrors(panel: HTMLElement, flagErrors: string[] | null): void {
  const errors = document.createElement("div");
  errors.style.cssText = `white-space:pre-line;margin-bottom:6px;color:${flagErrors?.length ? "#7c2d12" : "#334"}`;
  if (flagErrors === null) {
    errors.textContent = "FLAG's own errors not checked. Open Review & Submit and press Review Summary again.";
  } else if (flagErrors.length) {
    errors.style.fontWeight = "600";
    errors.textContent =
      `FLAG still lists ${flagErrors.length} error(s); the form is NOT complete:\n` +
      flagErrors.map((e) => `- ${e}`).join("\n");
  } else {
    errors.textContent = "Review & Submit lists no errors.";
  }
  panel.appendChild(errors);
}

function openReviewPanel(): HTMLElement | null {
  const panel = document.getElementById(REVIEW_PANEL_ID);
  if (!panel) return null;
  panel.replaceChildren();
  panel.style.cssText = "margin-top:8px;padding-top:8px;border-top:1px solid #eee";
  return panel;
}

function renderReviewPanel(
  discrepancies: LcaDiscrepancy[],
  readCount: number,
  flagErrors: string[] | null,
): void {
  const panel = openReviewPanel();
  if (!panel) return;
  renderFlagErrors(panel, flagErrors);

  const summary = document.createElement("div");
  summary.style.cssText = `font-weight:600;margin-bottom:4px;color:${discrepancies.length ? "#7c2d12" : "#14532d"}`;
  summary.textContent = discrepancies.length
    ? `${discrepancies.length} difference(s) found (${readCount} field(s) read so far).`
    : `No differences in the ${readCount} field(s) read so far.`;
  panel.appendChild(summary);

  if (discrepancies.length) {
    const list = document.createElement("ul");
    list.style.cssText = "margin:4px 0 6px;padding-left:18px;color:#334";
    for (const d of discrepancies) {
      const li = document.createElement("li");
      li.textContent = `${d.label}: FLAG has "${d.flag_value}", the questionnaire has "${d.questionnaire_value}"`;
      list.appendChild(li);
    }
    panel.appendChild(list);
  }

  panel.appendChild(button("Sign Off", () => void onSignOff(discrepancies)));
}

async function onReviewSummary(config: FlagFormConfig): Promise<void> {
  if (config.formType === "ETA-9035E") await onLcaReviewSummary();
  else await onEtaReviewSummary(config);
}

/** "Review Summary" — read whatever LCA compare fields are on the current
 * FLAG page, merge with any already read on earlier pages, diff against the
 * questionnaire, and show the panel. Visit every section that carries a
 * compared box (B, C, F) before trusting a clean result. */
async function onLcaReviewSummary(): Promise<void> {
  await withLock("Review Summary", async () => {
    const ctx = await reviewContext();
    if (!ctx) {
      setStatus(
        "Load a case's LCA data from the ParaLeagle extension popup first — " +
          "the review needs to know which case (and be signed in) to compare against.",
      );
      return;
    }

    const flagErrors = reviewPageLoaded() ? reviewPageErrors() ?? [] : null;
    const read = scrapeReviewFields();
    const stored = await chrome.storage.local.get(KEYS.reviewValues);
    const accumulated: Record<string, string> = {
      ...((stored[KEYS.reviewValues] as Record<string, string>) || {}),
      ...read,
    };
    await chrome.storage.local.set({ [KEYS.reviewValues]: accumulated });

    if (Object.keys(accumulated).length === 0) {
      setStatus(
        (flagErrors?.length ? `FLAG still lists ${flagErrors.length} error(s) on Review & Submit. ` : "") +
          "Couldn't read any LCA values on this page. Open the section with the " +
          "job, employer, worksite or wage boxes and try again.",
      );
      return;
    }

    setStatus("Comparing against the questionnaire…");
    const resp = await apiPost<{ discrepancies: LcaDiscrepancy[] }>(
      `/cases/${encodeURIComponent(ctx.caseId)}/lca-summary/compare/`,
      { flag_values: accumulated },
      ctx,
    );
    if (!resp.ok || !resp.data) {
      setStatus(`Review failed: ${resp.error ?? "unknown error"}`);
      return;
    }
    const discrepancies = resp.data.discrepancies ?? [];
    setStatus(`Reviewed ${Object.keys(accumulated).length} field(s) read so far.`);
    renderReviewPanel(discrepancies, Object.keys(accumulated).length, flagErrors);
  });
}

async function onSignOff(discrepancies: LcaDiscrepancy[]): Promise<void> {
  const ctx = await reviewContext();
  if (!ctx) return;

  let overrideReason = "";
  if (discrepancies.length) {
    const entered = prompt(
      `There ${discrepancies.length === 1 ? "is" : "are"} still ${discrepancies.length} ` +
        "unresolved difference(s). To sign off anyway, enter a reason (recorded on the case):",
    );
    if (entered === null) return; // cancelled
    if (!entered.trim()) {
      alert("An override reason is required to sign off with unresolved differences.");
      return;
    }
    overrideReason = entered.trim();
  }

  const resp = await apiPost(
    `/cases/${encodeURIComponent(ctx.caseId)}/lca-summary/sign-off/`,
    { override_reason: overrideReason },
    ctx,
  );
  if (!resp.ok) {
    setStatus(`Sign-off failed: ${resp.error ?? "unknown error"}`);
    return;
  }
  document.getElementById(REVIEW_PANEL_ID)?.replaceChildren();
  setStatus("LCA summary signed off. The in-process LCA upload is now unlocked.");
}

// ── PERM summary review: compare only ───────────────────────────────────────

type EtaRowStatus = "match" | "differs" | "not_read" | "filled_by_flag";

interface EtaSummaryRow {
  box: string;
  label: string;
  field: string;
  flag_value: string;
  case_value: string;
  status: EtaRowStatus;
  note: string;
}

interface EtaSummary {
  rows: EtaSummaryRow[];
  counts: Record<EtaRowStatus, number>;
  difference_count: number;
}

const READ_SETTLE_MS = 600;
const STATUS_ORDER: EtaRowStatus[] = ["differs", "not_read", "filled_by_flag", "match"];
const STATUS_TAG: Record<EtaRowStatus, { text: string; color: string; background: string }> = {
  differs: { text: "DIFFERS", color: "#fff", background: "#b91c1c" },
  not_read: { text: "Not on FLAG's page", color: "#7c2d12", background: "#fde68a" },
  filled_by_flag: { text: "Filled by FLAG", color: "#334", background: "#e5e7eb" },
  match: { text: "Match", color: "#14532d", background: "#dcfce7" },
};

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function shownValue(value: string): string {
  if (!value) return "(blank)";
  return value.length > 160 ? `${value.slice(0, 160)}…` : value;
}

function etaRow(row: EtaSummaryRow): HTMLElement {
  const tag = STATUS_TAG[row.status];
  const item = document.createElement("div");
  item.style.cssText =
    "padding:4px 0;border-bottom:1px solid #f1f1f4;line-height:1.35" +
    (row.status === "differs" ? ";background:#fef2f2" : "");
  const head = document.createElement("div");
  const badge = document.createElement("span");
  badge.textContent = tag.text;
  badge.style.cssText =
    "float:right;margin-left:6px;padding:0 4px;border-radius:3px;font-size:11px;" +
    `color:${tag.color};background:${tag.background}`;
  const name = document.createElement("strong");
  name.textContent = `${row.box} `;
  head.append(badge, name, document.createTextNode(row.label));
  const flag = document.createElement("div");
  flag.textContent = `FLAG: ${shownValue(row.flag_value)}`;
  flag.title = row.flag_value;
  const kase = document.createElement("div");
  kase.textContent = `Case: ${shownValue(row.case_value)}`;
  kase.title = row.case_value;
  item.append(head, flag, kase);
  if (row.note) {
    const note = document.createElement("div");
    note.style.color = "#556";
    note.textContent = row.note;
    item.appendChild(note);
  }
  return item;
}

function renderEtaPanel(summary: EtaSummary, flagErrors: string[] | null, unread: string[]): void {
  const panel = openReviewPanel();
  if (!panel) return;
  renderFlagErrors(panel, flagErrors);

  const counts = summary.counts;
  const headline = document.createElement("div");
  headline.style.cssText =
    `font-weight:600;margin-bottom:4px;color:${summary.difference_count ? "#b91c1c" : "#14532d"}`;
  headline.textContent = summary.difference_count
    ? `${summary.difference_count} box(es) on FLAG differ from the case.`
    : "No box on FLAG differs from the case.";
  panel.appendChild(headline);

  const notes: string[] = [`${counts.match} match.`];
  if (counts.not_read) notes.push(`${counts.not_read} box(es) the case fills are not on FLAG's page.`);
  if (counts.filled_by_flag) notes.push(`${counts.filled_by_flag} box(es) FLAG fills itself.`);
  if (unread.length) notes.push(`Could not open: ${unread.join(", ")}.`);
  notes.push("Appendix tables and documents are not compared.");
  const sub = document.createElement("div");
  sub.style.cssText = "margin-bottom:6px;color:#334;line-height:1.35";
  sub.textContent = notes.join(" ");
  panel.appendChild(sub);

  const list = document.createElement("div");
  list.style.cssText = "max-height:45vh;overflow-y:auto;border-top:1px solid #eee";
  const rows = [...summary.rows].sort(
    (a, b) => STATUS_ORDER.indexOf(a.status) - STATUS_ORDER.indexOf(b.status),
  );
  for (const row of rows) list.appendChild(etaRow(row));
  panel.appendChild(list);
}

/** Read every section of the draft, end on Review & Submit, and compare with the case. Never edits FLAG. */
async function onEtaReviewSummary(config: FlagFormConfig): Promise<void> {
  await withLock("Review Summary", async () => {
    const ctx = await reviewContext();
    if (!ctx) {
      setStatus(`Load the case for the ${config.formType} in the ParaLeagle extension popup first.`);
      return;
    }

    const flagValues: Record<string, string> = {};
    const unread: string[] = [];
    for (const section of config.sections) {
      if (isSpecial(section) || !(section.fields.length || section.reviewOnly?.length)) continue;
      setStatus(`Reading ${section.title}…`);
      if (!(await goToSection(section))) {
        unread.push(section.title);
        continue;
      }
      await sleep(READ_SETTLE_MS);
      Object.assign(flagValues, readSection(section));
    }

    setStatus("Opening Review & Submit…");
    const flagErrors = (await openReview(config)) ? reviewPageErrors() ?? [] : null;
    if (!Object.keys(flagValues).length) {
      openReviewPanel();
      setStatus("Could not read any box from this FLAG draft. Open the draft and try again.");
      return;
    }

    setStatus("Comparing with the case…");
    const resp = await apiPost<EtaSummary>(
      `/cases/${encodeURIComponent(ctx.caseId)}/eta-summary/compare/`,
      { form: config.formType, flag_values: flagValues },
      ctx,
    );
    if (!resp.ok || !resp.data) {
      setStatus(`Review failed: ${resp.error ?? "unknown error"}`);
      return;
    }
    setStatus(`Read ${Object.keys(flagValues).length} box(es) from FLAG. Nothing on FLAG was changed.`);
    renderEtaPanel(resp.data, flagErrors, unread);
  });
}

// ── boot ────────────────────────────────────────────────────────────────────

function boot(): void {
  const config = currentConfig();
  if (!config) return;
  buildToolbar(config);
}

if (contextAlive()) {
  watchCaseActivity("flag", () => currentConfig() !== null);
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local" || !(KEYS.caseLabel in changes || KEYS.fieldValues in changes)) return;
    const config = currentConfig();
    if (config) void showLoadedCase(config);
  });
}

/**
 * Replace the toolbar with an instruction, once the extension has been reloaded
 * out from under this page.
 *
 * The toolbar has to GO, not just stop working. Leaving buttons on screen that
 * cannot do anything is what produced the first live failure on FLAG: the fill
 * was clicked, chrome.storage was gone, and the status line read "Cannot read
 * properties of undefined (reading 'local')" — which points at the storage
 * permission rather than at the page needing a refresh.
 */
function showReloadNotice(): void {
  document.getElementById(TOOLBAR_ID)?.remove();
  if (document.getElementById(STALE_ID)) return;
  const note = document.createElement("div");
  note.id = STALE_ID;
  note.setAttribute("role", "alert");
  note.style.cssText =
    "position:fixed;right:16px;bottom:16px;z-index:2147483647;max-width:280px;" +
    "background:#7c2d12;color:#fff;font:13px/1.4 system-ui,sans-serif;" +
    "padding:10px 12px;border-radius:8px;box-shadow:0 2px 8px rgba(0,0,0,.3);";
  note.textContent =
    "ParaLeagle autofill was updated. Reload this page (F5) to use the new " +
    "version — your FLAG draft is saved.";
  document.body.appendChild(note);
}

// FLAG is a single-page app: the application id in the path changes without a
// document load, so the toolbar has to be rebuilt on route change rather than
// only at document_idle.
let lastPath = window.location.pathname;
let routeTimer: ReturnType<typeof setInterval> | null = setInterval(() => {
  if (!contextAlive()) {
    // Stop polling FIRST. Without that the interval keeps firing and every tick
    // throws again, burying the one message that says what to do.
    if (routeTimer !== null) {
      clearInterval(routeTimer);
      routeTimer = null;
    }
    showReloadNotice();
    return;
  }
  if (window.location.pathname !== lastPath) {
    lastPath = window.location.pathname;
    document.getElementById(TOOLBAR_ID)?.remove();
    boot();
  }
}, 1000);

void loadFormMaps().then(boot);
