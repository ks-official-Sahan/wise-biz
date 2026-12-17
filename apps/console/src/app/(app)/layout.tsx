"use client";

import { useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { Icon } from "@/components/icons.tsx";
import { Alert, Button, ErrorState, SkeletonRows, cx } from "@/components/ui.tsx";
import { ApiError, api } from "@/lib/api.ts";
import { useApprovals } from "@/lib/approvals.ts";
import { NAV, NAV_GROUPS } from "@/lib/nav.ts";
import { badgeText, unreadLabel, useUnreadCount } from "@/lib/notifications.ts";
import { keys, useMyTenants, useSubscription } from "@/lib/queries.ts";
import { useSession, useSignOut } from "@/lib/session.ts";
import { TenantProvider } from "@/lib/tenant.tsx";

import { CommandPalette, OPEN_PALETTE } from "./command-palette.tsx";
import s from "./shell.module.css";

import type { ReactNode } from "react";

/**
 * Signed-in frame. Guards in order: session (else sign-in), at least one business (else setup), an active business
 * on the session (else switch to the first), onboarding finished (else the wizard).
 */
export default function AppLayout({ children }: { readonly children: ReactNode }) {
  const router = useRouter();
  const pathname = usePathname();
  const session = useSession();
  const signOut = useSignOut();
  const signedIn = session.data !== null;
  const tenants = useMyTenants(signedIn);
  const activeId = session.data?.session.activeTenantId ?? null;
  const list = useMemo(() => tenants.data?.tenants ?? [], [tenants.data]);
  const active = list.find((t) => t.tenantId === activeId) ?? null;

  const qc = useQueryClient();
  const autoSwitching = useRef(false);
  const [switchError, setSwitchError] = useState<string | null>(null);
  const moreRef = useRef<HTMLDialogElement>(null);
  /** Activates a business on the session and drops every cached query of the previous one. */
  const switchTenant = useCallback(
    async (tenantId: string): Promise<void> => {
      await api("POST", "/v1/tenancy/switch", { body: { tenantId } });
      if (activeId !== null) qc.removeQueries({ queryKey: keys.tenant(activeId) });
      await qc.invalidateQueries({ queryKey: keys.me });
      await session.refetch();
    },
    [qc, activeId, session],
  );

  useEffect(() => {
    if (session.isPending) return;
    if (!signedIn) {
      router.replace(`/sign-in?next=${encodeURIComponent(pathname)}` as never);
      return;
    }
    if (tenants.isPending || tenants.isError) return;
    if (list.length === 0) {
      router.replace("/setup");
      return;
    }
    if (active === null) {
      const first = list[0];
      if (first !== undefined && !autoSwitching.current) {
        autoSwitching.current = true;
        void switchTenant(first.tenantId).catch(() => {
          autoSwitching.current = false;
        });
      }
      return;
    }
    if (active.onboardedAt === null && pathname !== "/onboarding") {
      router.replace("/onboarding");
    }
  }, [
    session.isPending,
    signedIn,
    tenants.isPending,
    tenants.isError,
    list,
    active,
    pathname,
    router,
    switchTenant,
  ]);

  if (signedIn && tenants.isError) {
    return (
      <main className={s.main}>
        <ErrorState error={tenants.error} onRetry={() => void tenants.refetch()} />
      </main>
    );
  }
  if (session.isPending || !signedIn || tenants.isPending || active === null) {
    return (
      <main className={s.main}>
        <SkeletonRows label="Loading your business" rows={6} />
      </main>
    );
  }

  const userId = session.data?.user.id ?? "";

  return (
    <TenantProvider tenant={active} tenants={list} userId={userId}>
      <div className={s.shell}>
        <nav className={s.side} aria-label="Main">
          <div className={s.brand}>
            {active.name}
            <span className={s.brandSub}>wise-biz console</span>
          </div>
          <NavGroups pathname={pathname} tenantId={active.tenantId} />
        </nav>
        <header className={s.top}>
          <label className="sr-only" htmlFor="tenant-switcher">
            Business
          </label>
          <select
            id="tenant-switcher"
            className={s.switcher}
            value={active.tenantId}
            onChange={(e) => {
              setSwitchError(null);
              void switchTenant(e.target.value)
                .then(() => {
                  router.refresh();
                })
                .catch((err: unknown) => {
                  setSwitchError(
                    err instanceof ApiError
                      ? (err.problem.detail ?? err.message)
                      : "Could not switch business.",
                  );
                });
            }}
          >
            {list.map((t) => (
              <option key={t.tenantId} value={t.tenantId}>
                {t.name}
              </option>
            ))}
          </select>
          <span className={s.grow} />
          <button type="button" className={cx(s.search, s.hideSmall)} onClick={openPalette}>
            <Icon name="search" className={s.icon} />
            Search
            <span className={s.kbd} aria-hidden>
              Ctrl K
            </span>
          </button>
          <Bell tenantId={active.tenantId} />
          <Button
            variant="ghost"
            onClick={() => {
              void signOut()
                .then(() => {
                  router.replace("/sign-in");
                })
                .catch(() => {
                  setSwitchError("Could not sign out. Check your connection and try again.");
                });
            }}
          >
            Sign out
          </Button>
        </header>
        <main id="main" className={s.main}>
          {switchError === null ? null : <Alert tone="danger">{switchError}</Alert>}
          <SubscriptionBanner tenantId={active.tenantId} />
          {children}
        </main>
        <nav className={s.bottom} aria-label="Main (compact)">
          {NAV.filter((n) => n.primary).map((n) => (
            <Link
              key={n.href}
              href={n.href}
              className={s.link}
              aria-current={pathname === n.href ? "page" : undefined}
            >
              <Icon name={n.icon} className={s.icon} />
              <span className={s.linkText}>{n.label}</span>
            </Link>
          ))}
          <button type="button" className={s.link} onClick={openPalette}>
            <Icon name="search" className={s.icon} />
            <span className={s.linkText}>Search</span>
          </button>
          <button
            type="button"
            className={s.link}
            aria-haspopup="dialog"
            onClick={() => moreRef.current?.showModal()}
          >
            <Icon name="grid" className={s.icon} />
            <span className={s.linkText}>More</span>
          </button>
        </nav>
        <dialog
          ref={moreRef}
          className={s.more}
          aria-label="All sections"
          onClick={(e) => {
            // Backdrop click or any link inside closes the sheet.
            if (e.target === e.currentTarget || (e.target as Element).closest("a") !== null) {
              e.currentTarget.close();
            }
          }}
        >
          <NavGroups pathname={pathname} tenantId={active.tenantId} />
        </dialog>
        <CommandPalette />
      </div>
    </TenantProvider>
  );
}

function openPalette(): void {
  window.dispatchEvent(new Event(OPEN_PALETTE));
}

/** Every section, grouped under its heading; used by the rail and the phone "More" sheet. */
function NavGroups({
  pathname,
  tenantId,
}: {
  readonly pathname: string;
  readonly tenantId: string;
}) {
  return NAV_GROUPS.map((g) => {
    const items = NAV.filter((n) => n.group === g.id);
    return (
      <div key={g.id} className={s.group} role="group" aria-label={g.label ?? undefined}>
        {g.label === null ? null : (
          <span className={s.groupLabel} aria-hidden>
            {g.label}
          </span>
        )}
        {items.map((n) => (
          <Link
            key={n.href}
            href={n.href}
            prefetch
            className={s.link}
            aria-current={pathname === n.href ? "page" : undefined}
          >
            <Icon name={n.icon} className={s.icon} />
            <span className={s.linkText}>{n.label}</span>
            {n.href === "/approvals" ? <ApprovalsCount tenantId={tenantId} /> : null}
          </Link>
        ))}
      </div>
    );
  });
}

/** How many things wait for a decision, next to the Approvals link; nothing is drawn when nothing waits. */
function ApprovalsCount({ tenantId }: { readonly tenantId: string }) {
  const { label } = useApprovals(tenantId);
  if (label === "") return null;
  return (
    <span className={s.count}>
      <span aria-hidden>{label}</span>
      <span className="sr-only">{` (${label} waiting)`}</span>
    </span>
  );
}

/** The bell: a link to the notifications page with an unread badge that the screen reader hears as part of the name. */
function Bell({ tenantId }: { readonly tenantId: string }) {
  const unread = useUnreadCount(tenantId).data ?? 0;
  return (
    <Link href="/notifications" className={s.bell} aria-label={unreadLabel(unread)}>
      <svg
        aria-hidden
        viewBox="0 0 24 24"
        width="20"
        height="20"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" />
        <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
      </svg>
      {unread > 0 ? <span className={s.badge}>{badgeText(unread)}</span> : null}
    </Link>
  );
}

const BANNER: Record<string, string> = {
  past_due: "Your subscription payment is overdue. Pay the invoice in Billing.",
  grace:
    "Your account is in grace: new branches, terminals and users are paused until the invoice is paid.",
  suspended:
    "Your subscription is suspended: changes are refused and new shifts cannot open. Pay in Billing.",
};

/** Shown to billing:view holders only (the query is 404 for everyone else, which renders nothing). */
function SubscriptionBanner({ tenantId }: { readonly tenantId: string }) {
  const sub = useSubscription(tenantId);
  const text = sub.data === undefined ? undefined : BANNER[sub.data.status];
  return text === undefined ? null : <Alert tone="danger">{text}</Alert>;
}
