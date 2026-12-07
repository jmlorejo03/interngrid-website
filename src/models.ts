export type ThemeMode = "system" | "light" | "dark";

export interface Company {
  id: string;
  name: string;
  sourceName: string;
  area: string;
  address: string;
  term: string;
  start: string;
  end: string;
  industry: string;
  note: string;
  notarized: boolean;
}

export interface CustomCompany {
  id: string;
  name: string;
  industry: string;
  area: string;
  address: string;
  supervisorName: string;
  moaStatus: string;
  createdAt: string;
  updatedAt: string;
}

export interface CompanyListing extends Company {
  isCustom?: boolean;
  customSupervisorName?: string;
  customMoaStatus?: string;
}

export interface UserProfile {
  id: number;
  username: string;
  fullName: string;
  avatarDataUrl: string | null;
  studentId: string;
  schoolName: string;
  course: string;
  companyName: string;
  companyDirectoryId: string | null;
  department: string;
  roleTitle: string;
  supervisorName: string;
  supervisorContact: string;
  workMode: string;
  targetHours: number;
  defaultBreakMins: number;
  deductLunchBreak: boolean;
  workDays: number[];
  shiftStart: string;
  shiftEnd: string;
  targetStartDate: string | null;
  accentColor: number;
  themeMode: ThemeMode;
  use24HourFormat: boolean;
  breakPresets: number[];
  shiftReminderEnabled: boolean;
  bookmarkedCompanyIds: string[];
  updatedAt: string | null;
}

export interface WorkspaceNotification {
  id: string;
  kind: "shift-completed" | "milestone";
  title: string;
  message: string;
  createdAt: string;
}

export interface ShiftLog {
  date: string;
  timeIn: string;
  timeOut: string | null;
  breakMins: number;
  netMinutes: number;
  status: "active" | "completed";
  workMode: string;
  breakWindowStart?: string | null;
  breakWindowEnd?: string | null;
  reminderSentAt?: string | null;
  autoLunchDeduction?: boolean;
  vibe?: "Deep Focus" | "Learning" | "Team Sync" | "Crunch";
  syncId: string;
  updatedAt: string;
}

export interface TaskEntry {
  description: string;
  categoryTag: string;
  photoPath: null;
  photoDataUrl?: string | null;
  createdAt: string;
  syncId: string;
  shiftSyncId: string | null;
  updatedAt: string;
}

export interface SyncTombstone {
  entityType: "shift" | "task";
  syncId: string;
  updatedAt: string;
}

export interface WorkspacePayload {
  profile: UserProfile;
  customCompanies: CustomCompany[];
  shifts: ShiftLog[];
  tasks: TaskEntry[];
  notifications: WorkspaceNotification[];
  notificationsClearedAt: string | null;
  reachedMilestones: number[];
  tombstones: SyncTombstone[];
  syncedAt?: string;
}

export interface AuthIdentity {
  id: string;
  email: string;
  name: string;
}

export interface LocalAccountSession {
  account_id: string;
  username: string;
  linked_google_email: string | null;
  linked_google_user_id: string | null;
  session_token: string;
}

export type SyncStatus = "syncing" | "synced" | "error";

export const DEFAULT_ACCENT = 0xff087f73;

export const ACCENTS = [
  { name: "Emerald", value: 0xff087f73, css: "#087f73", secondaryCss: "#d18b53" },
  { name: "Cobalt", value: 0xff2457c5, css: "#2457c5", secondaryCss: "#d89c3f" },
  { name: "Amber", value: 0xffe18a17, css: "#e18a17", secondaryCss: "#345b9e" },
  { name: "Violet", value: 0xff7446b8, css: "#7446b8", secondaryCss: "#38a98c" },
  { name: "Rose", value: 0xffce4568, css: "#ce4568", secondaryCss: "#488c95" },
  { name: "Cerulean", value: 0xff277aab, css: "#277aab", secondaryCss: "#d98668" },
] as const;

export const DEFAULT_BREAK_PRESETS = [0, 15, 30, 45, 60, 90];
export const WEEKDAY_LABELS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

export function defaultProfile(): UserProfile {
  return {
    id: 1,
    username: "",
    fullName: "",
    avatarDataUrl: null,
    studentId: "",
    schoolName: "",
    course: "",
    companyName: "",
    companyDirectoryId: null,
    department: "",
    roleTitle: "",
    supervisorName: "",
    supervisorContact: "",
    workMode: "on-site",
    targetHours: 486,
    defaultBreakMins: 60,
    deductLunchBreak: true,
    workDays: [1, 2, 3, 4, 5],
    shiftStart: "08:00",
    shiftEnd: "17:00",
    targetStartDate: null,
    accentColor: DEFAULT_ACCENT,
    themeMode: "system",
    use24HourFormat: false,
    breakPresets: [...DEFAULT_BREAK_PRESETS],
    shiftReminderEnabled: false,
    bookmarkedCompanyIds: [],
    updatedAt: null,
  };
}
