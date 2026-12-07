import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import type { LocalAccountSession } from "./models";

const projectUrl = import.meta.env.VITE_SUPABASE_URL?.trim() || "";
const publicKey = import.meta.env.VITE_SUPABASE_ANON_KEY?.trim() || "";
const urlIsValid = (() => {
  if (!projectUrl) return false;
  try {
    const url = new URL(projectUrl);
    return url.protocol === "https:" || url.protocol === "http:";
  } catch {
    return false;
  }
})();
const publicKeyIsPlaceholder = /replace|your[-_ ]|placeholder/i.test(publicKey);

export const supabaseConfigError = !projectUrl || !publicKey || publicKeyIsPlaceholder
  ? "Sign-in and cloud sync need VITE_SUPABASE_URL and a real public VITE_SUPABASE_ANON_KEY in website/.env.local."
  : !urlIsValid
    ? "VITE_SUPABASE_URL must be a valid http:// or https:// Supabase project URL."
    : null;

export const supabase: SupabaseClient | null = !supabaseConfigError
  ? createClient(projectUrl, publicKey, {
      auth: {
        autoRefreshToken: true,
        detectSessionInUrl: true,
        flowType: "pkce",
        persistSession: true,
      },
    })
  : null;

export async function signInWithGoogle(): Promise<void> {
  if (!supabase) {
    throw new Error(supabaseConfigError ?? "Supabase is not configured.");
  }
  const redirectTo = window.location.origin;
  const { error } = await supabase.auth.signInWithOAuth({
    provider: "google",
    options: {
      redirectTo,
      queryParams: { prompt: "select_account" },
    },
  });
  if (error) throw error;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function localAccountSessionFrom(value: unknown): LocalAccountSession {
  if (!isRecord(value)) {
    throw new Error("Supabase returned an invalid local account session.");
  }

  const accountId = value.account_id ?? value.id;
  const linkedGoogleEmail = value.linked_google_email ?? null;
  const linkedGoogleUserId = value.linked_google_user_id ?? null;
  if (typeof accountId !== "string" ||
    typeof value.username !== "string" ||
    (value.account_id !== undefined && value.id !== undefined && value.account_id !== value.id) ||
    (linkedGoogleEmail !== null && typeof linkedGoogleEmail !== "string") ||
    (linkedGoogleUserId !== null && typeof linkedGoogleUserId !== "string")) {
    throw new Error("Supabase returned an invalid local account session.");
  }
  if (typeof value.session_token !== "string" || value.session_token.length === 0) {
    throw new Error("Supabase did not return a server-issued local account session token.");
  }

  return {
    account_id: accountId,
    username: value.username,
    linked_google_email: linkedGoogleEmail,
    linked_google_user_id: linkedGoogleUserId,
    session_token: value.session_token,
  };
}

export async function registerLocalAccount(username: string, password: string): Promise<LocalAccountSession> {
  if (!supabase) {
    throw new Error(supabaseConfigError ?? "Supabase is not configured.");
  }
  const { data, error } = await supabase.rpc("register_local_account", {
    p_username: username.trim(),
    p_password: password,
  });
  if (error) throw error;
  return localAccountSessionFrom(data);
}

export async function loginLocalAccount(username: string, password: string): Promise<LocalAccountSession> {
  if (!supabase) {
    throw new Error(supabaseConfigError ?? "Supabase is not configured.");
  }
  const { data, error } = await supabase.rpc("login_local_account", {
    p_username: username.trim(),
    p_password: password,
  });
  if (error) throw error;
  if (isRecord(data) && data.error === "invalid_credentials") {
    throw new Error("invalid_credentials");
  }
  return localAccountSessionFrom(data);
}

export async function fetchLocalAccountWorkspace(sessionToken: string): Promise<unknown> {
  if (!supabase) throw new Error(supabaseConfigError ?? "Supabase is not configured.");
  const { data, error } = await supabase.rpc("get_local_account_workspace", {
    p_session_token: sessionToken,
  });
  if (error) throw error;
  return data;
}

export async function saveLocalAccountWorkspace(sessionToken: string, payload: unknown): Promise<void> {
  if (!supabase) throw new Error(supabaseConfigError ?? "Supabase is not configured.");
  const { error } = await supabase.rpc("save_local_account_workspace", {
    p_session_token: sessionToken,
    p_payload: payload,
  });
  if (error) throw error;
}

export async function revokeLocalAccountSession(sessionToken: string): Promise<void> {
  if (!supabase) throw new Error(supabaseConfigError ?? "Supabase is not configured.");
  const { error } = await supabase.rpc("logout_local_account", {
    p_session_token: sessionToken,
  });
  if (error) throw error;
}

export async function linkLocalAccountToGoogle(
  sessionToken: string,
): Promise<Pick<LocalAccountSession, "account_id" | "username" | "linked_google_email" | "linked_google_user_id">> {
  if (!supabase) throw new Error(supabaseConfigError ?? "Supabase is not configured.");
  const { data, error } = await supabase.rpc("link_local_account_google", {
    p_session_token: sessionToken,
  });
  if (error) throw error;
  const session = localAccountSessionFrom({ ...data, session_token: sessionToken });
  return {
    account_id: session.account_id,
    username: session.username,
    linked_google_email: session.linked_google_email,
    linked_google_user_id: session.linked_google_user_id,
  };
}

export async function signOut(): Promise<void> {
  if (!supabase) return;
  const { error } = await supabase.auth.signOut();
  if (error) throw error;
}
