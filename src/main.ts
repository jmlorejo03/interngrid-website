import type { Session, User } from "@supabase/supabase-js";
import {
  ACCENTS,
  DEFAULT_BREAK_PRESETS,
  WEEKDAY_LABELS,
  type CompanyListing,
  type CustomCompany,
  type ShiftLog,
  type SyncStatus,
  type TaskEntry,
  type ThemeMode,
  type UserProfile,
  type WorkspacePayload,
} from "./models";
import { createEmptyWorkspace, isWorkspaceConfigured, loadLocalWorkspace, newSyncId, saveLocalWorkspace } from "./workspace";
import { signInWithGoogle, signOut, supabase, supabaseConfigError } from "./supabase";
import { recordDeletion, replaceSyncedWorkspace, synchronizeWorkspace } from "./sync";

const companies = window.INTERNGRID_COMPANIES;
const ACTIVE_SESSION_STORAGE_KEY = "interngrid.active-session.v1";
const MAX_SOURCE_PHOTO_BYTES = 10 * 1024 * 1024;
const MAX_COMPRESSED_PHOTO_BYTES = 900 * 1024;
type AppElement = HTMLElement &
  Pick<HTMLInputElement, "value" | "checked"> &
  Pick<HTMLButtonElement, "disabled"> &
  Pick<HTMLImageElement, "src"> &
  Pick<HTMLDialogElement, "showModal" | "close"> &
  Pick<HTMLFormElement, "reset">;
const $ = <T extends HTMLElement = AppElement>(selector: string, root: ParentNode = document): T => {
  const element = root.querySelector<T>(selector);
  if (!element) throw new Error(`Missing required page element: ${selector}`);
  return element;
};
const $$ = <T extends HTMLElement = HTMLElement>(selector: string, root: ParentNode = document): T[] =>
  [...root.querySelectorAll<T>(selector)];

let workspace: WorkspacePayload;
let identity: User | null = null;
let activeSessionMode: "guest" | "google" | null = null;
let currentView = "dashboard";
let setupStep: "profile" | "company" = "profile";
let selectedAccent: number = ACCENTS[0].value;
let setupWorkDays = new Set([1, 2, 3, 4, 5]);
let settingsWorkDays = new Set([1, 2, 3, 4, 5]);
let setupBreakPresets = new Set(DEFAULT_BREAK_PRESETS);
let settingsBreakPresets = new Set(DEFAULT_BREAK_PRESETS);
let selectedSetupCompany = "";
let selectedDirectoryCompany = "";
let historyDateFilter: string | null = null;
let editingShiftId: string | null = null;
let editingTaskId: string | null = null;
let syncStatus: SyncStatus = "local";
let syncTimer: number | undefined;
let toastTimer: number | undefined;
let syncInFlight: Promise<void> | null = null;
let authPending = false;
let lastHandledAuthUserId: string | null | undefined;
let authSessionWork: Promise<void> | null = null;
let landingTargetHours = 486;
let landingUses24Hour = false;
let pendingTaskPhoto: string | null = null;

const escapeHtml = (value: unknown): string => String(value ?? "").replace(/[&<>"']/g, (char) => ({
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
}[char] ?? char));

const initials = (name: string): string => name.trim().split(/\s+/).filter(Boolean).slice(0, 2).map((part) => part[0]!.toUpperCase()).join("") || "I";
const localDateKey = (date: Date): string => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
const parseLocalDate = (value: string): Date | null => {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return null;
  const parsed = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  return Number.isNaN(parsed.getTime()) ? null : parsed;
};
const parseDateTime = (value: string | null | undefined): Date | null => {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
};
const formatDate = (value: string, options: Intl.DateTimeFormatOptions = { month: "short", day: "numeric", year: "numeric" }): string => {
  const date = /^\d{4}-\d{2}-\d{2}$/.test(value) ? parseLocalDate(value) : parseDateTime(value);
  return date ? new Intl.DateTimeFormat(undefined, options).format(date) : "—";
};
const formatTime = (value: string | null | undefined): string => {
  const date = parseDateTime(value);
  if (!date) return "—";
  return new Intl.DateTimeFormat(undefined, workspace.profile.use24HourFormat
    ? { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }
    : { hour: "numeric", minute: "2-digit", hourCycle: "h12" }).format(date);
};
const formatClockValue = (value: string, use24Hour = workspace.profile.use24HourFormat): string => {
  const [hoursRaw, minutesRaw] = value.split(":");
  const hours = Number(hoursRaw);
  const minutes = Number(minutesRaw);
  if (!Number.isFinite(hours) || !Number.isFinite(minutes)) return value;
  if (use24Hour) return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`;
  const suffix = hours >= 12 ? "PM" : "AM";
  return `${hours % 12 || 12}:${String(minutes).padStart(2, "0")} ${suffix}`;
};
const formatHours = (minutes: number): string => (Math.max(0, minutes) / 60).toFixed(1);
const durationLabel = (minutes: number): string => {
  const safe = Math.max(0, Math.floor(minutes));
  const hours = Math.floor(safe / 60);
  const remainder = safe % 60;
  return remainder ? `${hours}h ${remainder}m` : `${hours}h`;
};
const clockMinutes = (value: string): number => {
  const [hours, minutes] = value.split(":").map(Number);
  return Number.isFinite(hours) && Number.isFinite(minutes) ? hours * 60 + minutes : 0;
};
const normalizedWorkMode = (value: string): "on-site" | "remote" | "hybrid" => {
  const normalized = value.trim().toLowerCase();
  return normalized === "remote" || normalized === "hybrid" ? normalized : "on-site";
};
const workModeLabel = (value: string): string => {
  const normalized = normalizedWorkMode(value);
  return normalized === "on-site" ? "On-site" : normalized === "remote" ? "Remote" : "Hybrid";
};
const activeShift = (): ShiftLog | undefined => workspace.shifts.find((shift) => shift.status === "active");
const netShiftMinutes = (shift: ShiftLog, now = Date.now()): number => {
  const start = parseDateTime(shift.timeIn)?.getTime();
  if (start === undefined) return 0;
  const end = shift.status === "active" ? now : (parseDateTime(shift.timeOut)?.getTime() ?? start);
  const elapsed = Math.max(0, Math.floor((end - start) / 60_000));
  return Math.max(0, elapsed - Math.min(Math.max(0, shift.breakMins), elapsed));
};
const renderedMinutes = (): number => workspace.shifts.reduce((total, shift) => {
  return total + (shift.status === "completed" ? shift.netMinutes : netShiftMinutes(shift));
}, 0);
const isConfigured = (): boolean => isWorkspaceConfigured(workspace.profile);
const todayDateKey = (): string => localDateKey(new Date());
const greetingName = (name: string): string => name.trim().split(/\s+/)[0]?.replace(/[.,!?;:]+$/g, "") ?? "";

function companyListings(): CompanyListing[] {
  return [
    ...companies,
    ...workspace.customCompanies.map((company): CompanyListing => ({
      id: company.id,
      name: company.name,
      sourceName: company.name,
      area: company.area,
      address: company.address,
      term: company.moaStatus || "Custom / unlisted",
      start: "",
      end: "",
      industry: company.industry,
      note: "",
      notarized: false,
      isCustom: true,
      customSupervisorName: company.supervisorName,
      customMoaStatus: company.moaStatus,
    })),
  ];
}

function showToast(message: string, isError = false): void {
  const toast = $("#toast");
  toast.textContent = message;
  toast.classList.toggle("error", isError);
  toast.classList.add("visible");
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => toast.classList.remove("visible"), 3800);
}

function loadActiveSessionMode(): void {
  const saved = localStorage.getItem(ACTIVE_SESSION_STORAGE_KEY);
  if (!saved) return;
  const parsed: unknown = JSON.parse(saved);
  if (typeof parsed !== "object" || parsed === null || !("mode" in parsed)) {
    throw new Error("Saved session state has an invalid format.");
  }
  const mode = (parsed as { mode?: unknown }).mode;
  if (mode === "guest" || mode === "google") activeSessionMode = mode;
}

function saveActiveSessionMode(mode: "guest" | "google" | null, userId?: string): void {
  activeSessionMode = mode;
  try {
    if (mode === null) localStorage.removeItem(ACTIVE_SESSION_STORAGE_KEY);
    else localStorage.setItem(ACTIVE_SESSION_STORAGE_KEY, JSON.stringify({ mode, ...(userId ? { userId } : {}) }));
  } catch (error) {
    showToast(`Could not save your session mode in browser storage: ${String(error)}`, true);
  }
}

function setAuthPending(pending: boolean): void {
  authPending = pending;
  $$<HTMLButtonElement>("[data-google-sign-in]").forEach((button) => {
    button.disabled = pending;
    button.classList.toggle("auth-pending", pending);
    button.setAttribute("aria-busy", String(pending));
    const label = button.querySelector("[data-google-label]");
    if (label) label.textContent = pending ? "Connecting…" : "Continue with Google";
  });
  const accountAction = $("#account-auth-action");
  accountAction.disabled = pending;
  accountAction.classList.toggle("auth-pending", pending);
  renderAccount();
}

function setScreen(screen: "landing" | "setup" | "workspace"): void {
  $("#landing-screen").classList.toggle("active", screen === "landing");
  $("#setup-screen").classList.toggle("active", screen === "setup");
  $("#workspace-shell").hidden = screen !== "workspace";
  if (screen === "setup") renderSetup();
  if (screen === "workspace") renderWorkspace();
  window.scrollTo({ top: 0, behavior: "auto" });
}

function persistWorkspace(showError = true): boolean {
  try {
    saveLocalWorkspace(workspace);
    return true;
  } catch (error) {
    if (showError) showToast(`Could not save this workspace in browser storage: ${String(error)}`, true);
    return false;
  }
}

function setSyncStatus(status: SyncStatus): void {
  syncStatus = status;
  renderAccount();
}

function scheduleSync(): void {
  persistWorkspace();
  if (!identity || !supabase) {
    setSyncStatus("local");
    return;
  }
  window.clearTimeout(syncTimer);
  syncTimer = window.setTimeout(() => void syncWorkspace(), 1200);
}

async function syncWorkspace(): Promise<void> {
  const user = identity;
  if (!user || !supabase) return;
  if (syncInFlight) return syncInFlight;
  setSyncStatus("syncing");
  syncInFlight = (async () => {
    try {
      workspace = await synchronizeWorkspace(workspace, user);
      setSyncStatus("synced");
      renderWorkspace();
    } catch (error) {
      setSyncStatus("error");
      showToast(`Cloud sync failed: ${error instanceof Error ? error.message : String(error)}`, true);
    } finally {
      syncInFlight = null;
    }
  })();
  return syncInFlight;
}

function applyTheme(): void {
  const color = ACCENTS.find((accent) => accent.value === workspace.profile.accentColor) ?? ACCENTS[0];
  const dark = workspace.profile.themeMode === "dark" ||
    (workspace.profile.themeMode === "system" && window.matchMedia("(prefers-color-scheme: dark)").matches);
  document.documentElement.dataset.theme = dark ? "dark" : "light";
  document.documentElement.style.setProperty("--brand-primary", color.css);
  document.documentElement.style.setProperty("--brand-dark", darken(color.css, dark ? 0.28 : 0.2));
  document.documentElement.style.setProperty("--brand-soft", `color-mix(in srgb, ${color.css} ${dark ? 10 : 12}%, ${dark ? "#1a201d" : "white"})`);
  document.documentElement.style.setProperty("--brand-pale", `color-mix(in srgb, ${color.css} ${dark ? 4 : 6}%, ${dark ? "#111714" : "white"})`);
  document.documentElement.style.setProperty("--theme-canvas", dark
    ? `color-mix(in srgb, ${color.css} 4%, #101412)`
    : `color-mix(in srgb, ${color.css} 4%, #f5f7f5)`);
  document.documentElement.style.setProperty("--theme-surface", dark
    ? `color-mix(in srgb, ${color.css} 4%, #171d1a)`
    : `color-mix(in srgb, ${color.css} 1%, #ffffff)`);
  document.documentElement.style.setProperty("--theme-surface-muted", dark
    ? `color-mix(in srgb, ${color.css} 6%, #1b221e)`
    : `color-mix(in srgb, ${color.css} 5%, #f5f7f5)`);
  document.documentElement.style.setProperty("--theme-raised", dark
    ? `color-mix(in srgb, ${color.css} 9%, #222925)`
    : `color-mix(in srgb, ${color.css} 3%, #ffffff)`);
  document.documentElement.style.setProperty("--theme-line", dark
    ? `color-mix(in srgb, ${color.css} 11%, #37413b)`
    : `color-mix(in srgb, ${color.css} 13%, #e8ece8)`);
  $("meta[name='theme-color']").setAttribute("content", dark ? "#101715" : "#f5f7f5");
}

function darken(hex: string, amount: number): string {
  const value = Number.parseInt(hex.slice(1), 16);
  const red = Math.round(((value >> 16) & 255) * (1 - amount));
  const green = Math.round(((value >> 8) & 255) * (1 - amount));
  const blue = Math.round((value & 255) * (1 - amount));
  return `#${[red, green, blue].map((channel) => channel.toString(16).padStart(2, "0")).join("")}`;
}

function persistPreferenceUpdate(patch: Partial<Pick<UserProfile, "themeMode" | "accentColor" | "use24HourFormat" | "breakPresets">>): void {
  const configured = isConfigured();
  workspace.profile = {
    ...workspace.profile,
    ...patch,
    ...(configured ? { updatedAt: new Date().toISOString() } : {}),
  };
  if (configured) scheduleSync();
  else persistWorkspace();
}

function saveBreakPreferences(context: "setup" | "settings"): void {
  const presets = context === "setup" ? setupBreakPresets : settingsBreakPresets;
  persistPreferenceUpdate({ breakPresets: [...presets].sort((a, b) => a - b) });
}

function renderAccount(): void {
  const signedIn = identity !== null;
  const googleName = String(identity?.user_metadata.full_name ?? identity?.user_metadata.name ?? "").trim();
  const name = signedIn
    ? workspace.profile.fullName.trim() || googleName || identity?.email || "Google account"
    : "Guest workspace";
  const email = identity?.email ?? "Guest mode";
  const accountStatus = syncStatus === "syncing"
    ? "Syncing to Google…"
    : syncStatus === "synced"
      ? "Synced with Google"
      : syncStatus === "error"
        ? "Sync needs attention"
        : "Saved on this browser";
  $("#sidebar-name").textContent = String(name);
  $("#top-name").textContent = String(name);
  const picture = String(identity?.user_metadata.avatar_url ?? identity?.user_metadata.picture ?? "");
  const avatar = signedIn && /^https:\/\//i.test(picture)
    ? `<img src="${escapeHtml(picture)}" alt="" referrerpolicy="no-referrer">`
    : escapeHtml(signedIn ? initials(String(name)) : "IG");
  $("#sidebar-avatar").innerHTML = avatar;
  $("#top-avatar").innerHTML = avatar;
  $("#sidebar-account-status").textContent = `${signedIn ? email : "Guest mode"} · ${accountStatus}`;
  $("#top-account-status").textContent = accountStatus;
  $("#account-menu-name").textContent = String(name);
  $("#account-menu-email").textContent = email;
  $("#sync-status").className = `sync-status ${syncStatus}`;
  $("#sync-status").innerHTML = `<i></i><span>${escapeHtml(accountStatus)}</span>`;
  $("#account-auth-action").textContent = authPending ? "Connecting…" : signedIn ? "Switch account" : activeSessionMode === "guest" ? "Connect Google" : "Continue with Google";
  $("#account-auth-action").disabled = authPending;
  $("#sign-out-action").hidden = !signedIn;
  $("#settings-account-name").textContent = signedIn ? String(name) : "Guest workspace";
  $("#settings-sync-state").className = `sync-status ${syncStatus}`;
  $("#settings-sync-state").innerHTML = `<i></i><span>${escapeHtml(accountStatus)}</span>`;
  $("#settings-account-action").textContent = signedIn ? "Google connected" : authPending ? "Connecting…" : "Connect Google";
  $("#settings-account-action").disabled = signedIn || authPending;
  $("#settings-sign-out").hidden = !signedIn;
}

function renderWorkspace(): void {
  applyTheme();
  applyTimeInputLocale();
  renderAccount();
  renderDashboard();
  renderHistory();
  renderDirectory();
  renderSettings();
  renderReport();
}

function renderDashboard(): void {
  const now = new Date();
  const total = renderedMinutes();
  const target = Math.max(60, workspace.profile.targetHours * 60);
  const percent = Math.min(100, Math.round(total / target * 100));
  const finished = workspace.shifts.filter((shift) => shift.status === "completed");
  const todaysTasks = workspace.tasks.filter((task) => localDateKey(new Date(task.createdAt)) === todayDateKey());
  const company = workspace.profile.companyName.trim();
  const firstName = greetingName(workspace.profile.fullName);
  $("#today-label").textContent = new Intl.DateTimeFormat(undefined, { weekday: "long", month: "long", day: "numeric" }).format(now).toUpperCase();
  $("#dashboard-title").textContent = firstName ? `Good to see you, ${firstName}.` : "Welcome to InternGrid.";
  $("#welcome-copy").textContent = company ? `Your time at ${company}, all in one place.` : "Your OJT hours and daily wins, all in one place.";
  $("#hours-completed").textContent = formatHours(total);
  $("#hours-remaining").textContent = formatHours(Math.max(0, target - total));
  $("#shifts-count").textContent = String(finished.length);
  $("#tasks-count").textContent = String(workspace.tasks.length);
  $("#hours-foot").textContent = total ? `${formatHours(total)} hours toward your goal` : "Your journey starts here";
  $("#target-foot").textContent = `of ${workspace.profile.targetHours} required hours`;
  $("#completion-badge").textContent = `${percent}% complete`;
  $("#progress-percent").textContent = `${percent}%`;
  $("#progress-ring").style.background = `conic-gradient(var(--green) ${percent}%, var(--progress-track) ${percent}% 100%)`;
  $("#progress-ring").setAttribute("aria-label", `${percent}% complete`);
  $("#progress-hours").textContent = `${formatHours(total)} of ${workspace.profile.targetHours} hours`;
  $("#company-progress-copy").textContent = company ? `Keep it up at ${company}.` : "Set your OJT placement to personalize your workspace.";
  $("#progress-bar").style.width = `${percent}%`;
  $("#target-hours-label").textContent = `${workspace.profile.targetHours} hours`;
  $("#placement-company").textContent = company || "Add your OJT company";
  $("#placement-detail").textContent = company
    ? [
        workspace.profile.department,
        workspace.profile.roleTitle,
        workspace.profile.supervisorName && `Supervisor: ${workspace.profile.supervisorName}`,
      ].filter(Boolean).join(" · ") || "Placement details saved"
    : "Your placement details help keep your training organized.";
  $("#placement-custom-badge").hidden = !workspace.customCompanies.some((entry) => entry.id === workspace.profile.companyDirectoryId);
  $("#today-tasks").innerHTML = todaysTasks.length
    ? [...todaysTasks].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map(taskMarkup).join("")
    : `<div class="empty-state"><span>✳</span><strong>Nothing logged just yet.</strong><p>Capture a task or small win while it is fresh.</p></div>`;
  renderClock();
  renderWeek();
}

function taskMarkup(task: TaskEntry): string {
  return `<div class="task-row"><span class="task-mark">✓</span><div class="task-copy"><p>${escapeHtml(task.description)}</p><div class="task-meta"><span class="task-category">${escapeHtml(task.categoryTag)}</span><span>${escapeHtml(formatTime(task.createdAt))}</span></div></div>${task.photoDataUrl ? `<button type="button" class="task-photo-thumb" data-view-photo="${escapeHtml(task.syncId)}" aria-label="View accomplishment photo"><img src="${escapeHtml(task.photoDataUrl)}" alt=""></button>` : ""}<div class="entry-actions"><button type="button" class="entry-action" data-edit-task="${escapeHtml(task.syncId)}" aria-label="Edit accomplishment">Edit</button><button type="button" class="entry-action entry-action-remove" data-delete-task="${escapeHtml(task.syncId)}" aria-label="Delete accomplishment">Delete</button></div></div>`;
}

function renderClock(): void {
  const shift = activeShift();
  $("#break-select").innerHTML = breakOptionsMarkup(shift?.breakMins ?? workspace.profile.defaultBreakMins);
  $("#break-select").value = String(shift?.breakMins ?? workspace.profile.defaultBreakMins);
  $("#work-mode").value = normalizedWorkMode(shift?.workMode ?? workspace.profile.workMode);
  $("#live-pill").classList.toggle("is-live", Boolean(shift));
  $("#live-pill").innerHTML = shift ? "<i></i> In progress" : "<i></i> Ready";
  $("#clock-status").textContent = shift ? "SHIFT IN PROGRESS" : "READY WHEN YOU ARE";
  $("#clock-title").textContent = shift ? elapsedTimer(netShiftMinutes(shift)) : "Start your workday";
  $("#clock-button-label").textContent = shift ? "Clock out" : "Clock in";
  $("#clock-button-symbol").textContent = shift ? "↙" : "↗";
  $("#clock-note").textContent = shift ? `Clocked in at ${formatTime(shift.timeIn)} · ${workModeLabel(shift.workMode)}` : "Your break time is deducted from the shift total.";
  $("#clock-note").classList.toggle("active-note", Boolean(shift));
}

function elapsedTimer(minutes: number): string {
  const seconds = activeShift()
    ? Math.max(0, Math.floor((Date.now() - new Date(activeShift()!.timeIn).getTime()) / 1000) - Math.min(activeShift()!.breakMins * 60, Math.floor((Date.now() - new Date(activeShift()!.timeIn).getTime()) / 1000)))
    : Math.max(0, minutes) * 60;
  const hours = Math.floor(seconds / 3600);
  const mins = Math.floor(seconds % 3600 / 60);
  const remainder = seconds % 60;
  return `${String(hours).padStart(2, "0")}:${String(mins).padStart(2, "0")}:${String(remainder).padStart(2, "0")}`;
}

function breakOptionsMarkup(selected: number): string {
  const values = [...new Set([...workspace.profile.breakPresets, selected])].sort((a, b) => a - b);
  return values.map((minutes) => `<option value="${minutes}">${minutes === 0 ? "No break" : `${minutes} min`}</option>`).join("");
}

function renderWeek(): void {
  const now = new Date();
  const monday = new Date(now);
  monday.setDate(now.getDate() - ((now.getDay() + 6) % 7));
  const dates = Array.from({ length: 7 }, (_, index) => {
    const date = new Date(monday);
    date.setDate(monday.getDate() + index);
    return date;
  });
  const worked = new Set(workspace.shifts.filter((shift) => shift.status === "completed").map((shift) => shift.date));
  $("#week-days").innerHTML = dates.map((date, index) => {
    const key = localDateKey(date);
    return `<button type="button" class="week-day${worked.has(key) ? " has-shift" : ""}${key === todayDateKey() ? " is-today" : ""}${historyDateFilter === key ? " is-selected" : ""}" data-week-date="${key}" aria-label="View activity for ${escapeHtml(formatDate(key, { weekday: "long", month: "long", day: "numeric" }))}"><span>${WEEKDAY_LABELS[index]}</span><i>${worked.has(key) ? "✓" : date.getDate()}</i></button>`;
  }).join("");
  const weekCount = dates.filter((date) => worked.has(localDateKey(date))).length;
  $("#week-summary").textContent = weekCount ? `${weekCount} ${weekCount === 1 ? "day" : "days"} logged this week. Keep your rhythm going.` : "Your logged days will appear here.";
}

function renderHistory(): void {
  const shifts = [...workspace.shifts]
    .filter((shift) => !historyDateFilter || shift.date === historyDateFilter)
    .sort((a, b) => b.timeIn.localeCompare(a.timeIn));
  const tasks = [...workspace.tasks]
    .filter((task) => !historyDateFilter || localDateKey(new Date(task.createdAt)) === historyDateFilter)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const finished = shifts.filter((shift) => shift.status === "completed");
  const total = finished.reduce((sum, shift) => sum + shift.netMinutes, 0);
  $("#history-date-filter").hidden = !historyDateFilter;
  $("#history-date-label").textContent = historyDateFilter
    ? `Showing ${formatDate(historyDateFilter, { weekday: "long", month: "short", day: "numeric" })}`
    : "";
  $("#history-total-hours").textContent = `${formatHours(total)} hrs`;
  $("#history-shift-count").textContent = String(finished.length);
  $("#history-task-count").textContent = String(tasks.length);
  $("#history-shifts-badge").textContent = `${shifts.length} ${shifts.length === 1 ? "shift" : "shifts"}`;
  $("#history-shifts").innerHTML = shifts.length ? shifts.map((shift) => {
    const ongoing = shift.status === "active";
    return `<div class="history-row"><span class="history-row-icon">${ongoing ? "◷" : "✓"}</span><div class="history-row-copy"><strong>${escapeHtml(formatDate(shift.date))}${ongoing ? " · In progress" : ""}</strong><small>${escapeHtml(formatTime(shift.timeIn))} – ${ongoing ? "Now" : escapeHtml(formatTime(shift.timeOut))} · ${shift.breakMins} min break · ${workModeLabel(shift.workMode)}</small></div><span class="hours-tag">${durationLabel(ongoing ? netShiftMinutes(shift) : shift.netMinutes)}</span>${ongoing ? "" : `<div class="entry-actions"><button type="button" class="entry-action" data-edit-shift="${escapeHtml(shift.syncId)}" aria-label="Edit shift">Edit</button><button type="button" class="entry-action entry-action-remove" data-delete-shift="${escapeHtml(shift.syncId)}" aria-label="Delete shift">Delete</button></div>`}</div>`;
  }).join("") : `<div class="empty-state"><span>◷</span><strong>No shifts recorded yet.</strong><p>Clock in from your overview, or log a past shift.</p></div>`;
  $("#history-tasks").innerHTML = tasks.length ? tasks.map((task) => `<div class="history-row"><span class="history-row-icon">✳</span><div class="history-row-copy"><strong>${escapeHtml(task.description)}</strong><small>${escapeHtml(formatDate(task.createdAt))} · ${escapeHtml(task.categoryTag)}</small></div>${task.photoDataUrl ? `<button type="button" class="task-photo-thumb" data-view-photo="${escapeHtml(task.syncId)}" aria-label="View accomplishment photo"><img src="${escapeHtml(task.photoDataUrl)}" alt=""></button>` : ""}<div class="entry-actions"><button type="button" class="entry-action" data-edit-task="${escapeHtml(task.syncId)}" aria-label="Edit accomplishment">Edit</button><button type="button" class="entry-action entry-action-remove" data-delete-task="${escapeHtml(task.syncId)}" aria-label="Delete accomplishment">Delete</button></div></div>`).join("") : `<div class="empty-state"><span>✳</span><strong>No accomplishments yet.</strong><p>Add a note about work you have done or a skill you have learned.</p></div>`;
}

function companyStatus(company: CompanyListing): { key: string; label: string } {
  if (company.isCustom) return { key: "custom", label: company.customMoaStatus || "Custom / unlisted" };
  const end = parseEnglishDate(company.end);
  if (!end) return { key: "verify", label: "Status not listed" };
  end.setHours(23, 59, 59, 999);
  const days = Math.ceil((end.getTime() - Date.now()) / 86_400_000);
  if (days < 0) return { key: "expired", label: "Expired" };
  if (days <= 90) return { key: "expiring", label: `Expires in ${days} days` };
  return { key: "active", label: company.note ? "Active · verify listing" : "Active" };
}

function parseEnglishDate(value: string): Date | null {
  if (!value || /^\d{4}$/.test(value.trim()) || /#/.test(value)) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function renderDirectory(): void {
  populateCompanyFilters("workspace");
  const query = $("#company-search", document).value.trim().toLowerCase();
  const area = $("#company-area-filter").value;
  const industry = $("#industry-filter").value;
  const status = $("#company-status-filter").value;
  const savedOnly = $("#bookmarks-only").checked;
  const currentId = workspace.profile.companyDirectoryId;
  const listings = companyListings();
  const results = listings.filter((company) => {
    const matchesText = !query || `${company.name} ${company.sourceName} ${company.area} ${company.industry} ${company.address}`.toLowerCase().includes(query);
    return matchesText &&
      (!area || company.area === area) &&
      (!industry || company.industry === industry) &&
      (!status || companyStatus(company).key === status) &&
      (!savedOnly || workspace.profile.bookmarkedCompanyIds.includes(company.id));
  }).sort((a, b) => Number(b.id === currentId) - Number(a.id === currentId) || a.name.localeCompare(b.name));
  $("#company-count").textContent = `${results.length} of ${listings.length} companies`;
  $("#company-results").innerHTML = results.length ? results.map((company) => companyCardMarkup(company, currentId, selectedDirectoryCompany === company.id)).join("") : `<div class="empty-state"><span>⌕</span><strong>No companies found.</strong><p>Try a different name, area, status, or industry.</p></div>`;
  if (currentId) {
    const current = listings.find((company) => company.id === currentId);
    $("#current-placement-banner").hidden = !current;
    if (current) $("#current-placement-banner").innerHTML = `<span>Current Placement</span><strong>${escapeHtml(current.name)}</strong><button class="button button-text" data-show-current-company>View details ↗</button>`;
  } else {
    $("#current-placement-banner").hidden = true;
  }
  const selected = listings.find((company) => company.id === selectedDirectoryCompany);
  $("#company-detail").innerHTML = selected ? companyDetailMarkup(selected, false) : `<div class="detail-empty"><span>⌂</span><h2>Find a place to grow.</h2><p>Select a company to review its listed details.</p></div>`;
}

function companyCardMarkup(company: CompanyListing, currentId: string | null, selected: boolean): string {
  const current = company.id === currentId;
  const saved = workspace.profile.bookmarkedCompanyIds.includes(company.id);
  const status = companyStatus(company);
  return `<div class="company-card${selected ? " selected" : ""}${current ? " is-current" : ""}" data-company-id="${escapeHtml(company.id)}" role="button" tabindex="0" aria-label="View ${escapeHtml(company.name)}"><span class="company-logo">${escapeHtml(initials(company.name))}</span><span class="company-card-copy"><strong>${current ? `<span class="current-label">Current Placement</span> ` : ""}${escapeHtml(company.name)}${company.isCustom ? ` <span class="custom-company-badge">Custom</span>` : ""}</strong><small>${escapeHtml(company.area || "Area not provided")} · ${escapeHtml(company.industry || "Industry not provided")}</small><span class="company-status ${status.key}">${escapeHtml(status.label)}</span></span><button type="button" class="company-save${saved ? " saved" : ""}" data-bookmark-id="${escapeHtml(company.id)}" aria-label="${saved ? "Remove saved company" : "Save company"}" title="Save company">${saved ? "★" : "☆"}</button></div>`;
}

function companyDetailMarkup(company: CompanyListing, setup: boolean): string {
  const saved = workspace.profile.bookmarkedCompanyIds.includes(company.id);
  const status = companyStatus(company);
  const detailRows = company.isCustom
    ? [
        ["Area / city", company.area || "Not provided"],
        ["Address / location", company.address || "Not provided"],
        ["MOA status", company.customMoaStatus || "Custom / unlisted"],
        ["Supervisor", company.customSupervisorName || "Not provided"],
      ]
    : [
        ["Area", company.area],
        ["Address / location", company.address],
        ["MOA term", company.term],
        ["Effectivity start", company.start || "Not listed"],
        ["Effectivity end", company.end || "Not listed"],
        ["Notarized", company.notarized ? "Yes (as listed)" : "Not specified"],
        ["Name in source", company.sourceName],
      ];
  return `<div class="company-detail-head"><span class="company-logo">${escapeHtml(initials(company.name))}</span><div><h2>${escapeHtml(company.name)}${company.isCustom ? ` <span class="custom-company-badge">Custom</span>` : ""}</h2><p>${escapeHtml(company.industry || "Industry not provided")} · ${escapeHtml(company.area || "Area not provided")}</p><span class="company-status ${status.key}">${escapeHtml(status.label)}</span></div><button type="button" class="detail-bookmark" data-bookmark-id="${escapeHtml(company.id)}" aria-label="${saved ? "Remove saved company" : "Save company"}">${saved ? "★" : "☆"}</button></div>
    ${company.note ? `<div class="company-warning"><strong>Verify before applying.</strong> ${escapeHtml(company.note)} Confirm current MOA details with your OJT coordinator.</div>` : ""}
    <div class="detail-list">${detailRows.map(([label, value]) => `<div class="detail-line"><span>${escapeHtml(label)}</span><strong>${escapeHtml(value)}</strong></div>`).join("")}</div>
    ${setup && !company.isCustom ? `<div class="placement-fields"><h3>Placement details <small>Optional</small></h3><div class="form-grid"><label class="form-field"><span>Department</span><input id="setup-company-department" placeholder="Department or team"></label><label class="form-field"><span>Role / title</span><input id="setup-company-role" placeholder="Your OJT role"></label><label class="form-field"><span>Supervisor</span><input id="setup-company-supervisor" placeholder="Supervisor's name"></label><label class="form-field"><span>Supervisor contact</span><input id="setup-company-contact" placeholder="Email or phone"></label><label class="form-field"><span>Work setup</span><select id="setup-company-mode" class="select-control"><option value="on-site">On-site</option><option value="remote">Remote</option><option value="hybrid">Hybrid</option></select></label></div><button type="button" class="button button-primary button-full" data-attach-company="${escapeHtml(company.id)}">Use this placement <span>✓</span></button></div>` : `<button type="button" class="button button-primary button-full" data-select-company="${escapeHtml(company.id)}">${company.id === workspace.profile.companyDirectoryId ? "Current placement" : "Set as my OJT company"} <span>✓</span></button>`}`;
}

function renderSetup(): void {
  const profile = workspace.profile;
  $("#setup-step-label").textContent = setupStep === "profile" ? "STEP 1 OF 2" : "STEP 2 OF 2";
  $("#setup-progress-bar").style.width = setupStep === "profile" ? "50%" : "100%";
  $("#setup-eyebrow").textContent = setupStep === "profile" ? "LET’S MAKE THIS YOURS" : "YOUR NEXT STEP";
  $("#setup-title").textContent = setupStep === "profile" ? "Start with the basics." : "Choose a place to grow.";
  $("#setup-subtitle").textContent = setupStep === "profile"
    ? "A few details help shape your training plan. You can update everything later."
    : "Browse the MOA partner directory and add placement details—or choose later.";
  $$(".setup-step").forEach((section) => section.classList.toggle("active", section.dataset.setupStep === setupStep));
  if (setupStep === "profile") {
    $("#setup-full-name").value = profile.fullName;
    $("#setup-student-id").value = profile.studentId;
    $("#setup-school").value = profile.schoolName;
    $("#setup-course").value = profile.course;
    $("#setup-target-hours").value = String(profile.targetHours);
    $("#setup-start-date").value = profile.targetStartDate ?? "";
    $("#setup-shift-start").value = profile.shiftStart;
    $("#setup-shift-end").value = profile.shiftEnd;
    $("#setup-theme-mode").value = profile.themeMode;
    setupWorkDays = new Set(profile.workDays);
    setupBreakPresets = new Set(profile.breakPresets);
    selectedAccent = profile.accentColor;
    $$<HTMLInputElement>('input[name="setup-time-format"]').forEach((input) => { input.checked = (input.value === "24") === profile.use24HourFormat; });
    applyTimeInputLocale(profile.use24HourFormat);
    renderQuickHourChips();
    renderWorkdayOptions("setup");
    renderBreakOptions("setup");
    renderAccentSwatches("setup-accent-swatches");
    renderScheduleEstimate("setup");
    renderDtrMiniPreview();
  } else {
    populateCompanyFilters("setup");
    renderSetupCompanies();
  }
}

function renderQuickHourChips(): void {
  const selected = Number($("#setup-target-hours").value);
  $("#target-hour-chips").innerHTML = [300, 486, 500, 600].map((hours) => `<button type="button" class="quick-chip${selected === hours ? " selected" : ""}" data-target-hours="${hours}">${hours} hrs</button>`).join("");
}

function renderWorkdayOptions(context: "setup" | "settings"): void {
  const days = context === "setup" ? setupWorkDays : settingsWorkDays;
  const presetRoot = context === "setup" ? $("#workday-presets") : $("#settings-workday-presets");
  const toggleRoot = context === "setup" ? $("#weekday-toggles") : $("#settings-weekday-toggles");
  const presets = [
    { name: "Weekdays", values: [1, 2, 3, 4, 5] },
    { name: "Mon–Sat", values: [1, 2, 3, 4, 5, 6] },
    { name: "Every day", values: [1, 2, 3, 4, 5, 6, 7] },
  ];
  presetRoot.innerHTML = presets.map((preset) => `<button type="button" class="quick-chip${preset.values.every((day) => days.has(day)) && preset.values.length === days.size ? " selected" : ""}" data-workday-preset="${preset.name}" data-workday-context="${context}">${preset.name}</button>`).join("");
  toggleRoot.innerHTML = WEEKDAY_LABELS.map((label, index) => `<button type="button" class="weekday-toggle${days.has(index + 1) ? " selected" : ""}" data-weekday="${index + 1}" data-workday-context="${context}">${label}</button>`).join("");
}

function renderBreakOptions(context: "setup" | "settings"): void {
  const selected = context === "setup" ? setupBreakPresets : settingsBreakPresets;
  const root = context === "setup" ? $("#break-preset-toggles") : $("#settings-break-presets");
  root.innerHTML = [0, 15, 30, 45, 60, 90, ...[...selected].filter((value) => ![0, 15, 30, 45, 60, 90].includes(value))].sort((a, b) => a - b).map((minutes) => `<button type="button" class="break-chip${selected.has(minutes) ? " selected" : ""}" data-break-preset="${minutes}" data-break-context="${context}">${minutes === 0 ? "0m" : `${minutes}m`}${minutes > 90 ? `<span data-remove-break="${minutes}" data-break-context="${context}" aria-label="Remove ${minutes} minute break">×</span>` : ""}</button>`).join("");
}

function renderAccentSwatches(containerId: string): void {
  $(`#${containerId}`).innerHTML = ACCENTS.map((accent) => `<button type="button" class="accent-swatch${selectedAccent === accent.value ? " selected" : ""}" data-accent="${accent.value}" title="${accent.name}" aria-label="${accent.name}" aria-pressed="${selectedAccent === accent.value}" style="--swatch:${accent.css}"><span>✓</span></button>`).join("");
}

function renderScheduleEstimate(context: "setup" | "settings"): void {
  const profile = workspace.profile;
  const start = $("#setup-shift-start").value;
  const end = $("#setup-shift-end").value;
  const hours = Number($("#setup-target-hours").value);
  const breaks = [...(context === "setup" ? setupBreakPresets : settingsBreakPresets)];
  const breakMinutes = breaks.includes(60) ? 60 : (breaks[0] ?? profile.defaultBreakMins);
  const net = clockMinutes(end) - clockMinutes(start) - (Number.isFinite(breakMinutes) ? breakMinutes : 60);
  const dailyNet = Math.max(0, net);
  $("#daily-net-hours").textContent = `${(dailyNet / 60).toFixed(1)} net hrs/day`;
  const days = context === "setup" ? setupWorkDays : settingsWorkDays;
  const count = dailyNet > 0 && days.size > 0 ? Math.ceil(hours * 60 / dailyNet) : 0;
  let date = parseLocalDate($("#setup-start-date").value);
  if (!date || count <= 0) {
    $("#completion-estimate").textContent = "Add a start date and a valid daily schedule for a projected completion estimate.";
    return;
  }
  let remaining = count;
  while (remaining > 0) {
    const weekDay = date.getDay() || 7;
    if (days.has(weekDay)) remaining--;
    if (remaining > 0) date.setDate(date.getDate() + 1);
  }
  $("#completion-estimate").textContent = `About ${count} workdays · projected completion ${formatDate(localDateKey(date), { month: "long", day: "numeric", year: "numeric" })}.`;
}

function renderDtrMiniPreview(): void {
  const name = $("#setup-full-name").value.trim();
  $("#setup-preview-name").textContent = name || "Guest workspace";
  $("#setup-preview-avatar").textContent = name ? initials(name) : "IG";
  $("#setup-preview-course").textContent = $("#setup-course").value.trim() || "Course / program not set";
  const selectedFormat = $('input[name="setup-time-format"]:checked') as HTMLInputElement | null;
  const use24Hour = selectedFormat?.value === "24";
  $("#setup-preview-clock-in").textContent = formatClockValue($("#setup-shift-start").value, use24Hour);
  $("#setup-preview-clock-out").textContent = formatClockValue($("#setup-shift-end").value, use24Hour);
  const breaks = [...setupBreakPresets].sort((a, b) => a - b);
  const breakMins = breaks.includes(60) ? 60 : (breaks[0] ?? 0);
  const net = Math.max(0, clockMinutes($("#setup-shift-end").value) - clockMinutes($("#setup-shift-start").value) - breakMins);
  $("#setup-preview-net").textContent = `${(net / 60).toFixed(1)} hrs`;
}

function populateCompanyFilters(context: "setup" | "workspace"): void {
  const listings = companyListings();
  const areas = [...new Set(listings.map((company) => company.area).filter(Boolean))].sort();
  const industries = [...new Set(listings.map((company) => company.industry).filter(Boolean))].sort();
  const areaSelector = context === "setup" ? "#setup-area-filter" : "#company-area-filter";
  const industrySelector = context === "setup" ? "#setup-industry-filter" : "#industry-filter";
  const selectedArea = $(areaSelector).value;
  const selectedIndustry = $(industrySelector).value;
  $(areaSelector).innerHTML = `<option value="">All locations</option>${areas.map((area) => `<option value="${escapeHtml(area)}">${escapeHtml(area)}</option>`).join("")}`;
  $(industrySelector).innerHTML = `<option value="">All industries</option>${industries.map((industry) => `<option value="${escapeHtml(industry)}">${escapeHtml(industry)}</option>`).join("")}`;
  $(areaSelector).value = selectedArea;
  $(industrySelector).value = selectedIndustry;
}

function renderSetupCompanies(): void {
  const query = $("#setup-company-search").value.trim().toLowerCase();
  const area = $("#setup-area-filter").value;
  const industry = $("#setup-industry-filter").value;
  const listings = companyListings();
  const results = listings.filter((company) =>
    (!query || `${company.name} ${company.sourceName} ${company.area} ${company.address} ${company.industry}`.toLowerCase().includes(query)) &&
    (!area || company.area === area) &&
    (!industry || company.industry === industry),
  );
  $("#setup-company-list").innerHTML = results.length
    ? results.map((company) => companyCardMarkup(company, workspace.profile.companyDirectoryId, selectedSetupCompany === company.id)).join("")
    : `<div class="empty-state"><span>⌕</span><strong>No companies found.</strong><p>Try changing your search or filters.</p></div>`;
  const selected = listings.find((company) => company.id === selectedSetupCompany);
  $("#setup-company-detail").innerHTML = selected ? companyDetailMarkup(selected, true) : `<div class="detail-empty"><span>⌂</span><h2>Choose your placement.</h2><p>Select a listed partner to review its details.</p></div>`;
  $("#setup-company-detail").querySelectorAll("[data-bookmark-id]").forEach((button) => {
    button.addEventListener("click", (event) => {
      event.stopPropagation();
      toggleBookmark((event.currentTarget as HTMLElement).dataset.bookmarkId ?? "");
      renderSetupCompanies();
    });
  });
  $("#setup-company-detail").querySelector("[data-attach-company]")?.addEventListener("click", (event) => {
    const id = (event.currentTarget as HTMLElement).dataset.attachCompany;
    if (id) attachPlacement(id, {
      department: $("#setup-company-department").value.trim(),
      roleTitle: $("#setup-company-role").value.trim(),
      supervisorName: $("#setup-company-supervisor").value.trim(),
      supervisorContact: $("#setup-company-contact").value.trim(),
      workMode: $("#setup-company-mode").value,
    });
  });
}

function renderSettings(): void {
  const profile = workspace.profile;
  $("#profile-name").value = profile.fullName;
  $("#profile-student-id").value = profile.studentId;
  $("#profile-school").value = profile.schoolName;
  $("#profile-course").value = profile.course;
  $("#profile-company").value = profile.companyName;
  $("#profile-department").value = profile.department;
  $("#profile-role").value = profile.roleTitle;
  $("#profile-supervisor").value = profile.supervisorName;
  $("#profile-supervisor-contact").value = profile.supervisorContact;
  $("#profile-work-mode").value = normalizedWorkMode(profile.workMode);
  $("#profile-target").value = String(profile.targetHours);
  $("#profile-start-date").value = profile.targetStartDate ?? "";
  $("#profile-shift-start").value = profile.shiftStart;
  $("#profile-shift-end").value = profile.shiftEnd;
  $("#profile-theme-mode").value = profile.themeMode;
  settingsWorkDays = new Set(profile.workDays);
  settingsBreakPresets = new Set(profile.breakPresets);
  selectedAccent = profile.accentColor;
  renderWorkdayOptions("settings");
  renderBreakOptions("settings");
  renderAccentSwatches("profile-accent-swatches");
  $("#profile-break").innerHTML = breakOptionsMarkup(profile.defaultBreakMins);
  $("#profile-break").value = String(profile.defaultBreakMins);
  $$<HTMLInputElement>('input[name="profile-time-format"]').forEach((input) => { input.checked = (input.value === "24") === profile.use24HourFormat; });
  $("#settings-storage-note").textContent = identity
    ? `Signed in as ${identity.email}. Workspace updates sync to your private Supabase workspace.`
    : "This guest workspace is saved on this browser. Sign in with Google to back it up and sync across sessions.";
}

function renderReport(): void {
  const data = reportData();
  const { shifts, tasks, minutes } = data;
  $("#report-range-error").hidden = data.valid;
  $("#report-name").textContent = workspace.profile.fullName || "Guest workspace";
  $("#report-company").textContent = [
    workspace.profile.companyName || "OJT placement not set",
    workspace.profile.supervisorName && `Supervisor: ${workspace.profile.supervisorName}`,
  ].filter(Boolean).join(" · ");
  $("#report-avatar").textContent = initials(workspace.profile.fullName);
  $("#report-profile-meta").textContent = [
    workspace.profile.studentId && `Student ID ${workspace.profile.studentId}`,
    workspace.profile.schoolName,
    workspace.profile.course,
    workspace.profile.use24HourFormat ? "24-hour time" : "12-hour time",
  ].filter(Boolean).join(" · ");
  $("#report-shift-count").textContent = `${shifts.length} completed ${shifts.length === 1 ? "shift" : "shifts"}`;
  $("#report-total").textContent = `${formatHours(minutes)} hours recorded`;
  $("#preview-hours").textContent = `${formatHours(minutes)} hrs`;
  $("#download-report").disabled = !data.valid;
  $("#download-pdf").disabled = !data.valid;
  $("#print-report").disabled = !data.valid;
  $("#report-rows").innerHTML = !data.valid
    ? `<tr><td colspan="5">Choose a start date on or before the end date.</td></tr>`
    : shifts.length ? shifts.map((shift) => `<tr><td>${escapeHtml(formatDate(shift.date))}</td><td>${escapeHtml(formatTime(shift.timeIn))}</td><td>${escapeHtml(formatTime(shift.timeOut))}</td><td>${shift.breakMins} min</td><td>${formatHours(shift.netMinutes)}</td></tr>`).join("") : `<tr><td colspan="5">No completed shifts in this date range.</td></tr>`;
  $("#report-tasks").innerHTML = !data.valid
    ? ""
    : tasks.length ? tasks.map((task) => `<div class="report-task-row"><span>${escapeHtml(formatDate(task.createdAt))} · ${escapeHtml(task.description)}</span><span>${escapeHtml(task.categoryTag)}</span></div>`).join("") : `<p class="report-note">No accomplishment entries in this date range.</p>`;
}

function reportData(): { shifts: ShiftLog[]; tasks: TaskEntry[]; minutes: number; valid: boolean } {
  const from = $("#report-from").value;
  const to = $("#report-to").value;
  const valid = !from || !to || from <= to;
  const shifts = valid
    ? workspace.shifts.filter((shift) => shift.status === "completed" && (!from || shift.date >= from) && (!to || shift.date <= to)).sort((a, b) => a.timeIn.localeCompare(b.timeIn))
    : [];
  const tasks = valid
    ? workspace.tasks.filter((task) => {
        const date = localDateKey(new Date(task.createdAt));
        return (!from || date >= from) && (!to || date <= to);
      }).sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    : [];
  return { shifts, tasks, minutes: shifts.reduce((sum, shift) => sum + shift.netMinutes, 0), valid };
}

function setReportWeek(): void {
  const today = new Date();
  const monday = new Date(today);
  monday.setDate(today.getDate() - ((today.getDay() + 6) % 7));
  const sunday = new Date(monday);
  sunday.setDate(monday.getDate() + 6);
  $("#report-from").value = localDateKey(monday);
  $("#report-to").value = localDateKey(sunday);
  renderReport();
}

function downloadCsv(): void {
  const from = $("#report-from").value;
  const to = $("#report-to").value;
  const data = reportData();
  if (!data.valid) {
    showToast("Choose a start date on or before the end date.", true);
    return;
  }
  const { shifts, tasks } = data;
  const csvCell = (value: unknown): string => {
    let safe = String(value ?? "");
    if (/^[=+\-@]/.test(safe)) safe = `'${safe}`;
    return `"${safe.replace(/"/g, '""')}"`;
  };
  const rows: unknown[][] = [
    ["InternGrid Daily Time Record"],
    ["Intern", workspace.profile.fullName || "—"],
    ["Student ID", workspace.profile.studentId || "—"],
    ["School", workspace.profile.schoolName || "—"],
    ["Course", workspace.profile.course || "—"],
    ["Company", workspace.profile.companyName || "OJT placement not set"],
    ["Supervisor", workspace.profile.supervisorName || "—"],
    ...(workspace.customCompanies.some((company) => company.id === workspace.profile.companyDirectoryId)
      ? [["Placement status", workspace.customCompanies.find((company) => company.id === workspace.profile.companyDirectoryId)?.moaStatus || "Custom / unlisted"]]
      : []),
    ["Time format", workspace.profile.use24HourFormat ? "24-hour" : "12-hour"],
    ["Period", `${from || "All"} to ${to || "All"}`],
    [],
    ["Date", "Clock in", "Clock out", "Break (minutes)", "Hours"],
    ...shifts.map((shift) => [formatDate(shift.date), formatTime(shift.timeIn), formatTime(shift.timeOut), shift.breakMins, formatHours(shift.netMinutes)]),
    [],
    ["Daily Accomplishment Log"],
    ["Date", "Category", "Accomplishment"],
    ...tasks.map((task) => [formatDate(task.createdAt), task.categoryTag, task.description]),
    [],
    ["Total hours", formatHours(data.minutes)],
  ];
  const blob = new Blob(["\ufeff", rows.map((row) => row.map(csvCell).join(",")).join("\r\n")], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `interngrid-dtr-${from || "all"}.csv`;
  document.body.append(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
  showToast("Your DTR CSV has been downloaded.");
}

function printReport(): void {
  if (!reportData().valid) {
    showToast("Choose a start date on or before the end date.", true);
    return;
  }
  window.print();
}

async function downloadPdf(): Promise<void> {
  const data = reportData();
  if (!data.valid) {
    showToast("Choose a start date on or before the end date.", true);
    return;
  }
  const button = $("#download-pdf") as HTMLButtonElement;
  const status = $("#pdf-export-status");
  button.disabled = true;
  button.textContent = "Preparing PDF…";
  status.textContent = "Preparing your DTR for download…";
  status.classList.remove("error");
  try {
    const [{ jsPDF }, { default: autoTable }] = await Promise.all([
      import("jspdf"),
      import("jspdf-autotable"),
    ]);
    const doc = new jsPDF({ orientation: "portrait", unit: "mm", format: "a4" });
    const { shifts, tasks, minutes } = data;
    const profile = workspace.profile;
    const from = $("#report-from").value;
    const to = $("#report-to").value;
    const company = profile.companyName || "OJT placement not set";
    const customPlacement = workspace.customCompanies.find((item) => item.id === profile.companyDirectoryId);
    const range = `${from ? formatDate(from) : "All dates"} – ${to ? formatDate(to) : "All dates"}`;
    const pageWidth = doc.internal.pageSize.getWidth();
    const pageHeight = doc.internal.pageSize.getHeight();
    const left = 16;
    const right = pageWidth - 16;
    doc.setProperties({ title: "InternGrid Daily Time Record", subject: `DTR ${range}`, author: "InternGrid" });
    doc.setTextColor(24, 35, 32);
    doc.setFont("helvetica", "bold");
    doc.setFontSize(18);
    doc.text("DAILY TIME RECORD", left, 19);
    doc.setFont("helvetica", "normal");
    doc.setFontSize(9);
    doc.setTextColor(91, 104, 97);
    doc.text("InternGrid · On-the-job training", left, 25);
    doc.setDrawColor(195, 205, 198);
    doc.line(left, 29, right, 29);
    doc.setTextColor(35, 46, 40);
    doc.setFont("helvetica", "bold");
    doc.setFontSize(10);
    doc.text("INTERN DETAILS", left, 37);
    doc.setFont("helvetica", "normal");
    doc.setFontSize(9);
    const details = [
      `Intern: ${profile.fullName || "Guest workspace"}`,
      `Student ID: ${profile.studentId || "—"}     School: ${profile.schoolName || "—"}`,
      `Program: ${profile.course || "—"}     Required hours: ${profile.targetHours}`,
      `Company: ${company}${customPlacement ? ` (${customPlacement.moaStatus || "Custom / unlisted"})` : ""}`,
      `Department: ${profile.department || "—"}     Role: ${profile.roleTitle || "—"}`,
      `OJT Supervisor: ${profile.supervisorName || "—"}`,
      `Reporting period: ${range}`,
    ];
    let cursorY = 43;
    for (const detail of details) {
      const wrapped = doc.splitTextToSize(detail, right - left);
      doc.text(wrapped, left, cursorY);
      cursorY += wrapped.length * 4.5;
    }

    doc.setFont("helvetica", "bold");
    doc.setFontSize(10);
    doc.setTextColor(35, 46, 40);
    doc.text("DAILY ATTENDANCE", left, cursorY + 4);
    autoTable(doc, {
      startY: cursorY + 7,
      margin: { left, right: 16 },
      head: [["Date", "Clock in", "Clock out", "Break", "Hours"]],
      body: shifts.length
        ? shifts.map((shift) => [formatDate(shift.date), formatTime(shift.timeIn), formatTime(shift.timeOut), `${shift.breakMins} min`, formatHours(shift.netMinutes)])
        : [["—", "—", "—", "—", "No completed shifts"]],
      theme: "grid",
      rowPageBreak: "avoid",
      styles: { font: "helvetica", fontSize: 8, cellPadding: 2.2, textColor: [30, 40, 35], lineColor: [205, 213, 207], lineWidth: 0.15 },
      headStyles: { fillColor: [239, 243, 240], textColor: [35, 46, 40], fontStyle: "bold" },
      columnStyles: { 0: { cellWidth: 44 }, 1: { cellWidth: 31 }, 2: { cellWidth: 31 }, 3: { cellWidth: 27 }, 4: { cellWidth: 24, halign: "right" } },
    });
    const tableEndY = (): number | undefined =>
      (doc as typeof doc & { lastAutoTable?: { finalY: number } }).lastAutoTable?.finalY;
    let nextY = (tableEndY() ?? cursorY + 10) + 10;

    doc.setFont("helvetica", "bold");
    doc.setFontSize(10);
    doc.setTextColor(35, 46, 40);
    doc.text("DAILY ACCOMPLISHMENTS", left, nextY);
    autoTable(doc, {
      startY: nextY + 3,
      margin: { left, right: 16 },
      head: [["Date", "Category", "Accomplishment"]],
      body: tasks.length
        ? tasks.map((task) => [formatDate(task.createdAt), task.categoryTag, task.description])
        : [["—", "—", "No accomplishments in this date range"]],
      theme: "grid",
      rowPageBreak: "avoid",
      styles: { font: "helvetica", fontSize: 8, cellPadding: 2.2, textColor: [30, 40, 35], lineColor: [205, 213, 207], lineWidth: 0.15, overflow: "linebreak" },
      headStyles: { fillColor: [239, 243, 240], textColor: [35, 46, 40], fontStyle: "bold" },
      columnStyles: { 0: { cellWidth: 35 }, 1: { cellWidth: 37 }, 2: { cellWidth: "auto" } },
    });
    nextY = (tableEndY() ?? nextY + 10) + 10;

    if (nextY > pageHeight - 47) {
      doc.addPage();
      nextY = 25;
    }
    doc.setFont("helvetica", "bold");
    doc.setFontSize(10);
    doc.setTextColor(24, 35, 32);
    doc.text(`TOTAL CREDITED HOURS: ${formatHours(minutes)}`, left, nextY);
    const signatureY = nextY + 27;
    const mid = pageWidth / 2;
    doc.setDrawColor(75, 85, 78);
    doc.line(left, signatureY, mid - 12, signatureY);
    doc.line(mid + 12, signatureY, right, signatureY);
    doc.setFont("helvetica", "normal");
    doc.setFontSize(8);
    doc.setTextColor(70, 80, 73);
    doc.text("Intern signature / date", left, signatureY + 5);
    doc.text("OJT Supervisor signature / date", mid + 12, signatureY + 5);
    for (let page = 1; page <= doc.getNumberOfPages(); page++) {
      doc.setPage(page);
      doc.setFontSize(8);
      doc.setTextColor(115, 124, 117);
      doc.text(`InternGrid DTR · Page ${page} of ${doc.getNumberOfPages()}`, right, pageHeight - 8, { align: "right" });
    }
    doc.save(`interngrid-dtr-${from || "all"}-to-${to || "all"}.pdf`);
    status.textContent = "DTR PDF downloaded.";
    showToast("Your DTR PDF has been downloaded.");
  } catch (error) {
    status.textContent = `PDF export failed: ${error instanceof Error ? error.message : String(error)}`;
    status.classList.add("error");
    showToast("Could not generate the DTR PDF.", true);
  } finally {
    button.disabled = !reportData().valid;
    button.innerHTML = "Download PDF <span>↓</span>";
  }
}

function updateSetupSchedule(): void {
  const selectedFormat = $('input[name="setup-time-format"]:checked') as HTMLInputElement | null;
  applyTimeInputLocale(selectedFormat?.value === "24");
  renderScheduleEstimate("setup");
  renderDtrMiniPreview();
}

function applyTimeInputLocale(use24Hour = workspace.profile.use24HourFormat): void {
  const locale = use24Hour ? "en-GB" : "en-US";
  $$<HTMLInputElement>('input[type="time"]').forEach((input) => { input.lang = locale; });
}

function renderLandingPreview(): void {
  $("#landing-goal-pills").innerHTML = [300, 486, 600].map((hours) =>
    `<button type="button" class="landing-goal-pill${landingTargetHours === hours ? " selected" : ""}" data-landing-hours="${hours}" aria-pressed="${landingTargetHours === hours}">${hours} hrs</button>`,
  ).join("");
  $$<HTMLButtonElement>("[data-landing-format]").forEach((button) => {
    const selected = (button.dataset.landingFormat === "24") === landingUses24Hour;
    button.classList.toggle("selected", selected);
    button.setAttribute("aria-pressed", String(selected));
  });
  const netMinutes = Math.max(0, clockMinutes("17:00") - clockMinutes("09:00") - 60);
  const netHours = netMinutes / 60;
  const workdays = netMinutes > 0 ? Math.ceil(landingTargetHours * 60 / netMinutes) : 0;
  $("#landing-progress-ring").style.background = "conic-gradient(var(--green) 0%, var(--progress-track) 0% 100%)";
  $("#landing-progress-percent").textContent = "0%";
  $("#landing-hours-completed").textContent = "0.0";
  $("#landing-hours-target").textContent = String(landingTargetHours);
  $("#landing-shift-preview").textContent = `${formatClockValue("09:00", landingUses24Hour)} – ${formatClockValue("17:00", landingUses24Hour)} · ${netHours.toFixed(1)} net hrs`;
  $("#landing-projection").textContent = `About ${workdays} workdays to goal`;
}

function updateProfileAndContinue(): void {
  const name = $("#setup-full-name").value.trim();
  const targetHours = Number($("#setup-target-hours").value);
  const shiftStart = $("#setup-shift-start").value;
  const shiftEnd = $("#setup-shift-end").value;
  if (!name) {
    $("#setup-full-name").focus();
    showToast("Add your full name to continue.", true);
    return;
  }
  if (!Number.isFinite(targetHours) || targetHours < 1 || targetHours > 10000) {
    $("#setup-target-hours").focus();
    showToast("Choose a training goal between 1 and 10,000 hours.", true);
    return;
  }
  if (clockMinutes(shiftEnd) <= clockMinutes(shiftStart)) {
    $("#setup-shift-end").focus();
    showToast("Your shift end time must be later than its start time.", true);
    return;
  }
  if (setupWorkDays.size === 0) {
    showToast("Choose at least one workday.", true);
    return;
  }
  const selectedFormat = $('input[name="setup-time-format"]:checked') as HTMLInputElement | null;
  const now = new Date().toISOString();
  workspace.profile = {
    ...workspace.profile,
    fullName: name,
    studentId: $("#setup-student-id").value.trim(),
    schoolName: $("#setup-school").value.trim(),
    course: $("#setup-course").value.trim(),
    targetHours,
    defaultBreakMins: setupBreakPresets.has(60) ? 60 : [...setupBreakPresets][0] ?? 0,
    workDays: [...setupWorkDays].sort((a, b) => a - b),
    shiftStart,
    shiftEnd,
    targetStartDate: $("#setup-start-date").value || null,
    themeMode: $("#setup-theme-mode").value as ThemeMode,
    accentColor: selectedAccent,
    use24HourFormat: selectedFormat?.value === "24",
    breakPresets: [...setupBreakPresets].sort((a, b) => a - b),
    updatedAt: now,
  };
  if (!persistWorkspace()) return;
  if (identity) void syncWorkspace();
  setupStep = "company";
  renderSetup();
}

function completeSetupWithoutPlacement(): void {
  workspace.profile = { ...workspace.profile, updatedAt: workspace.profile.updatedAt ?? new Date().toISOString() };
  if (!persistWorkspace()) return;
  if (identity) void syncWorkspace();
  setScreen("workspace");
  showView("dashboard");
  showToast("Your workspace is ready. You can add a placement whenever you like.");
}

function attachPlacement(
  companyId: string,
  details: Partial<Pick<UserProfile, "department" | "roleTitle" | "supervisorName" | "supervisorContact" | "workMode">> = {},
): void {
  const company = companyListings().find((entry) => entry.id === companyId);
  if (!company) return;
  const switching = workspace.profile.companyDirectoryId !== company.id;
  workspace.profile = {
    ...workspace.profile,
    companyName: company.name,
    companyDirectoryId: company.id,
    ...(switching ? {
      department: "",
      roleTitle: "",
      supervisorName: company.isCustom ? company.customSupervisorName ?? "" : "",
      supervisorContact: "",
    } : {}),
    ...(company.isCustom ? { supervisorName: company.customSupervisorName ?? "" } : {}),
    ...details,
    updatedAt: new Date().toISOString(),
  };
  scheduleSync();
  setScreen("workspace");
  showView("dashboard");
  showToast(`${company.name} is now your OJT placement.`);
}

function openCustomCompanyDialog(): void {
  $("#custom-company-form").reset();
  $("#custom-company-dialog").showModal();
  $("#custom-company-name").focus();
}

function saveCustomCompany(event: SubmitEvent): void {
  event.preventDefault();
  const name = $("#custom-company-name").value.trim();
  if (!name) {
    $("#custom-company-name").focus();
    showToast("Enter a company name to continue.", true);
    return;
  }
  const now = new Date().toISOString();
  const company: CustomCompany = {
    id: `custom-${newSyncId()}`,
    name,
    industry: $("#custom-company-industry").value.trim(),
    area: $("#custom-company-area").value.trim(),
    address: $("#custom-company-address").value.trim(),
    supervisorName: $("#custom-company-supervisor").value.trim(),
    moaStatus: $("#custom-company-status").value.trim(),
    createdAt: now,
    updatedAt: now,
  };
  const placementDetails: Partial<Pick<UserProfile, "department" | "roleTitle" | "supervisorContact" | "workMode">> = {
    department: $("#custom-company-department").value.trim(),
    roleTitle: $("#custom-company-role").value.trim(),
    supervisorContact: $("#custom-company-contact").value.trim(),
    workMode: $("#custom-company-work-mode").value,
  };
  workspace.customCompanies.push(company);
  if (!persistWorkspace()) {
    workspace.customCompanies.pop();
    return;
  }
  $("#custom-company-dialog").close();
  attachPlacement(company.id, placementDetails);
}

function toggleBookmark(companyId: string): void {
  const current = new Set(workspace.profile.bookmarkedCompanyIds);
  if (current.has(companyId)) current.delete(companyId);
  else current.add(companyId);
  workspace.profile = { ...workspace.profile, bookmarkedCompanyIds: [...current].sort(), updatedAt: new Date().toISOString() };
  scheduleSync();
  renderDirectory();
}

function saveSettings(event: SubmitEvent): void {
  event.preventDefault();
  const targetHours = Number($("#profile-target").value);
  const shiftStart = $("#profile-shift-start").value;
  const shiftEnd = $("#profile-shift-end").value;
  if (!Number.isFinite(targetHours) || targetHours < 1 || targetHours > 10000) {
    showToast("Enter a training goal between 1 and 10,000 hours.", true);
    return;
  }
  if (clockMinutes(shiftEnd) <= clockMinutes(shiftStart)) {
    showToast("Your shift end time must be later than its start time.", true);
    return;
  }
  if (!settingsWorkDays.size) {
    showToast("Choose at least one workday.", true);
    return;
  }
  const selectedFormat = $('input[name="profile-time-format"]:checked') as HTMLInputElement | null;
  workspace.profile = {
    ...workspace.profile,
    fullName: $("#profile-name").value.trim(),
    studentId: $("#profile-student-id").value.trim(),
    schoolName: $("#profile-school").value.trim(),
    course: $("#profile-course").value.trim(),
    companyName: $("#profile-company").value.trim(),
    department: $("#profile-department").value.trim(),
    roleTitle: $("#profile-role").value.trim(),
    supervisorName: $("#profile-supervisor").value.trim(),
    supervisorContact: $("#profile-supervisor-contact").value.trim(),
    workMode: $("#profile-work-mode").value,
    targetHours,
    targetStartDate: $("#profile-start-date").value || null,
    shiftStart,
    shiftEnd,
    themeMode: $("#profile-theme-mode").value as ThemeMode,
    accentColor: selectedAccent,
    use24HourFormat: selectedFormat?.value === "24",
    defaultBreakMins: Number($("#profile-break").value) || 0,
    workDays: [...settingsWorkDays].sort((a, b) => a - b),
    breakPresets: [...settingsBreakPresets].sort((a, b) => a - b),
    updatedAt: new Date().toISOString(),
  };
  scheduleSync();
  renderWorkspace();
  showToast("Your workspace settings have been saved.");
}

function createShift(date: string, timeInValue: string, timeOutValue: string, breakMinutes: number, workMode: string): ShiftLog {
  const shiftDate = parseLocalDate(date);
  if (!shiftDate || date > todayDateKey()) throw new Error("Choose a valid date that is not in the future.");
  const timeIn = new Date(`${date}T${timeInValue}`);
  const timeOut = new Date(`${date}T${timeOutValue}`);
  const elapsed = Math.floor((timeOut.getTime() - timeIn.getTime()) / 60_000);
  if (Number.isNaN(timeIn.getTime()) || Number.isNaN(timeOut.getTime()) || elapsed <= 0) throw new Error("Clock out must be later than clock in on the selected date.");
  if (!Number.isInteger(breakMinutes) || breakMinutes < 0 || breakMinutes > elapsed) throw new Error("Break time must be a whole number between zero and the shift duration.");
  const timestamp = new Date().toISOString();
  return {
    date,
    timeIn: timeIn.toISOString(),
    timeOut: timeOut.toISOString(),
    breakMins: breakMinutes,
    netMinutes: elapsed - breakMinutes,
    status: "completed",
    workMode: normalizedWorkMode(workMode),
    syncId: newSyncId(),
    updatedAt: timestamp,
  };
}

function renderShiftEstimate(): void {
  const startValue = $("#past-shift-in").value;
  const endValue = $("#past-shift-out").value;
  if (!startValue || !endValue) {
    $("#shift-net-preview").textContent = "Enter clock-in and clock-out times to see credited hours.";
    return;
  }
  const elapsed = clockMinutes(endValue) - clockMinutes(startValue);
  if (elapsed <= 0) {
    $("#shift-net-preview").textContent = "Clock-out must be later than clock-in on the selected day.";
    return;
  }
  const customBreak = $("#past-shift-custom-break").value;
  const breakMinutes = customBreak === "" ? Number($("#past-shift-break").value) : Number(customBreak);
  if (!Number.isInteger(breakMinutes) || breakMinutes < 0 || breakMinutes > elapsed) {
    $("#shift-net-preview").textContent = "Break must be a whole number within the shift duration.";
    return;
  }
  const net = elapsed - breakMinutes;
  $("#shift-net-preview").textContent = `Credited time: ${formatHours(net)} hrs (${net} min)`;
}

function openPastShiftDialog(shiftId?: string): void {
  const shift = shiftId ? workspace.shifts.find((entry) => entry.syncId === shiftId) : undefined;
  if (shift && shift.status !== "completed") return;
  editingShiftId = shift?.syncId ?? null;
  $("#shift-dialog-title").textContent = shift ? "Edit shift" : "Log a past shift";
  $("#shift-dialog-subtitle").textContent = shift ? "Update the recorded time, date, break, or work setup." : "Add a shift you forgot to record or one completed offline.";
  $("#shift-form").querySelector<HTMLButtonElement>('[type="submit"]')!.innerHTML = shift ? "Save changes <span>✓</span>" : "Save shift <span>✓</span>";
  $("#past-shift-date").value = shift?.date ?? todayDateKey();
  const localClock = (value: string): string => {
    const parsed = parseDateTime(value);
    return parsed ? `${String(parsed.getHours()).padStart(2, "0")}:${String(parsed.getMinutes()).padStart(2, "0")}` : "";
  };
  $("#past-shift-in").value = shift ? localClock(shift.timeIn) : workspace.profile.shiftStart;
  $("#past-shift-out").value = shift?.timeOut ? localClock(shift.timeOut) : workspace.profile.shiftEnd;
  $("#past-shift-mode").value = normalizedWorkMode(shift?.workMode ?? workspace.profile.workMode);
  $("#past-shift-break").innerHTML = breakOptionsMarkup(workspace.profile.defaultBreakMins);
  $("#past-shift-break").value = String(shift?.breakMins ?? workspace.profile.defaultBreakMins);
  $("#past-shift-custom-break").value = "";
  $("#shift-form-error").hidden = true;
  renderShiftEstimate();
  $("#shift-dialog").showModal();
}

function savePastShift(event: SubmitEvent): void {
  event.preventDefault();
  try {
    const wasEditing = Boolean(editingShiftId);
    const customBreak = $("#past-shift-custom-break").value;
    const breakMins = customBreak === "" ? Number($("#past-shift-break").value) : Number(customBreak);
    const shift = createShift($("#past-shift-date").value, $("#past-shift-in").value, $("#past-shift-out").value, breakMins, $("#past-shift-mode").value);
    if (editingShiftId) {
      const current = workspace.shifts.find((entry) => entry.syncId === editingShiftId);
      if (!current || current.status !== "completed") throw new Error("This shift can no longer be edited.");
      const { syncId } = current;
      Object.assign(current, shift, { syncId, updatedAt: new Date().toISOString() });
    } else {
      workspace.shifts.push(shift);
    }
    scheduleSync();
    $("#shift-dialog").close();
    renderWorkspace();
    showToast(`${wasEditing ? "Shift updated" : "Shift saved"} · ${durationLabel(shift.netMinutes)} recorded.`);
  } catch (error) {
    $("#shift-form-error").textContent = error instanceof Error ? error.message : String(error);
    $("#shift-form-error").hidden = false;
  }
}

function deleteShift(syncId: string): void {
  const index = workspace.shifts.findIndex((shift) => shift.syncId === syncId && shift.status === "completed");
  if (index < 0) return;
  recordDeletion(workspace, "shift", syncId);
  workspace.shifts.splice(index, 1);
  scheduleSync();
  renderWorkspace();
  showToast("Shift removed.");
}

async function compressedPhotoData(file: File): Promise<string> {
  if (!file.type.startsWith("image/")) throw new Error("Choose an image file.");
  if (file.size > MAX_SOURCE_PHOTO_BYTES) throw new Error("Choose an image smaller than 10 MB.");
  const objectUrl = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = objectUrl;
    await image.decode();
    const scale = Math.min(1, 1200 / Math.max(image.naturalWidth, image.naturalHeight));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    const context = canvas.getContext("2d");
    if (!context) throw new Error("This browser could not prepare the selected photo.");
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((result) => result ? resolve(result) : reject(new Error("This browser could not compress the selected photo.")), "image/webp", 0.78);
    });
    if (blob.size > MAX_COMPRESSED_PHOTO_BYTES) throw new Error("That photo is still too large after compression. Choose a smaller image.");
    return await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error("The selected photo could not be read."));
      reader.onload = () => typeof reader.result === "string" ? resolve(reader.result) : reject(new Error("The selected photo could not be converted."));
      reader.readAsDataURL(blob);
    });
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

async function setTaskPhoto(file: File): Promise<void> {
  try {
    pendingTaskPhoto = await compressedPhotoData(file);
    $("#task-photo-preview-image").src = pendingTaskPhoto;
    $("#task-photo-preview").hidden = false;
  } catch (error) {
    clearTaskPhoto();
    showToast(error instanceof Error ? error.message : String(error), true);
  }
}

function clearTaskPhoto(): void {
  pendingTaskPhoto = null;
  $("#task-photo").value = "";
  $("#task-photo-preview-image").removeAttribute("src");
  $("#task-photo-preview").hidden = true;
}

function openTaskPhoto(syncId: string): void {
  const task = workspace.tasks.find((entry) => entry.syncId === syncId);
  if (!task?.photoDataUrl) return;
  $("#photo-dialog-image").src = task.photoDataUrl;
  $("#photo-dialog").showModal();
}

function addTask(event: SubmitEvent): void {
  event.preventDefault();
  const description = $("#task-description").value.trim();
  if (!description) {
    $("#task-description").focus();
    return;
  }
  const now = new Date().toISOString();
  if (editingTaskId) {
    const task = workspace.tasks.find((entry) => entry.syncId === editingTaskId);
    if (!task) {
      showToast("This accomplishment is no longer available to edit.", true);
      return;
    }
    task.description = description;
    task.categoryTag = $("#task-category").value;
    task.photoDataUrl = pendingTaskPhoto;
    task.updatedAt = now;
  } else {
    workspace.tasks.push({
      description,
      categoryTag: $("#task-category").value,
      photoPath: null,
      photoDataUrl: pendingTaskPhoto,
      createdAt: now,
      syncId: newSyncId(),
      shiftSyncId: activeShift()?.syncId ?? null,
      updatedAt: now,
    });
  }
  const wasEditing = Boolean(editingTaskId);
  editingTaskId = null;
  scheduleSync();
  $("#task-dialog").close();
  $("#task-form").reset();
  clearTaskPhoto();
  renderWorkspace();
  showToast(wasEditing ? "Accomplishment updated." : "Accomplishment saved.");
}

function openTaskDialog(syncId?: string): void {
  const task = syncId ? workspace.tasks.find((entry) => entry.syncId === syncId) : undefined;
  if (syncId && !task) return;
  editingTaskId = task?.syncId ?? null;
  $("#task-form").reset();
  clearTaskPhoto();
  $("#task-dialog-title").textContent = task ? "Edit accomplishment" : "Log an accomplishment";
  $("#task-dialog-submit").innerHTML = task ? "Save changes <span>✓</span>" : "Save entry <span>✓</span>";
  $("#task-description").value = task?.description ?? "";
  $("#task-category").value = task?.categoryTag ?? "General";
  if (task?.photoDataUrl) {
    pendingTaskPhoto = task.photoDataUrl;
    $("#task-photo-preview-image").src = pendingTaskPhoto;
    $("#task-photo-preview").hidden = false;
  }
  $("#task-dialog").showModal();
  $("#task-description").focus();
}

function addQuickTask(event: SubmitEvent): void {
  event.preventDefault();
  const description = $("#quick-task-description").value.trim();
  if (!description) {
    $("#quick-task-description").focus();
    return;
  }
  const now = new Date().toISOString();
  workspace.tasks.push({
    description,
    categoryTag: "General",
    photoPath: null,
    photoDataUrl: null,
    createdAt: now,
    syncId: newSyncId(),
    shiftSyncId: activeShift()?.syncId ?? null,
    updatedAt: now,
  });
  scheduleSync();
  $("#quick-task-form").reset();
  renderWorkspace();
  showToast("Quick note saved.");
}

function deleteTask(syncId: string): void {
  const index = workspace.tasks.findIndex((task) => task.syncId === syncId);
  if (index < 0) return;
  recordDeletion(workspace, "task", syncId);
  workspace.tasks.splice(index, 1);
  scheduleSync();
  renderWorkspace();
  showToast("Accomplishment removed.");
}

function startShift(): void {
  if (activeShift()) {
    showToast("A shift is already active. Clock out before starting another.", true);
    return;
  }
  const now = new Date();
  const shift: ShiftLog = {
    date: todayDateKey(),
    timeIn: now.toISOString(),
    timeOut: null,
    breakMins: Number($("#break-select").value),
    netMinutes: 0,
    status: "active",
    workMode: normalizedWorkMode($("#work-mode").value),
    syncId: newSyncId(),
    updatedAt: now.toISOString(),
  };
  workspace.shifts.push(shift);
  workspace.profile.workMode = shift.workMode;
  scheduleSync();
  renderWorkspace();
  showToast("You’re clocked in. Have a good workday!");
}

function endShift(): void {
  const shift = activeShift();
  if (!shift) return;
  const timeOut = new Date();
  shift.timeOut = timeOut.toISOString();
  shift.status = "completed";
  shift.netMinutes = netShiftMinutes({ ...shift, status: "completed" });
  shift.updatedAt = timeOut.toISOString();
  scheduleSync();
  renderWorkspace();
  showToast(`Shift completed · ${durationLabel(shift.netMinutes)} recorded.`);
}

function routeForCurrentState(): void {
  if (identity && !isConfigured()) {
    setupStep = "profile";
    setScreen("setup");
  } else if (!identity && activeSessionMode === "guest" && !isConfigured()) {
    setupStep = "profile";
    setScreen("setup");
  } else if (isConfigured()) {
    if (!identity && activeSessionMode !== "guest") saveActiveSessionMode("guest");
    setScreen("workspace");
    showView("dashboard");
  } else {
    setScreen("landing");
  }
}

async function handleAuthSession(session: Session | null): Promise<void> {
  const user = session?.user ?? null;
  const userId = user?.id ?? null;
  if (userId === lastHandledAuthUserId) {
    await authSessionWork;
    routeForCurrentState();
    return;
  }
  lastHandledAuthUserId = userId;
  identity = user;
  if (user) saveActiveSessionMode("google", user.id);
  renderAccount();
  if (user && supabase) {
    setSyncStatus("syncing");
    const work = (async () => {
      workspace = await synchronizeWorkspace(workspace, user);
      const googleName = String(user.user_metadata.full_name ?? user.user_metadata.name ?? "").trim();
      if (!workspace.profile.fullName.trim() && googleName) {
        workspace.profile = { ...workspace.profile, fullName: googleName };
        persistWorkspace();
        workspace = await synchronizeWorkspace(workspace, user);
      }
    })();
    authSessionWork = work;
    try {
      await work;
      setAuthPending(false);
      setSyncStatus("synced");
    } catch (error) {
      setAuthPending(false);
      setSyncStatus("error");
      showToast(`Signed in, but workspace sync failed: ${error instanceof Error ? error.message : String(error)}`, true);
    } finally {
      if (authSessionWork === work) authSessionWork = null;
    }
  } else {
    setAuthPending(false);
    setSyncStatus("local");
  }
  routeForCurrentState();
}

async function beginGoogleSignIn(): Promise<void> {
  if (authPending) return;
  setAuthPending(true);
  try {
    await signInWithGoogle();
  } catch (error) {
    setAuthPending(false);
    showToast(error instanceof Error ? error.message : String(error), true);
  }
}

async function exitAccount(): Promise<void> {
  try {
    await signOut();
    identity = null;
    saveActiveSessionMode(isConfigured() ? "guest" : null);
    setSyncStatus("local");
    routeForCurrentState();
    showToast("You’re signed out. This browser workspace remains available.");
  } catch (error) {
    showToast(`Could not sign out: ${error instanceof Error ? error.message : String(error)}`, true);
  }
}

async function resetWorkspaceData(): Promise<void> {
  if (!window.confirm("Reset this Workplace? Your profile, placements, shifts, and accomplishments will be removed from this browser and Google sync.")) return;
  window.clearTimeout(syncTimer);
  try {
    if (syncInFlight) await syncInFlight;
    const emptyWorkspace = createEmptyWorkspace();
    if (identity) await replaceSyncedWorkspace(emptyWorkspace, identity);
    workspace = emptyWorkspace;
    if (!persistWorkspace()) throw new Error("The empty workspace could not be saved in this browser.");
    saveActiveSessionMode(identity ? "google" : "guest", identity?.id);
    setSyncStatus(identity ? "synced" : "local");
    setupStep = "profile";
    setScreen("setup");
    renderSetup();
    showToast("Workplace data has been reset.");
  } catch (error) {
    showToast(`Could not reset Workplace data: ${error instanceof Error ? error.message : String(error)}`, true);
  }
}

function showView(view: string): void {
  const headings: Record<string, string> = {
    dashboard: "Overview",
    history: "My history",
    companies: "Companies",
    reports: "Reports",
    settings: "Settings",
  };
  if (!headings[view]) return;
  currentView = view;
  $$(".view").forEach((section) => section.classList.toggle("active", section.id === `view-${view}`));
  $$<HTMLButtonElement>("[data-view-link]").forEach((button) => {
    button.classList.toggle("active", button.dataset.viewLink === view);
    button.setAttribute("aria-current", button.dataset.viewLink === view ? "page" : "false");
  });
  $("#page-heading").textContent = headings[view]!;
  $("#sidebar").classList.remove("open");
  $("#sidebar-backdrop").classList.remove("visible");
  $("#menu-toggle").setAttribute("aria-expanded", "false");
  $("#account-menu").removeAttribute("open");
  if (view === "reports") renderReport();
  if (view === "companies") renderDirectory();
  if (view === "settings") renderSettings();
}

function setWorkdayPreset(context: "setup" | "settings", preset: string): void {
  const presets: Record<string, number[]> = {
    Weekdays: [1, 2, 3, 4, 5],
    "Mon–Sat": [1, 2, 3, 4, 5, 6],
    "Every day": [1, 2, 3, 4, 5, 6, 7],
  };
  if (!presets[preset]) return;
  if (context === "setup") setupWorkDays = new Set(presets[preset]);
  else settingsWorkDays = new Set(presets[preset]);
  renderWorkdayOptions(context);
  if (context === "setup") renderScheduleEstimate(context);
}

function toggleWorkday(context: "setup" | "settings", day: number): void {
  const days = context === "setup" ? setupWorkDays : settingsWorkDays;
  if (days.has(day)) days.delete(day);
  else days.add(day);
  renderWorkdayOptions(context);
  if (context === "setup") renderScheduleEstimate(context);
}

function toggleBreakPreset(context: "setup" | "settings", minutes: number): void {
  const presets = context === "setup" ? setupBreakPresets : settingsBreakPresets;
  if (presets.has(minutes)) {
    if (presets.size === 1) {
      showToast("Keep at least one break option available.", true);
      return;
    }
    presets.delete(minutes);
  } else {
    presets.add(minutes);
  }
  saveBreakPreferences(context);
  renderBreakOptions(context);
  if (context === "setup") renderScheduleEstimate(context);
  if (context === "setup") renderDtrMiniPreview();
}

function addCustomBreak(context: "setup" | "settings"): void {
  const selector = context === "setup" ? "#custom-break-minutes" : "#settings-custom-break";
  const input = $(selector) as HTMLInputElement;
  const value = Number(input.value);
  if (!Number.isInteger(value) || value < 0 || value > 720) {
    showToast("Enter a whole break duration between 0 and 720 minutes.", true);
    input.focus();
    return;
  }
  (context === "setup" ? setupBreakPresets : settingsBreakPresets).add(value);
  saveBreakPreferences(context);
  input.value = "";
  renderBreakOptions(context);
  if (context === "setup") renderScheduleEstimate(context);
}

function handleDelegatedClick(event: Event): void {
  const target = event.target;
  if (!(target instanceof Element)) return;
  const landingGoal = target.closest<HTMLElement>("[data-landing-hours]");
  if (landingGoal) {
    landingTargetHours = Number(landingGoal.dataset.landingHours);
    renderLandingPreview();
    return;
  }
  const landingFormat = target.closest<HTMLElement>("[data-landing-format]");
  if (landingFormat) {
    landingUses24Hour = landingFormat.dataset.landingFormat === "24";
    renderLandingPreview();
    return;
  }
  const viewPhoto = target.closest<HTMLElement>("[data-view-photo]");
  if (viewPhoto) {
    openTaskPhoto(viewPhoto.dataset.viewPhoto ?? "");
    return;
  }
  const weekDate = target.closest<HTMLElement>("[data-week-date]");
  if (weekDate?.dataset.weekDate) {
    historyDateFilter = historyDateFilter === weekDate.dataset.weekDate ? null : weekDate.dataset.weekDate;
    showView("history");
    renderHistory();
    return;
  }
  if (target.closest("[data-clear-history-date]")) {
    historyDateFilter = null;
    renderHistory();
    return;
  }
  if (target.closest("[data-open-custom-company]")) {
    openCustomCompanyDialog();
    return;
  }
  const viewLink = target.closest<HTMLElement>("[data-view-link]");
  if (viewLink) {
    event.preventDefault();
    showView(viewLink.dataset.viewLink ?? "");
    return;
  }
  if (target.closest("[data-open-task]")) {
    openTaskDialog();
    return;
  }
  if (target.closest("[data-open-shift]")) {
    openPastShiftDialog();
    return;
  }
  const editShiftButton = target.closest<HTMLElement>("[data-edit-shift]");
  if (editShiftButton) {
    openPastShiftDialog(editShiftButton.dataset.editShift);
    return;
  }
  const deleteShiftButton = target.closest<HTMLElement>("[data-delete-shift]");
  if (deleteShiftButton) {
    const id = deleteShiftButton.dataset.deleteShift;
    if (id && window.confirm("Remove this shift from your workspace?")) deleteShift(id);
    return;
  }
  const editTaskButton = target.closest<HTMLElement>("[data-edit-task]");
  if (editTaskButton) {
    openTaskDialog(editTaskButton.dataset.editTask);
    return;
  }
  const bookmark = target.closest<HTMLElement>("[data-bookmark-id]");
  if (bookmark) {
    event.stopPropagation();
    toggleBookmark(bookmark.dataset.bookmarkId ?? "");
    if (bookmark.closest("#setup-company-list") || bookmark.closest("#setup-company-detail")) renderSetupCompanies();
    return;
  }
  const attach = target.closest<HTMLElement>("[data-attach-company]");
  if (attach) return;
  const selectCompany = target.closest<HTMLElement>("[data-select-company]");
  if (selectCompany) {
    const id = selectCompany.dataset.selectCompany;
    if (id) attachPlacement(id);
    return;
  }
  const currentDetails = target.closest("[data-show-current-company]");
  if (currentDetails) {
    selectedDirectoryCompany = workspace.profile.companyDirectoryId ?? "";
    renderDirectory();
    return;
  }
  const deleteButton = target.closest<HTMLElement>("[data-delete-task]");
  if (deleteButton) {
    if (window.confirm("Remove this accomplishment from your workspace?")) deleteTask(deleteButton.dataset.deleteTask ?? "");
    return;
  }
  const companyCard = target.closest<HTMLElement>("[data-company-id]");
  if (companyCard) {
    if (companyCard.closest("#setup-company-list")) {
      selectedSetupCompany = companyCard.dataset.companyId ?? "";
      renderSetupCompanies();
    } else {
      selectedDirectoryCompany = companyCard.dataset.companyId ?? "";
      renderDirectory();
    }
    return;
  }
  const hourChip = target.closest<HTMLElement>("[data-target-hours]");
  if (hourChip) {
    $("#setup-target-hours").value = hourChip.dataset.targetHours ?? "486";
    renderQuickHourChips();
    updateSetupSchedule();
    return;
  }
  const workdayPreset = target.closest<HTMLElement>("[data-workday-preset]");
  if (workdayPreset) {
    setWorkdayPreset(workdayPreset.dataset.workdayContext as "setup" | "settings", workdayPreset.dataset.workdayPreset ?? "");
    return;
  }
  const weekday = target.closest<HTMLElement>("[data-weekday]");
  if (weekday) {
    toggleWorkday(weekday.dataset.workdayContext as "setup" | "settings", Number(weekday.dataset.weekday));
    return;
  }
  const breakPreset = target.closest<HTMLElement>("[data-break-preset]");
  const removeBreak = target.closest<HTMLElement>("[data-remove-break]");
  if (removeBreak) {
    event.stopPropagation();
    const context = removeBreak.dataset.breakContext as "setup" | "settings";
    const presets = context === "setup" ? setupBreakPresets : settingsBreakPresets;
    presets.delete(Number(removeBreak.dataset.removeBreak));
    saveBreakPreferences(context);
    renderBreakOptions(context);
    if (context === "setup") renderScheduleEstimate(context);
    return;
  }
  if (breakPreset) {
    toggleBreakPreset(breakPreset.dataset.breakContext as "setup" | "settings", Number(breakPreset.dataset.breakPreset));
    return;
  }
  const accent = target.closest<HTMLElement>("[data-accent]");
  if (accent) {
    selectedAccent = Number(accent.dataset.accent);
    persistPreferenceUpdate({ accentColor: selectedAccent });
    renderAccentSwatches("setup-accent-swatches");
    renderAccentSwatches("profile-accent-swatches");
    applyTheme();
  }
}

function updateAccountActions(): void {
  $$<HTMLButtonElement>("[data-google-sign-in]").forEach((button) => button.addEventListener("click", () => void beginGoogleSignIn()));
  $("#account-auth-action").addEventListener("click", async () => {
    $("#account-menu").removeAttribute("open");
    if (identity) {
      try {
        await signOut();
        identity = null;
        saveActiveSessionMode(isConfigured() ? "guest" : null);
        await beginGoogleSignIn();
      } catch (error) {
        showToast(`Could not switch accounts: ${error instanceof Error ? error.message : String(error)}`, true);
      }
    } else {
      await beginGoogleSignIn();
    }
  });
  $("#sign-out-action").addEventListener("click", () => void exitAccount());
}

function bindEvents(): void {
  document.addEventListener("click", handleDelegatedClick);
  $$<HTMLButtonElement>("[data-start-guest]").forEach((button) => button.addEventListener("click", () => {
    saveActiveSessionMode("guest");
    setupStep = "profile";
    setScreen("setup");
  }));
  $$<HTMLElement>("[data-go-landing]").forEach((link) => link.addEventListener("click", (event) => {
    event.preventDefault();
    setScreen("landing");
  }));
  $("#setup-exit").addEventListener("click", () => {
    if (isConfigured()) setScreen("workspace");
    else {
      saveActiveSessionMode(null);
      setScreen("landing");
    }
  });
  $("#continue-to-companies").addEventListener("click", updateProfileAndContinue);
  $("#back-to-profile").addEventListener("click", () => {
    setupStep = "profile";
    renderSetup();
  });
  $("#choose-later").addEventListener("click", completeSetupWithoutPlacement);
  $("#setup-form").addEventListener("input", (event) => {
    const target = event.target;
    if (target instanceof HTMLInputElement && target.id === "setup-target-hours") renderQuickHourChips();
    if (target instanceof HTMLInputElement || target instanceof HTMLSelectElement) updateSetupSchedule();
  });
  $("#setup-form").addEventListener("submit", (event) => event.preventDefault());
  $("#custom-company-form").addEventListener("submit", (event) => saveCustomCompany(event as SubmitEvent));
  $("#cancel-custom-company").addEventListener("click", () => $("#custom-company-dialog").close());
  $("#quick-task-form").addEventListener("submit", (event) => addQuickTask(event as SubmitEvent));
  $("#setup-theme-mode").addEventListener("change", () => {
    persistPreferenceUpdate({ themeMode: $("#setup-theme-mode").value as ThemeMode });
    applyTheme();
  });
  $("#profile-theme-mode").addEventListener("change", () => {
    persistPreferenceUpdate({ themeMode: $("#profile-theme-mode").value as ThemeMode });
    applyTheme();
  });
  $("#add-custom-break").addEventListener("click", () => addCustomBreak("setup"));
  $("#settings-add-break").addEventListener("click", () => addCustomBreak("settings"));
  $("#company-search").addEventListener("input", renderDirectory);
  $("#company-area-filter").addEventListener("change", renderDirectory);
  $("#industry-filter").addEventListener("change", renderDirectory);
  $("#company-status-filter").addEventListener("change", renderDirectory);
  $("#bookmarks-only").addEventListener("change", renderDirectory);
  $("#setup-company-search").addEventListener("input", renderSetupCompanies);
  $("#setup-area-filter").addEventListener("change", renderSetupCompanies);
  $("#setup-industry-filter").addEventListener("change", renderSetupCompanies);
  $("#profile-form").addEventListener("submit", (event) => saveSettings(event as SubmitEvent));
  $("#settings-account-action").addEventListener("click", () => void beginGoogleSignIn());
  $("#settings-sign-out").addEventListener("click", () => void exitAccount());
  $("#reset-workspace").addEventListener("click", () => void resetWorkspaceData());
  $$<HTMLInputElement>('input[name="profile-time-format"]').forEach((input) => input.addEventListener("change", () => {
    persistPreferenceUpdate({ use24HourFormat: input.value === "24" });
    applyTimeInputLocale(input.value === "24");
    renderClock();
    if (currentView === "history") renderHistory();
    if (currentView === "reports") renderReport();
  }));
  $$<HTMLInputElement>('input[name="setup-time-format"]').forEach((input) => input.addEventListener("change", () => {
    persistPreferenceUpdate({ use24HourFormat: input.value === "24" });
    updateSetupSchedule();
  }));
  $("#task-form").addEventListener("submit", (event) => addTask(event as SubmitEvent));
  $("#task-dialog").addEventListener("close", () => { editingTaskId = null; });
  $("#task-photo").addEventListener("change", (event) => {
    const file = (event.currentTarget as HTMLInputElement).files?.[0];
    if (file) void setTaskPhoto(file);
    else clearTaskPhoto();
  });
  $("#remove-task-photo").addEventListener("click", clearTaskPhoto);
  $("#photo-dialog").addEventListener("click", (event) => {
    if (event.target === $("#photo-dialog")) $("#photo-dialog").close();
  });
  $("#shift-form").addEventListener("submit", (event) => savePastShift(event as SubmitEvent));
  $("#shift-dialog").addEventListener("close", () => {
    editingShiftId = null;
    $("#shift-dialog-title").textContent = "Log a past shift";
    $("#shift-dialog-subtitle").textContent = "Add a shift you forgot to record or one completed offline.";
    $("#shift-dialog-submit").innerHTML = "Save shift <span>✓</span>";
  });
  ["#past-shift-in", "#past-shift-out", "#past-shift-break", "#past-shift-custom-break"].forEach((selector) => {
    $(selector).addEventListener("input", renderShiftEstimate);
    $(selector).addEventListener("change", renderShiftEstimate);
  });
  $("#cancel-task").addEventListener("click", () => $("#task-dialog").close());
  $("#cancel-shift").addEventListener("click", () => $("#shift-dialog").close());
  $("#clock-button").addEventListener("click", () => activeShift() ? endShift() : startShift());
  $("#break-select").addEventListener("change", () => {
    const shift = activeShift();
    if (!shift) return;
    shift.breakMins = Number($("#break-select").value);
    shift.updatedAt = new Date().toISOString();
    scheduleSync();
    renderDashboard();
  });
  $("#work-mode").addEventListener("change", () => {
    const shift = activeShift();
    if (shift) {
      shift.workMode = normalizedWorkMode($("#work-mode").value);
      shift.updatedAt = new Date().toISOString();
      scheduleSync();
      renderDashboard();
    }
  });
  $("#report-from").addEventListener("change", renderReport);
  $("#report-to").addEventListener("change", renderReport);
  $("#current-week").addEventListener("click", setReportWeek);
  $("#download-report").addEventListener("click", downloadCsv);
  $("#download-pdf").addEventListener("click", () => void downloadPdf());
  $("#print-report").addEventListener("click", printReport);
  $("#menu-toggle").addEventListener("click", () => {
    const open = !$("#sidebar").classList.contains("open");
    $("#sidebar").classList.toggle("open", open);
    $("#sidebar-backdrop").classList.toggle("visible", open);
    $("#menu-toggle").setAttribute("aria-expanded", String(open));
  });
  $("#sidebar-backdrop").addEventListener("click", () => {
    $("#sidebar").classList.remove("open");
    $("#sidebar-backdrop").classList.remove("visible");
    $("#menu-toggle").setAttribute("aria-expanded", "false");
  });
  updateAccountActions();
}

function routeInitial(): void {
  if (!companies || companies.length === 0) throw new Error("The MOA directory data could not be loaded.");
  populateCompanyFilters("setup");
  populateCompanyFilters("workspace");
  renderAccount();
  renderLandingPreview();
  applyTheme();
  if (!supabase) $("#supabase-config-note").textContent = `${supabaseConfigError} Guest mode works without Supabase.`;
  else $("#supabase-config-note").textContent = "";
  if (supabase) {
    supabase.auth.onAuthStateChange((_event, session) => {
      window.setTimeout(() => void handleAuthSession(session), 0);
    });
    void supabase.auth.getSession().then(({ data, error }) => {
      if (error) {
        showToast(`Could not restore your sign-in: ${error.message}`, true);
        routeForCurrentState();
      } else {
        void handleAuthSession(data.session);
      }
    });
  } else {
    routeForCurrentState();
  }
  window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
    if (workspace.profile.themeMode === "system") applyTheme();
  });
}

function init(): void {
  try {
    loadActiveSessionMode();
  } catch (error) {
    showToast(`Saved sign-in state could not be read: ${error instanceof Error ? error.message : String(error)}`, true);
  }
  try {
    workspace = loadLocalWorkspace();
  } catch (error) {
    workspace = createEmptyWorkspace();
    showToast(`Saved workspace could not be read: ${error instanceof Error ? error.message : String(error)}`, true);
  }
  bindEvents();
  routeInitial();
  window.setInterval(() => {
    if (activeShift()) {
      renderClock();
      if (currentView === "dashboard") renderDashboard();
      if (currentView === "history") renderHistory();
    }
  }, 1000);
}

init();
