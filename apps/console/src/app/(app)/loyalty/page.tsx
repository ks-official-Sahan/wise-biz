"use client";

import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { Suspense } from "react";

import { SkeletonRows, Stack } from "@/components/ui.tsx";

import { EarnRulesPanel } from "./earn-rules-panel.tsx";
import { FlaggedPanel } from "./flagged-panel.tsx";
import s from "./loyalty.module.css";
import { OperatorsPanel } from "./operators-panel.tsx";
import { RewardsPanel } from "./rewards-panel.tsx";
import { SettingsPanel } from "./settings-panel.tsx";
import { TiersPanel } from "./tiers-panel.tsx";

const TABS = [
  { id: "settings", label: "Settings" },
  { id: "tiers", label: "Tiers" },
  { id: "rewards", label: "Rewards" },
  { id: "flagged", label: "Flagged" },
  { id: "earn", label: "Earn rules" },
  { id: "operators", label: "Operators" },
] as const;

type TabId = (typeof TABS)[number]["id"];

export default function LoyaltyPage() {
  return (
    <Suspense fallback={<SkeletonRows label="Loading loyalty" />}>
      <LoyaltyView />
    </Suspense>
  );
}

/** The tab lives in the URL (no personal data in it). Unknown values fall back to Settings. */
function LoyaltyView() {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const requested = params.get("tab");
  const tab: TabId = TABS.some((t) => t.id === requested) ? (requested as TabId) : "settings";

  return (
    <Stack>
      <h1>Loyalty</h1>
      <div className={s.tabs} role="tablist" aria-label="Loyalty sections">
        {TABS.map((t) => (
          <button
            key={t.id}
            id={`loyalty-tab-${t.id}`}
            type="button"
            role="tab"
            aria-selected={tab === t.id}
            aria-controls="loyalty-panel"
            className={s.tab}
            onClick={() => {
              router.replace(`${pathname}?tab=${t.id}`);
            }}
          >
            {t.label}
          </button>
        ))}
      </div>
      <div id="loyalty-panel" role="tabpanel" aria-labelledby={`loyalty-tab-${tab}`}>
        {tab === "settings" ? <SettingsPanel /> : null}
        {tab === "tiers" ? <TiersPanel /> : null}
        {tab === "rewards" ? <RewardsPanel /> : null}
        {tab === "flagged" ? <FlaggedPanel /> : null}
        {tab === "earn" ? <EarnRulesPanel /> : null}
        {tab === "operators" ? <OperatorsPanel /> : null}
      </div>
    </Stack>
  );
}
