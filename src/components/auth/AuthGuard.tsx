"use client";

import { useEffect, useState, useCallback } from "react";
import { useRouter, usePathname } from "next/navigation";

interface ConsultantInfo {
  id: string;
  name: string;
  email: string;
  role: string;
}

/**
 * Client-side auth guard.
 * Checks /api/auth/me on mount. If not authenticated, redirects to /login.
 * Shows a loading spinner while checking.
 */
export function AuthGuard({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const pathname = usePathname();
  const [checking, setChecking] = useState(true);
  const [consultant, setConsultant] = useState<ConsultantInfo | null>(null);

  const checkAuth = useCallback(async () => {
    // Don't auth-check the login page itself or the public student intake
    // questionnaire — the shareable token is the credential there.
    if (pathname === "/login" || pathname?.startsWith("/intake/")) {
      setChecking(false);
      return;
    }
    try {
      const res = await fetch("/api/auth/me");
      if (res.status === 401) {
        // Hard navigation on purpose: a router.replace here raced the
        // client-side RSC redirect on the prerendered `/` page and crashed
        // the app router (React error #310). A document load cannot race
        // the router, and the spinner stays up until the browser leaves.
        window.location.replace(`/login?redirect=${encodeURIComponent(pathname || "/")}`);
        return;
      }
      const data = await res.json();
      if (data.consultant) {
        setConsultant(data.consultant);
      }
      setChecking(false);
    } catch {
      window.location.replace("/login");
    }
  }, [router, pathname]);

  useEffect(() => {
    checkAuth();
  }, [checkAuth]);

  if (checking) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-dvivid-page-bg">
        <div className="w-8 h-8 border-3 border-dvivid-primary border-t-transparent rounded-full animate-spin" />
      </div>
    );
  }

  return <>{children}</>;
}

/**
 * Logout button — calls POST /api/auth/session (destroys session)
 * then redirects to /login.
 */
export function LogoutButton({ confirmLeave }: { confirmLeave?: () => boolean }) {
  const router = useRouter();
  const [loading, setLoading] = useState(false);

  const handleLogout = async () => {
    if (confirmLeave && !confirmLeave()) return;
    setLoading(true);
    try {
      await fetch("/api/auth/session", { method: "POST" });
    } finally {
      router.replace("/login");
    }
  };

  return (
    <button
      onClick={handleLogout}
      disabled={loading}
      className="text-sm text-dvivid-text-secondary hover:text-dvivid-error transition-colors px-2 py-1"
      title="Sign out"
    >
      {loading ? "..." : "Sign out"}
    </button>
  );
}
