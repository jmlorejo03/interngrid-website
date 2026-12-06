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

export async function signUpWithEmail(email: string, password: string, username: string): Promise<boolean> {
  if (!supabase) {
    throw new Error(supabaseConfigError ?? "Supabase is not configured.");
  }
  const { data, error } = await supabase.auth.signUp({
    email,
    password,
    options: { data: { username } },
  });
  if (error) throw error;
  return data.session !== null;
}

export async function signInWithEmail(email: string, password: string): Promise<void> {
  if (!supabase) {
    throw new Error(supabaseConfigError ?? "Supabase is not configured.");
  }
  const { error } = await supabase.auth.signInWithPassword({ email, password });
  if (error) throw error;
}

export async function signOut(): Promise<void> {
  if (!supabase) return;
  const { error } = await supabase.auth.signOut();
  if (error) throw error;
}
