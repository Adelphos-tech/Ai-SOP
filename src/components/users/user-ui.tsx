"use client";

// ============================================================
// User-management UI primitives — modals, badges, password field,
// credentials box, confirmation dialog. D-Vivid design system.
// ============================================================

import { useState } from "react";
import { SecondaryButton, DangerButton, PrimaryButton } from "@/components/ui";

// ------------------------------------------------------------
// Password generation (client-side, crypto-strong)
// ------------------------------------------------------------

const PW_SETS = [
  "ABCDEFGHJKLMNPQRSTUVWXYZ",
  "abcdefghijkmnpqrstuvwxyz",
  "23456789",
  "!@#$%&*?",
];
const PW_ALL = PW_SETS.join("");

/** Generate a strong password guaranteed to contain every class. */
export function generatePassword(length = 14): string {
  const pick = (set: string) => {
    const buf = new Uint32Array(1);
    crypto.getRandomValues(buf);
    return set[buf[0] % set.length];
  };
  const chars = PW_SETS.map(pick);
  while (chars.length < length) chars.push(pick(PW_ALL));
  // Fisher–Yates shuffle so the guaranteed chars aren't always first.
  for (let i = chars.length - 1; i > 0; i--) {
    const buf = new Uint32Array(1);
    crypto.getRandomValues(buf);
    const j = buf[0] % (i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join("");
}

// ------------------------------------------------------------
// Badges
// ------------------------------------------------------------

export function RoleBadge({ role }: { role: string }) {
  const isAdmin = role === "ADMIN";
  return (
    <span
      className={`px-2.5 py-1 text-xs font-medium rounded-full whitespace-nowrap ${
        isAdmin
          ? "bg-dvivid-primary-light text-dvivid-primary"
          : "bg-gray-100 text-dvivid-text-secondary"
      }`}
    >
      {isAdmin ? "Admin" : "Counselor"}
    </span>
  );
}

export function AccountStatusBadge({ isActive }: { isActive: boolean }) {
  return (
    <span
      className={`px-2.5 py-1 text-xs font-medium rounded-full whitespace-nowrap ${
        isActive
          ? "bg-dvivid-success-light text-dvivid-success"
          : "bg-dvivid-error-light text-dvivid-error"
      }`}
    >
      {isActive ? "Active" : "Disabled"}
    </span>
  );
}

// ------------------------------------------------------------
// Modal shell
// ------------------------------------------------------------

export function Modal({
  title,
  onClose,
  children,
  labelledBy,
}: {
  title: string;
  onClose: () => void;
  children: React.ReactNode;
  labelledBy?: string;
}) {
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/30"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label={labelledBy || title}
    >
      <div
        className="bg-white rounded-card shadow-card p-6 max-w-md w-full mx-4 max-h-[90vh] overflow-y-auto"
        onClick={e => e.stopPropagation()}
      >
        <p className="text-base font-semibold text-dvivid-text-primary mb-4">{title}</p>
        {children}
      </div>
    </div>
  );
}

export function ConfirmDialog({
  title,
  message,
  confirmLabel,
  onConfirm,
  onCancel,
  busy,
  error,
  danger = false,
}: {
  title: string;
  message: string;
  confirmLabel: string;
  onConfirm: () => void;
  onCancel: () => void;
  busy: boolean;
  error?: string;
  danger?: boolean;
}) {
  return (
    <Modal title={title} onClose={() => !busy && onCancel()}>
      <p className="text-sm text-dvivid-text-secondary mb-4">{message}</p>
      {error && <p className="text-sm text-dvivid-error mb-3">{error}</p>}
      <div className="flex gap-3">
        {danger ? (
          <DangerButton onClick={onConfirm} disabled={busy} className="px-4 py-2">
            {busy ? "Working..." : confirmLabel}
          </DangerButton>
        ) : (
          <PrimaryButton onClick={onConfirm} disabled={busy} className="px-4 py-2">
            {busy ? "Working..." : confirmLabel}
          </PrimaryButton>
        )}
        <button
          onClick={onCancel}
          disabled={busy}
          className="px-4 py-2 text-sm font-medium rounded-input border border-dvivid-border text-dvivid-text-primary hover:bg-dvivid-surface-alt transition-colors disabled:opacity-50"
        >
          Cancel
        </button>
      </div>
    </Modal>
  );
}

// ------------------------------------------------------------
// Form bits
// ------------------------------------------------------------

export function FieldLabel({ children }: { children: React.ReactNode }) {
  return (
    <label className="block text-xs font-semibold text-dvivid-text-secondary uppercase tracking-wide mb-1.5">
      {children}
    </label>
  );
}

const INPUT_CLASS =
  "w-full h-10 px-3 border border-dvivid-border rounded-input bg-white text-sm text-dvivid-text-primary placeholder-dvivid-text-muted focus:outline-none focus:ring-2 focus:ring-dvivid-primary/15 focus:border-dvivid-primary transition-colors";

export function TextField({
  label,
  value,
  onChange,
  type = "text",
  placeholder,
  autoComplete,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  type?: string;
  placeholder?: string;
  autoComplete?: string;
}) {
  return (
    <div>
      <FieldLabel>{label}</FieldLabel>
      <input
        type={type}
        value={value}
        onChange={e => onChange(e.target.value)}
        placeholder={placeholder}
        autoComplete={autoComplete}
        className={INPUT_CLASS}
      />
    </div>
  );
}

export function PasswordField({
  label = "Password",
  value,
  onChange,
}: {
  label?: string;
  value: string;
  onChange: (v: string) => void;
}) {
  const [visible, setVisible] = useState(false);
  return (
    <div>
      <FieldLabel>{label}</FieldLabel>
      <div className="flex gap-2">
        <div className="relative flex-1">
          <input
            type={visible ? "text" : "password"}
            value={value}
            onChange={e => onChange(e.target.value)}
            placeholder="Min. 8 characters"
            autoComplete="new-password"
            className={`${INPUT_CLASS} pr-10`}
          />
          <button
            type="button"
            onClick={() => setVisible(v => !v)}
            aria-label={visible ? "Hide password" : "Show password"}
            className="absolute right-2.5 top-1/2 -translate-y-1/2 text-dvivid-text-muted hover:text-dvivid-text-primary transition-colors"
          >
            {visible ? (
              <svg className="w-[18px] h-[18px]" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M3 3l18 18M10.5 10.68a3 3 0 004.24 4.24M7.36 7.35A9.77 9.77 0 002.46 12a9.77 9.77 0 0014.1 4.9m2.02-1.4A9.77 9.77 0 0021.54 12 9.77 9.77 0 0012 6.5c-.68 0-1.34.07-1.98.2" />
              </svg>
            ) : (
              <svg className="w-[18px] h-[18px]" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M2.46 12A9.77 9.77 0 0112 6.5a9.77 9.77 0 019.54 5.5A9.77 9.77 0 0112 17.5 9.77 9.77 0 012.46 12z" />
                <circle cx="12" cy="12" r="3" strokeWidth={1.8} />
              </svg>
            )}
          </button>
        </div>
        <button
          type="button"
          onClick={() => onChange(generatePassword())}
          className="px-3 h-10 text-xs font-medium rounded-input border border-dvivid-border text-dvivid-primary hover:border-dvivid-primary hover:bg-dvivid-primary-light transition-colors whitespace-nowrap"
        >
          Generate
        </button>
      </div>
    </div>
  );
}

// ------------------------------------------------------------
// One-time credentials box (post create / post reset)
// ------------------------------------------------------------

export function CredentialsBox({
  email,
  password,
  heading,
}: {
  email: string;
  password: string;
  heading: string;
}) {
  const [copied, setCopied] = useState(false);

  const copyAll = async () => {
    const text = `Email: ${email}\nPassword: ${password}`;
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const ta = document.createElement("textarea");
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      document.body.removeChild(ta);
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  return (
    <div className="bg-dvivid-primary-light border border-dvivid-primary-border rounded-card p-4 mb-4">
      <p className="text-sm font-semibold text-dvivid-primary mb-3">{heading}</p>
      <div className="space-y-2 text-sm">
        <div className="flex items-center justify-between gap-3">
          <span className="text-dvivid-text-secondary">Email</span>
          <code className="font-mono text-dvivid-text-primary bg-white/70 px-2 py-0.5 rounded">{email}</code>
        </div>
        <div className="flex items-center justify-between gap-3">
          <span className="text-dvivid-text-secondary">Password</span>
          <code className="font-mono text-dvivid-text-primary bg-white/70 px-2 py-0.5 rounded select-all">{password}</code>
        </div>
      </div>
      <button
        type="button"
        onClick={copyAll}
        className="mt-3 w-full px-3 py-2 text-sm font-medium rounded-input bg-white border border-dvivid-primary-border text-dvivid-primary hover:bg-dvivid-primary-light transition-colors"
      >
        {copied ? "Copied!" : "Copy credentials"}
      </button>
      <p className="text-xs text-dvivid-text-muted mt-2">
        Share these with the user — the password will not be shown again.
      </p>
    </div>
  );
}

// ------------------------------------------------------------
// Enable/Disable switch (with self-row tooltip)
// ------------------------------------------------------------

export function ActiveToggle({
  isActive,
  disabled,
  title,
  onToggle,
}: {
  isActive: boolean;
  disabled?: boolean;
  title?: string;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={isActive}
      disabled={disabled}
      title={title}
      onClick={onToggle}
      className={`relative inline-flex h-5 w-9 items-center rounded-full transition-colors ${
        isActive ? "bg-dvivid-success" : "bg-dvivid-border"
      } ${disabled ? "opacity-40 cursor-not-allowed" : "cursor-pointer"}`}
    >
      <span
        className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white transition-transform ${
          isActive ? "translate-x-[18px]" : "translate-x-[3px]"
        }`}
      />
    </button>
  );
}
