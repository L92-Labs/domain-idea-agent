"use client";

import { useState, type FormEvent } from "react";
import { MailCheck, X } from "lucide-react";
import { requestAccessCode, verifyAccessCode, ApiError } from "@/lib/api";
import { readAccess, writeAccess, clearAccess } from "@/lib/access";

/**
 * P5 — email verification dialog. Opens from the rate-limit upsell (and the
 * header). Two steps: email → code. On success the token is stored locally
 * and the elevated quota applies to subsequent searches automatically
 * (apiFetch attaches it); a page reload or new search picks it up.
 */
export function AccessDialog({
  open,
  onClose,
  onVerified,
}: {
  open: boolean;
  onClose: () => void;
  /** Called after a successful verify so the page can refresh its state. */
  onVerified: () => void;
}) {
  const [step, setStep] = useState<"email" | "code">("email");
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  if (!open) return null;

  const existing = readAccess();

  async function submitEmail(event: FormEvent) {
    event.preventDefault();
    if (pending) return;
    setPending(true);
    setError(null);
    try {
      await requestAccessCode(email.trim().toLowerCase());
      setStep("code");
    } catch (e) {
      setError(
        e instanceof ApiError ? e.message : "Could not send the code. Try again.",
      );
    } finally {
      setPending(false);
    }
  }

  async function submitCode(event: FormEvent) {
    event.preventDefault();
    if (pending) return;
    setPending(true);
    setError(null);
    try {
      const result = await verifyAccessCode(
        email.trim().toLowerCase(),
        code.trim(),
      );
      writeAccess({
        email: result.email,
        accessToken: result.accessToken,
        savedAt: Date.now(),
      });
      setDone(true);
      onVerified();
    } catch (e) {
      setError(
        e instanceof ApiError ? e.message : "Verification failed. Try again.",
      );
    } finally {
      setPending(false);
    }
  }

  function close() {
    onClose();
    // Reset after the fade-out so reopening starts fresh but doesn't flash.
    window.setTimeout(() => {
      setStep("email");
      setCode("");
      setError(null);
      setDone(false);
    }, 200);
  }

  return (
    <div className="access-overlay" role="dialog" aria-modal="true" aria-labelledby="access-title">
      <div className="access-panel">
        <button className="access-close" type="button" onClick={close} aria-label="Close">
          <X size={16} aria-hidden="true" />
        </button>

        {done ? (
          <div className="access-done">
            <MailCheck size={22} aria-hidden="true" />
            <h2 id="access-title">You're verified</h2>
            <p>
              Your next searches draw from a much higher quota, tied to this
              browser instead of your network.
            </p>
            <button className="submit" type="button" onClick={close}>
              Back to searching
            </button>
          </div>
        ) : step === "email" ? (
          <>
            <p className="panel-kicker">More searches, free</p>
            <h2 id="access-title">Hit the network limit?</h2>
            <p>
              Verify your email and search from a personal quota
              (60/hour instead of 10) — no account, no password.
            </p>
            {existing && (
              <p className="access-existing" role="status">
                Already verified as {existing.email}.{" "}
                <button
                  className="text-button danger"
                  type="button"
                  onClick={() => {
                    clearAccess();
                    onVerified();
                  }}
                >
                  Forget this browser
                </button>
              </p>
            )}
            <form onSubmit={submitEmail} className="access-form">
              <label className="sr-only" htmlFor="access-email">
                Email address
              </label>
              <input
                id="access-email"
                className="tld-input access-email"
                type="email"
                required
                autoComplete="email"
                value={email}
                onChange={(event) => {
                  setEmail(event.target.value);
                  setError(null);
                }}
                placeholder="you@example.com"
              />
              <button className="submit" type="submit" disabled={pending || !email.includes("@")}>
                <span>{pending ? "Sending code" : "Email me a code"}</span>
              </button>
            </form>
          </>
        ) : (
          <>
            <p className="panel-kicker">Check your inbox</p>
            <h2 id="access-title">Enter your 6-digit code</h2>
            <p>
              Sent to {email}. It expires in 10 minutes.{" "}
              <button
                className="text-button"
                type="button"
                onClick={() => {
                  setStep("email");
                  setError(null);
                }}
              >
                Use a different email
              </button>
            </p>
            <form onSubmit={submitCode} className="access-form">
              <label className="sr-only" htmlFor="access-code">
                Verification code
              </label>
              <input
                id="access-code"
                className="tld-input access-code-input tabular"
                inputMode="numeric"
                pattern="\d{6}"
                maxLength={6}
                required
                autoComplete="one-time-code"
                value={code}
                onChange={(event) => {
                  setCode(event.target.value.replace(/\D/g, ""));
                  setError(null);
                }}
                placeholder="000000"
              />
              <button className="submit" type="submit" disabled={pending || code.length !== 6}>
                <span>{pending ? "Verifying" : "Verify"}</span>
              </button>
            </form>
          </>
        )}
        {error && (
          <p className="field-error" role="alert">
            {error}
          </p>
        )}
      </div>
    </div>
  );
}
