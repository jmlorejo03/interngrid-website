import { createClient, type SupabaseClient } from "@supabase/supabase-js";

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

function usernameAuthEmail(username: string): string {
  return `${username.trim().toLowerCase()}@users.interngrid.app`;
}

export async function signUpWithUsername(
  username: string,
  password: string,
): Promise<"signed-in" | "username-taken" | "confirmation-required"> {
  if (!supabase) {
    throw new Error(supabaseConfigError ?? "Supabase is not configured.");
  }
  const { data, error } = await supabase.auth.signUp({
    email: usernameAuthEmail(username),
    password,
    options: { data: { username: username.trim() } },
  });
  if (error) throw error;
  if (data.user?.identities?.length === 0) return "username-taken";
  return data.session ? "signed-in" : "confirmation-required";
}

export async function signInWithUsername(username: string, password: string): Promise<void> {
  if (!supabase) {
    throw new Error(supabaseConfigError ?? "Supabase is not configured.");
  }
  const { error } = await supabase.auth.signInWithPassword({
    email: usernameAuthEmail(username),
    password,
  });
  if (error) throw error;
}

export async function signOut(): Promise<void> {
  if (!supabase) return;
  const { error } = await supabase.auth.signOut();
  if (error) throw error;
}
