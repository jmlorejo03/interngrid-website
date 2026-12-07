import type { Session, User } from "@supabase/supabase-js";
import {
  ACCENTS,
  DEFAULT_BREAK_PRESETS,
  WEEKDAY_LABELS,
  type CompanyListing,
  type CustomCompany,
  type LocalAccountSession,
  type ShiftLog,
  type SyncStatus,
  type TaskEntry,
  type ThemeMode,
  type UserProfile,
  type WorkspaceNotification,
  type WorkspacePayload,
} from "./models";
import {
  clearLocalWorkspace,
  createEmptyWorkspace,
  isWorkspaceConfigured,
  newSyncId,
  OJT_MILESTONE_PERCENTAGES,
  saveLocalWorkspace,
} from "./workspace";
import {
  linkLocalAccountToGoogle,
  loginLocalAccount,
  registerLocalAccount,
  revokeLocalAccountSession,
  signInWithGoogle,
  signOut,
  supabase,
  supabaseConfigError,
} from "./supabase";
import {
  recordDeletion,
  replaceLocalAccountWorkspace,
  replaceSyncedWorkspace,
  synchronizeLocalAccountWorkspace,
  synchronizeWorkspace,
} from "./sync";
import { formatAuthError } from "./errors";

const companies = window.INTERNGRID_COMPANIES;
const LOCAL_ACCOUNT_SESSION_KEY = "interngrid.local-account-session.v1";
const LOCAL_GOOGLE_LINK_PENDING_KEY = "interngrid.local-google-link-pending.v1";
const MAX_SOURCE_PHOTO_BYTES = 10 * 1024 * 1024;
const MAX_COMPRESSED_PHOTO_BYTES = 900 * 1024;
const MAX_COMPRESSED_AVATAR_BYTES = 256 * 1024;
const SHIFT_VIBES = ["Deep Focus", "Learning", "Team Sync", "Crunch"] as const;
const ENCOURAGEMENTS = [
  "Good luck on today’s shift—you’ve got this!",
  "One step closer to your goal. Have a great shift!",
  "Show up, learn something, and make today count.",
];
type AppElement = HTMLElement &
  Pick<HTMLInputElement, "value" | "checked"> &
  Pick<HTMLButtonElement, "disabled"> &
  Pick<HTMLImageElement, "src"> &
  Pick<HTMLDialogElement, "showModal" | "close" | "open"> &
  Pick<HTMLFormElement, "reset">;
const $ = <T extends Element = AppElement>(selector: string, root: ParentNode = document): T => {
  const element = root.querySelector<T>(selector);
  if (!element) throw new Error(`Missing required page element: ${selector}`);
  return element;
};
const $$ = <T extends HTMLElement = HTMLElement>(selector: string, root: ParentNode = document): T[] =>
  [...root.querySelectorAll<T>(selector)];

let workspace: WorkspacePayload;
let identity: User | null = null;
let activeLocalAccount: LocalAccountSession | null = null;
let currentView = "dashboard";
let setupStep: "profile" | "company" = "profile";
type SettingsTab = "profile" | "ojt" | "appearance" | "account";
let settingsTab: SettingsTab = "profile";
let selectedAccent: number = ACCENTS[0].value;
let settingsWorkDays = new Set([1, 2, 3, 4, 5]);
let settingsBreakPresets = new Set(DEFAULT_BREAK_PRESETS);
let selectedSetupCompany = "";
let selectedDirectoryCompany = "";
let historyDateFilter: string | null = null;
let editingShiftId: string | null = null;
let editingTaskId: string | null = null;
let syncStatus: SyncStatus = "error";
let syncTimer: number | undefined;
let toastTimer: number | undefined;
let syncInFlight: Promise<void> | null = null;
let authPending = false;
let authMode: "signup" | "signin" = "signup";
let lastHandledAuthUserId: string | null | undefined;
let authSessionWork: Promise<void> | null = null;
let workspaceReady = false;
let landingTargetHours = 486;
let landingUses24Hour = false;
let landingHoursDone = 152;
let landingAccent: number = ACCENTS[0].value;
let paceHoursPerDay = 8;
let paceDaysPerWeek = 5;
let pendingTaskPhoto: string | null = null;
let reminderPermissionNoticeShiftId: string | null = null;
let clockHoldTimer: number | undefined;
let clockHoldActivated = false;
let ignoreClockClick = false;
let clockClickResetTimer: number | undefined;
const passportUnlocked = new Set<string>();

function isShiftVibe(value: string): value is NonNullable<ShiftLog["vibe"]> {
  return SHIFT_VIBES.some((vibe) => vibe === value);
}

const escapeHtml = (value: unknown): string => String(value ?? "").replace(/[&<>"']/g, (char) => ({
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
}[char] ?? char));

const initials = (name: string): string => name.trim().split(/\s+/).filter(Boolean).slice(0, 2).map((part) => part[0]!.toUpperCase()).join("") || "I";
const cleanUsername = (value: string): string => value.trim().replace(/[^a-zA-Z0-9._-]/g, "").slice(0, 24);
const hasAccount = (): boolean => activeLocalAccount !== null || identity !== null;
const isLinkedGoogleUser = (user: User | null = identity): boolean =>
  user !== null && activeLocalAccount !== null && activeLocalAccount.linked_google_user_id === user.id;

function isLocalAccountSession(value: unknown): value is LocalAccountSession {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const entry = value as Record<string, unknown>;
  return typeof entry.account_id === "string" &&
    typeof entry.username === "string" &&
    typeof entry.session_token === "string" &&
    (entry.linked_google_email === null || typeof entry.linked_google_email === "string") &&
    (entry.linked_google_user_id === null || typeof entry.linked_google_user_id === "string");
}

function readLocalAccountSession(): LocalAccountSession | null {
  const raw = localStorage.getItem(LOCAL_ACCOUNT_SESSION_KEY);
  if (!raw) return null;
  const parsed: unknown = JSON.parse(raw);
  if (!isLocalAccountSession(parsed)) throw new Error("The saved username account session is invalid.");
  return parsed;
}

function saveLocalAccountSession(session: LocalAccountSession): void {
  localStorage.setItem(LOCAL_ACCOUNT_SESSION_KEY, JSON.stringify(session));
  activeLocalAccount = session;
}

function clearLocalAccountSession(): void {
  activeLocalAccount = null;
  localStorage.removeItem(LOCAL_ACCOUNT_SESSION_KEY);
}

function pendingGoogleLinkAccountId(): string | null {
  return sessionStorage.getItem(LOCAL_GOOGLE_LINK_PENDING_KEY);
}

function clearPendingGoogleLink(): void {
  sessionStorage.removeItem(LOCAL_GOOGLE_LINK_PENDING_KEY);
}

const avatarMarkup = (name: string): string => {
  const googlePicture = String((activeLocalAccount && !isLinkedGoogleUser() ? null : identity?.user_metadata.avatar_url) ??
    (activeLocalAccount && !isLinkedGoogleUser() ? null : identity?.user_metadata.picture) ?? "");
  const picture = workspace.profile.avatarDataUrl || (/^https:\/\//i.test(googlePicture) ? googlePicture : "");
  return picture
    ? `<img src="${escapeHtml(picture)}" alt="" referrerpolicy="no-referrer">`
    : escapeHtml(name.trim() ? initials(name) : "IG");
};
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
const elapsedShiftMinutes = (shift: ShiftLog, now = Date.now()): number => {
  const start = parseDateTime(shift.timeIn)?.getTime();
  if (start === undefined) return 0;
  const end = shift.status === "active" ? now : (parseDateTime(shift.timeOut)?.getTime() ?? start);
  return Math.max(0, Math.floor((end - start) / 60_000));
};
const deductedBreakMinutes = (shift: ShiftLog, now = Date.now()): number => {
  const elapsed = elapsedShiftMinutes(shift, now);
  if (shift.autoLunchDeduction && elapsed <= 5 * 60) return 0;
  return Math.min(Math.max(0, shift.breakMins), elapsed);
};
const netShiftMinutes = (shift: ShiftLog, now = Date.now()): number => {
  const elapsed = elapsedShiftMinutes(shift, now);
  return Math.max(0, elapsed - deductedBreakMinutes(shift, now));
};
const loggedBreakMinutes = (shift: ShiftLog): number =>
  shift.autoLunchDeduction ? deductedBreakMinutes(shift) : shift.breakMins;
const renderedMinutes = (): number => workspace.shifts.reduce((total, shift) => {
  return total + (shift.status === "completed" ? shift.netMinutes : netShiftMinutes(shift));
}, 0);
const completedShiftMinutes = (): number => workspace.shifts.reduce(
  (total, shift) => total + (shift.status === "completed" ? shift.netMinutes : 0),
  0,
);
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
  toast.classList.remove("placement-confirmation");
  toast.textContent = message;
  toast.classList.toggle("error", isError);
  toast.classList.add("visible");
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => toast.classList.remove("visible"), 3800);
}

function showPlacementConfirmation(companyName: string): void {
  const toast = $("#toast");
  toast.classList.remove("error");
  toast.classList.add("placement-confirmation", "visible");
  toast.innerHTML = `<span class="placement-toast-icon" aria-hidden="true">✓</span><span class="placement-toast-copy"><strong>Placement added</strong><span>${escapeHtml(companyName)} is now your active OJT company.</span></span>`;
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => toast.classList.remove("visible", "placement-confirmation"), 4600);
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
  const submit = $("#auth-submit") as HTMLButtonElement;
  submit.disabled = pending;
  submit.classList.toggle("auth-pending", pending);
  submit.textContent = pending ? "Please wait…" : authMode === "signup" ? "Create account" : "Sign in";
  renderAccount();
}

function setAuthMode(mode: "signup" | "signin"): void {
  authMode = mode;
  $("#auth-dialog-title").textContent = mode === "signup" ? "Create your account" : "Welcome back";
  $("#auth-dialog-subtitle").textContent = mode === "signup"
    ? "Your OJT workspace will be saved securely to your account."
    : "Sign in to continue to your InternGrid workspace.";
  $("#auth-username-field").hidden = false;
  $("#auth-confirm-password-field").hidden = mode !== "signup";
  $("#auth-submit").textContent = mode === "signup" ? "Create account" : "Sign in";
  $("#auth-mode-toggle").textContent = mode === "signup" ? "Already have an account? Sign in" : "New to InternGrid? Create account";
  $("#auth-error").textContent = "";
  $("#auth-error").hidden = true;
  $("#auth-success").textContent = "";
  $("#auth-success").hidden = true;
  $("#auth-form").reset();
  $("#auth-password").setAttribute("autocomplete", mode === "signup" ? "new-password" : "current-password");
  $$<HTMLInputElement>(".password-input input").forEach((input) => { input.type = "password"; });
  $$<HTMLButtonElement>(".password-visibility").forEach((button) => {
    button.textContent = "Show";
    button.setAttribute("aria-label", "Show password");
  });
}

function openAuthDialog(mode: "signup" | "signin"): void {
  setAuthMode(mode);
  $("#auth-dialog").showModal();
}

function showAuthMessage(message: string, isError: boolean): void {
  const error = $("#auth-error");
  const success = $("#auth-success");
  error.textContent = isError ? message : "";
  error.hidden = !isError;
  success.textContent = isError ? "" : message;
  success.hidden = isError;
}

function authErrorMessage(error: unknown): string {
  const message = formatAuthError(error);
  if (/username[_ ]?(taken|already|exists)|already registered|duplicate/i.test(message)) return "That username is already taken. Choose another one or sign in.";
  if (/invalid[_ ]credentials|invalid login credentials/i.test(message)) return "Invalid username or password.";
  if (/invalid_username/i.test(message)) return "Enter a valid username.";
  if (/invalid_password/i.test(message)) return "Choose a password with at least 8 characters.";
  if (/local_session_expired/i.test(message)) return "Your session expired. Sign in again to continue.";
  if (/google_account_already_linked|local_account_already_linked/i.test(message)) return "That Google account is already linked to another username account.";
  if (/google_sign_in_required/i.test(message)) return "Continue with Google to link your account.";
  return message;
}

async function activateLocalAccount(session: LocalAccountSession): Promise<void> {
  saveLocalAccountSession(session);
  identity = null;
  lastHandledAuthUserId = null;
  workspaceReady = false;
  passportUnlocked.clear();
  workspace = createEmptyWorkspace();
  setSyncStatus("syncing");
  workspace = await synchronizeLocalAccountWorkspace(workspace, session.session_token);
  workspaceReady = true;
  setSyncStatus("synced");
  routeForCurrentState();
}

async function submitAuth(event: SubmitEvent): Promise<void> {
  event.preventDefault();
  if (authPending) return;
  try {
    const username = $("#auth-username").value.trim();
    const password = $("#auth-password").value;
    const confirmPassword = $("#auth-confirm-password").value;
    if (!/^[a-zA-Z0-9._-]{3,24}$/.test(username)) {
      showAuthMessage("Username must be 3–24 characters and use only letters, numbers, dots, underscores, or hyphens.", true);
      $("#auth-username").focus();
      return;
    }
    if (authMode === "signup") {
      if (password.length < 8) {
        showAuthMessage("Choose a password with at least 8 characters.", true);
        $("#auth-password").focus();
        return;
      }
      if (password !== confirmPassword) {
        showAuthMessage("Your passwords don’t match yet.", true);
        $("#auth-confirm-password").focus();
        return;
      }
    }
    if (!password) {
      showAuthMessage("Enter your password to continue.", true);
      return;
    }

    setAuthPending(true);
    showAuthMessage("", false);
    const session = authMode === "signup"
      ? await registerLocalAccount(username, password)
      : await loginLocalAccount(username, password);
    await activateLocalAccount(session);
    $("#auth-dialog").close();
  } catch (error) {
    showAuthMessage(authErrorMessage(error), true);
  } finally {
    setAuthPending(false);
  }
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
  if ((!identity && !activeLocalAccount) || !supabase) {
    setSyncStatus("error");
    showToast("Sign in to save changes to your workspace.", true);
    return;
  }
  window.clearTimeout(syncTimer);
  syncTimer = window.setTimeout(() => {
    syncTimer = undefined;
    void syncWorkspace();
  }, 1200);
}

async function syncWorkspace(): Promise<void> {
  const localAccount = activeLocalAccount;
  const user = identity;
  if ((!localAccount && !user) || !supabase) return;
  if (syncInFlight) return syncInFlight;
  setSyncStatus("syncing");
  syncInFlight = (async () => {
    try {
      if (localAccount) {
        let payload = workspace;
        if (user && localAccount.linked_google_user_id === user.id) {
          payload = await synchronizeWorkspace(payload, user);
        }
        workspace = await synchronizeLocalAccountWorkspace(payload, localAccount.session_token);
      } else if (user) {
        workspace = await synchronizeWorkspace(workspace, user);
      }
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
  document.documentElement.style.setProperty("--brand-secondary", color.secondaryCss);
  document.documentElement.style.setProperty("--brand-secondary-dark", darken(color.secondaryCss, dark ? 0.08 : 0.22));
  document.documentElement.style.setProperty("--brand-secondary-ink", dark
    ? `color-mix(in srgb, ${color.secondaryCss} 60%, white)`
    : darken(color.secondaryCss, 0.3));
  document.documentElement.style.setProperty("--brand-secondary-soft", `color-mix(in srgb, ${color.secondaryCss} ${dark ? 14 : 11}%, ${dark ? "#1a201d" : "#ffffff"})`);
  document.documentElement.style.setProperty("--brand-secondary-pale", `color-mix(in srgb, ${color.secondaryCss} ${dark ? 7 : 6}%, ${dark ? "#121815" : "#f7f8f6"})`);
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

function persistPreferenceUpdate(patch: Partial<Pick<UserProfile, "themeMode" | "accentColor" | "use24HourFormat" | "breakPresets" | "shiftReminderEnabled">>): void {
  const configured = isConfigured();
  workspace.profile = {
    ...workspace.profile,
    ...patch,
    ...(configured ? { updatedAt: new Date().toISOString() } : {}),
  };
  if (configured) scheduleSync();
  else persistWorkspace();
}

function saveBreakPreferences(): void {
  persistPreferenceUpdate({ breakPresets: [...settingsBreakPresets].sort((a, b) => a - b) });
}

function renderAccount(): void {
  const signedIn = hasAccount();
  const googleUser = activeLocalAccount && !isLinkedGoogleUser() ? null : identity;
  const googleName = String(googleUser?.user_metadata.full_name ?? googleUser?.user_metadata.name ?? "").trim();
  const username = activeLocalAccount?.username ??
    String(identity?.user_metadata.username ?? workspace.profile.username ?? "").trim();
  const name = signedIn
    ? workspace.profile.fullName.trim() || username || googleName || identity?.email || "Account"
    : "Sign in to continue";
  const email = activeLocalAccount
    ? activeLocalAccount.linked_google_email ?? ""
    : identity?.email ?? "";
  const googleLinked = activeLocalAccount !== null && isLinkedGoogleUser();
  const accountStatus = syncStatus === "syncing"
    ? "Syncing your workspace…"
    : syncStatus === "synced"
      ? "Workspace synced"
      : syncStatus === "error"
        ? "Sync needs attention"
        : "Not signed in";
  $("#sidebar-name").textContent = String(name);
  $("#top-name").textContent = String(name);
  const avatar = avatarMarkup(String(name));
  $("#sidebar-avatar").innerHTML = avatar;
  $("#top-avatar").innerHTML = avatar;
  $("#sidebar-account-status").textContent = signedIn ? (email || username) : accountStatus;
  $("#top-account-status").textContent = accountStatus;
  $("#account-menu-name").textContent = String(name);
  $("#account-menu-email").textContent = signedIn ? (email || `@${username}`) : "Your account";
  $("#sync-status").className = `sync-status ${syncStatus}`;
  $("#sync-status").innerHTML = `<i></i><span>${escapeHtml(accountStatus)}</span>`;
  $("#account-auth-action").textContent = authPending ? "Connecting…" : "Sign in";
  $("#account-auth-action").disabled = authPending;
  $("#account-auth-action").hidden = signedIn;
  $("#sign-out-action").hidden = !signedIn;
  $("#settings-account-name").textContent = signedIn ? String(name) : "Not signed in";
  $("#settings-account-username").textContent = username ? `@${username}` : "Username not set";
  $("#settings-account-email-label").textContent = email;
  $("#settings-sync-state").className = `sync-status ${syncStatus}`;
  $("#settings-sync-state").innerHTML = `<i></i><span>${escapeHtml(accountStatus)}</span>`;
  const settingsAccountAction = $("#settings-account-action") as HTMLButtonElement;
  settingsAccountAction.textContent = authPending
    ? "Please wait…"
    : activeLocalAccount
      ? googleLinked
        ? "Google account connected"
        : activeLocalAccount.linked_google_user_id ? "Reconnect Google account" : "Connect Google account"
      : "Sign in";
  settingsAccountAction.disabled = authPending || googleLinked;
  settingsAccountAction.hidden = signedIn && !activeLocalAccount;
  $("#settings-sign-out").hidden = !signedIn;
  renderNotificationCenter();
}

function renderNotificationCenter(): void {
  const notifications = [...workspace.notifications]
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
    .slice(0, 20);
  const count = notifications.length;
  const badge = $("#notification-count");
  badge.textContent = count > 9 ? "9+" : String(count);
  badge.hidden = count === 0;
  $("#notification-bell").setAttribute("aria-label", count ? `Notifications, ${count} recent` : "Notifications");
  $("#notification-clear").hidden = count === 0;
  $("#notification-list").innerHTML = notifications.length
    ? notifications.map((notification) => `
      <article class="notification-item ${notification.kind === "milestone" ? "is-milestone" : ""}">
        <span class="notification-icon" aria-hidden="true">${notification.kind === "milestone" ? "✦" : "✓"}</span>
        <div class="notification-copy">
          <strong>${escapeHtml(notification.title)}</strong>
          <p>${escapeHtml(notification.message)}</p>
          <time datetime="${escapeHtml(notification.createdAt)}">${escapeHtml(formatDate(notification.createdAt, { month: "short", day: "numeric" }))} · ${escapeHtml(formatTime(notification.createdAt))}</time>
        </div>
      </article>`).join("")
    : `<div class="notification-empty"><span aria-hidden="true">✦</span><strong>You’re all caught up</strong><p>Shift celebrations and OJT milestones will show up here.</p></div>`;
}

function addWorkspaceNotification(
  kind: WorkspaceNotification["kind"],
  title: string,
  message: string,
  createdAt = new Date().toISOString(),
): void {
  const clearTime = Date.parse(workspace.notificationsClearedAt ?? "");
  const notificationTime = Date.parse(createdAt);
  const safeCreatedAt = Number.isFinite(clearTime) && notificationTime <= clearTime
    ? new Date(clearTime + 1).toISOString()
    : createdAt;
  const notification: WorkspaceNotification = { id: newSyncId(), kind, title, message, createdAt: safeCreatedAt };
  workspace.notifications = [notification, ...workspace.notifications]
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
    .slice(0, 20);
}

function seedReachedMilestones(): boolean {
  const targetMinutes = Math.max(60, workspace.profile.targetHours * 60);
  const reached = new Set(workspace.reachedMilestones);
  for (const percentage of OJT_MILESTONE_PERCENTAGES) {
    if (completedShiftMinutes() >= Math.ceil(targetMinutes * percentage / 100)) reached.add(percentage);
  }
  const updated = [...reached].sort((a, b) => a - b);
  const changed = updated.length !== workspace.reachedMilestones.length ||
    updated.some((percentage, index) => percentage !== workspace.reachedMilestones[index]);
  if (changed) workspace.reachedMilestones = updated;
  return changed;
}

function recordMilestoneCrossings(previousMinutes: number, currentMinutes: number): number[] {
  const targetMinutes = Math.max(60, workspace.profile.targetHours * 60);
  const reached = new Set(workspace.reachedMilestones);
  const newlyReached: number[] = [];
  for (const percentage of OJT_MILESTONE_PERCENTAGES) {
    if (reached.has(percentage)) continue;
    const threshold = Math.ceil(targetMinutes * percentage / 100);
    if (previousMinutes >= threshold) {
      reached.add(percentage);
    } else if (currentMinutes >= threshold) {
      reached.add(percentage);
      newlyReached.push(percentage);
      const total = formatHours(currentMinutes);
      const remaining = formatHours(Math.max(0, targetMinutes - currentMinutes));
      addWorkspaceNotification(
        "milestone",
        `${percentage}% of your OJT goal`,
        `You’ve logged ${total} of ${workspace.profile.targetHours} hours. ${remaining} hours to go.`,
      );
    }
  }
  workspace.reachedMilestones = [...reached].sort((a, b) => a - b);
  return newlyReached;
}

function clearNotifications(): void {
  const latestNotificationTime = workspace.notifications.reduce(
    (latest, notification) => Math.max(latest, Date.parse(notification.createdAt) || 0),
    0,
  );
  const previousClearTime = Date.parse(workspace.notificationsClearedAt ?? "") || 0;
  workspace.notifications = [];
  workspace.notificationsClearedAt = new Date(Math.max(Date.now(), latestNotificationTime + 1, previousClearTime + 1)).toISOString();
  scheduleSync();
  renderNotificationCenter();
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
  const completedMinutes = finished.reduce((sum, shift) => sum + shift.netMinutes, 0);
  const todaysTasks = workspace.tasks.filter((task) => localDateKey(new Date(task.createdAt)) === todayDateKey());
  const company = workspace.profile.companyName.trim();
  const firstName = greetingName(workspace.profile.fullName);
  $("#today-label").textContent = new Intl.DateTimeFormat(undefined, { weekday: "long", month: "long", day: "numeric" }).format(now).toUpperCase();
  $("#dashboard-title").textContent = firstName ? `Good to see you, ${firstName}.` : "Welcome to InternGrid.";
  $("#welcome-copy").textContent = company ? `Your time at ${company}, all in one place.` : "Your OJT hours and daily wins, all in one place.";
  $("#hours-completed").textContent = formatHours(total);
  $("#hours-remaining").textContent = formatHours(Math.max(0, target - total));
  $("#total-hours-completion").textContent = `${percent}%`;
  $("#total-hours-finish-date").textContent = total >= target
    ? "OJT goal complete — well done!"
    : estimatedFinishDate(target - total) ?? "Set workdays and a shift schedule to estimate.";
  $("#shifts-count").textContent = String(finished.length);
  $("#average-hours-per-shift").textContent = formatHours(finished.length ? completedMinutes / finished.length : 0);
  $("#workday-streak").textContent = String(currentWorkdayStreak());
  $("#tasks-count").textContent = String(workspace.tasks.length);
  $("#hours-foot").textContent = total ? `${formatHours(total)} hours toward your goal` : "Your journey starts here";
  const recentTags = [...new Set([...workspace.tasks]
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .map((task) => task.categoryTag.trim())
    .filter(Boolean))].slice(0, 3);
  $("#accomplishment-highlight-tags").innerHTML = recentTags.length
    ? recentTags.map((tag) => `<span class="highlight-tag">${escapeHtml(tag)}</span>`).join("")
    : `<span class="highlight-tags-empty">Your highlights will appear here.</span>`;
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
    : `<div class="empty-state">${emptyIllustration("accomplishments")}<strong>Nothing logged just yet.</strong><p>Capture a task or small win while it is fresh.</p></div>`;
  renderClock();
  renderWeek();
  renderJourney(percent);
  renderPace(total, target);
  renderPassport(total, percent);
  $("#passport-id-name").textContent = workspace.profile.fullName.trim() || "Intern";
  $("#passport-id-company").textContent = company || "Placement not set";
  $("#passport-id-target").textContent = `${workspace.profile.targetHours} hours`;
  $("#passport-id-schedule").textContent = `${formatClockValue(workspace.profile.shiftStart, workspace.profile.use24HourFormat)} – ${formatClockValue(workspace.profile.shiftEnd, workspace.profile.use24HourFormat)}`;
  const stampCount = [
    workspace.shifts.length > 0,
    workspace.shifts.some((shift) => (parseDateTime(shift.timeIn)?.getHours() ?? 24) < 8),
    total >= 6000,
    percent >= 50,
    longestWorkdayStreak() >= 5,
    percent >= 100,
  ].filter(Boolean).length;
  $("#passport-id-stamp-count").textContent = `${stampCount} / 6`;
}

function emptyIllustration(kind: "shifts" | "accomplishments" | "dtr"): string {
  const illustrations: Record<typeof kind, string> = {
    shifts: `<svg class="empty-illustration" viewBox="0 0 84 58" aria-hidden="true"><path d="M12 46h60M18 46V19h48v27M28 19v-7h28v7M28 29h10m8 0h10M28 37h10m8 0h10" /><circle cx="18" cy="12" r="3" /><circle cx="66" cy="12" r="3" /></svg>`,
    accomplishments: `<svg class="empty-illustration" viewBox="0 0 84 58" aria-hidden="true"><path d="M42 8 47 24l16 5-16 5-5 16-5-16-16-5 16-5zM67 8v12m-6-6h12M16 40v10m-5-5h10" /><circle cx="42" cy="29" r="4" /></svg>`,
    dtr: `<svg class="empty-illustration" viewBox="0 0 84 58" aria-hidden="true"><path d="M22 8h30l11 11v31H22zM52 8v12h11M31 28h22M31 35h22M31 42h14" /><circle cx="17" cy="39" r="5" /><path d="m15 39 2 2 4-5" /></svg>`,
  };
  return illustrations[kind];
}

function renderJourney(percent: number): void {
  const track = $<SVGPathElement>("#journey-track-progress");
  const marker = $<SVGCircleElement>("#journey-marker");
  const length = track.getTotalLength();
  const normalized = Math.min(100, Math.max(0, percent));
  track.style.strokeDasharray = String(length);
  track.style.strokeDashoffset = String(length * (1 - normalized / 100));
  const point = track.getPointAtLength(length * normalized / 100);
  marker.setAttribute("cx", String(point.x));
  marker.setAttribute("cy", String(point.y));
  $("#journey-progress-label").textContent = `${normalized}% complete`;
  $("#journey-nodes").innerHTML = [0, 25, 50, 75, 100].map((milestone) => {
    const nodePoint = track.getPointAtLength(length * milestone / 100);
    const reached = normalized >= milestone;
    return `<g class="journey-node${reached ? " reached" : ""}" data-journey-node="${milestone}" role="button" tabindex="0" aria-label="${milestone}% OJT milestone${reached ? ", reached" : ""}">
      <circle cx="${nodePoint.x}" cy="${nodePoint.y}" r="11"></circle>
      <text x="${nodePoint.x}" y="${nodePoint.y + 3}">${milestone}%</text>
    </g>`;
  }).join("");
}

function renderPace(totalMinutes: number, targetMinutes: number): void {
  const remaining = Math.max(0, targetMinutes - totalMinutes);
  const hoursInput = $("#pace-hours") as HTMLInputElement;
  const daysInput = $("#pace-days") as HTMLInputElement;
  hoursInput.value = String(paceHoursPerDay);
  daysInput.value = String(paceDaysPerWeek);
  $("#pace-hours-output").textContent = `${paceHoursPerDay} hrs`;
  $("#pace-days-output").textContent = `${paceDaysPerWeek} ${paceDaysPerWeek === 1 ? "day" : "days"}`;

  const baselineHours = scheduledDailyTargetMinutes(
    workspace.profile.deductLunchBreak ? 60 : defaultShiftBreakMinutes(),
    workspace.profile.deductLunchBreak,
  ) / 60;
  const baselineDaysPerWeek = Math.max(1, workspace.profile.workDays.length);
  const baselineWeeks = baselineHours > 0
    ? Math.ceil(Math.ceil(remaining / (baselineHours * 60)) / baselineDaysPerWeek)
    : 0;
  const paceWeeks = Math.ceil(remaining / (paceHoursPerDay * 60 * paceDaysPerWeek));
  const baselineCalendarDays = baselineWeeks * 7;
  const paceCalendarDays = paceWeeks * 7;
  const delta = baselineCalendarDays - paceCalendarDays;
  const paceFactor = baselineCalendarDays > 0
    ? baselineCalendarDays / Math.max(1, paceCalendarDays)
    : 1.4;
  const paceRatio = remaining === 0 ? 1 : Math.min(1, Math.max(.15, paceFactor / 1.4));
  const dot = $<SVGCircleElement>("#pace-chart-dot");
  const endX = 10 + 260 * paceRatio;
  const endY = 74 - 62 * paceRatio;
  dot.setAttribute("cx", String(endX));
  dot.setAttribute("cy", String(endY));
  $<SVGPathElement>(".pace-chart-line").setAttribute(
    "d",
    `M10 74 C${10 + 35 * paceRatio} 74 ${10 + 50 * paceRatio} ${74 - 14 * paceRatio} ${10 + 95 * paceRatio} ${74 - 16 * paceRatio} S${10 + 190 * paceRatio} ${74 - 40 * paceRatio} ${endX} ${endY}`,
  );
  $("#pace-summary").textContent = remaining === 0
    ? "You’ve reached your OJT goal. Take a moment to celebrate."
    : delta === 0
      ? `At this pace, about ${paceCalendarDays} days to go — right on your saved schedule.`
      : `At this pace, about ${paceCalendarDays} days to go — ${Math.abs(delta)} days ${delta > 0 ? "earlier" : "later"} than your saved schedule.`;
}

function renderPassport(totalMinutes: number, percent: number): void {
  const shifts = workspace.shifts;
  const stamps = [
    { title: "First Shift", unlocked: shifts.length > 0, shape: "first" },
    { title: "Early Bird", unlocked: shifts.some((shift) => (parseDateTime(shift.timeIn)?.getHours() ?? 24) < 8), shape: "bird" },
    { title: "100h Club", unlocked: totalMinutes >= 6000, shape: "hundred" },
    { title: "Halfway Hero", unlocked: percent >= 50, shape: "half" },
    { title: "5-Day Streak", unlocked: longestWorkdayStreak() >= 5, shape: "streak" },
    { title: "OJT Finisher", unlocked: percent >= 100, shape: "finish" },
  ];
  const stampMarkup = stamps.map((stamp) => {
    const newStamp = stamp.unlocked && !passportUnlocked.has(stamp.title);
    if (stamp.unlocked) passportUnlocked.add(stamp.title);
    return `<div class="passport-stamp${stamp.unlocked ? " unlocked" : ""}${newStamp ? " new-stamp" : ""}" aria-label="${stamp.title}${stamp.unlocked ? ", unlocked" : ", locked"}">
    <svg viewBox="0 0 32 32" aria-hidden="true"><path d="${stamp.shape === "first" ? "M16 3 27 9v14l-11 6L5 23V9z M16 9v14M10 15l6 4 6-4" : stamp.shape === "bird" ? "M16 3 19 12l9 4-9 4-3 9-4-9-9-4 9-4z M16 11v10" : stamp.shape === "hundred" ? "M5 8h22v16H5z M10 13h12M10 18h8" : stamp.shape === "half" ? "M16 4 28 16 16 28 4 16z M16 4v24" : stamp.shape === "streak" ? "M16 3 25 8v11l-9 10-9-10V8z M11 17l3 3 7-8" : "M16 3 27 9v14l-11 6L5 23V9z M10 16l4 4 8-9"}"></path></svg>
    <span>${stamp.title}</span><small>${stamp.unlocked ? "Collected" : "Locked"}</small>
  </div>`;
  }).join("");
  $("#passport-stamps").innerHTML = stampMarkup;
}

function taskMarkup(task: TaskEntry): string {
  return `<div class="task-row"><span class="task-mark">✓</span><div class="task-copy"><p>${escapeHtml(task.description)}</p><div class="task-meta"><span class="task-category">${escapeHtml(task.categoryTag)}</span><span>${escapeHtml(formatTime(task.createdAt))}</span></div></div>${task.photoDataUrl ? `<button type="button" class="task-photo-thumb" data-view-photo="${escapeHtml(task.syncId)}" aria-label="View accomplishment photo"><img src="${escapeHtml(task.photoDataUrl)}" alt=""></button>` : ""}<div class="entry-actions"><button type="button" class="entry-action" data-edit-task="${escapeHtml(task.syncId)}" aria-label="Edit accomplishment">Edit</button><button type="button" class="entry-action entry-action-remove" data-delete-task="${escapeHtml(task.syncId)}" aria-label="Delete accomplishment">Delete</button></div></div>`;
}

function renderClock(): void {
  const shift = activeShift();
  const defaultBreak = defaultShiftBreakMinutes();
  $("#break-select").innerHTML = breakOptionsMarkup(shift?.breakMins ?? defaultBreak);
  $("#break-select").value = String(shift?.breakMins ?? defaultBreak);
  $("#work-mode").value = normalizedWorkMode(shift?.workMode ?? workspace.profile.workMode);
  $("#live-pill").classList.toggle("is-live", Boolean(shift));
  $("#live-pill").innerHTML = shift ? "<i></i> In progress" : "<i></i> Ready";
  $("#clock-status").textContent = shift ? "SHIFT IN PROGRESS" : "READY WHEN YOU ARE";
  $("#clock-title").textContent = shift ? elapsedTimer(shift) : "Start your workday";
  $("#clock-button-label").textContent = shift ? "Clock out" : "Clock in";
  $("#clock-button-symbol").textContent = shift ? "↙" : "↗";
  $("#clock-button").classList.toggle("is-clocked-in", Boolean(shift));
  $("#clock-live-strip").hidden = !shift;
  $("#shift-vibes").hidden = !shift;
  $("#clock-live-timer").textContent = shift ? elapsedTimer(shift) : "00:00:00";
  const earnedToday = workspace.shifts
    .filter((entry) => entry.date === todayDateKey())
    .reduce((sum, entry) => sum + (entry.status === "active" ? netShiftMinutes(entry) : entry.netMinutes), 0);
  $("#clock-hours-today").textContent = formatHours(earnedToday);
  const timelineMarker = $<HTMLElement>("#shift-timeline-marker");
  timelineMarker.hidden = !shift;
  const timelineStart = clockMinutes(workspace.profile.shiftStart);
  const timelineEnd = clockMinutes(workspace.profile.shiftEnd);
  const lunchStart = Math.max(timelineStart, 12 * 60);
  const lunchEnd = Math.min(timelineEnd, 13 * 60);
  const morningMinutes = Math.max(0, lunchStart - timelineStart);
  const lunchMinutes = Math.max(0, lunchEnd - lunchStart);
  const afternoonMinutes = Math.max(0, timelineEnd - Math.max(timelineStart, 13 * 60));
  const lunchBlock = $<HTMLElement>(".timeline-lunch");
  lunchBlock.hidden = lunchMinutes === 0;
  const lunchLabel = $<HTMLElement>("#shift-timeline-lunch-label");
  lunchLabel.hidden = lunchMinutes === 0;
  $<HTMLElement>(".shift-timeline-track").style.gridTemplateColumns = lunchMinutes
    ? `${morningMinutes}fr ${lunchMinutes}fr ${afternoonMinutes}fr`
    : `${Math.max(1, morningMinutes)}fr ${Math.max(1, afternoonMinutes)}fr`;
  $("#shift-timeline-start-label").textContent = formatClockValue(workspace.profile.shiftStart, workspace.profile.use24HourFormat);
  $("#shift-timeline-end-label").textContent = formatClockValue(workspace.profile.shiftEnd, workspace.profile.use24HourFormat);
  lunchLabel.textContent = `${formatClockValue("12:00", workspace.profile.use24HourFormat)}–${formatClockValue("13:00", workspace.profile.use24HourFormat)} · Lunch`;
  $(".shift-timeline").setAttribute(
    "aria-label",
    `Usual shift timeline from ${formatClockValue(workspace.profile.shiftStart, workspace.profile.use24HourFormat)} to ${formatClockValue(workspace.profile.shiftEnd, workspace.profile.use24HourFormat)}${lunchMinutes ? ", with lunch from noon to one PM" : ""}`,
  );
  if (shift) {
    const now = new Date();
    const minutes = now.getHours() * 60 + now.getMinutes();
    const progress = Math.min(100, Math.max(0, (minutes - timelineStart) / Math.max(1, timelineEnd - timelineStart) * 100));
    timelineMarker.style.left = `${progress}%`;
    timelineMarker.setAttribute("aria-label", `Current time ${formatTime(now.toISOString())}`);
  }
  $$<HTMLButtonElement>("[data-shift-vibe]").forEach((button) => {
    const selected = Boolean(shift && button.dataset.shiftVibe === shift.vibe);
    button.classList.toggle("selected", selected);
    button.setAttribute("aria-pressed", String(selected));
  });
  $("#clock-note").textContent = shift
    ? `Clocked in at ${formatTime(shift.timeIn)} · ${workModeLabel(shift.workMode)}`
    : workspace.profile.deductLunchBreak
      ? "The default 1-hour lunch is deducted after shifts pass 5 hours."
      : "No default lunch deduction. Choose a break above if needed.";
  $("#clock-note").classList.toggle("active-note", Boolean(shift));
  if (shift) maybeSendDailyTargetReminder(shift);
}

function defaultShiftBreakMinutes(): number {
  return workspace.profile.deductLunchBreak
    ? 60
    : workspace.profile.defaultBreakMins === 60 ? 0 : workspace.profile.defaultBreakMins;
}

function scheduledDailyTargetMinutes(breakMins: number, autoLunchDeduction = false): number {
  const scheduledMinutes = clockMinutes(workspace.profile.shiftEnd) - clockMinutes(workspace.profile.shiftStart);
  const effectiveBreak = autoLunchDeduction && scheduledMinutes <= 5 * 60 ? 0 : breakMins;
  return Math.max(0, scheduledMinutes - Math.max(0, effectiveBreak));
}

function estimatedFinishDate(remainingMinutes: number): string | null {
  const dailyMinutes = scheduledDailyTargetMinutes(
    workspace.profile.deductLunchBreak ? 60 : defaultShiftBreakMinutes(),
    workspace.profile.deductLunchBreak,
  );
  if (dailyMinutes <= 0 || !workspace.profile.workDays.length) return null;
  let remaining = remainingMinutes;
  const date = parseLocalDate(todayDateKey());
  if (!date) return null;
  for (let offset = 0; offset < 36_500; offset += 1) {
    const weekday = date.getDay() || 7;
    if (workspace.profile.workDays.includes(weekday)) {
      remaining -= dailyMinutes;
      if (remaining <= 0) {
        return new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric" }).format(date);
      }
    }
    date.setDate(date.getDate() + 1);
  }
  return null;
}

function currentWorkdayStreak(): number {
  const loggedDates = new Set(workspace.shifts.map((shift) => shift.date));
  const date = parseLocalDate(todayDateKey());
  if (!date) return 0;
  const todayIsWorkday = workspace.profile.workDays.includes(date.getDay() || 7);
  if (todayIsWorkday && !loggedDates.has(todayDateKey())) date.setDate(date.getDate() - 1);
  let streak = 0;
  for (let checked = 0; checked < 366; checked += 1) {
    if (workspace.profile.workDays.includes(date.getDay() || 7)) {
      if (!loggedDates.has(localDateKey(date))) break;
      streak += 1;
    }
    date.setDate(date.getDate() - 1);
  }
  return streak;
}

function longestWorkdayStreak(): number {
  const loggedDates = new Set(workspace.shifts.map((shift) => shift.date));
  const dates = [...loggedDates].sort();
  const firstDate = dates[0] ? parseLocalDate(dates[0]) : null;
  const lastDate = dates[dates.length - 1] ? parseLocalDate(dates[dates.length - 1]!) : null;
  if (!firstDate || !lastDate) return 0;
  let longest = 0;
  let streak = 0;
  for (const date = new Date(firstDate); date <= lastDate; date.setDate(date.getDate() + 1)) {
    if (!workspace.profile.workDays.includes(date.getDay() || 7)) continue;
    if (loggedDates.has(localDateKey(date))) {
      streak += 1;
      longest = Math.max(longest, streak);
    } else {
      streak = 0;
    }
  }
  return longest;
}

function maybeSendDailyTargetReminder(shift: ShiftLog): void {
  if (!workspace.profile.shiftReminderEnabled || shift.reminderSentAt) return;
  if (!("Notification" in window) || Notification.permission !== "granted") {
    const status = $("#shift-reminder-status");
    if (status) status.textContent = "This workspace has the reminder enabled, but browser notifications are unavailable or blocked here.";
    if (reminderPermissionNoticeShiftId !== shift.syncId) {
      reminderPermissionNoticeShiftId = shift.syncId;
      showToast("Your shift reminder is enabled, but this browser isn’t allowing notifications.", true);
    }
    return;
  }
  const targetMinutes = scheduledDailyTargetMinutes(shift.breakMins, shift.autoLunchDeduction);
  if (targetMinutes <= 0 || netShiftMinutes(shift) < targetMinutes) return;
  const notificationTime = new Date().toISOString();
  try {
    new Notification("Daily OJT target reached", {
      body: `You’ve reached your scheduled ${durationLabel(targetMinutes)} target for today. Great work!`,
      icon: "/favicon.svg",
      tag: `interngrid-shift-target-${shift.syncId}`,
    });
    shift.reminderSentAt = notificationTime;
  } catch (error) {
    shift.reminderSentAt = notificationTime;
    showToast(`Could not show the shift reminder: ${error instanceof Error ? error.message : String(error)}`, true);
  }
  shift.updatedAt = notificationTime;
  scheduleSync();
}

function setClockConfirmationDetails(rows: Array<[string, string]>): void {
  $("#clock-confirm-details").innerHTML = rows.map(([label, value]) =>
    `<div class="clock-confirm-row"><span>${escapeHtml(label)}</span><strong>${escapeHtml(value)}</strong></div>`,
  ).join("");
}

function activateClockAction(): void {
  if (activeShift()) openClockOutConfirmation();
  else openClockInConfirmation();
}

function resetClockCharge(): void {
  window.clearTimeout(clockHoldTimer);
  clockHoldTimer = undefined;
  $("#clock-button").classList.remove("is-charging");
}

function triggerClockRipple(): void {
  const button = $("#clock-button");
  button.classList.remove("is-rippling");
  void button.offsetWidth;
  button.classList.add("is-rippling");
  window.setTimeout(() => button.classList.remove("is-rippling"), 650);
}

function saveShiftVibe(vibe: string): void {
  const shift = activeShift();
  if (!shift || !isShiftVibe(vibe)) return;
  shift.vibe = vibe;
  shift.updatedAt = new Date().toISOString();
  scheduleSync();
  renderClock();
}

function openCommandPalette(): void {
  if ($("#workspace-shell").hidden) return;
  $("#command-palette").showModal();
  const input = $("#command-filter") as HTMLInputElement;
  input.value = "";
  filterCommandPalette("");
  input.focus();
}

function filterCommandPalette(query: string): void {
  const normalized = query.trim().toLowerCase();
  $$<HTMLButtonElement>("[data-command]").forEach((button) => {
    button.hidden = Boolean(normalized) && !button.textContent?.toLowerCase().includes(normalized);
  });
}

function runCommand(command: string): void {
  $("#command-palette").close();
  if (command === "clock") {
    activateClockAction();
  } else if (command === "accomplishment") {
    openTaskDialog();
  } else if (command === "theme") {
    const currentIndex = ACCENTS.findIndex((accent) => accent.value === workspace.profile.accentColor);
    selectedAccent = ACCENTS[(currentIndex + 1) % ACCENTS.length]!.value;
    persistPreferenceUpdate({ accentColor: selectedAccent });
    applyTheme();
    renderAccentSwatches("profile-accent-swatches");
    showToast(`Accent theme switched to ${ACCENTS.find((accent) => accent.value === selectedAccent)?.name ?? "the next theme"}.`);
  } else if (command === "pdf") {
    showView("reports");
    void downloadPdf();
  }
}

function openClockInConfirmation(): void {
  if (!workspace.profile.companyName.trim()) {
    showToast("Add your OJT company before clocking in.", true);
    return;
  }
  const now = new Date();
  $("#clock-confirm-title").textContent = "Do you want to clock in?";
  $("#clock-confirm-description").textContent = "Take a moment to check your shift details before starting.";
  setClockConfirmationDetails([
    ["Current time", formatTime(now.toISOString())],
    ["Work mode", workModeLabel($("#work-mode").value)],
    ["Break setting", `${$("#break-select").value} minutes`],
  ]);
  $("#clock-confirm-yes").textContent = "Yes, clock in";
  $("#clock-confirm-dialog").showModal();
}

function openClockOutConfirmation(): void {
  const shift = activeShift();
  if (!shift) return;
  const now = new Date();
  const creditedMinutes = netShiftMinutes(shift, now.getTime());
  const deductedMinutes = deductedBreakMinutes(shift, now.getTime());
  $("#clock-confirm-title").textContent = "Do you want to clock out?";
  $("#clock-confirm-description").textContent = "Review the time you’re about to save for this shift.";
  setClockConfirmationDetails([
    ["Clocked in", formatTime(shift.timeIn)],
    ["Current time", formatTime(now.toISOString())],
    ["Break deducted", durationLabel(deductedMinutes)],
    ["Break setting", durationLabel(shift.breakMins)],
    ["Net credited", `${formatHours(creditedMinutes)} hrs · ${durationLabel(creditedMinutes)}`],
  ]);
  $("#clock-confirm-yes").textContent = "Yes, clock out";
  $("#clock-confirm-dialog").showModal();
}

function elapsedTimer(shift: ShiftLog): string {
  const startedAt = parseDateTime(shift.timeIn)?.getTime();
  const seconds = startedAt === undefined ? 0 : Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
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
    return `<div class="history-row"><span class="history-row-icon">${ongoing ? "◷" : "✓"}</span><div class="history-row-copy"><strong>${escapeHtml(formatDate(shift.date))}${ongoing ? " · In progress" : ""}</strong><small>${escapeHtml(formatTime(shift.timeIn))} – ${ongoing ? "Now" : escapeHtml(formatTime(shift.timeOut))} · ${ongoing ? deductedBreakMinutes(shift) : loggedBreakMinutes(shift)} min break · ${workModeLabel(shift.workMode)}${shift.vibe ? ` · ${escapeHtml(shift.vibe)}` : ""}</small></div><span class="hours-tag">${durationLabel(ongoing ? netShiftMinutes(shift) : shift.netMinutes)}</span>${ongoing ? "" : `<div class="entry-actions"><button type="button" class="entry-action" data-edit-shift="${escapeHtml(shift.syncId)}" aria-label="Edit shift">Edit</button><button type="button" class="entry-action entry-action-remove" data-delete-shift="${escapeHtml(shift.syncId)}" aria-label="Delete shift">Delete</button></div>`}</div>`;
  }).join("") : `<div class="empty-state">${emptyIllustration("shifts")}<strong>No shifts recorded yet.</strong><p>Clock in from your overview, or log a past shift.</p></div>`;
  $("#history-tasks").innerHTML = tasks.length ? tasks.map((task) => `<div class="history-row"><span class="history-row-icon">✳</span><div class="history-row-copy"><strong>${escapeHtml(task.description)}</strong><small>${escapeHtml(formatDate(task.createdAt))} · ${escapeHtml(task.categoryTag)}</small></div>${task.photoDataUrl ? `<button type="button" class="task-photo-thumb" data-view-photo="${escapeHtml(task.syncId)}" aria-label="View accomplishment photo"><img src="${escapeHtml(task.photoDataUrl)}" alt=""></button>` : ""}<div class="entry-actions"><button type="button" class="entry-action" data-edit-task="${escapeHtml(task.syncId)}" aria-label="Edit accomplishment">Edit</button><button type="button" class="entry-action entry-action-remove" data-delete-task="${escapeHtml(task.syncId)}" aria-label="Delete accomplishment">Delete</button></div></div>`).join("") : `<div class="empty-state">${emptyIllustration("accomplishments")}<strong>No accomplishments yet.</strong><p>Add a note about work you have done or a skill you have learned.</p></div>`;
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
    ? "Answer four quick profile questions. Set your schedule and OJT goal in Settings later."
    : "Browse the MOA partner directory and add placement details—or choose later.";
  $$(".setup-step").forEach((section) => section.classList.toggle("active", section.dataset.setupStep === setupStep));
  if (setupStep === "profile") {
    $("#setup-full-name").value = profile.fullName;
    $("#setup-student-id").value = profile.studentId;
    $("#setup-school").value = profile.schoolName;
    $("#setup-course").value = profile.course;
  } else {
    populateCompanyFilters("setup");
    renderSetupCompanies();
  }
}

function renderWorkdayOptions(): void {
  const days = settingsWorkDays;
  const presets = [
    { name: "Weekdays", values: [1, 2, 3, 4, 5] },
    { name: "Mon–Sat", values: [1, 2, 3, 4, 5, 6] },
    { name: "Every day", values: [1, 2, 3, 4, 5, 6, 7] },
  ];
  $("#settings-workday-presets").innerHTML = presets.map((preset) => `<button type="button" class="quick-chip${preset.values.every((day) => days.has(day)) && preset.values.length === days.size ? " selected" : ""}" data-workday-preset="${preset.name}">${preset.name}</button>`).join("");
  $("#settings-weekday-toggles").innerHTML = WEEKDAY_LABELS.map((label, index) => `<button type="button" class="weekday-toggle${days.has(index + 1) ? " selected" : ""}" data-weekday="${index + 1}">${label}</button>`).join("");
}

function renderBreakOptions(): void {
  const selected = settingsBreakPresets;
  $("#settings-break-presets").innerHTML = [0, 15, 30, 45, 60, 90, ...[...selected].filter((value) => ![0, 15, 30, 45, 60, 90].includes(value))].sort((a, b) => a - b).map((minutes) => `<button type="button" class="break-chip${selected.has(minutes) ? " selected" : ""}" data-break-preset="${minutes}">${minutes === 0 ? "0m" : `${minutes}m`}${minutes > 90 ? `<span data-remove-break="${minutes}" aria-label="Remove ${minutes} minute break">×</span>` : ""}</button>`).join("");
}

function renderAccentSwatches(containerId: string): void {
  $(`#${containerId}`).innerHTML = ACCENTS.map((accent) => `<button type="button" class="accent-swatch${selectedAccent === accent.value ? " selected" : ""}" data-accent="${accent.value}" title="${accent.name}" aria-label="${accent.name}" aria-pressed="${selectedAccent === accent.value}" style="--swatch:${accent.css}"><span>✓</span></button>`).join("");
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
  $("#profile-username").value = activeLocalAccount?.username ??
    String(identity?.user_metadata.username ?? profile.username ?? "");
  $("#profile-name").value = profile.fullName;
  $("#profile-student-id").value = profile.studentId;
  $("#profile-school").value = profile.schoolName;
  $("#profile-course").value = profile.course;
  $("#profile-avatar-preview").innerHTML = avatarMarkup(profile.fullName);
  $("#remove-profile-avatar").hidden = !profile.avatarDataUrl;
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
  renderWorkdayOptions();
  renderBreakOptions();
  renderAccentSwatches("profile-accent-swatches");
  $("#profile-break").innerHTML = breakOptionsMarkup(profile.defaultBreakMins);
  $("#profile-break").value = String(profile.defaultBreakMins);
  $("#profile-lunch-deduction").checked = profile.deductLunchBreak;
  $("#shift-reminder-enabled").checked = profile.shiftReminderEnabled;
  renderShiftReminderStatus();
  $$<HTMLInputElement>('input[name="profile-time-format"]').forEach((input) => { input.checked = (input.value === "24") === profile.use24HourFormat; });
  $("#settings-storage-note").textContent = activeLocalAccount
    ? `Signed in as @${activeLocalAccount.username}. Workspace updates sync to your private local-account workspace${activeLocalAccount.linked_google_email ? " and linked Google account" : ""}.`
    : identity
      ? `Signed in as @${String(identity.user_metadata.username ?? profile.username)}. Workspace updates sync to your private Supabase workspace.`
      : "Sign in to access your private cloud workspace.";
  setSettingsTab(settingsTab);
}

function renderShiftReminderStatus(): void {
  const status = $("#shift-reminder-status");
  if (!("Notification" in window)) {
    status.textContent = workspace.profile.shiftReminderEnabled
      ? "Enabled in this workspace, but this browser does not support desktop notifications."
      : "This browser does not support desktop notifications.";
    return;
  }
  if (workspace.profile.shiftReminderEnabled) {
    status.textContent = Notification.permission === "granted"
      ? `Enabled · alerts when your scheduled ${durationLabel(scheduledDailyTargetMinutes(workspace.profile.deductLunchBreak ? 60 : defaultShiftBreakMinutes(), workspace.profile.deductLunchBreak))} net target is reached.`
      : Notification.permission === "denied"
        ? "Enabled in this workspace, but notifications are blocked here. Allow them in browser settings to receive reminders."
        : "Enabled in this workspace. Turn it off and on here to request browser permission.";
  } else if (Notification.permission === "denied") {
    status.textContent = "Notifications are blocked in browser settings. Allow them there before enabling this reminder.";
  } else if (Notification.permission === "granted") {
    status.textContent = "Browser permission is allowed; the reminder is currently off.";
  } else {
    status.textContent = "Off · your browser will ask for permission only when you turn this on.";
  }
}

async function updateShiftReminder(enabled: boolean): Promise<void> {
  const checkbox = $("#shift-reminder-enabled");
  if (!enabled) {
    persistPreferenceUpdate({ shiftReminderEnabled: false });
    renderShiftReminderStatus();
    showToast("Daily shift reminder turned off.");
    return;
  }
  if (!("Notification" in window)) {
    checkbox.checked = false;
    showToast("This browser does not support notifications.", true);
    renderShiftReminderStatus();
    return;
  }
  if (Notification.permission === "denied") {
    checkbox.checked = false;
    showToast("Notifications are blocked. Allow them in browser settings, then try again.", true);
    renderShiftReminderStatus();
    return;
  }
  checkbox.disabled = true;
  try {
    const permission = Notification.permission === "granted"
      ? "granted"
      : await Notification.requestPermission();
    if (permission !== "granted") {
      checkbox.checked = false;
      showToast("Notification permission wasn’t granted. The reminder remains off.", true);
      return;
    }
    persistPreferenceUpdate({ shiftReminderEnabled: true });
    checkbox.checked = true;
    showToast("Daily shift reminder enabled.");
  } catch (error) {
    checkbox.checked = false;
    showToast(`Could not enable the shift reminder: ${error instanceof Error ? error.message : String(error)}`, true);
  } finally {
    checkbox.disabled = false;
    renderShiftReminderStatus();
  }
}

function setSettingsTab(tab: SettingsTab, moveFocus = false): void {
  settingsTab = tab;
  $$<HTMLButtonElement>("[data-settings-tab]").forEach((button) => {
    const selected = button.dataset.settingsTab === tab;
    button.classList.toggle("active", selected);
    button.setAttribute("aria-selected", String(selected));
    button.tabIndex = selected ? 0 : -1;
    if (selected && moveFocus) button.focus();
  });
  $$<HTMLElement>("[data-settings-panel]").forEach((panel) => {
    panel.hidden = panel.dataset.settingsPanel !== tab;
  });
}

function handleSettingsTabKeydown(event: KeyboardEvent): void {
  if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
  event.preventDefault();
  const tabs: SettingsTab[] = ["profile", "ojt", "appearance", "account"];
  const currentIndex = tabs.indexOf(settingsTab);
  const nextIndex = event.key === "Home"
    ? 0
    : event.key === "End"
      ? tabs.length - 1
      : (currentIndex + (event.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length;
  setSettingsTab(tabs[nextIndex]!, true);
}

function renderReport(): void {
  const data = reportData();
  const { shifts, tasks, minutes } = data;
  $("#report-range-error").hidden = data.valid;
  $("#report-name").textContent = workspace.profile.fullName || workspace.profile.username || "Intern";
  $("#report-company").textContent = [
    workspace.profile.companyName || "OJT placement not set",
    workspace.profile.supervisorName && `Supervisor: ${workspace.profile.supervisorName}`,
  ].filter(Boolean).join(" · ");
  $("#report-avatar").innerHTML = avatarMarkup(workspace.profile.fullName);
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
    : shifts.length ? shifts.map((shift) => `<tr><td>${escapeHtml(formatDate(shift.date))}</td><td>${escapeHtml(formatTime(shift.timeIn))}</td><td>${escapeHtml(formatTime(shift.timeOut))}</td><td>${loggedBreakMinutes(shift)} min</td><td>${formatHours(shift.netMinutes)}</td></tr>`).join("") : "";
  $("#report-empty-state").hidden = !data.valid || shifts.length > 0;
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
    ...shifts.map((shift) => [formatDate(shift.date), formatTime(shift.timeIn), formatTime(shift.timeOut), loggedBreakMinutes(shift), formatHours(shift.netMinutes)]),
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
      `Intern: ${profile.fullName || profile.username || "Intern"}`,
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
        ? shifts.map((shift) => [formatDate(shift.date), formatTime(shift.timeIn), formatTime(shift.timeOut), `${loggedBreakMinutes(shift)} min`, formatHours(shift.netMinutes)])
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

function applyTimeInputLocale(use24Hour = workspace.profile.use24HourFormat): void {
  const locale = use24Hour ? "en-GB" : "en-US";
  $$<HTMLInputElement>('input[type="time"]').forEach((input) => { input.lang = locale; });
}

function renderLandingPreview(): void {
  const previewCard = $("#landing-preview-card");
  const accent = ACCENTS.find((entry) => entry.value === landingAccent) ?? ACCENTS[0];
  previewCard.style.setProperty("--landing-accent", accent.css);
  $("#landing-goal-pills").innerHTML = [300, 486, 600].map((hours) =>
    `<button type="button" class="landing-goal-pill${landingTargetHours === hours ? " selected" : ""}" data-landing-hours="${hours}" aria-pressed="${landingTargetHours === hours}">${hours} hrs</button>`,
  ).join("");
  $("#landing-theme-swatches").innerHTML = ACCENTS.map((entry) =>
    `<button type="button" class="landing-theme-swatch${entry.value === landingAccent ? " selected" : ""}" data-landing-accent="${entry.value}" style="--swatch:${entry.css}" aria-label="${entry.name} accent theme" title="${entry.name}" aria-pressed="${entry.value === landingAccent}"></button>`,
  ).join("");
  $$<HTMLButtonElement>("[data-landing-format]").forEach((button) => {
    const selected = (button.dataset.landingFormat === "24") === landingUses24Hour;
    button.classList.toggle("selected", selected);
    button.setAttribute("aria-pressed", String(selected));
  });
  const netMinutes = Math.max(0, clockMinutes("17:00") - clockMinutes("08:00") - 60);
  const netHours = netMinutes / 60;
  const remaining = Math.max(0, landingTargetHours - landingHoursDone);
  const workdays = netMinutes > 0 ? Math.ceil(remaining * 60 / netMinutes) : 0;
  const percent = Math.min(100, Math.round(landingHoursDone / landingTargetHours * 100));
  $("#landing-progress-ring").style.background = `conic-gradient(var(--landing-accent) ${percent}%, var(--progress-track) ${percent}% 100%)`;
  $("#landing-progress-percent").textContent = `${percent}%`;
  $("#landing-hours-completed").textContent = landingHoursDone.toFixed(1);
  $("#landing-hours-target").textContent = String(landingTargetHours);
  const scrubber = $("#landing-hours-scrubber") as HTMLInputElement;
  scrubber.value = String(landingHoursDone);
  $("#landing-hours-output").textContent = `${landingHoursDone} hrs`;
  $("#landing-shift-preview").textContent = `${formatClockValue("08:00", landingUses24Hour)} – ${formatClockValue("17:00", landingUses24Hour)} · ${netHours.toFixed(1)} net hrs`;
  $("#landing-projection").textContent = remaining > 0 ? `About ${workdays} workdays to goal` : "Goal reached — you're all set";
  const unlocked = [
    { title: "First Shift", reached: landingHoursDone > 0 },
    { title: "100h Club", reached: landingHoursDone >= 100 },
    { title: "Halfway Hero", reached: percent >= 50 },
    { title: "OJT Finisher", reached: percent >= 100 },
  ];
  $("#landing-milestones").innerHTML = unlocked.map((badge) =>
    `<span class="landing-milestone${badge.reached ? " unlocked" : ""}" aria-label="${badge.title}${badge.reached ? " unlocked" : " locked"}">${badge.reached ? "✦" : "○"} ${badge.title}</span>`,
  ).join("");
  const finishDate = new Date();
  for (let day = 0; day < workdays; ) {
    finishDate.setDate(finishDate.getDate() + 1);
    if (finishDate.getDay() !== 0 && finishDate.getDay() !== 6) day += 1;
  }
  $("#landing-finish-date").textContent = remaining > 0
    ? `Estimated finish · ${new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric" }).format(finishDate)}`
    : "Estimated finish · Goal reached";
}

function updateProfileAndContinue(): void {
  const name = $("#setup-full-name").value.trim();
  if (!name) {
    $("#setup-full-name").focus();
    showToast("Add your full name to continue.", true);
    return;
  }
  const now = new Date().toISOString();
  workspace.profile = {
    ...workspace.profile,
    username: activeLocalAccount?.username ??
      String(identity?.user_metadata.username ?? workspace.profile.username ?? ""),
    fullName: name,
    studentId: $("#setup-student-id").value.trim(),
    schoolName: $("#setup-school").value.trim(),
    course: $("#setup-course").value.trim(),
    updatedAt: now,
  };
  if (!persistWorkspace()) return;
  if (hasAccount()) void syncWorkspace();
  setupStep = "company";
  renderSetup();
}

function completeSetupWithoutPlacement(): void {
  workspace.profile = { ...workspace.profile, updatedAt: workspace.profile.updatedAt ?? new Date().toISOString() };
  if (!persistWorkspace()) return;
  if (hasAccount()) void syncWorkspace();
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
  showPlacementConfirmation(company.name);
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
    deductLunchBreak: $("#profile-lunch-deduction").checked,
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
  $("#past-shift-break").innerHTML = breakOptionsMarkup(shift?.breakMins ?? defaultShiftBreakMinutes());
  $("#past-shift-break").value = String(shift?.breakMins ?? defaultShiftBreakMinutes());
  $("#past-shift-custom-break").value = "";
  $("#shift-form-error").hidden = true;
  renderShiftEstimate();
  $("#shift-dialog").showModal();
}

function savePastShift(event: SubmitEvent): void {
  event.preventDefault();
  try {
    const wasEditing = Boolean(editingShiftId);
    const previousMinutes = completedShiftMinutes();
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
    const currentMinutes = completedShiftMinutes();
    const milestones = recordMilestoneCrossings(previousMinutes, currentMinutes);
    scheduleSync();
    $("#shift-dialog").close();
    renderWorkspace();
    showToast(milestones.length
      ? `OJT milestone reached: ${milestones.map((percentage) => `${percentage}%`).join(", ")}.`
      : `${wasEditing ? "Shift updated" : "Shift saved"} · ${durationLabel(shift.netMinutes)} recorded.`);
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

async function compressedPhotoData(
  file: File,
  maxDimension = 1200,
  maxBytes = MAX_COMPRESSED_PHOTO_BYTES,
): Promise<string> {
  if (!file.type.startsWith("image/")) throw new Error("Choose an image file.");
  if (file.size > MAX_SOURCE_PHOTO_BYTES) throw new Error("Choose an image smaller than 10 MB.");
  const objectUrl = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = objectUrl;
    await image.decode();
    const scale = Math.min(1, maxDimension / Math.max(image.naturalWidth, image.naturalHeight));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    const context = canvas.getContext("2d");
    if (!context) throw new Error("This browser could not prepare the selected photo.");
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((result) => result ? resolve(result) : reject(new Error("This browser could not compress the selected photo.")), "image/webp", 0.78);
    });
    if (blob.size > maxBytes) throw new Error("That photo is still too large after compression. Choose a smaller image.");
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

async function setProfileAvatar(file: File): Promise<void> {
  try {
    const avatarDataUrl = await compressedPhotoData(file, 256, MAX_COMPRESSED_AVATAR_BYTES);
    workspace.profile = {
      ...workspace.profile,
      avatarDataUrl,
      updatedAt: new Date().toISOString(),
    };
    scheduleSync();
    renderWorkspace();
    showToast("Your profile photo has been updated.");
  } catch (error) {
    showToast(error instanceof Error ? error.message : String(error), true);
  } finally {
    $("#profile-avatar-file").value = "";
  }
}

function removeProfileAvatar(): void {
  if (!workspace.profile.avatarDataUrl) return;
  workspace.profile = {
    ...workspace.profile,
    avatarDataUrl: null,
    updatedAt: new Date().toISOString(),
  };
  scheduleSync();
  renderWorkspace();
  showToast("Your profile photo has been removed.");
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
  if (!workspace.profile.companyName.trim()) {
    showToast("Add your OJT company before clocking in.", true);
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
    autoLunchDeduction: workspace.profile.deductLunchBreak && Number($("#break-select").value) === 60,
    syncId: newSyncId(),
    updatedAt: now.toISOString(),
  };
  workspace.shifts.push(shift);
  workspace.profile.workMode = shift.workMode;
  scheduleSync();
  renderWorkspace();
  showToast(ENCOURAGEMENTS[Math.floor(Math.random() * ENCOURAGEMENTS.length)]!);
}

function endShift(): void {
  const shift = activeShift();
  if (!shift) return;
  const previousMinutes = completedShiftMinutes();
  const timeOut = new Date();
  shift.timeOut = timeOut.toISOString();
  shift.status = "completed";
  shift.netMinutes = netShiftMinutes({ ...shift, status: "completed" });
  shift.updatedAt = timeOut.toISOString();
  const totalMinutes = completedShiftMinutes();
  const targetMinutes = Math.max(60, workspace.profile.targetHours * 60);
  const remainingMinutes = Math.max(0, targetMinutes - totalMinutes);
  const milestones = recordMilestoneCrossings(previousMinutes, totalMinutes);
  addWorkspaceNotification(
    "shift-completed",
    "Duty completed",
    `You logged ${durationLabel(shift.netMinutes)}. Total: ${formatHours(totalMinutes)} of ${workspace.profile.targetHours} hours, with ${formatHours(remainingMinutes)} remaining.`,
    timeOut.toISOString(),
  );
  scheduleSync();
  renderWorkspace();
  const milestoneMessage = milestones.length
    ? ` You also reached ${milestones.map((percentage) => `${percentage}%`).join(" and ")} of your goal!`
    : "";
  showToast(`Great work today! ${durationLabel(shift.netMinutes)} credited · ${formatHours(remainingMinutes)} hours to go.${milestoneMessage}`);
}

function routeForCurrentState(): void {
  if (!hasAccount()) {
    setScreen("landing");
    return;
  }
  if (!workspaceReady) {
    setScreen("landing");
    return;
  }
  if (!isConfigured()) {
    setupStep = "profile";
    setScreen("setup");
    return;
  }
  setScreen("workspace");
  showView("dashboard");
}

async function handleLocalAccountAuthSession(session: Session | null): Promise<void> {
  const account = activeLocalAccount;
  if (!account) return;
  const user = session?.user ?? null;
  const pendingLink = pendingGoogleLinkAccountId() === account.account_id;
  const userId = user?.id ?? null;
  const workspaceWasReady = workspaceReady;

  if (userId === lastHandledAuthUserId && authSessionWork) {
    await authSessionWork;
    routeForCurrentState();
    return;
  }
  if (userId === lastHandledAuthUserId && !pendingLink) {
    routeForCurrentState();
    return;
  }
  lastHandledAuthUserId = userId;

  if (!user) {
    if (pendingGoogleLinkAccountId()) {
      clearPendingGoogleLink();
      showToast("Google account connection was canceled.");
    }
    identity = null;
    setSyncStatus(workspaceReady ? "synced" : "error");
    routeForCurrentState();
    return;
  }

  if (!pendingLink && account.linked_google_user_id !== user.id) {
    identity = null;
    setSyncStatus(workspaceReady ? "synced" : "error");
    routeForCurrentState();
    return;
  }

  identity = user;
  workspaceReady = false;
  setSyncStatus("syncing");
  const work = (async () => {
    workspace = await synchronizeWorkspace(workspace, user);
    if (pendingLink) {
      const linked = await linkLocalAccountToGoogle(account.session_token);
      const updatedAccount: LocalAccountSession = {
        ...account,
        ...linked,
        session_token: account.session_token,
      };
      saveLocalAccountSession(updatedAccount);
      clearPendingGoogleLink();
    }
    workspace = await synchronizeLocalAccountWorkspace(workspace, account.session_token);
  })();
  authSessionWork = work;
  try {
    await work;
    workspaceReady = true;
    setAuthPending(false);
    setSyncStatus("synced");
    if (pendingLink) showToast("Google account connected. Your workspace is now synced to both accounts.");
  } catch (error) {
    identity = null;
    if (pendingLink) clearPendingGoogleLink();
    workspaceReady = workspaceWasReady;
    setAuthPending(false);
    setSyncStatus("error");
    showToast(`Could not sync or connect your Google account: ${error instanceof Error ? error.message : String(error)}`, true);
  } finally {
    if (authSessionWork === work) authSessionWork = null;
  }
  routeForCurrentState();
}

async function handleAuthSession(session: Session | null): Promise<void> {
  if (activeLocalAccount) {
    await handleLocalAccountAuthSession(session);
    return;
  }
  const user = session?.user ?? null;
  const userId = user?.id ?? null;
  if (userId === lastHandledAuthUserId) {
    await authSessionWork;
    routeForCurrentState();
    return;
  }
  lastHandledAuthUserId = userId;
  identity = user;
  workspaceReady = false;
  if (user) {
    passportUnlocked.clear();
    workspace = createEmptyWorkspace();
  }
  renderAccount();
  if (user && supabase) {
    setSyncStatus("syncing");
    const work = (async () => {
      workspace = await synchronizeWorkspace(workspace, user);
      if (seedReachedMilestones()) scheduleSync();
      const googleName = String(user.user_metadata.full_name ?? user.user_metadata.name ?? "").trim();
      const usernameCandidate = String(user.user_metadata.username ?? user.user_metadata.preferred_username ?? user.email?.split("@")[0] ?? "");
      const username = cleanUsername(usernameCandidate) || `intern-${user.id.slice(0, 8)}`;
      if (user.user_metadata.username !== username) {
        const { error } = await supabase.auth.updateUser({ data: { username } });
        if (error) throw error;
      }
      if (workspace.profile.username !== username) {
        workspace.profile = { ...workspace.profile, username };
        persistWorkspace();
        workspace = await synchronizeWorkspace(workspace, user);
      }
      if (!workspace.profile.fullName.trim() && googleName) {
        workspace.profile = { ...workspace.profile, fullName: googleName };
        persistWorkspace();
        workspace = await synchronizeWorkspace(workspace, user);
      }
    })();
    authSessionWork = work;
    try {
      await work;
      workspaceReady = true;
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
    workspaceReady = false;
    setAuthPending(false);
    setSyncStatus("error");
  }
  routeForCurrentState();
}

async function beginGoogleSignIn(): Promise<void> {
  if (activeLocalAccount) {
    showToast("Connect Google from Settings → Account to link it to this username account.", true);
    return;
  }
  if (authPending) return;
  setAuthPending(true);
  try {
    await signInWithGoogle();
  } catch (error) {
    setAuthPending(false);
    showToast(error instanceof Error ? error.message : String(error), true);
  }
}

async function beginGoogleAccountLink(): Promise<void> {
  if (!activeLocalAccount || authPending) return;
  try {
    sessionStorage.setItem(LOCAL_GOOGLE_LINK_PENDING_KEY, activeLocalAccount.account_id);
    lastHandledAuthUserId = null;
    setAuthPending(true);
    await signInWithGoogle();
  } catch (error) {
    clearPendingGoogleLink();
    setAuthPending(false);
    showToast(error instanceof Error ? error.message : String(error), true);
  }
}

function exitAccount(): void {
  if (!hasAccount()) return;
  $("#account-menu").removeAttribute("open");
  $("#signout-dialog").showModal();
}

async function confirmSignOut(): Promise<void> {
  const confirmButton = $("#confirm-sign-out") as HTMLButtonElement;
  const previousLabel = confirmButton.textContent ?? "Yes, sign out";
  confirmButton.disabled = true;
  confirmButton.textContent = "Signing out…";
  const needsSync = hasAccount() && (syncTimer !== undefined || syncStatus !== "synced" || syncInFlight !== null);
  window.clearTimeout(syncTimer);
  syncTimer = undefined;
  try {
    if (needsSync) {
      if (syncInFlight) await syncInFlight;
      else await syncWorkspace();
      if (syncStatus === "error") throw new Error("Your latest changes could not be synced. Resolve the sync issue and try again.");
    }
    if (supabase) await signOut();
    if (activeLocalAccount) await revokeLocalAccountSession(activeLocalAccount.session_token);
    clearLocalWorkspace();
    clearLocalAccountSession();
    clearPendingGoogleLink();
    identity = null;
    workspaceReady = false;
    authPending = false;
    passportUnlocked.clear();
    workspace = createEmptyWorkspace();
    selectedAccent = ACCENTS[0].value;
    currentView = "dashboard";
    setupStep = "profile";
    settingsWorkDays = new Set([1, 2, 3, 4, 5]);
    settingsBreakPresets = new Set(DEFAULT_BREAK_PRESETS);
    selectedSetupCompany = "";
    selectedDirectoryCompany = "";
    historyDateFilter = null;
    editingShiftId = null;
    editingTaskId = null;
    pendingTaskPhoto = null;
    settingsTab = "profile";
    landingTargetHours = 486;
    landingUses24Hour = false;
    lastHandledAuthUserId = null;
    applyTheme();
    $("#signout-dialog").close();
    setSyncStatus("error");
    setScreen("landing");
    showToast("You’re signed out. This browser is ready for a fresh workspace.");
  } catch (error) {
    showToast(`Could not sign out: ${error instanceof Error ? error.message : String(error)}`, true);
  } finally {
    confirmButton.disabled = false;
    confirmButton.textContent = previousLabel;
  }
}

async function resetWorkspaceData(): Promise<void> {
  if (!window.confirm("Reset this Workplace? Your profile, placements, shifts, and accomplishments will be removed from this browser and your cloud workspace.")) return;
  window.clearTimeout(syncTimer);
  try {
    if (syncInFlight) await syncInFlight;
    const emptyWorkspace = createEmptyWorkspace();
    if (activeLocalAccount) {
      if (identity && activeLocalAccount.linked_google_user_id === identity.id) {
        await replaceSyncedWorkspace(emptyWorkspace, identity);
      }
      await replaceLocalAccountWorkspace(emptyWorkspace, activeLocalAccount.session_token);
    } else if (identity) {
      await replaceSyncedWorkspace(emptyWorkspace, identity);
    }
    workspace = emptyWorkspace;
    passportUnlocked.clear();
    if (!persistWorkspace()) throw new Error("The empty workspace could not be saved in this browser.");
    setSyncStatus("synced");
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

function setWorkdayPreset(preset: string): void {
  const presets: Record<string, number[]> = {
    Weekdays: [1, 2, 3, 4, 5],
    "Mon–Sat": [1, 2, 3, 4, 5, 6],
    "Every day": [1, 2, 3, 4, 5, 6, 7],
  };
  if (!presets[preset]) return;
  settingsWorkDays = new Set(presets[preset]);
  renderWorkdayOptions();
}

function toggleWorkday(day: number): void {
  if (settingsWorkDays.has(day)) settingsWorkDays.delete(day);
  else settingsWorkDays.add(day);
  renderWorkdayOptions();
}

function toggleBreakPreset(minutes: number): void {
  if (settingsBreakPresets.has(minutes)) {
    if (settingsBreakPresets.size === 1) {
      showToast("Keep at least one break option available.", true);
      return;
    }
    settingsBreakPresets.delete(minutes);
  } else {
    settingsBreakPresets.add(minutes);
  }
  saveBreakPreferences();
  renderBreakOptions();
}

function addCustomBreak(): void {
  const input = $("#settings-custom-break") as HTMLInputElement;
  const value = Number(input.value);
  if (!Number.isInteger(value) || value < 0 || value > 720) {
    showToast("Enter a whole break duration between 0 and 720 minutes.", true);
    input.focus();
    return;
  }
  settingsBreakPresets.add(value);
  saveBreakPreferences();
  input.value = "";
  renderBreakOptions();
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
  const landingTheme = target.closest<HTMLElement>("[data-landing-accent]");
  if (landingTheme) {
    landingAccent = Number(landingTheme.dataset.landingAccent);
    renderLandingPreview();
    return;
  }
  const landingFormat = target.closest<HTMLElement>("[data-landing-format]");
  if (landingFormat) {
    landingUses24Hour = landingFormat.dataset.landingFormat === "24";
    renderLandingPreview();
    return;
  }
  const journeyNode = target.closest<HTMLElement>("[data-journey-node]");
  if (journeyNode) {
    const milestone = Number(journeyNode.dataset.journeyNode);
    const total = renderedMinutes();
    const currentPercent = Math.min(100, Math.round(total / Math.max(60, workspace.profile.targetHours * 60) * 100));
    const reached = currentPercent >= milestone;
    const popover = $("#journey-popover");
    popover.textContent = `${milestone}% milestone · ${reached ? "Reached" : "Still ahead"}${milestone === 0 ? " · Your starting point" : ""}`;
    popover.hidden = false;
    return;
  }
  const vibe = target.closest<HTMLElement>("[data-shift-vibe]");
  if (vibe) {
    saveShiftVibe(vibe.dataset.shiftVibe ?? "");
    return;
  }
  const command = target.closest<HTMLElement>("[data-command]");
  if (command) {
    runCommand(command.dataset.command ?? "");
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
  const workdayPreset = target.closest<HTMLElement>("[data-workday-preset]");
  if (workdayPreset) {
    setWorkdayPreset(workdayPreset.dataset.workdayPreset ?? "");
    return;
  }
  const weekday = target.closest<HTMLElement>("[data-weekday]");
  if (weekday) {
    toggleWorkday(Number(weekday.dataset.weekday));
    return;
  }
  const breakPreset = target.closest<HTMLElement>("[data-break-preset]");
  const removeBreak = target.closest<HTMLElement>("[data-remove-break]");
  if (removeBreak) {
    event.stopPropagation();
    settingsBreakPresets.delete(Number(removeBreak.dataset.removeBreak));
    saveBreakPreferences();
    renderBreakOptions();
    return;
  }
  if (breakPreset) {
    toggleBreakPreset(Number(breakPreset.dataset.breakPreset));
    return;
  }
  const accent = target.closest<HTMLElement>("[data-accent]");
  if (accent) {
    selectedAccent = Number(accent.dataset.accent);
    persistPreferenceUpdate({ accentColor: selectedAccent });
    renderAccentSwatches("profile-accent-swatches");
    applyTheme();
  }
}

function updateAccountActions(): void {
  $$<HTMLButtonElement>("[data-google-sign-in]").forEach((button) => button.addEventListener("click", () => void beginGoogleSignIn()));
  $$<HTMLButtonElement>("[data-open-auth]").forEach((button) => button.addEventListener("click", () => {
    openAuthDialog(button.dataset.openAuth === "signin" ? "signin" : "signup");
  }));
  $("#account-auth-action").addEventListener("click", () => {
    $("#account-menu").removeAttribute("open");
    if (hasAccount()) exitAccount();
    else openAuthDialog("signin");
  });
  $("#sign-out-action").addEventListener("click", () => void exitAccount());
}

function setFlipCardState(card: HTMLElement, flipped: boolean): void {
  card.classList.toggle("is-flipped", flipped);
  card.setAttribute("aria-expanded", String(flipped));
  card.querySelectorAll<HTMLElement>(".flip-card-front, .flip-card-back").forEach((face) => {
    const hidden = face.classList.contains("flip-card-front") === flipped;
    face.setAttribute("aria-hidden", String(hidden));
    face.inert = hidden;
    face.querySelectorAll<HTMLButtonElement>("[data-flip-toggle]").forEach((button) => {
      button.setAttribute("aria-pressed", String(flipped));
    });
  });
}

function bindEvents(): void {
  document.addEventListener("click", handleDelegatedClick);
  $$<HTMLElement>("[data-flip-card]").forEach((card) => setFlipCardState(card, false));
  document.addEventListener("click", (event) => {
    if (!(event.target instanceof Element)) return;
    const toggle = event.target.closest<HTMLElement>("[data-flip-toggle]");
    const card = toggle?.closest<HTMLElement>("[data-flip-card]") ??
      event.target.closest<HTMLElement>("[data-flip-card]");
    if (!card || (!toggle && event.target.closest("button, a, input, select, textarea"))) return;
    const flipped = !card.classList.contains("is-flipped");
    setFlipCardState(card, flipped);
    if (toggle) {
      card.querySelector<HTMLElement>(`.flip-card-${flipped ? "back" : "front"} [data-flip-toggle]`)?.focus();
    }
  });
  document.addEventListener("keydown", (event) => {
    if (!(event.target instanceof HTMLElement) || !["Enter", " "].includes(event.key)) return;
    const card = event.target.closest<HTMLElement>("[data-flip-card]");
    if (!card || event.target !== card) return;
    event.preventDefault();
    setFlipCardState(card, !card.classList.contains("is-flipped"));
  });
  $$(".panel, .stat-card").forEach((card) => card.classList.add("spotlight-card"));
  $("#landing-hours-scrubber").addEventListener("input", (event) => {
    landingHoursDone = Number((event.currentTarget as HTMLInputElement).value);
    renderLandingPreview();
  });
  $("#pace-hours").addEventListener("input", (event) => {
    paceHoursPerDay = Number((event.currentTarget as HTMLInputElement).value);
    renderPace(renderedMinutes(), Math.max(60, workspace.profile.targetHours * 60));
  });
  $("#pace-days").addEventListener("input", (event) => {
    paceDaysPerWeek = Number((event.currentTarget as HTMLInputElement).value);
    renderPace(renderedMinutes(), Math.max(60, workspace.profile.targetHours * 60));
  });
  document.addEventListener("pointermove", (event) => {
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches || !(event.target instanceof Element)) return;
    const card = event.target.closest<HTMLElement>("#landing-preview-card, .panel, .stat-card");
    if (!card) return;
    const bounds = card.getBoundingClientRect();
    const x = (event.clientX - bounds.left) / bounds.width;
    const y = (event.clientY - bounds.top) / bounds.height;
    card.style.setProperty("--mouse-x", `${Math.round(x * 100)}%`);
    card.style.setProperty("--mouse-y", `${Math.round(y * 100)}%`);
    card.classList.add("spotlight-active");
    if (card.id === "landing-preview-card" || card.classList.contains("passport-card")) {
      card.style.setProperty("--tilt-x", `${((0.5 - y) * 5).toFixed(2)}deg`);
      card.style.setProperty("--tilt-y", `${((x - 0.5) * 6).toFixed(2)}deg`);
    }
  });
  document.addEventListener("pointerout", (event) => {
    if (!(event.target instanceof Element) || !(event.relatedTarget instanceof Node)) return;
    const card = event.target.closest<HTMLElement>("#landing-preview-card, .panel, .stat-card");
    if (!card || card.contains(event.relatedTarget)) return;
    card.classList.remove("spotlight-active");
    if (card.id === "landing-preview-card" || card.classList.contains("passport-card")) {
      card.style.removeProperty("--tilt-x");
      card.style.removeProperty("--tilt-y");
    }
  });
  $("#clock-button").addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    const button = event.currentTarget as HTMLButtonElement;
    clockHoldActivated = false;
    button.classList.add("is-charging");
    button.setPointerCapture(event.pointerId);
    clockHoldTimer = window.setTimeout(() => {
      clockHoldActivated = true;
      ignoreClockClick = true;
      activateClockAction();
    }, 800);
  });
  $("#clock-button").addEventListener("pointerup", () => {
    resetClockCharge();
    if (!clockHoldActivated) activateClockAction();
    ignoreClockClick = true;
    window.clearTimeout(clockClickResetTimer);
    clockClickResetTimer = window.setTimeout(() => { ignoreClockClick = false; }, 600);
  });
  $("#clock-button").addEventListener("pointercancel", () => {
    resetClockCharge();
    clockHoldActivated = false;
    ignoreClockClick = false;
  });
  $("#clock-button").addEventListener("click", (event) => {
    if (ignoreClockClick) {
      ignoreClockClick = false;
      window.clearTimeout(clockClickResetTimer);
    } else if (event.detail === 0) {
      activateClockAction();
    }
  });
  $("#auth-form").addEventListener("submit", (event) => void submitAuth(event as SubmitEvent));
  $("#auth-mode-toggle").addEventListener("click", () => setAuthMode(authMode === "signup" ? "signin" : "signup"));
  $("#auth-google-sign-in").addEventListener("click", () => void beginGoogleSignIn());
  $$<HTMLButtonElement>("[data-toggle-password]").forEach((button) => button.addEventListener("click", () => {
    const input = $(button.dataset.togglePassword ?? "") as HTMLInputElement;
    const showing = input.type === "text";
    input.type = showing ? "password" : "text";
    button.textContent = showing ? "Show" : "Hide";
    button.setAttribute("aria-label", showing ? "Show password" : "Hide password");
  }));
  $("#auth-confirm-password").addEventListener("input", () => {
    const confirmPassword = $("#auth-confirm-password").value;
    const password = $("#auth-password").value;
    if (confirmPassword && password !== confirmPassword) showAuthMessage("Your passwords don’t match yet.", true);
    else if ($("#auth-error").textContent === "Your passwords don’t match yet.") showAuthMessage("", false);
  });
  $("#auth-password").addEventListener("input", () => {
    const confirmPassword = $("#auth-confirm-password").value;
    if (authMode === "signup" && confirmPassword && $("#auth-password").value !== confirmPassword) {
      showAuthMessage("Your passwords don’t match yet.", true);
    } else if ($("#auth-error").textContent === "Your passwords don’t match yet.") {
      showAuthMessage("", false);
    }
  });
  $$<HTMLElement>("[data-go-landing]").forEach((link) => link.addEventListener("click", (event) => {
    event.preventDefault();
    if (!hasAccount()) setScreen("landing");
    else if (isConfigured()) setScreen("workspace");
    else exitAccount();
  }));
  $("#setup-exit").addEventListener("click", () => {
    if (!hasAccount()) setScreen("landing");
    else if (isConfigured()) setScreen("workspace");
    else exitAccount();
  });
  $("#continue-to-companies").addEventListener("click", updateProfileAndContinue);
  $("#back-to-profile").addEventListener("click", () => {
    setupStep = "profile";
    renderSetup();
  });
  $("#choose-later").addEventListener("click", completeSetupWithoutPlacement);
  $("#setup-form").addEventListener("submit", (event) => event.preventDefault());
  $("#custom-company-form").addEventListener("submit", (event) => saveCustomCompany(event as SubmitEvent));
  $("#cancel-custom-company").addEventListener("click", () => $("#custom-company-dialog").close());
  $("#quick-task-form").addEventListener("submit", (event) => addQuickTask(event as SubmitEvent));
  $("#profile-theme-mode").addEventListener("change", () => {
    persistPreferenceUpdate({ themeMode: $("#profile-theme-mode").value as ThemeMode });
    applyTheme();
  });
  $("#settings-add-break").addEventListener("click", addCustomBreak);
  $("#company-search").addEventListener("input", renderDirectory);
  $("#company-area-filter").addEventListener("change", renderDirectory);
  $("#industry-filter").addEventListener("change", renderDirectory);
  $("#company-status-filter").addEventListener("change", renderDirectory);
  $("#bookmarks-only").addEventListener("change", renderDirectory);
  $("#setup-company-search").addEventListener("input", renderSetupCompanies);
  $("#setup-area-filter").addEventListener("change", renderSetupCompanies);
  $("#setup-industry-filter").addEventListener("change", renderSetupCompanies);
  $("#profile-form").addEventListener("submit", (event) => saveSettings(event as SubmitEvent));
  $("#profile-avatar-file").addEventListener("change", (event) => {
    const file = (event.currentTarget as HTMLInputElement).files?.[0];
    if (file) void setProfileAvatar(file);
  });
  $("#remove-profile-avatar").addEventListener("click", removeProfileAvatar);
  $$<HTMLButtonElement>("[data-settings-tab]").forEach((button) => button.addEventListener("click", () => {
    setSettingsTab(button.dataset.settingsTab as SettingsTab);
  }));
  $("[role=tablist]").addEventListener("keydown", (event) => handleSettingsTabKeydown(event as KeyboardEvent));
  $("#settings-account-action").addEventListener("click", () => {
    if (activeLocalAccount) void beginGoogleAccountLink();
    else if (identity) void exitAccount();
    else openAuthDialog("signin");
  });
  $("#settings-sign-out").addEventListener("click", () => void exitAccount());
  $("#reset-workspace").addEventListener("click", () => void resetWorkspaceData());
  $("#shift-reminder-enabled").addEventListener("change", (event) => {
    void updateShiftReminder((event.currentTarget as HTMLInputElement).checked);
  });
  $("#cancel-sign-out").addEventListener("click", () => $("#signout-dialog").close());
  $("#confirm-sign-out").addEventListener("click", () => void confirmSignOut());
  $("#notification-bell").addEventListener("click", () => {
    const panel = $("#notification-panel");
    const opening = panel.hidden;
    panel.hidden = !opening;
    $("#notification-bell").setAttribute("aria-expanded", String(opening));
    $("#account-menu").removeAttribute("open");
  });
  $("#notification-clear").addEventListener("click", clearNotifications);
  $("#command-filter").addEventListener("input", (event) => {
    filterCommandPalette((event.currentTarget as HTMLInputElement).value);
  });
  $("#command-palette").addEventListener("keydown", (event) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const options = $$<HTMLButtonElement>("[data-command]:not([hidden])", $("#command-palette"));
    if (options.length === 0) return;
    event.preventDefault();
    const currentIndex = options.findIndex((option) => option === document.activeElement);
    const direction = event.key === "ArrowDown" ? 1 : -1;
    const nextIndex = currentIndex < 0
      ? (direction > 0 ? 0 : options.length - 1)
      : (currentIndex + direction + options.length) % options.length;
    options[nextIndex]!.focus();
  });
  document.addEventListener("keydown", (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
      event.preventDefault();
      if ($("#command-palette").open) $("#command-palette").close();
      else openCommandPalette();
      return;
    }
    if (event.key === "Escape") $("#journey-popover").hidden = true;
    if ((event.key === "Enter" || event.key === " ") && event.target instanceof Element) {
      const node = event.target.closest<HTMLElement>("[data-journey-node]");
      if (node) {
        event.preventDefault();
        const milestone = Number(node.dataset.journeyNode);
        const percent = Math.min(100, Math.round(renderedMinutes() / Math.max(60, workspace.profile.targetHours * 60) * 100));
        $("#journey-popover").textContent = `${milestone}% milestone · ${percent >= milestone ? "Reached" : "Still ahead"}${milestone === 0 ? " · Your starting point" : ""}`;
        $("#journey-popover").hidden = false;
      }
    }
  });
  document.addEventListener("click", (event) => {
    const menu = $("#notification-menu");
    if (event.target instanceof Node && !menu.contains(event.target)) {
      $("#notification-panel").hidden = true;
      $("#notification-bell").setAttribute("aria-expanded", "false");
    }
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      $("#notification-panel").hidden = true;
      $("#notification-bell").setAttribute("aria-expanded", "false");
    }
  });
  $$<HTMLInputElement>('input[name="profile-time-format"]').forEach((input) => input.addEventListener("change", () => {
    persistPreferenceUpdate({ use24HourFormat: input.value === "24" });
    applyTimeInputLocale(input.value === "24");
    renderClock();
    if (currentView === "history") renderHistory();
    if (currentView === "reports") renderReport();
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
  $("#clock-confirm-no").addEventListener("click", () => $("#clock-confirm-dialog").close());
  $("#clock-confirm-yes").addEventListener("click", () => {
    $("#clock-confirm-dialog").close();
    triggerClockRipple();
    if (activeShift()) endShift();
    else startShift();
  });
  $("#break-select").addEventListener("change", () => {
    const shift = activeShift();
    if (!shift) return;
    shift.breakMins = Number($("#break-select").value);
    shift.autoLunchDeduction = workspace.profile.deductLunchBreak && shift.breakMins === 60;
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

async function routeInitial(): Promise<void> {
  if (!companies || companies.length === 0) throw new Error("The MOA directory data could not be loaded.");
  populateCompanyFilters("setup");
  populateCompanyFilters("workspace");
  renderLandingPreview();
  applyTheme();
  if (!supabase) $("#supabase-config-note").textContent = supabaseConfigError ?? "";
  else $("#supabase-config-note").textContent = "";
  if (supabase) {
    try {
      activeLocalAccount = readLocalAccountSession();
    } catch (error) {
      localStorage.removeItem(LOCAL_ACCOUNT_SESSION_KEY);
      showToast(`Saved local account session could not be read: ${error instanceof Error ? error.message : String(error)}`, true);
    }
    if (activeLocalAccount) {
      try {
        workspace = await synchronizeLocalAccountWorkspace(workspace, activeLocalAccount.session_token);
        workspaceReady = true;
        setSyncStatus("synced");
      } catch (error) {
        workspaceReady = false;
        setSyncStatus("error");
        showToast(`Could not restore your username workspace: ${error instanceof Error ? error.message : String(error)}`, true);
      }
    } else {
      renderAccount();
    }
    supabase.auth.onAuthStateChange((_event, session) => {
      window.setTimeout(() => void handleAuthSession(session), 0);
    });
    const { data, error } = await supabase.auth.getSession();
    if (error) {
      showToast(`Could not restore your sign-in: ${error.message}`, true);
      routeForCurrentState();
    } else {
      await handleAuthSession(data.session);
    }
  } else {
    renderAccount();
    routeForCurrentState();
  }
  window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
    if (workspace.profile.themeMode === "system") applyTheme();
  });
}

function init(): void {
  workspace = createEmptyWorkspace();
  bindEvents();
  void routeInitial();
  window.setInterval(() => {
    if (activeShift()) {
      renderClock();
      if (currentView === "history") renderHistory();
    }
  }, 1000);
}

init();
