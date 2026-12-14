"use client";

// ============================================================
// AppSidebar — consultant workspace navigation.
// Compact Linear-style rail: brand mark, primary sections,
// restrained active state. Only routes that exist are listed.
// ============================================================

import Link from "next/link";
import Image from "next/image";
import { usePathname } from "next/navigation";
import { useNavigationGuard } from "./NavigationGuardContext";
import { useCurrentConsultant } from "@/lib/auth/use-current-consultant";

interface NavItem {
  href: string;
  label: string;
  icon: React.ReactNode;
}

const ICONS = {
  students: (
    <svg className="w-[18px] h-[18px]" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M17 20h5v-2a4 4 0 00-3-3.87M9 20H4v-2a4 4 0 013-3.87M16 3.13a4 4 0 010 7.75M12 14a4 4 0 100-8 4 4 0 000 8z" />
    </svg>
  ),
  applications: (
    <svg className="w-[18px] h-[18px]" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M9 12h6m-6 4h6M9 8h6M5 3h14a1 1 0 011 1v16a1 1 0 01-1 1H5a1 1 0 01-1-1V4a1 1 0 011-1z" />
    </svg>
  ),
  requirements: (
    <svg className="w-[18px] h-[18px]" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M12 6.25v11.5m0-11.5c-.75-1.2-2.25-1.75-4-1.75-1.6 0-3 .3-4 .75v11.5c1-.45 2.4-.75 4-.75 1.75 0 3.25.55 4 1.75m0-11.5c.75-1.2 2.25-1.75 4-1.75 1.6 0 3 .3 4 .75v11.5c-1-.45-2.4-.75-4-.75-1.75 0-3.25.55-4 1.75" />
    </svg>
  ),
  humanizer: (
    <svg className="w-[18px] h-[18px]" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M9.5 3.5l1.7 4.3 4.3 1.7-4.3 1.7-1.7 4.3-1.7-4.3-4.3-1.7 4.3-1.7 1.7-4.3zM17.5 14l.9 2.1 2.1.9-2.1.9-.9 2.1-.9-2.1-2.1-.9 2.1-.9.9-2.1z" />
    </svg>
  ),
  settings: (
    <svg className="w-[18px] h-[18px]" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M10.3 4.3c.4-1.7 3-1.7 3.4 0a1.7 1.7 0 002.6 1.1c1.5-.9 3.3.8 2.4 2.4a1.7 1.7 0 001 2.5c1.8.4 1.8 3 0 3.4a1.7 1.7 0 00-1 2.6c.9 1.5-.9 3.3-2.4 2.4a1.7 1.7 0 00-2.6 1c-.4 1.8-3 1.8-3.4 0a1.7 1.7 0 00-2.5-1c-1.6.9-3.3-.9-2.4-2.4a1.7 1.7 0 00-1.1-2.6c-1.7-.4-1.7-3 0-3.4a1.7 1.7 0 001.1-2.5c-.9-1.6.8-3.3 2.4-2.4a1.7 1.7 0 002.5-1.1z" />
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
    </svg>
  ),
  database: (
    <svg className="w-[18px] h-[18px]" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M12 8c4.42 0 8-1.34 8-3s-3.58-3-8-3-8 1.34-8 3 3.58 3 8 3zm8 3c0 1.66-3.58 3-8 3s-8-1.34-8-3m16 6c0 1.66-3.58 3-8 3s-8-1.34-8-3M4 5v12c0 1.66 3.58 3 8 3s8-1.34 8-3V5" />
    </svg>
  ),
  users: (
    <svg className="w-[18px] h-[18px]" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M15 19.25a3.5 3.5 0 00-6 0M12 11.75a3 3 0 100-6 3 3 0 000 6zM19.5 19.25a4.98 4.98 0 00-2.5-4.33M16 3.88a3 3 0 010 5.73M4.5 19.25a4.98 4.98 0 012.5-4.33M8 3.88a3 3 0 000 5.73" />
    </svg>
  ),
  profiler: (
    <svg className="w-[18px] h-[18px]" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M9.75 12a2.25 2.25 0 104.5 0 2.25 2.25 0 00-4.5 0zM12 3.75c-4.14 0-7.5 3.13-8.4 7.11l-.35 1.39c-.14.56.46 1 1 .8l1.54-.58a7.5 7.5 0 0010.08-1.02M12 20.25c4.14 0 7.5-3.13 8.4-7.11l.35-1.39c.14-.56-.46-1-1-.8l-1.54.58a7.5 7.5 0 00-10.08 1.02" />
    </svg>
  ),
  universities: (
    <svg className="w-[18px] h-[18px]" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M12 4.5l9 4.5-9 4.5-9-4.5 9-4.5zM6.5 11.5V16c0 1.5 2.5 3 5.5 3s5.5-1.5 5.5-3v-4.5M21 9.5V15" />
    </svg>
  ),
};

const NAV_ITEMS: NavItem[] = [
  { href: "/students", label: "Students", icon: ICONS.students },
  { href: "/applications", label: "Applications", icon: ICONS.applications },
  { href: "/profiler", label: "Smart Profiler", icon: ICONS.profiler },
  { href: "/universities", label: "Universities", icon: ICONS.universities },
  { href: "/requirements-library", label: "Requirements", icon: ICONS.requirements },
  { href: "/humanizer", label: "Humanizer & AI Check", icon: ICONS.humanizer },
];

const ADMIN_NAV_ITEM: NavItem = { href: "/users", label: "Users", icon: ICONS.users };
// Admin-only visual database over all profiler student records.
const STUDENT_DB_NAV_ITEM: NavItem = { href: "/student-database", label: "Student Database", icon: ICONS.database };
// Personal settings — every signed-in counselor and admin.
const SETTINGS_NAV_ITEM: NavItem = { href: "/settings", label: "Settings", icon: ICONS.settings };

function NavList({ onNavigate }: { onNavigate?: () => void }) {
  const pathname = usePathname();
  const { checkGuard } = useNavigationGuard();
  const consultant = useCurrentConsultant();

  // "Users" is admin-only — every admin API still enforces requireAdmin().
  const items = consultant?.role === "ADMIN" ? [...NAV_ITEMS, ADMIN_NAV_ITEM, STUDENT_DB_NAV_ITEM, SETTINGS_NAV_ITEM] : [...NAV_ITEMS, SETTINGS_NAV_ITEM];

  const handleClick = (href: string) => (e: React.MouseEvent) => {
    if (!checkGuard(href)) {
      e.preventDefault();
      return;
    }
    onNavigate?.();
  };

  return (
    <nav className="flex flex-col gap-0.5 px-3 mt-2" aria-label="Primary">
      {items.map(item => {
        const active =
          pathname === item.href ||
          (item.href !== "/" && pathname.startsWith(item.href + "/"));
        return (
          <Link
            key={item.href}
            href={item.href}
            onClick={handleClick(item.href)}
            aria-current={active ? "page" : undefined}
            className={`flex items-center gap-2.5 px-3 py-2 rounded-input text-sm font-medium transition-colors ${
              active
                ? "bg-dvivid-primary-light text-dvivid-primary"
                : "text-dvivid-text-secondary hover:bg-dvivid-surface-alt hover:text-dvivid-text-primary"
            }`}
          >
            <span className={active ? "text-dvivid-primary" : "text-dvivid-text-muted"}>{item.icon}</span>
            {item.label}
          </Link>
        );
      })}
    </nav>
  );
}

function Brand() {
  const { checkGuard } = useNavigationGuard();
  return (
    <Link
      href="/students"
      onClick={(e) => {
        if (!checkGuard("/students")) e.preventDefault();
      }}
      className="flex items-center gap-2.5 px-5 h-16 border-b border-dvivid-border-light"
      aria-label="D-Vivid home"
    >
      <Image src="/dvivid_logo.png" alt="D-Vivid" width={110} height={33} priority className="h-[33px] w-auto" />
    </Link>
  );
}

export function AppSidebar() {
  return (
    <aside className="hidden lg:flex w-[232px] flex-shrink-0 flex-col bg-white border-r border-dvivid-border sticky top-0 h-screen">
      <Brand />
      <NavList />
    </aside>
  );
}

export function AppSidebarMobile({ open, onClose }: { open: boolean; onClose: () => void }) {
  if (!open) return null;
  return (
    <div className="lg:hidden fixed inset-0 z-50" role="dialog" aria-modal="true" aria-label="Navigation">
      <div className="absolute inset-0 bg-black/30" onClick={onClose} aria-hidden="true" />
      <aside className="absolute left-0 top-0 bottom-0 w-[248px] bg-white border-r border-dvivid-border shadow-card flex flex-col">
        <div className="flex items-center justify-between pr-3">
          <Brand />
          <button
            onClick={onClose}
            className="p-2 rounded-input text-dvivid-text-secondary hover:bg-dvivid-surface-alt"
            aria-label="Close navigation"
          >
            <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>
        <NavList onNavigate={onClose} />
      </aside>
    </div>
  );
}
