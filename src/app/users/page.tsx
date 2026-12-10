"use client";

// ============================================================
// /users — admin-only user management.
// ============================================================
// Client guard: a fresh /api/auth/me read must return role=ADMIN or
// the page redirects to /students. Every mutation is independently
// enforced by requireAdmin() on /api/admin/users/*.
// ============================================================

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import {
  PageContainer, PageHeader, PrimaryButton, EmptyState,
  LoadingRows, ErrorState, SecondaryButton,
} from "@/components/ui";
import {
  AccountStatusBadge, ActiveToggle, ConfirmDialog, CredentialsBox,
  FieldLabel, Modal, PasswordField, RoleBadge, TextField,
} from "@/components/users/user-ui";
import { fetchCurrentConsultantFresh, CurrentConsultant } from "@/lib/auth/use-current-consultant";

interface AdminUser {
  id: string;
  name: string;
  email: string;
  role: string;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

function fmtDate(iso: string): string {
  const d = new Date(iso);
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

function initials(name: string): string {
  return name.split(/\s+/).map(w => w[0] || "").slice(0, 2).join("").toUpperCase() || "?";
}

// ------------------------------------------------------------
// Add user modal — on success swaps to the credentials box.
// ------------------------------------------------------------
function AddUserModal({
  onClose,
  onCreated,
}: {
  onClose: () => void;
  onCreated: () => void;
}) {
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [role, setRole] = useState("CONSULTANT");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [created, setCreated] = useState<{ email: string; password: string } | null>(null);

  const submit = async () => {
    setBusy(true);
    setError("");
    try {
      const res = await fetch("/api/admin/users", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, email, role, password }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(data.error || "Failed to create user.");
        return;
      }
      setCreated({ email, password });
      onCreated();
    } catch {
      setError("Failed to create user. Please try again.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title={created ? "User Created" : "Add User"} onClose={onClose}>
      {created ? (
        <>
          <CredentialsBox
            heading="User Created — Copy Login Credentials"
            email={created.email}
            password={created.password}
          />
          <PrimaryButton onClick={onClose} className="w-full">Done</PrimaryButton>
        </>
      ) : (
        <div className="space-y-4">
          <TextField label="Full Name" value={name} onChange={setName} placeholder="e.g. Priya Sharma" autoComplete="off" />
          <TextField label="Email" value={email} onChange={setEmail} type="email" placeholder="name@dvivid.com" autoComplete="off" />
          <div>
            <FieldLabel>Role</FieldLabel>
            <select
              value={role}
              onChange={e => setRole(e.target.value)}
              className="w-full h-10 px-3 border border-dvivid-border rounded-input bg-white text-sm text-dvivid-text-primary focus:outline-none focus:ring-2 focus:ring-dvivid-primary/15 focus:border-dvivid-primary transition-colors"
            >
              <option value="CONSULTANT">Counselor — full SOP workflow</option>
              <option value="ADMIN">Admin — can also manage users</option>
            </select>
          </div>
          <PasswordField value={password} onChange={setPassword} />
          {error && <p className="text-sm text-dvivid-error">{error}</p>}
          <div className="flex gap-3 pt-1">
            <PrimaryButton
              onClick={submit}
              disabled={busy || !name.trim() || !email.trim() || password.length < 8}
              className="px-4 py-2"
            >
              {busy ? "Creating..." : "Create user"}
            </PrimaryButton>
            <SecondaryButton onClick={onClose} disabled={busy} className="px-4 py-2">Cancel</SecondaryButton>
          </div>
        </div>
      )}
    </Modal>
  );
}

// ------------------------------------------------------------
// Edit modal — name + role only (email is the account identity).
// ------------------------------------------------------------
function EditUserModal({
  user,
  onClose,
  onSaved,
}: {
  user: AdminUser;
  onClose: () => void;
  onSaved: (u: AdminUser) => void;
}) {
  const [name, setName] = useState(user.name);
  const [role, setRole] = useState(user.role);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const submit = async () => {
    setBusy(true);
    setError("");
    try {
      const res = await fetch(`/api/admin/users/${user.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, role }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(data.error || "Failed to update user.");
        return;
      }
      onSaved(data.user);
      onClose();
    } catch {
      setError("Failed to update user. Please try again.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title={`Edit ${user.name}`} onClose={() => !busy && onClose()}>
      <div className="space-y-4">
        <TextField label="Full Name" value={name} onChange={setName} />
        <div>
          <FieldLabel>Role</FieldLabel>
          <select
            value={role}
            onChange={e => setRole(e.target.value)}
            className="w-full h-10 px-3 border border-dvivid-border rounded-input bg-white text-sm text-dvivid-text-primary focus:outline-none focus:ring-2 focus:ring-dvivid-primary/15 focus:border-dvivid-primary transition-colors"
          >
            <option value="CONSULTANT">Counselor</option>
            <option value="ADMIN">Admin</option>
          </select>
        </div>
        {error && <p className="text-sm text-dvivid-error">{error}</p>}
        <div className="flex gap-3 pt-1">
          <PrimaryButton onClick={submit} disabled={busy || !name.trim()} className="px-4 py-2">
            {busy ? "Saving..." : "Save changes"}
          </PrimaryButton>
          <SecondaryButton onClick={onClose} disabled={busy} className="px-4 py-2">Cancel</SecondaryButton>
        </div>
      </div>
    </Modal>
  );
}

// ------------------------------------------------------------
// Reset password modal — after save shows a copy-credentials box.
// ------------------------------------------------------------
function ResetPasswordModal({
  user,
  onClose,
}: {
  user: AdminUser;
  onClose: () => void;
}) {
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState(false);

  const submit = async () => {
    setBusy(true);
    setError("");
    try {
      const res = await fetch(`/api/admin/users/${user.id}/reset-password`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(data.error || "Failed to reset password.");
        return;
      }
      setDone(true);
    } catch {
      setError("Failed to reset password. Please try again.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title={done ? "Password Reset" : `Reset Password — ${user.name}`} onClose={onClose}>
      {done ? (
        <>
          <CredentialsBox heading="New Password — Copy Credentials" email={user.email} password={password} />
          <PrimaryButton onClick={onClose} className="w-full">Done</PrimaryButton>
        </>
      ) : (
        <div className="space-y-4">
          <PasswordField label="New password" value={password} onChange={setPassword} />
          <p className="text-xs text-dvivid-text-muted">
            The user's current sessions will be signed out immediately.
          </p>
          {error && <p className="text-sm text-dvivid-error">{error}</p>}
          <div className="flex gap-3 pt-1">
            <PrimaryButton onClick={submit} disabled={busy || password.length < 8} className="px-4 py-2">
              {busy ? "Saving..." : "Set new password"}
            </PrimaryButton>
            <SecondaryButton onClick={onClose} disabled={busy} className="px-4 py-2">Cancel</SecondaryButton>
          </div>
        </div>
      )}
    </Modal>
  );
}

// ------------------------------------------------------------
// Row actions menu — Edit + Reset password.
// ------------------------------------------------------------
function RowMenu({
  user,
  onEdit,
  onReset,
}: {
  user: AdminUser;
  onEdit: () => void;
  onReset: () => void;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDocClick = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("mousedown", onDocClick);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDocClick);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <div className="relative" ref={ref}>
      <button
        onClick={() => setOpen(v => !v)}
        className="p-1.5 rounded-input text-dvivid-text-muted hover:text-dvivid-text-primary hover:bg-dvivid-surface-alt transition-colors"
        aria-label={`Actions for ${user.name}`}
        aria-haspopup="menu"
        aria-expanded={open}
      >
        <svg className="w-5 h-5" fill="currentColor" viewBox="0 0 24 24" aria-hidden="true">
          <circle cx="5" cy="12" r="1.75" /><circle cx="12" cy="12" r="1.75" /><circle cx="19" cy="12" r="1.75" />
        </svg>
      </button>
      {open && (
        <div role="menu" className="absolute right-0 top-full mt-1 w-44 bg-white border border-dvivid-border rounded-input shadow-card-hover z-20 py-1">
          <button role="menuitem" onClick={() => { setOpen(false); onEdit(); }}
            className="block w-full text-left px-4 py-2 text-sm text-dvivid-text-primary hover:bg-dvivid-surface-alt">
            Edit user
          </button>
          <button role="menuitem" onClick={() => { setOpen(false); onReset(); }}
            className="block w-full text-left px-4 py-2 text-sm text-dvivid-text-primary hover:bg-dvivid-surface-alt">
            Reset password
          </button>
        </div>
      )}
    </div>
  );
}

// ------------------------------------------------------------
// Page
// ------------------------------------------------------------
export default function UsersPage() {
  const router = useRouter();
  const [me, setMe] = useState<CurrentConsultant | null>(null);
  const [gate, setGate] = useState<"checking" | "ok">("checking");

  const [query, setQuery] = useState("");
  const [users, setUsers] = useState<AdminUser[]>([]);
  const [total, setTotal] = useState(0);
  const [activeTotal, setActiveTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState("");

  const [showAdd, setShowAdd] = useState(false);
  const [editTarget, setEditTarget] = useState<AdminUser | null>(null);
  const [resetTarget, setResetTarget] = useState<AdminUser | null>(null);
  const [toggleTarget, setToggleTarget] = useState<AdminUser | null>(null);
  const [toggleBusy, setToggleBusy] = useState(false);
  const [toggleError, setToggleError] = useState("");

  // ---- Admin gate: fresh role read; non-admins go to /students ----
  useEffect(() => {
    let live = true;
    fetchCurrentConsultantFresh().then(c => {
      if (!live) return;
      if (!c || c.role !== "ADMIN") {
        router.replace("/students");
        return;
      }
      setMe(c);
      setGate("ok");
    });
    return () => { live = false; };
  }, [router]);

  const fetchUsers = useCallback(async (q: string) => {
    setLoading(true);
    setLoadError("");
    try {
      const params = q.trim() ? `?q=${encodeURIComponent(q.trim())}` : "";
      const res = await fetch(`/api/admin/users${params}`);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setLoadError(data.error || "Failed to load users.");
        setUsers([]);
        return;
      }
      setUsers(data.users || []);
      setTotal(data.total ?? (data.users || []).length);
      setActiveTotal(data.active ?? 0);
    } catch {
      setLoadError("Failed to load users. Please check your connection and try again.");
      setUsers([]);
    } finally {
      setLoading(false);
      setLoaded(true);
    }
  }, []);

  useEffect(() => {
    if (gate === "ok") fetchUsers("");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gate]);

  useEffect(() => {
    const timer = setTimeout(() => {
      if (loaded) fetchUsers(query);
    }, 350);
    return () => clearTimeout(timer);
  }, [query, loaded, fetchUsers]);

  const applyToggle = async () => {
    if (!toggleTarget) return;
    setToggleBusy(true);
    setToggleError("");
    try {
      const res = await fetch(`/api/admin/users/${toggleTarget.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ isActive: !toggleTarget.isActive }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setToggleError(data.error || "Failed to update user status.");
        return;
      }
      setToggleTarget(null);
      fetchUsers(query);
    } catch {
      setToggleError("Failed to update user status. Please try again.");
    } finally {
      setToggleBusy(false);
    }
  };

  const onUserSaved = (u: AdminUser) => {
    setUsers(prev => prev.map(x => (x.id === u.id ? u : x)));
    // Role/active counts can change via edit — refresh the pills.
    fetchUsers(query);
  };

  if (gate === "checking") {
    return (
      <PageContainer>
        <div className="bg-white border border-dvivid-border rounded-card"><LoadingRows rows={6} /></div>
      </PageContainer>
    );
  }

  return (
    <PageContainer>
      <PageHeader
        title="User Management"
        subtitle="Manage portal accounts — admins and counselors"
        action={<PrimaryButton onClick={() => setShowAdd(true)}>+ Add User</PrimaryButton>}
      />

      {/* Count pills + search */}
      <div className="flex flex-wrap items-center gap-3 mb-5">
        <span className="px-3 py-1.5 bg-white border border-dvivid-border rounded-full text-xs font-medium text-dvivid-text-secondary">
          {total} user{total !== 1 ? "s" : ""}
        </span>
        <span className="px-3 py-1.5 bg-dvivid-success-light border border-dvivid-success/20 rounded-full text-xs font-medium text-dvivid-success">
          {activeTotal} active
        </span>
        <div className="relative flex-1 min-w-[220px] max-w-md ml-auto">
          <svg className="absolute left-3.5 top-1/2 -translate-y-1/2 w-4 h-4 text-dvivid-text-muted pointer-events-none" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
          </svg>
          <input
            type="search"
            value={query}
            onChange={e => setQuery(e.target.value)}
            placeholder="Search by name or email..."
            aria-label="Search users"
            className="w-full h-10 pl-10 pr-4 border border-dvivid-border rounded-input bg-white text-sm text-dvivid-text-primary placeholder-dvivid-text-muted focus:outline-none focus:ring-2 focus:ring-dvivid-primary/15 focus:border-dvivid-primary transition-colors"
          />
        </div>
      </div>

      {/* States */}
      {loading && <div className="bg-white border border-dvivid-border rounded-card"><LoadingRows rows={6} /></div>}

      {!loading && loadError && (
        <div className="bg-white border border-dvivid-border rounded-card">
          <ErrorState title="We couldn't load the user list" description={loadError} onRetry={() => fetchUsers(query)} />
        </div>
      )}

      {!loading && !loadError && loaded && users.length === 0 && (
        <div className="bg-white border border-dvivid-border rounded-card">
          <EmptyState
            title={query ? "No matching users" : "No users found"}
            description={query ? `No users match "${query}".` : "Add a user to give them portal access."}
            action={!query ? <PrimaryButton onClick={() => setShowAdd(true)}>+ Add User</PrimaryButton> : undefined}
          />
        </div>
      )}

      {/* Users table */}
      {!loading && !loadError && users.length > 0 && (
        <div className="bg-white border border-dvivid-border rounded-card overflow-hidden">
          <table className="w-full text-sm" role="table">
            <thead>
              <tr className="border-b border-dvivid-border bg-dvivid-surface-alt/60 text-left">
                <th className="px-4 py-2.5 text-xs font-semibold text-dvivid-text-secondary uppercase tracking-wide">Name</th>
                <th className="px-4 py-2.5 text-xs font-semibold text-dvivid-text-secondary uppercase tracking-wide hidden md:table-cell">Email</th>
                <th className="px-4 py-2.5 text-xs font-semibold text-dvivid-text-secondary uppercase tracking-wide">Role</th>
                <th className="px-4 py-2.5 text-xs font-semibold text-dvivid-text-secondary uppercase tracking-wide">Status</th>
                <th className="px-4 py-2.5 text-xs font-semibold text-dvivid-text-secondary uppercase tracking-wide hidden lg:table-cell">Created</th>
                <th className="px-4 py-2.5 w-12" aria-label="Actions" />
              </tr>
            </thead>
            <tbody className="divide-y divide-dvivid-border-light">
              {users.map(u => {
                const isSelf = me?.id === u.id;
                return (
                  <tr key={u.id} className="hover:bg-dvivid-surface-alt/70 transition-colors">
                    <td className="px-4 py-3">
                      <div className="flex items-center gap-3 min-w-0">
                        <span className="w-9 h-9 rounded-full bg-dvivid-primary-light flex items-center justify-center flex-shrink-0 text-xs font-semibold text-dvivid-primary">
                          {initials(u.name)}
                        </span>
                        <span className="min-w-0">
                          <span className="block font-medium text-dvivid-text-primary truncate">
                            {u.name}{isSelf && <span className="text-dvivid-text-muted font-normal"> (you)</span>}
                          </span>
                          <span className="block text-xs text-dvivid-text-muted truncate md:hidden">{u.email}</span>
                        </span>
                      </div>
                    </td>
                    <td className="px-4 py-3 text-dvivid-text-secondary hidden md:table-cell">{u.email}</td>
                    <td className="px-4 py-3"><RoleBadge role={u.role} /></td>
                    <td className="px-4 py-3">
                      <div className="flex items-center gap-2.5">
                        <AccountStatusBadge isActive={u.isActive} />
                        <ActiveToggle
                          isActive={u.isActive}
                          disabled={isSelf}
                          title={isSelf ? "You cannot disable your own account" : (u.isActive ? "Disable account" : "Enable account")}
                          onToggle={() => { setToggleError(""); setToggleTarget(u); }}
                        />
                      </div>
                    </td>
                    <td className="px-4 py-3 text-dvivid-text-muted text-xs whitespace-nowrap hidden lg:table-cell">{fmtDate(u.createdAt)}</td>
                    <td className="px-4 py-3 text-right">
                      <RowMenu user={u} onEdit={() => setEditTarget(u)} onReset={() => setResetTarget(u)} />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {/* Modals */}
      {showAdd && <AddUserModal onClose={() => setShowAdd(false)} onCreated={() => fetchUsers(query)} />}
      {editTarget && <EditUserModal user={editTarget} onClose={() => setEditTarget(null)} onSaved={onUserSaved} />}
      {resetTarget && <ResetPasswordModal user={resetTarget} onClose={() => setResetTarget(null)} />}
      {toggleTarget && (
        <ConfirmDialog
          title={toggleTarget.isActive ? `Disable ${toggleTarget.name}?` : `Enable ${toggleTarget.name}?`}
          message={
            toggleTarget.isActive
              ? "They will be signed out immediately and unable to log in until re-enabled."
              : "They will be able to log in to the portal again."
          }
          confirmLabel={toggleTarget.isActive ? "Yes, disable" : "Yes, enable"}
          danger={toggleTarget.isActive}
          busy={toggleBusy}
          error={toggleError}
          onConfirm={applyToggle}
          onCancel={() => setToggleTarget(null)}
        />
      )}
    </PageContainer>
  );
}
