import { useEffect, useRef, useState, type FormEvent } from "react";
import { ApiError, api } from "../api";
import type { AuthNotice } from "../components/AuthPanel";
import { loadDemoFixtures } from "../demoRuntime";
import type { AuthSession } from "../types";
import { errorMessage } from "../utils/appHelpers";
import { authValidationErrors, type AuthField } from "../utils/authValidation";
import { writeStoredSignedIn } from "./appConfig";
import { notify } from "./notifications";

/** Signing in and out, and noticing when the server no longer accepts the session. */
export function useAuthSession({ demoMode, setDemoMode, resetDemoState, onSignedIn, onEnded }: {
  demoMode: boolean;
  setDemoMode: (demoMode: boolean) => void;
  resetDemoState: () => void;
  onSignedIn: (session: AuthSession) => void;
  onEnded: () => void;
}) {
  const [session, setSession] = useState<AuthSession | null>(null);
  const [authNotice, setAuthNotice] = useState<AuthNotice | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<AuthField, string>>>({});
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const endedRef = useRef(false);
  // Requests sent before a sign-in can still answer 401 after it.
  const ignoreStaleUntilRef = useRef(0);

  useEffect(() => {
    if (session) writeStoredSignedIn(session.authenticated || demoMode);
  }, [session?.authenticated, demoMode]);

  function endSession() {
    setDemoMode(false);
    setSession((current) => ({ authenticated: false, setupRequired: false, demoEnabled: current?.demoEnabled, user: null }));
    onEnded();
  }

  /** Returns true when `error` means the session is gone, which needs no further reporting. */
  function handleStaleSession(error: unknown) {
    if (!(error instanceof ApiError) || error.status !== 401) return false;
    if (submittingRef.current || Date.now() < ignoreStaleUntilRef.current || endedRef.current) return true;
    endedRef.current = true;
    setAuthNotice({ tone: "warning", title: "Session ended", message: "Sign in again to continue." });
    endSession();
    return true;
  }

  async function refreshAuth() {
    try {
      const next = await api<AuthSession>("/api/auth/session");
      const nextDemoMode = Boolean(next.authenticated && next.demo);
      if (nextDemoMode) {
        // Load the fixtures before demoMode turns true.
        await loadDemoFixtures();
        resetDemoState();
      }
      setDemoMode(nextDemoMode);
      setAuthNotice(null);
      setSession(next);
    } catch (error) {
      if (session?.authenticated) {
        if (!handleStaleSession(error)) notify("error", errorMessage(error, "Could not refresh your session."));
        return;
      }
      setDemoMode(false);
      setAuthNotice({ tone: "warning", title: "Could not check your session", message: errorMessage(error, "The panel did not answer. Reload the page to try again.") });
      setSession({ authenticated: false, setupRequired: false, demoEnabled: false, user: null });
    }
  }

  async function submitAuth(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting) return;
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    const username = String(form.get("username") || "").trim();
    const password = String(form.get("password") || "");
    const confirmPassword = String(form.get("confirmPassword") || "");
    const setupToken = String(form.get("setupToken") || "");
    const setupRequired = session?.setupRequired ?? false;
    const demoLogin = Boolean(session?.demoEnabled) && username === "demo" && password === "demo";
    setAuthNotice(null);
    setFieldErrors({});
    const errors = authValidationErrors({ setupRequired, demoLogin, setupToken, username, password, confirmPassword });
    if (errors.length) {
      setFieldErrors(Object.fromEntries(errors.map((error) => [error.field, error.message])));
      const firstInvalidField = formElement.elements.namedItem(errors[0].field);
      if (firstInvalidField instanceof HTMLElement) firstInvalidField.focus();
      return;
    }
    const register = setupRequired && !demoLogin;
    setSubmitting(true);
    submittingRef.current = true;
    ignoreStaleUntilRef.current = Date.now() + 10_000;
    let signedIn = false;
    try {
      const next = await api<AuthSession>(register ? "/api/auth/register-first" : "/api/auth/login", {
        method: "POST",
        body: JSON.stringify({ username, password, ...(register ? { setupToken } : {}) })
      });
      signedIn = true;
      if (next.demo) {
        await loadDemoFixtures();
        resetDemoState();
      }
      endedRef.current = false;
      ignoreStaleUntilRef.current = Date.now() + 5_000;
      setAuthNotice(null);
      setDemoMode(Boolean(next.demo));
      setSession(next.demo ? { ...next, setupRequired: false } : next);
      onSignedIn(next);
      if (!next.demo) formElement.reset();
    } catch (error) {
      setAuthNotice({ tone: "error", title: "Sign-in failed", message: (error as Error).message });
    } finally {
      submittingRef.current = false;
      if (!signedIn) ignoreStaleUntilRef.current = 0;
      setSubmitting(false);
    }
  }

  function clearFieldError(field: AuthField) {
    setFieldErrors((current) => current[field] ? { ...current, [field]: "" } : current);
    setAuthNotice((current) => current?.tone === "error" ? null : current);
  }

  async function logout(): Promise<boolean> {
    try {
      await api("/api/auth/logout", { method: "POST" });
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 401) {
        notify("error", `Sign-out was not confirmed, so this session may still be open. ${errorMessage(error, "Try again.")}`);
        return false;
      }
    }
    endSession();
    endedRef.current = false;
    ignoreStaleUntilRef.current = 0;
    return true;
  }

  return { session, authNotice, fieldErrors, submitting, handleStaleSession, refreshAuth, submitAuth, clearFieldError, logout };
}
